/**
 * Filter rules editor.
 *
 * Rules run in order on inbound mail, so the list is ordered and the order is
 * editable. Everything is expressed in the same vocabulary as the evaluator in
 * `shared/rules.ts` — no separate client-side notion of what a rule means.
 *
 * A rule reads When → If → Unless → Then: what starts it, the conditions that
 * must match, exceptions that skip it, and what it does.
 */

import { useMemo, useRef, useState } from "react";
import { Link } from "react-router";
import {
	ArrowDown,
	ArrowUp,
	Pencil,
	Plus,
	Trash2,
	X,
} from "lucide-react";
import {
	BOOLEAN_RULE_FIELDS,
	MAX_RULE_CLAUSES,
	MAX_RULE_UNLESS,
	describeAction,
	describeCondition,
	isEventTrigger,
	parseRuleSize,
	ruleFieldLabel,
	ruleOperatorLabel,
	validateCondition,
	type Rule,
	type RuleAction,
	type RuleActionType,
	type RuleCondition,
	type RuleField,
	type RuleOperator,
	type RuleTrigger,
} from "shared/rules";
import { getFolderDisplayName } from "shared/folders";
import { ADAPTERS, offeredConnections, type Connection } from "shared/adapters";
import type { RulePreview } from "~/types";
import { ApiError } from "~/services/api";
import { errorMessage } from "~/lib/toast";
import { confirmAction } from "~/lib/confirm";
import { cn } from "~/lib/utils";
import { Switch } from "~/components/ui/switch";
import {
	InlineError,
	Pill,
	PRIMARY_BUTTON_CLASS,
	ROW_ICON_ACTION_CLASS,
	SECONDARY_BUTTON_CLASS,
	SettingsCard,
} from "./settings-ui";
import { useFolders } from "~/queries/folders";
import { useLabels } from "~/queries/labels";
import { useMailboxes } from "~/queries/mailboxes";
import { useForwardAddresses } from "~/queries/forward-addresses";
import { useTemplates } from "~/queries/templates";
import { useAdapters, useConnections } from "~/queries/integrations";
import RuleActivity from "./RuleActivity";
import {
	useCreateRule,
	useDeleteRule,
	useReorderRules,
	useRulePreview,
	useUpdateRule,
	useRules,
	type RuleInput,
} from "~/queries/rules";

/** Every field, grouped so a long list stays scannable. */
const FIELD_GROUPS: { label: string; fields: RuleField[] }[] = [
	{ label: "Sender", fields: ["from", "from_domain", "from_name", "sender_known", "auth"] },
	{ label: "Recipients", fields: ["to", "cc", "recipient", "delivered_to"] },
	{
		label: "Content",
		fields: ["subject", "body", "has_attachment", "attachment_name", "attachment_type", "size"],
	},
	{ label: "Kind of mail", fields: ["is_list", "list_id", "automated", "is_reply", "reply_to_sent", "spam"] },
	{ label: "Other", fields: ["header", "always"] },
];

const TEXT_OPERATORS: RuleOperator[] = [
	"contains",
	"not_contains",
	"equals",
	"not_equals",
	"starts_with",
	"ends_with",
	"matches",
];

/** Fields that hold addresses: the only ones `domain_is` means something for. */
const ADDRESS_FIELDS: readonly RuleField[] = ["from", "to", "cc", "recipient", "delivered_to"];

const AUTH_VALUES = [
	{ value: "pass", label: "pass" },
	{ value: "fail", label: "fail" },
	{ value: "none", label: "none" },
];

const isBooleanField = (field: RuleField) => BOOLEAN_RULE_FIELDS.includes(field);

/** The operators `validateCondition` accepts for a field, in picker order. */
function operatorsFor(field: RuleField): RuleOperator[] {
	if (field === "always") return ["is_true"];
	if (isBooleanField(field)) return ["is_true", "is_false"];
	if (field === "size") return ["greater_than", "less_than"];
	if (field === "auth") return ["equals", "not_equals"];
	if (field === "header") return [...TEXT_OPERATORS, "exists"];
	if (field === "body") return TEXT_OPERATORS.filter((op) => op !== "matches");
	if (ADDRESS_FIELDS.includes(field)) return [...TEXT_OPERATORS, "domain_is"];
	return TEXT_OPERATORS;
}

function operatorLabel(field: RuleField, operator: RuleOperator): string {
	if (isBooleanField(field)) return operator === "is_false" ? "no" : "yes";
	return ruleOperatorLabel(operator);
}

/** Whether the condition compares against a typed value. */
function needsValue(condition: RuleCondition): boolean {
	return (
		!isBooleanField(condition.field) &&
		condition.operator !== "exists" &&
		condition.operator !== "is_true"
	);
}

/** A row nothing was typed into: dropped on save rather than refused. */
function isBlank(condition: RuleCondition): boolean {
	const noValue = !needsValue(condition) || !(condition.value ?? "").trim();
	if (condition.field === "header") return !(condition.name ?? "").trim() && noValue;
	return needsValue(condition) && noValue;
}

/** The condition after its field changes: an operator and value that fit the new field. */
function withField(condition: RuleCondition, field: RuleField): RuleCondition {
	const operators = operatorsFor(field);
	const operator = operators.includes(condition.operator) ? condition.operator : operators[0];
	const next: RuleCondition = { field, operator };
	if (isBooleanField(field)) return next;
	if (field === "auth") {
		const value = (condition.value ?? "").trim().toLowerCase();
		next.value = AUTH_VALUES.some((v) => v.value === value) ? value : "pass";
		return next;
	}
	if (field === "header") next.name = condition.name ?? "";
	// Typed text carries over between text fields; a size or a pass/fail does not.
	const sameKind =
		field !== "size" && condition.field !== "size" && condition.field !== "auth" && !isBooleanField(condition.field);
	next.value = sameKind ? (condition.value ?? "") : "";
	return next;
}

function valuePlaceholder(condition: RuleCondition): string {
	if (condition.operator === "matches") return "*@example.com";
	if (condition.operator === "domain_is") return "example.com";
	if (condition.field === "attachment_type") return "pdf";
	return "value";
}

/** A Telegram connection with no chat paired yet sends nothing, so it cannot be picked. */
function connectionUnpaired(connection: Connection): boolean {
	return !!ADAPTERS[connection.adapter]?.needsPairing && !connection.options?.chatId;
}

/** "#support (Slack)", or "#alerts (Telegram, not paired)". */
function connectionLabel(connection: Connection): string {
	const app = ADAPTERS[connection.adapter]?.label ?? connection.adapter;
	return `${connection.name} (${app}${connectionUnpaired(connection) ? ", not paired" : ""})`;
}

type ActionNeeds = "folder" | "label" | "priority" | "forward" | "mailbox" | "template" | "connection" | "ticket_connection";

const ACTIONS: { value: RuleActionType; label: string; needs?: ActionNeeds }[] = [
	{ value: "move_to_folder", label: "Move to folder", needs: "folder" },
	{ value: "archive", label: "Archive" },
	{ value: "apply_label", label: "Apply label", needs: "label" },
	{ value: "mark_read", label: "Mark as read" },
	{ value: "star", label: "Star" },
	{ value: "trash", label: "Move to Trash" },
	{ value: "mark_spam", label: "Mark as spam" },
	{ value: "mute_thread", label: "Mute the conversation" },
	{ value: "set_priority", label: "Set priority", needs: "priority" },
	{ value: "skip_auto_draft", label: "Skip auto-draft" },
	{ value: "forward", label: "Forward to", needs: "forward" },
	{ value: "copy_to_mailbox", label: "Copy to mailbox", needs: "mailbox" },
	{ value: "reply_with_template", label: "Reply with template", needs: "template" },
	{ value: "notify", label: "Notify", needs: "connection" },
	{ value: "create_ticket", label: "Create ticket", needs: "ticket_connection" },
];

/** Whether a connection opens tickets (GitHub Issues) rather than posting messages. */
function isTicketConnection(connection: Connection): boolean {
	return ADAPTERS[connection.adapter]?.kind === "ticket";
}

const TRIGGERS: { value: RuleTrigger; label: string; short?: string }[] = [
	{ value: "received", label: "A message arrives" },
	{ value: "reply_received", label: "A reply to mail you sent arrives", short: "Replies to your mail" },
	// Event rules: about mail this mailbox sent; they can only notify.
	{ value: "sent", label: "You send a message", short: "When you send" },
	{ value: "bounced", label: "A message you sent bounces", short: "When mail bounces" },
	{ value: "opened", label: "A message you sent is opened", short: "When mail is opened" },
	{ value: "followup_due", label: "A follow-up reminder comes due", short: "When a follow-up is due" },
];

interface Draft {
	id?: string;
	name: string;
	trigger: RuleTrigger;
	match_type: "all" | "any";
	conditions: RuleCondition[];
	unless: RuleCondition[];
	actions: RuleAction[];
	stop_processing: boolean;
	enabled: boolean;
}

function emptyDraft(): Draft {
	return {
		name: "",
		trigger: "received",
		match_type: "all",
		conditions: [{ field: "from", operator: "contains", value: "" }],
		unless: [],
		actions: [{ type: "move_to_folder", value: "archive" }],
		stop_processing: false,
		enabled: true,
	};
}

function toDraft(rule: Rule): Draft {
	return {
		id: rule.id,
		name: rule.name,
		trigger: rule.trigger ?? "received",
		match_type: rule.match_type,
		conditions: rule.conditions.length > 0
			? rule.conditions
			: [{ field: "from", operator: "contains", value: "" }],
		unless: rule.unless ?? [],
		actions: rule.actions.length > 0 ? rule.actions : [{ type: "mark_read" }],
		stop_processing: rule.stop_processing,
		enabled: rule.enabled,
	};
}

/** The server's 422 for a rule, in words that point at the fix. */
function ruleErrorMessage(err: unknown, fallback: string): string {
	if (err instanceof ApiError && err.body.code === "forward_unverified") {
		return "That forward address is not confirmed yet. Confirm it under Forwarding in General settings.";
	}
	if (err instanceof ApiError && err.body.code === "template_not_found") {
		return "That template no longer exists. Pick another, or create it under Templates.";
	}
	if (err instanceof ApiError && err.body.code === "connection_invalid") {
		return "That integration does not cover this mailbox any more. Pick another.";
	}
	if (err instanceof ApiError && err.body.code === "connection_kind") {
		return "That integration cannot do this. Notify needs a chat app; Create ticket needs an issue tracker.";
	}
	return errorMessage(err, fallback);
}

const selectClass =
	"max-w-full min-w-0 rounded-[6px] border border-border bg-card px-2 py-1.5 text-xs text-text-primary outline-none focus:ring-2 focus:ring-text-primary/15";

const inputClass =
	"min-w-[140px] flex-1 rounded-[6px] border border-border bg-card px-2 py-1.5 text-xs text-text-primary outline-none focus:ring-2 focus:ring-text-primary/15";

const headerNameClass =
	"w-[130px] min-w-0 rounded-[6px] border border-border bg-card px-2 py-1.5 text-xs text-text-primary outline-none focus:ring-2 focus:ring-text-primary/15";

const ADD_LINK_CLASS = "text-[11px] font-medium text-violet hover:underline";

/** One condition: field, operator, and whatever value that pair takes. */
function ConditionRow({
	condition,
	onChange,
	onRemove,
}: {
	condition: RuleCondition;
	onChange: (next: RuleCondition) => void;
	onRemove?: () => void;
}) {
	const operators = operatorsFor(condition.field);
	// An operator older rules may hold (`is_true` on a text field) stays visible.
	const shown = operators.includes(condition.operator) ? operators : [...operators, condition.operator];
	const sizeProblem =
		condition.field === "size" &&
		(condition.value ?? "").trim() !== "" &&
		parseRuleSize(condition.value) === null;

	return (
		<div>
			<div className="flex flex-wrap items-center gap-1.5">
				<select
					value={condition.field}
					onChange={(e) => onChange(withField(condition, e.target.value as RuleField))}
					aria-label="Field"
					className={selectClass}
				>
					{FIELD_GROUPS.map((group) => (
						<optgroup key={group.label} label={group.label}>
							{group.fields.map((field) => (
								<option key={field} value={field}>
									{ruleFieldLabel(field)}
								</option>
							))}
						</optgroup>
					))}
				</select>

				{condition.field === "header" && (
					<input
						value={condition.name ?? ""}
						onChange={(e) => onChange({ ...condition, name: e.target.value })}
						placeholder="X-Priority"
						aria-label="Header name"
						maxLength={100}
						className={headerNameClass}
					/>
				)}

				{condition.field !== "always" && (
					<select
						value={condition.operator}
						onChange={(e) => {
							const operator = e.target.value as RuleOperator;
							onChange({ ...condition, operator });
						}}
						aria-label="Operator"
						className={selectClass}
					>
						{shown.map((operator) => (
							<option key={operator} value={operator}>
								{operatorLabel(condition.field, operator)}
							</option>
						))}
					</select>
				)}

				{needsValue(condition) &&
					(condition.field === "auth" ? (
						<select
							value={condition.value ?? "pass"}
							onChange={(e) => onChange({ ...condition, value: e.target.value })}
							aria-label="Result"
							className={selectClass}
						>
							{AUTH_VALUES.map((v) => (
								<option key={v.value} value={v.value}>
									{v.label}
								</option>
							))}
						</select>
					) : (
						<input
							value={condition.value ?? ""}
							onChange={(e) => onChange({ ...condition, value: e.target.value })}
							placeholder={condition.field === "size" ? "500k or 10mb" : valuePlaceholder(condition)}
							aria-label={condition.field === "size" ? "Size" : "Value"}
							aria-invalid={sizeProblem ? true : undefined}
							className={inputClass}
						/>
					))}

				{onRemove && (
					<button
						type="button"
						onClick={onRemove}
						aria-label="Remove condition"
						className="rounded-[6px] p-1 text-text-tertiary hover:text-destructive"
					>
						<X size={12} />
					</button>
				)}
			</div>
			{sizeProblem && (
				<p className="mt-1 text-[11px] text-destructive">Use a size like 500k or 10mb.</p>
			)}
		</div>
	);
}


/** What a preview match says the rule would do, in a few words. */
function previewOutcomeText(match: import("~/types").RulePreviewMatch): string {
	const o = match.outcome;
	if (!o) return "";
	const parts: string[] = [];
	if (o.folder) parts.push(o.folder === "trash" ? "move to Trash" : o.folder === "spam" ? "mark as spam" : o.folder === "archive" ? "archive" : `move to ${o.folder}`);
	if (o.labelIds.length > 0) parts.push(o.labelIds.length === 1 ? "label" : `${o.labelIds.length} labels`);
	if (o.markRead) parts.push("mark read");
	if (o.star) parts.push("star");
	if (o.priority) parts.push(`${o.priority} priority`);
	if (o.muteThread) parts.push("mute");
	if (o.skipAutoDraft) parts.push("skip the auto draft");
	for (const job of o.jobs) {
		parts.push(job.type === "forward" ? `forward to ${job.target}` : job.type === "notify" ? `notify ${job.target}` : `copy to ${job.target}`);
	}
	return parts.join(", ");
}

export default function RulesSettings({ mailboxId }: { mailboxId: string }) {
	// `isPending` so the empty message waits for the first answer instead of
	// claiming "No rules yet" while they load.
	const { data: rules = [], isPending: rulesPending } = useRules(mailboxId);
	const { data: folders = [] } = useFolders(mailboxId);
	const { data: labels = [] } = useLabels(mailboxId);
	const { data: mailboxes = [] } = useMailboxes();
	const { data: forwardAddresses = [] } = useForwardAddresses(mailboxId);
	const { data: templates = [] } = useTemplates();
	// Connections that cover this mailbox. A 403 means the viewer cannot
	// manage integrations, so the "add one" link is not offered.
	const connectionsQuery = useConnections(mailboxId);
	const allConnections = connectionsQuery.data ?? [];
	// A connection of a preview adapter this deployment switched off cannot be
	// picked. The catalogue says which are on; it is asked only when one exists.
	const catalogue = useAdapters(allConnections.some((c) => ADAPTERS[c.adapter]?.preview));
	const offered = offeredConnections(allConnections, catalogue.data?.map((a) => a.type) ?? null);
	// Notify posts through chat apps; Create ticket opens tickets in issue trackers.
	const connections = offered.filter((c) => !isTicketConnection(c));
	const ticketConnections = offered.filter(isTicketConnection);
	const canManageIntegrations = !(connectionsQuery.error instanceof ApiError && connectionsQuery.error.status === 403);
	/** A failure other than "not allowed": not the same as having none. */
	const connectionsFailed = connectionsQuery.isError && canManageIntegrations;
	/** The rule whose recent matches are open, if any. */
	const [activityFor, setActivityFor] = useState<string | null>(null);

	const createRule = useCreateRule();
	const updateRule = useUpdateRule();
	const deleteRule = useDeleteRule();
	const reorderRules = useReorderRules();
	const rulePreview = useRulePreview();

	const [draft, setDraft] = useState<Draft | null>(null);
	const [formError, setFormError] = useState<string | null>(null);
	const [preview, setPreview] = useState<RulePreview | null>(null);
	/** Bumped on every edit, so a preview that answers late for an older rule is dropped. */
	const revision = useRef(0);

	/** Any edit, or opening and closing the form: the last preview and error described a different rule. */
	const edit = (next: Draft | null) => {
		revision.current += 1;
		setDraft(next);
		setFormError(null);
		setPreview(null);
	};
	const openDraft = edit;

	const labelName = useMemo(
		() => new Map(labels.map((label) => [label.id, label.name])),
		[labels],
	);
	const confirmedForwards = useMemo(
		() => forwardAddresses.filter((a) => a.status === "verified").map((a) => a.address),
		[forwardAddresses],
	);
	const otherMailboxes = useMemo(
		() => mailboxes.filter((m) => m.id.toLowerCase() !== mailboxId.toLowerCase()),
		[mailboxes, mailboxId],
	);

	/** Render an action using names the user recognises, not stored ids. */
	const describeStoredAction = (action: RuleAction): string => {
		if (action.type === "apply_label") {
			return `Apply label ${labelName.get(action.value ?? "") ?? "(deleted)"}`;
		}
		if (action.type === "move_to_folder") {
			const folder = folders.find((f) => f.id === action.value);
			return `Move to ${folder?.name ?? getFolderDisplayName(action.value ?? "")}`;
		}
		if (action.type === "notify") {
			const connection = allConnections.find((c) => c.id === action.value);
			return `Notify ${connection ? connectionLabel(connection) : "an integration"}`;
		}
		if (action.type === "create_ticket") {
			const connection = allConnections.find((c) => c.id === action.value);
			return `Create a ticket in ${connection ? connectionLabel(connection) : "an issue tracker"}`;
		}
		if (action.type === "reply_with_template") {
			const template = templates.find((t) => t.slug === action.value);
			return `Reply with ${template?.name ?? action.value ?? "template"}`;
		}
		return describeAction(action);
	};

	/** One line for the list: When, If, Then, Unless. */
	const describeRule = (rule: Rule): string => {
		const parts: string[] = [];
		const when = TRIGGERS.find((t) => t.value === (rule.trigger ?? "received"))?.short;
		if (when) parts.push(when);
		const conditions = rule.conditions
			.map(describeCondition)
			.join(rule.match_type === "any" ? " or " : " and ");
		parts.push(
			`${rule.match_type === "any" ? "Any of: " : ""}${conditions} → ${rule.actions
				.map(describeStoredAction)
				.join(", ")}`,
		);
		if (rule.unless && rule.unless.length > 0) {
			parts.push(`Unless: ${rule.unless.map(describeCondition).join(" or ")}`);
		}
		return parts.join(" · ");
	};

	const move = (index: number, delta: -1 | 1) => {
		const next = [...rules];
		const target = index + delta;
		if (target < 0 || target >= next.length) return;
		[next[index], next[target]] = [next[target], next[index]];
		reorderRules.mutate({ mailboxId, ids: next.map((rule) => rule.id) });
	};

	/**
	 * The draft as the API takes it, or why it cannot be sent. Rows nothing
	 * was typed into are dropped: an empty condition never matches and an
	 * action with no target does nothing, so both would look configured while
	 * being inert.
	 */
	const build = (
		d: Draft,
		{ needActions }: { needActions: boolean },
	): { rule: Omit<RuleInput, "name" | "enabled" | "stop_processing"> } | { error: string } => {
		const conditions = d.conditions.filter((c) => !isBlank(c));
		const unless = d.unless.filter((c) => !isBlank(c));
		const actions = d.actions.filter((action) => {
			const spec = ACTIONS.find((a) => a.value === action.type);
			return !spec?.needs || (action.value ?? "").trim() !== "";
		});

		if (conditions.length === 0) return { error: "Add at least one condition." };
		if (needActions && actions.length === 0) return { error: "Add at least one action." };
		for (const condition of [...conditions, ...unless]) {
			if (needsValue(condition) && !(condition.value ?? "").trim()) {
				return { error: `Fill in a value for ${ruleFieldLabel(condition.field)}, or remove that condition.` };
			}
			const problem = validateCondition(condition);
			if (problem) return { error: problem };
		}
		return {
			rule: { trigger: d.trigger, match_type: d.match_type, conditions, unless, actions },
		};
	};

	const save = () => {
		if (!draft) return;
		const built = build(draft, { needActions: true });
		if ("error" in built) {
			setFormError(built.error);
			return;
		}

		const payload: RuleInput = {
			...built.rule,
			name: draft.name.trim() || "Untitled rule",
			stop_processing: draft.stop_processing,
			enabled: draft.enabled,
		};

		const onError = (err: unknown) =>
			setFormError(ruleErrorMessage(err, "Could not save that rule."));

		if (draft.id) {
			updateRule.mutate(
				{ mailboxId, ruleId: draft.id, patch: payload },
				{ onSuccess: () => openDraft(null), onError },
			);
		} else {
			createRule.mutate(
				{ mailboxId, rule: payload },
				{ onSuccess: () => openDraft(null), onError },
			);
		}
	};

	const tryRule = () => {
		if (!draft) return;
		const built = build(draft, { needActions: false });
		if ("error" in built) {
			setFormError(built.error);
			return;
		}
		setFormError(null);
		const asked = revision.current;
		rulePreview.mutate(
			{ mailboxId, rule: built.rule },
			{
				onSuccess: (result) => {
					if (revision.current === asked) setPreview(result);
				},
				onError: (err) => setFormError(ruleErrorMessage(err, "Could not try that rule.")),
			},
		);
	};

	const forwardingLink = `/mail/${encodeURIComponent(mailboxId)}/settings/general#forwarding`;

	return (
		<SettingsCard
			id="rules"
			title="Filter rules"
			description="Run top to bottom on new mail only."
			action={
				<button
					type="button"
					onClick={() => openDraft(emptyDraft())}
					className={SECONDARY_BUTTON_CLASS}
				>
					<Plus size={13} aria-hidden />
					New rule
				</button>
			}
		>
			<ul className="divide-y divide-border">
				{rules.map((rule, index) => (
					<li
						key={rule.id}
						className="py-2 first:pt-0"
					>
						<div className={cn("flex items-center gap-2", !rule.enabled && "opacity-60")}>
							<div className="flex shrink-0 flex-col">
								<button
									type="button"
									onClick={() => move(index, -1)}
									disabled={index === 0 || reorderRules.isPending}
									aria-label="Move rule earlier"
									className="rounded-[4px] p-0.5 text-text-tertiary hover:bg-bg-muted disabled:opacity-30"
								>
									<ArrowUp size={11} />
								</button>
								<button
									type="button"
									onClick={() => move(index, 1)}
									disabled={index === rules.length - 1 || reorderRules.isPending}
									aria-label="Move rule later"
									className="rounded-[4px] p-0.5 text-text-tertiary hover:bg-bg-muted disabled:opacity-30"
								>
									<ArrowDown size={11} />
								</button>
							</div>

							<div className="min-w-0 flex-1">
								<div className="flex min-w-0 items-center gap-x-2">
									<span className="min-w-0 truncate text-sm font-medium text-text-primary">
										{rule.name}
									</span>
									{!rule.enabled && (
										<Pill>Off</Pill>
									)}
									{rule.stop_processing && (
										<Pill tone="violet">Stops here</Pill>
									)}
								</div>
								<p className="mt-0.5 line-clamp-2 break-words text-xs text-text-secondary">
									{describeRule(rule)}
								</p>
								<button
									type="button"
									onClick={() => setActivityFor(activityFor === rule.id ? null : rule.id)}
									aria-expanded={activityFor === rule.id}
									className="mt-0.5 text-[11px] font-medium text-violet hover:underline"
								>
									{activityFor === rule.id ? "Hide recent matches" : "Recent matches"}
								</button>
							</div>

							<div className="flex shrink-0 items-center gap-1">
								<Switch
									checked={rule.enabled}
									onCheckedChange={(enabled) =>
										updateRule.mutate({
											mailboxId,
											ruleId: rule.id,
											patch: { enabled },
										})
									}
									aria-label={`${rule.name} enabled`}
									className="mr-1"
								/>
								<button
									type="button"
									onClick={() => openDraft(toDraft(rule))}
									aria-label={`Edit ${rule.name}`}
									className={ROW_ICON_ACTION_CLASS}
								>
									<Pencil size={13} />
								</button>
								<button
									type="button"
									onClick={async () => {
										const ok = await confirmAction({
											title: `Delete the rule "${rule.name}"?`,
											description: "It stops applying to new mail. Mail it already handled is not changed.",
											confirmLabel: "Delete rule",
										});
										if (ok) deleteRule.mutate({ mailboxId, ruleId: rule.id });
									}}
									aria-label={`Delete ${rule.name}`}
									className={cn(ROW_ICON_ACTION_CLASS, "hover:text-destructive")}
								>
									<Trash2 size={13} />
								</button>
							</div>
						</div>
						{activityFor === rule.id && (
							<RuleActivity
								mailboxId={mailboxId}
								ruleId={rule.id}
								describeStoredAction={(type, value) => describeStoredAction({ type, value })}
							/>
						)}
					</li>
				))}
				{rules.length === 0 && !draft && rulesPending && (
					<li aria-busy="true" className="h-10 animate-pulse rounded-[6px] bg-bg-muted" />
				)}
				{rules.length === 0 && !draft && !rulesPending && (
					<li className="text-sm text-text-tertiary">No rules yet.</li>
				)}
			</ul>

			{draft && (
				<form
					className="mt-4 space-y-3 border-t border-border pt-4"
					onSubmit={(e) => {
						e.preventDefault();
						save();
					}}
				>
					<div className="flex items-center gap-2">
						<input
							autoFocus
							value={draft.name}
							onChange={(e) => edit({ ...draft, name: e.target.value })}
							placeholder="Rule name, e.g. File invoices"
							aria-label="Rule name"
							className="min-w-0 flex-1 rounded-[6px] border border-border bg-card px-2 py-1.5 text-xs text-text-primary outline-none focus:ring-2 focus:ring-text-primary/15"
						/>
						<button
							type="button"
							onClick={() => openDraft(null)}
							aria-label="Cancel"
							className="rounded-[6px] p-1 text-text-tertiary hover:text-text-primary"
						>
							<X size={13} />
						</button>
					</div>

					{/* Trigger */}
					<div className="flex flex-wrap items-center gap-x-2 gap-y-1">
						<span className="text-xs font-medium text-text-secondary">When</span>
						<select
							value={draft.trigger}
							onChange={(e) => {
								const trigger = e.target.value as RuleTrigger;
								if (!isEventTrigger(trigger)) return edit({ ...draft, trigger });
								// An event rule can only notify: keep its Notify actions, or start with one.
								const kept = draft.actions.filter((a) => a.type === "notify");
								edit({
									...draft,
									trigger,
									actions: kept.length > 0 ? kept : [{ type: "notify", value: connections.find((c) => !connectionUnpaired(c))?.id ?? "" }],
								});
							}}
							aria-label="When"
							className={selectClass}
						>
							{TRIGGERS.map((t) => (
								<option key={t.value} value={t.value}>
									{t.label}
								</option>
							))}
						</select>
					</div>

					{/* Conditions */}
					<div className="space-y-1.5">
						<div className="flex flex-wrap items-center gap-x-2 gap-y-1">
							<span className="text-xs font-medium text-text-secondary">If</span>
							<select
								value={draft.match_type}
								onChange={(e) =>
									edit({
										...draft,
										match_type: e.target.value as "all" | "any",
									})
								}
								aria-label="Match type"
								className={selectClass}
							>
								<option value="all">all conditions match</option>
								<option value="any">any condition matches</option>
							</select>
						</div>

						{draft.conditions.map((condition, index) => (
							<ConditionRow
								key={index}
								condition={condition}
								onChange={(next) => {
									const conditions = [...draft.conditions];
									conditions[index] = next;
									edit({ ...draft, conditions });
								}}
								onRemove={
									draft.conditions.length > 1
										? () =>
												edit({
													...draft,
													conditions: draft.conditions.filter((_, i) => i !== index),
												})
										: undefined
								}
							/>
						))}

						{draft.conditions.length < MAX_RULE_CLAUSES && (
							<button
								type="button"
								onClick={() =>
									edit({
										...draft,
										conditions: [
											...draft.conditions,
											{ field: "subject", operator: "contains", value: "" },
										],
									})
								}
								className={ADD_LINK_CLASS}
							>
								+ Add condition
							</button>
						)}
					</div>

					{/* Exceptions */}
					<div className="space-y-1.5">
						<span className="block text-xs font-medium text-text-secondary">
							Unless any of these match
						</span>

						{draft.unless.map((condition, index) => (
							<ConditionRow
								key={index}
								condition={condition}
								onChange={(next) => {
									const unless = [...draft.unless];
									unless[index] = next;
									edit({ ...draft, unless });
								}}
								onRemove={() =>
									edit({ ...draft, unless: draft.unless.filter((_, i) => i !== index) })
								}
							/>
						))}

						{draft.unless.length < MAX_RULE_UNLESS && (
							<button
								type="button"
								onClick={() =>
									edit({
										...draft,
										unless: [...draft.unless, { field: "automated", operator: "is_true" }],
									})
								}
								className={ADD_LINK_CLASS}
							>
								+ Add exception
							</button>
						)}
					</div>

					{/* Actions */}
					<div className="space-y-1.5">
						<span className="block text-xs font-medium text-text-secondary">
							Then
						</span>

						{draft.actions.map((action, index) => {
							const spec = ACTIONS.find((a) => a.value === action.type);
							const setValue = (value: string) => {
								const next = [...draft.actions];
								next[index] = { ...action, value };
								edit({ ...draft, actions: next });
							};
							// A saved target that is no longer offered stays visible rather
							// than being silently swapped for the first choice.
							const forwardChoices =
								action.value && !confirmedForwards.includes(action.value)
									? [...confirmedForwards, action.value]
									: confirmedForwards;
							const templateChoices = templates.map((t) => ({ slug: t.slug, name: t.name }));
							if (action.value && spec?.needs === "template" && !templateChoices.some((t) => t.slug === action.value)) {
								templateChoices.push({ slug: action.value, name: `${action.value} (deleted)` });
							}
							const ticketAction = spec?.needs === "ticket_connection";
							const needsConnection = spec?.needs === "connection" || ticketAction;
							const pool = ticketAction ? ticketConnections : connections;
							const connectionChoices = pool.map((c) => ({
								id: c.id,
								name: connectionLabel(c),
								disabled: connectionUnpaired(c),
							}));
							if (action.value && needsConnection && !connectionChoices.some((c) => c.id === action.value)) {
								connectionChoices.push({ id: action.value, name: "(no longer available)", disabled: false });
							}
							const mailboxChoices = otherMailboxes.map((m) => m.id);
							if (action.value && spec?.needs === "mailbox" && !mailboxChoices.includes(action.value)) {
								mailboxChoices.push(action.value);
							}
							return (
								<div key={index}>
									<div className="flex flex-wrap items-center gap-1.5">
										<select
											value={action.type}
											onChange={(e) => {
												const type = e.target.value as RuleActionType;
												const nextSpec = ACTIONS.find((a) => a.value === type);
												const next = [...draft.actions];
												next[index] = {
													type,
													value:
														nextSpec?.needs === "folder"
															? (folders[0]?.id ?? "archive")
															: nextSpec?.needs === "label"
																? (labels[0]?.id ?? "")
																: nextSpec?.needs === "priority"
																	? "high"
																	: nextSpec?.needs === "forward"
																		? (confirmedForwards[0] ?? "")
																		: nextSpec?.needs === "mailbox"
																			? (otherMailboxes[0]?.id ?? "")
																			: nextSpec?.needs === "template"
																				? (templates[0]?.slug ?? "")
																				: nextSpec?.needs === "connection"
																					? (connections.find((c) => !connectionUnpaired(c))?.id ?? "")
																					: nextSpec?.needs === "ticket_connection"
																						? (ticketConnections[0]?.id ?? "")
																						: undefined,
												};
												edit({ ...draft, actions: next });
											}}
											aria-label="Action"
											className={selectClass}
										>
											{(isEventTrigger(draft.trigger) ? ACTIONS.filter((a) => a.value === "notify") : ACTIONS).map((a) => (
												<option key={a.value} value={a.value}>
													{a.label}
												</option>
											))}
										</select>

										{spec?.needs === "folder" && (
											<select
												value={action.value ?? ""}
												onChange={(e) => setValue(e.target.value)}
												aria-label="Folder"
												className={selectClass}
											>
												{folders.map((folder) => (
													<option key={folder.id} value={folder.id}>
														{folder.name}
													</option>
												))}
											</select>
										)}

										{spec?.needs === "label" && (
											<select
												value={action.value ?? ""}
												onChange={(e) => setValue(e.target.value)}
												aria-label="Label"
												className={selectClass}
											>
												{labels.length === 0 && <option value="">No labels yet</option>}
												{labels.map((label) => (
													<option key={label.id} value={label.id}>
														{label.name}
													</option>
												))}
											</select>
										)}

										{spec?.needs === "priority" && (
											<select
												value={action.value ?? "high"}
												onChange={(e) => setValue(e.target.value)}
												aria-label="Priority"
												className={selectClass}
											>
												<option value="high">High</option>
												<option value="low">Low</option>
											</select>
										)}

										{spec?.needs === "forward" && forwardChoices.length > 0 && (
											<select
												value={action.value ?? ""}
												onChange={(e) => setValue(e.target.value)}
												aria-label="Forward to"
												className={selectClass}
											>
												{!action.value && <option value="">Choose an address</option>}
												{forwardChoices.map((address) => (
													<option key={address} value={address}>
														{confirmedForwards.includes(address)
															? address
															: `${address} (not confirmed)`}
													</option>
												))}
											</select>
										)}

										{spec?.needs === "template" && templateChoices.length > 0 && (
											<select
												value={action.value ?? ""}
												onChange={(e) => setValue(e.target.value)}
												aria-label="Template"
												className={selectClass}
											>
												{!action.value && <option value="">Choose a template</option>}
												{templateChoices.map((t) => (
													<option key={t.slug} value={t.slug}>
														{t.name}
													</option>
												))}
											</select>
										)}

										{needsConnection && connectionChoices.length > 0 && (
											<select
												value={action.value ?? ""}
												onChange={(e) => setValue(e.target.value)}
												aria-label="Integration"
												className={selectClass}
											>
												{!action.value && <option value="">{ticketAction ? "Choose an issue tracker" : "Choose an integration"}</option>}
												{connectionChoices.map((c) => (
													<option key={c.id} value={c.id} disabled={c.disabled}>
														{c.name}
													</option>
												))}
											</select>
										)}

										{spec?.needs === "mailbox" && mailboxChoices.length > 0 && (
											<select
												value={action.value ?? ""}
												onChange={(e) => setValue(e.target.value)}
												aria-label="Mailbox"
												className={selectClass}
											>
												{!action.value && <option value="">Choose a mailbox</option>}
												{mailboxChoices.map((id) => (
													<option key={id} value={id}>
														{id}
													</option>
												))}
											</select>
										)}

										{draft.actions.length > 1 && (
											<button
												type="button"
												onClick={() =>
													edit({
														...draft,
														actions: draft.actions.filter((_, i) => i !== index),
													})
												}
												aria-label="Remove action"
												className="rounded-[6px] p-1 text-text-tertiary hover:text-destructive"
											>
												<X size={12} />
											</button>
										)}
									</div>

									{spec?.needs === "forward" && forwardChoices.length === 0 && (
										<p className="mt-1 text-[11px] text-text-secondary">
											No confirmed addresses yet. Add one in{" "}
											<Link to={forwardingLink} className="font-medium text-violet hover:underline">
												Forwarding
											</Link>
											.
										</p>
									)}
									{spec?.needs === "mailbox" && mailboxChoices.length === 0 && (
										<p className="mt-1 text-[11px] text-text-secondary">
											No other mailboxes you can open.
										</p>
									)}
									{spec?.needs === "template" && templateChoices.length === 0 && (
										<p className="mt-1 text-[11px] text-text-secondary">
											No templates yet. Create one under{" "}
											<Link to="/templates" className="font-medium text-violet hover:underline">
												Templates
											</Link>
											.
										</p>
									)}
									{needsConnection && connectionsQuery.isLoading && (
										<p className="mt-1 text-[11px] text-text-tertiary">Loading integrations…</p>
									)}
									{needsConnection && !canManageIntegrations && (
										<p className="mt-1 text-[11px] text-text-secondary">
											Only someone who manages integrations can see the connections. Ask an admin.
										</p>
									)}
									{needsConnection && connectionsFailed && (
										<p className="mt-1 text-[11px] text-text-secondary">
											Couldn't load integrations.{" "}
											<button type="button" onClick={() => connectionsQuery.refetch()} className="font-medium text-violet hover:underline">
												Retry
											</button>
										</p>
									)}
									{spec?.needs === "connection" &&
										connections.length > 0 &&
										connections.every(connectionUnpaired) && (
											<p className="mt-1 text-[11px] text-text-secondary">
												Pair a chat in{" "}
												<Link to="/settings/integrations" className="font-medium text-violet hover:underline">
													Integrations
												</Link>{" "}
												first.
											</p>
										)}
									{needsConnection &&
										pool.length === 0 &&
										connectionsQuery.isSuccess && (
											<p className="mt-1 text-[11px] text-text-secondary">
												{ticketAction ? "No issue trackers yet. Add one, such as GitHub Issues, in" : "No integrations yet. Add one in"}{" "}
												<Link to="/settings/integrations" className="font-medium text-violet hover:underline">
													Integrations
												</Link>
												.
											</p>
										)}
									{spec?.needs === "template" && templateChoices.length > 0 && (
										<p className="mt-1 text-[11px] text-text-secondary">
											New conversations only, once per sender a day.
										</p>
									)}
									{ticketAction && pool.length > 0 && (
										<p className="mt-1 text-[11px] text-text-secondary">
											One ticket per conversation; replies are added to it as comments. Automated mail, mailing lists and mail from ticket systems never open one.
										</p>
									)}
								</div>
							);
						})}

						{draft.actions.length < MAX_RULE_CLAUSES && (
							<button
								type="button"
								onClick={() =>
									edit({
										...draft,
										actions: [
											...draft.actions,
											isEventTrigger(draft.trigger)
												? { type: "notify", value: connections.find((c) => !connectionUnpaired(c))?.id ?? "" }
												: { type: "mark_read" },
										],
									})
								}
								className={ADD_LINK_CLASS}
							>
								+ Add action
							</button>
						)}
					</div>

					<label className="flex items-center gap-2 text-[11px] text-text-secondary">
						<input
							type="checkbox"
							checked={draft.stop_processing}
							onChange={(e) =>
								edit({ ...draft, stop_processing: e.target.checked })
							}
							className="h-3.5 w-3.5 accent-violet"
						/>
						Stop here if this rule matches
					</label>

					{preview && (
						<div role="status" className="border-t border-border pt-3">
							{preview.scanned === 0 ? (
								<p className="text-xs text-text-secondary">No mail here to try it on yet.</p>
							) : (
								<p className="text-xs font-medium text-text-primary">
									Matches {preview.matches.length} of the last {preview.scanned}{" "}
									{preview.scanned === 1 ? "message" : "messages"}
								</p>
							)}
							{preview.matches.length > 0 && (
								<ul className="mt-1 divide-y divide-border">
									{preview.matches.slice(0, 10).map((match) => (
										<li key={match.emailId} className="min-w-0 py-1.5">
											<p className="truncate text-sm text-text-primary">
												{match.subject || "(no subject)"}
											</p>
											<p className="truncate text-xs text-text-secondary">{match.sender}</p>
											{previewOutcomeText(match) && (
												<p className="text-xs text-text-tertiary">Would: {previewOutcomeText(match)}</p>
											)}
										</li>
									))}
								</ul>
							)}
							{preview.matches.length > 10 && (
								<p className="mt-1 text-[11px] text-text-tertiary">
									and {preview.matches.length - 10} more
								</p>
							)}
						</div>
					)}

					<InlineError message={formError} />

					<div className="flex flex-wrap justify-end gap-2">
						<button
							type="button"
							onClick={tryRule}
							disabled={rulePreview.isPending}
							className={cn(SECONDARY_BUTTON_CLASS, "mr-auto")}
						>
							{rulePreview.isPending ? "Trying…" : "Try on recent mail"}
						</button>
						<button
							type="button"
							onClick={() => openDraft(null)}
							className={SECONDARY_BUTTON_CLASS}
						>
							Cancel
						</button>
						<button
							type="submit"
							disabled={createRule.isPending || updateRule.isPending}
							className={PRIMARY_BUTTON_CLASS}
						>
							{draft.id ? "Save rule" : "Create rule"}
						</button>
					</div>
				</form>
			)}
		</SettingsCard>
	);
}

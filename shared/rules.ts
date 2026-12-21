/**
 * Inbound filter rules.
 *
 * Shared between the Worker (which applies them as mail arrives), the mailbox
 * Durable Object (which previews and tests them against stored mail) and the
 * settings UI (which builds and validates them), so none of them can disagree
 * about what a rule means.
 *
 * The evaluator is deliberately pure: it takes a description of a message and
 * returns what should happen to it, with no database or network access. That
 * makes the interesting part — precedence between rules — testable without
 * standing up a mailbox.
 *
 * A rule is When → If → Then:
 * - `trigger` (When): a message is received, or a reply to a message this
 *   mailbox sent is received; or an event on mail this mailbox sent: it was
 *   sent, it bounced, it was first opened, or a follow-up reminder came due.
 *   Event rules can only notify (they run after the fact, on mail already filed);
 *   `create_ticket` is for received mail and replies only.
 * - `conditions` with `match_type` all/any, and `unless` (If): any `unless`
 *   condition that matches skips the rule, like Outlook's "except if".
 * - `actions` (Then): filing actions decide where the message is stored and
 *   how it is flagged; job actions (forward, copy to another mailbox) run
 *   after it is stored.
 */

/** Message parts a condition can look at. */
export type RuleField =
	| "from"
	| "from_domain"
	| "from_name"
	| "to"
	| "cc"
	| "recipient"
	| "delivered_to"
	| "subject"
	| "body"
	| "header"
	| "list_id"
	| "is_list"
	| "automated"
	| "is_reply"
	| "reply_to_sent"
	| "has_attachment"
	| "attachment_name"
	| "attachment_type"
	| "size"
	| "auth"
	| "spam"
	| "sender_known"
	| "always";

export type RuleOperator =
	| "contains"
	| "not_contains"
	| "equals"
	| "not_equals"
	| "starts_with"
	| "ends_with"
	| "matches"
	| "domain_is"
	| "exists"
	| "is_true"
	| "is_false"
	| "greater_than"
	| "less_than";

export const RULE_FIELDS: readonly RuleField[] = [
	"from",
	"from_domain",
	"from_name",
	"to",
	"cc",
	"recipient",
	"delivered_to",
	"subject",
	"body",
	"header",
	"list_id",
	"is_list",
	"automated",
	"is_reply",
	"reply_to_sent",
	"has_attachment",
	"attachment_name",
	"attachment_type",
	"size",
	"auth",
	"spam",
	"sender_known",
	"always",
];

export const RULE_OPERATORS: readonly RuleOperator[] = [
	"contains",
	"not_contains",
	"equals",
	"not_equals",
	"starts_with",
	"ends_with",
	"matches",
	"domain_is",
	"exists",
	"is_true",
	"is_false",
	"greater_than",
	"less_than",
];

/** Fields that are true or false: they take `is_true` / `is_false` and no value. */
export const BOOLEAN_RULE_FIELDS: readonly RuleField[] = [
	"has_attachment",
	"is_list",
	"automated",
	"is_reply",
	"reply_to_sent",
	"spam",
	"sender_known",
	"always",
];

/** Fields that hold addresses, so `domain_is` means something for them. */
const ADDRESS_FIELDS: readonly RuleField[] = ["from", "to", "cc", "recipient", "delivered_to"];

const TEXT_OPERATORS: readonly RuleOperator[] = [
	"contains",
	"not_contains",
	"equals",
	"not_equals",
	"starts_with",
	"ends_with",
	"matches",
];

export interface RuleCondition {
	field: RuleField;
	operator: RuleOperator;
	/** Ignored by `is_true`, `is_false` and `exists`. Compared case-insensitively. */
	value?: string;
	/** The header a `header` condition reads, e.g. `X-Priority`. */
	name?: string;
}

/** What starts a rule. */
export type RuleTrigger = "received" | "reply_received" | "sent" | "bounced" | "opened" | "followup_due";
export const RULE_TRIGGERS: readonly RuleTrigger[] = ["received", "reply_received", "sent", "bounced", "opened", "followup_due"];

/** Triggers on events about mail this mailbox sent, read from its delivery ledger or follow-up reminders. */
export type RuleEventTrigger = "sent" | "bounced" | "opened" | "followup_due";
export const RULE_EVENT_TRIGGERS: readonly RuleEventTrigger[] = ["sent", "bounced", "opened", "followup_due"];

export function isEventTrigger(trigger: RuleTrigger | null | undefined): trigger is RuleEventTrigger {
	return (RULE_EVENT_TRIGGERS as readonly string[]).includes(trigger ?? "");
}

/** The actions an event rule may take: only notifications (the mail is already filed, and sent by us). */
export const EVENT_RULE_ACTIONS: readonly RuleActionType[] = ["notify"];

/** Why a rule's trigger and actions do not go together, or null. */
export function validateTriggerActions(trigger: RuleTrigger | null | undefined, actions: readonly { type: string }[]): string | null {
	if (!isEventTrigger(trigger)) return null;
	const other = actions.find((a) => !(EVENT_RULE_ACTIONS as readonly string[]).includes(a.type));
	return other
		? `A rule that runs when mail is sent, bounces, is opened or a follow-up comes due can only notify; "${other.type}" is not allowed`
		: null;
}

/**
 * What a matching rule does.
 *
 * Filing actions shape how the message is stored. Job actions run after it is
 * stored: `forward` sends it on to a confirmed forward address of this mailbox
 * (see `shared/forward-addresses.ts`), `copy_to_mailbox` delivers a copy into
 * another mailbox on this deployment. Both keep the loop guards of the
 * mailbox-level forward.
 */
export type RuleActionType =
	| "move_to_folder"
	| "archive"
	| "apply_label"
	| "mark_read"
	| "star"
	| "trash"
	| "mark_spam"
	| "mute_thread"
	| "set_priority"
	| "skip_auto_draft"
	| "forward"
	| "copy_to_mailbox"
	| "reply_with_template"
	| "notify"
	| "create_ticket";

export const RULE_ACTION_TYPES: readonly RuleActionType[] = [
	"move_to_folder",
	"archive",
	"apply_label",
	"mark_read",
	"star",
	"trash",
	"mark_spam",
	"mute_thread",
	"set_priority",
	"skip_auto_draft",
	"forward",
	"copy_to_mailbox",
	"reply_with_template",
	"notify",
	"create_ticket",
];

/** Actions that run after the message is stored, rather than shaping how it is stored. */
export const JOB_ACTION_TYPES: readonly RuleActionType[] = ["forward", "copy_to_mailbox", "notify", "create_ticket"];

/** Actions that need a `value`. */
const VALUE_ACTIONS: readonly RuleActionType[] = [
	"move_to_folder",
	"apply_label",
	"set_priority",
	"forward",
	"copy_to_mailbox",
	"reply_with_template",
	"notify",
	"create_ticket",
];

/** Actions whose value is a connection id (`con_…`). */
export const CONNECTION_ACTION_TYPES: readonly RuleActionType[] = ["notify", "create_ticket"];

/**
 * The loop guard of `create_ticket`: a message matching any of these never
 * opens a ticket (or adds a comment), whatever the rule says. Automated mail,
 * mailing-list mail, and mail from the ticket systems' own notification
 * domains (and their subdomains), so a ticket system's "new comment" email
 * never opens a ticket of its own. Applied when rules are evaluated, not
 * stored with the rule, so editing a rule's own `unless` list cannot lose it.
 */
export const TICKET_LOOP_GUARD_UNLESS: readonly RuleCondition[] = [
	{ field: "automated", operator: "is_true" },
	{ field: "is_list", operator: "is_true" },
	...["github.com", "linear.app", "atlassian.net", "zendesk.com"].map(
		(domain): RuleCondition => ({ field: "from", operator: "domain_is", value: `.${domain}` }),
	),
];

/** Whether the ticket loop guard keeps this message from opening a ticket. */
export function ticketLoopGuarded(input: RuleMessage | PreparedRuleMessage): boolean {
	const message = prepareRuleMessage(input);
	return TICKET_LOOP_GUARD_UNLESS.some((condition) => matchesCondition(message, condition));
}

/**
 * `reply_with_template` sends a saved template back to the sender: an
 * acknowledgement ("we got your message") or a canned answer. It runs after
 * the message is stored, under the same rules as the vacation reply (never to
 * machines, lists, unauthenticated senders or Bcc copies), only for a new
 * conversation, and at most once per sender per rule per day.
 */
export interface RuleReply {
	ruleId: string;
	/** The template's slug. */
	template: string;
}

export interface RuleAction {
	type: RuleActionType;
	/** Folder id, label id, "high" | "low", or an address, depending on `type`. */
	value?: string;
}

export interface Rule {
	id: string;
	name: string;
	enabled: boolean;
	/** Lower runs first. */
	sort_order: number;
	/** Whether every condition must match, or just one. */
	match_type: "all" | "any";
	conditions: RuleCondition[];
	actions: RuleAction[];
	/** When true, no later rule is considered once this one matches. */
	stop_processing: boolean;
	/** What starts the rule. Absent means `received`, the only trigger rules had before. */
	trigger?: RuleTrigger;
	/** If any of these matches, the rule is skipped. */
	unless?: RuleCondition[];
}

/** The parts of an inbound message a rule can be evaluated against. */
export interface RuleMessage {
	from: string;
	/** Every To recipient, already lowercased by the caller or not — we fold. */
	to: string[];
	cc: string[];
	subject: string;
	/** Plain text or HTML; matched as a flat string either way. */
	body: string;
	hasAttachment: boolean;
	// The fields below are optional so older callers keep working: a missing
	// one reads as empty, false or zero.
	fromName?: string | null;
	/** The address that routed it here (an alias, a group, a catch-all). */
	deliveredTo?: string | null;
	/** Header values by lowercased name; repeated headers joined with ", ". */
	headers?: Readonly<Record<string, string>>;
	sizeBytes?: number;
	attachments?: readonly { name: string; type: string }[];
	isList?: boolean;
	automated?: boolean;
	isReply?: boolean;
	replyToSent?: boolean;
	auth?: "pass" | "fail" | "none";
	spam?: boolean;
	senderKnown?: boolean;
	/**
	 * What happened: "received" (the default, incoming mail), or an event on
	 * mail this mailbox sent. A rule runs only for its own trigger's event.
	 */
	event?: RuleTrigger;
}

/** A forward or copy, decided by rules and run once the message is stored. */
export interface RuleJob {
	type: "forward" | "copy_to_mailbox" | "notify" | "create_ticket";
	/** The forward address, the mailbox address to copy into, or the connection id to notify or open a ticket through. */
	target: string;
	ruleId: string;
}

/** The net effect of every rule that matched, in rule order. */
export interface RuleOutcome {
	/** Target folder, if any rule moved the message. Last writer wins. */
	folder?: string;
	labelIds: string[];
	markRead: boolean;
	star: boolean;
	priority?: "high" | "low";
	/** True when a rule asked the agent to leave this message alone. */
	skipAutoDraft: boolean;
	/** True when a rule muted the conversation. */
	muteThread: boolean;
	matchedRuleIds: string[];
	/** Forwards and copies, deduplicated, at most {@link MAX_RULE_JOBS}. */
	jobs: RuleJob[];
	/** The template reply a rule asked for: the first one only, so a sender gets one answer. */
	reply?: RuleReply;
}

/** Longest allowed condition value, to bound the work a single rule can do. */
export const MAX_RULE_VALUE_LENGTH = 500;
/** Most rules one mailbox may hold. Keeps inbound evaluation predictable. */
export const MAX_RULES = 100;
/** Most conditions or actions on a single rule. */
export const MAX_RULE_CLAUSES = 20;
/** Most `unless` conditions on a single rule. */
export const MAX_RULE_UNLESS = 10;
/**
 * Most body or header conditions across all of a mailbox's rules. Those read
 * the largest inputs, so their count is what bounds evaluation time.
 */
export const MAX_RULE_HEAVY_CONDITIONS = 25;
/** Forwards and copies one message may cause, across every rule that matched. */
export const MAX_RULE_JOBS = 5;
/** Different forward addresses one message may go to. */
export const MAX_RULE_FORWARD_TARGETS = 3;
/**
 * Characters of the body a condition can see. Rules run on the delivery path
 * under the Workers Free plan's 10 ms CPU budget, and a body is attacker-sized:
 * with the old per-condition lowercasing of the whole body, 100 rules over a
 * 1 MB HTML message meant gigabytes of work. Phrases people filter on sit near
 * the top of a message.
 */
export const RULE_BODY_LIMIT = 32 * 1024;
/** Characters of one header value a condition can see. */
export const RULE_HEADER_LIMIT = 1024;

/**
 * Pull the bare address out of `Name <addr@host>` as well as a raw address.
 *
 * Inbound headers carry either form, and a domain comparison against the
 * display-name form would otherwise compare against `host>`.
 */
function addressOf(value: string): string {
	const angled = value.match(/<([^>]+)>/);
	return (angled ? angled[1] : value).trim().toLowerCase();
}

function domainOf(address: string): string {
	const bare = addressOf(address);
	const at = bare.lastIndexOf("@");
	return at === -1 ? "" : bare.slice(at + 1);
}

/** Flatten the field a condition reads into one comparable string. */
function fieldValue(message: RuleMessage, field: RuleField): string {
	switch (field) {
		case "from":
			return message.from;
		case "from_domain":
			return domainOf(message.from);
		case "from_name":
			return message.fromName ?? "";
		case "to":
			return message.to.join(", ");
		case "cc":
			return message.cc.join(", ");
		case "recipient":
			// "recipient" is the practical field: users think "was I on this
			// message", not "was I in To or Cc".
			return [...message.to, ...message.cc].join(", ");
		case "delivered_to":
			return message.deliveredTo ?? "";
		case "subject":
			return message.subject;
		case "body":
			return message.body;
		case "list_id":
			return message.headers?.["list-id"] ?? "";
		case "attachment_name":
			return (message.attachments ?? []).map((a) => a.name).join("\n");
		case "attachment_type":
			return (message.attachments ?? []).map((a) => `${a.type}\n${extensionOf(a.name)}`).join("\n");
		case "auth":
			return message.auth ?? "none";
		case "has_attachment":
			return message.hasAttachment ? "true" : "false";
		default:
			return "";
	}
}

function extensionOf(name: string): string {
	const dot = name.lastIndexOf(".");
	return dot === -1 ? "" : name.slice(dot + 1);
}

/** Every value a boolean field can read. */
function booleanValue(message: RuleMessage, field: RuleField): boolean {
	switch (field) {
		case "has_attachment":
			return message.hasAttachment;
		case "is_list":
			return message.isList ?? !!message.headers?.["list-id"];
		case "automated":
			return message.automated ?? false;
		case "is_reply":
			return message.isReply ?? false;
		case "reply_to_sent":
			return message.replyToSent ?? false;
		case "spam":
			return message.spam ?? false;
		case "sender_known":
			return message.senderKnown ?? false;
		case "always":
			return true;
		default:
			return false;
	}
}

/** Text fields a condition can read, lowercased once per message. */
const TEXT_FIELDS: readonly RuleField[] = [
	"from",
	"from_domain",
	"from_name",
	"to",
	"cc",
	"recipient",
	"delivered_to",
	"subject",
	"body",
	"list_id",
	"attachment_name",
	"attachment_type",
	"auth",
	"has_attachment",
];

/**
 * A message with each field flattened and lowercased once, and the body cut to
 * {@link RULE_BODY_LIMIT}. Evaluation reads only this, so a mailbox with many
 * rules pays for lowercasing a field once per message, not once per condition.
 */
export interface PreparedRuleMessage {
	readonly prepared: true;
	readonly message: RuleMessage;
	readonly lower: Readonly<Record<RuleField, string>>;
	/** Lowercased header values, filled on first use. */
	readonly headerCache: Map<string, string | null>;
}

function isPrepared(value: RuleMessage | PreparedRuleMessage): value is PreparedRuleMessage {
	return (value as PreparedRuleMessage).prepared === true;
}

export function prepareRuleMessage(input: RuleMessage | PreparedRuleMessage): PreparedRuleMessage {
	if (isPrepared(input)) return input;
	const message: RuleMessage = {
		...input,
		body: (input.body ?? "").slice(0, RULE_BODY_LIMIT),
	};
	const lower = {} as Record<RuleField, string>;
	for (const field of RULE_FIELDS) lower[field] = "";
	for (const field of TEXT_FIELDS) lower[field] = (fieldValue(message, field) ?? "").toLowerCase();
	return { prepared: true, message, lower, headerCache: new Map() };
}

function headerValue(prepared: PreparedRuleMessage, name: string | undefined): string | null {
	const key = (name ?? "").trim().toLowerCase();
	if (!key) return null;
	if (prepared.headerCache.has(key)) return prepared.headerCache.get(key)!;
	const raw = prepared.message.headers?.[key];
	const value = raw === undefined ? null : raw.slice(0, RULE_HEADER_LIMIT).toLowerCase();
	prepared.headerCache.set(key, value);
	return value;
}

/**
 * Whole-value wildcard match: `*` is any run of characters, `?` is one.
 *
 * Linear in practice: the classic greedy matcher with one backtrack point.
 * Only allowed on short fields (see {@link validateCondition}), never the body.
 */
export function wildcardMatch(text: string, pattern: string): boolean {
	let t = 0;
	let p = 0;
	let star = -1;
	let mark = 0;
	while (t < text.length) {
		if (p < pattern.length && (pattern[p] === "?" || pattern[p] === text[t])) {
			t++;
			p++;
		} else if (p < pattern.length && pattern[p] === "*") {
			star = p++;
			mark = t;
		} else if (star !== -1) {
			p = star + 1;
			t = ++mark;
		} else {
			return false;
		}
	}
	while (p < pattern.length && pattern[p] === "*") p++;
	return p === pattern.length;
}

/** "10mb", "500k", "2048" → bytes; null when it is not a size. */
export function parseRuleSize(value: string | undefined): number | null {
	const m = (value ?? "").trim().toLowerCase().match(/^(\d+(?:\.\d+)?)\s*(b|k|kb|m|mb)?$/);
	if (!m) return null;
	const n = Number(m[1]);
	const unit = m[2] ?? "b";
	const factor = unit.startsWith("m") ? 1024 * 1024 : unit.startsWith("k") ? 1024 : 1;
	const bytes = Math.round(n * factor);
	return Number.isFinite(bytes) ? bytes : null;
}

function textMatches(haystack: string, operator: RuleOperator, needle: string, field: RuleField, message: RuleMessage): boolean {
	switch (operator) {
		case "contains":
			return needle === "" ? false : haystack.includes(needle);
		case "not_contains":
			// An empty needle would make this vacuously true and quietly match
			// every message, so it is treated as unconfigured instead.
			return needle === "" ? false : !haystack.includes(needle);
		case "equals":
			return haystack.trim() === needle;
		case "not_equals":
			return needle === "" ? false : haystack.trim() !== needle;
		case "starts_with":
			return needle === "" ? false : haystack.trimStart().startsWith(needle);
		case "ends_with":
			return needle === "" ? false : haystack.trimEnd().endsWith(needle);
		case "matches": {
			if (needle === "") return false;
			// Address-list fields match when any one address does.
			if (field === "to" || field === "cc" || field === "recipient") {
				return haystack.split(",").some((part) => wildcardMatch(addressOf(part), needle));
			}
			if (field === "attachment_name" || field === "attachment_type") {
				return haystack.split("\n").some((part) => wildcardMatch(part.trim(), needle));
			}
			return wildcardMatch(field === "from" || field === "delivered_to" ? addressOf(haystack) : haystack.trim(), needle);
		}
		case "domain_is": {
			if (needle === "") return false;
			const wanted = needle.replace(/^@/, "");
			const addresses =
				field === "from"
					? [message.from]
					: field === "cc"
						? message.cc
						: field === "to" || field === "recipient"
							? [...message.to, ...(field === "recipient" ? message.cc : [])]
							: field === "delivered_to"
								? [message.deliveredTo ?? ""]
								: [haystack];
			// A leading dot also matches subdomains: ".example.com".
			if (wanted.startsWith(".")) {
				const bare = wanted.slice(1);
				return addresses.some((address) => {
					const d = domainOf(address);
					return d === bare || d.endsWith(wanted);
				});
			}
			return addresses.some((address) => domainOf(address) === wanted);
		}
		default:
			return false;
	}
}

export function matchesCondition(
	input: RuleMessage | PreparedRuleMessage,
	condition: RuleCondition,
): boolean {
	const prepared = prepareRuleMessage(input);
	const message = prepared.message;
	const field = condition.field;
	const needle = (condition.value ?? "").trim().toLowerCase();

	if (BOOLEAN_RULE_FIELDS.includes(field)) {
		if (condition.operator === "is_true") return booleanValue(message, field);
		if (condition.operator === "is_false") return !booleanValue(message, field);
		return false;
	}

	if (field === "size") {
		const limit = parseRuleSize(condition.value);
		const size = message.sizeBytes ?? 0;
		if (limit === null) return false;
		if (condition.operator === "greater_than") return size > limit;
		if (condition.operator === "less_than") return size < limit;
		return false;
	}

	if (field === "header") {
		const value = headerValue(prepared, condition.name);
		if (condition.operator === "exists") return value !== null;
		if (value === null) return condition.operator === "not_contains" && needle !== "";
		return textMatches(value, condition.operator, needle, field, message);
	}

	// `is_true` on a text field: anything non-empty counts as set.
	if (condition.operator === "is_true") return (prepared.lower[field] ?? "").length > 0;
	return textMatches(prepared.lower[field] ?? "", condition.operator, needle, field, message);
}

export function matchesRule(input: RuleMessage | PreparedRuleMessage, rule: Rule): boolean {
	if (!rule.enabled) return false;
	// A rule with no conditions would match everything, which is never what
	// someone meant to build. Matching everything is the `always` field.
	if (rule.conditions.length === 0) return false;
	const message = prepareRuleMessage(input);
	const trigger = rule.trigger ?? "received";
	const event = message.message.event ?? "received";
	if (isEventTrigger(trigger) || isEventTrigger(event)) {
		if (trigger !== event) return false;
	} else if (trigger === "reply_received" && !message.message.replyToSent) return false;

	const matched =
		rule.match_type === "any"
			? rule.conditions.some((condition) => matchesCondition(message, condition))
			: rule.conditions.every((condition) => matchesCondition(message, condition));
	if (!matched) return false;
	return !(rule.unless ?? []).some((condition) => matchesCondition(message, condition));
}

function emptyOutcome(): RuleOutcome {
	return {
		labelIds: [],
		markRead: false,
		star: false,
		skipAutoDraft: false,
		muteThread: false,
		matchedRuleIds: [],
		jobs: [],
	};
}

/**
 * Fold every matching rule into a single outcome.
 *
 * Rules run in `sort_order`. Later rules override earlier ones for
 * single-valued effects (folder, priority) and accumulate for set-valued ones
 * (labels, flags, jobs), which is the behaviour people expect from a rule list
 * read top to bottom. `stop_processing` ends the pass.
 */
export function evaluateRules(rules: Rule[], input: RuleMessage | PreparedRuleMessage): RuleOutcome {
	const message = prepareRuleMessage(input);
	const ordered = [...rules].sort(
		(a, b) => a.sort_order - b.sort_order || a.id.localeCompare(b.id),
	);

	const outcome = emptyOutcome();
	const forwardTargets = new Set<string>();

	for (const rule of ordered) {
		if (!matchesRule(message, rule)) continue;
		outcome.matchedRuleIds.push(rule.id);

		for (const action of rule.actions) {
			switch (action.type) {
				case "move_to_folder":
					if (action.value) outcome.folder = action.value;
					break;
				case "archive":
					outcome.folder = "archive";
					break;
				case "trash":
					// Trash is a folder move with a fixed target, expressed as its own
					// action so the UI does not have to teach folder ids.
					outcome.folder = "trash";
					break;
				case "mark_spam":
					outcome.folder = "spam";
					break;
				case "apply_label":
					if (action.value && !outcome.labelIds.includes(action.value)) {
						outcome.labelIds.push(action.value);
					}
					break;
				case "mark_read":
					outcome.markRead = true;
					break;
				case "star":
					outcome.star = true;
					break;
				case "mute_thread":
					outcome.muteThread = true;
					break;
				case "set_priority":
					if (action.value === "high" || action.value === "low") {
						outcome.priority = action.value;
					}
					break;
				case "skip_auto_draft":
					outcome.skipAutoDraft = true;
					break;
				case "reply_with_template":
					if (!outcome.reply && action.value) outcome.reply = { ruleId: rule.id, template: action.value.trim().toLowerCase() };
					break;
				case "forward":
				case "copy_to_mailbox":
				case "notify":
				case "create_ticket": {
					const target = (action.value ?? "").trim().toLowerCase();
					if (!target) break;
					// Never a ticket for automated mail, lists or ticket systems' own mail.
					if (action.type === "create_ticket" && ticketLoopGuarded(message)) break;
					if (outcome.jobs.some((job) => job.type === action.type && job.target === target)) break;
					if (outcome.jobs.length >= MAX_RULE_JOBS) break;
					if (action.type === "forward") {
						if (!forwardTargets.has(target) && forwardTargets.size >= MAX_RULE_FORWARD_TARGETS) break;
						forwardTargets.add(target);
					}
					outcome.jobs.push({ type: action.type, target, ruleId: rule.id });
					break;
				}
			}
		}

		if (rule.stop_processing) break;
	}

	return outcome;
}

/** Header values by lowercased name, repeats joined with ", ": the shape rules read. */
export function ruleHeaderMap(headers: readonly { key?: string | null; value?: string | null }[] | undefined): Record<string, string> {
	const out: Record<string, string> = {};
	for (const h of headers ?? []) {
		const key = (h.key ?? "").toLowerCase();
		if (!key) continue;
		const value = h.value ?? "";
		out[key] = key in out ? `${out[key]}, ${value}` : value;
	}
	return out;
}

/** Fields the enabled rules read, so the caller can skip lookups no rule needs. */
export function fieldsUsed(rules: readonly Rule[]): Set<RuleField> {
	const out = new Set<RuleField>();
	for (const rule of rules) {
		if (!rule.enabled) continue;
		for (const condition of [...rule.conditions, ...(rule.unless ?? [])]) out.add(condition.field);
		if ((rule.trigger ?? "received") === "reply_received") out.add("reply_to_sent");
	}
	return out;
}

/** Why a condition is malformed, or null when it is fine. */
export function validateCondition(condition: RuleCondition): string | null {
	const { field, operator } = condition;
	if (!RULE_FIELDS.includes(field)) return `Unknown field "${field}"`;
	if (!RULE_OPERATORS.includes(operator)) return `Unknown operator "${operator}"`;
	if ((condition.value ?? "").length > MAX_RULE_VALUE_LENGTH) {
		return `Condition values are limited to ${MAX_RULE_VALUE_LENGTH} characters`;
	}
	const hasValue = (condition.value ?? "").trim() !== "";
	if (BOOLEAN_RULE_FIELDS.includes(field)) {
		if (operator !== "is_true" && operator !== "is_false") return `${field} takes is_true or is_false`;
		return hasValue ? `${field} ${operator} takes no value` : null;
	}
	if (field === "size") {
		if (operator !== "greater_than" && operator !== "less_than") return "size takes greater_than or less_than";
		return parseRuleSize(condition.value) === null ? "size needs a number of bytes, such as 500k or 10mb" : null;
	}
	if (operator === "is_true" || operator === "is_false" || operator === "greater_than" || operator === "less_than") {
		// `is_true` on a text field ("is present") was accepted before; keep it.
		return operator === "is_true" ? null : `${field} does not take ${operator}`;
	}
	if (field === "header") {
		const name = (condition.name ?? "").trim();
		if (!/^[!-9;-~]{1,100}$/.test(name)) return "A header condition needs the header's name, such as X-Priority";
		if (operator === "exists") return hasValue ? "exists takes no value" : null;
	} else if (operator === "exists") {
		return "exists is only for header conditions";
	}
	if (operator === "domain_is" && !ADDRESS_FIELDS.includes(field)) return `domain_is is only for address fields`;
	if (operator === "matches" && field === "body") return "body does not take matches; use contains";
	if (field === "auth" && operator !== "equals" && operator !== "not_equals") return "auth takes equals or not_equals";
	if (field === "auth" && !["pass", "fail", "none"].includes((condition.value ?? "").trim().toLowerCase())) {
		return "auth compares with pass, fail or none";
	}
	if (!TEXT_OPERATORS.includes(operator) && operator !== "domain_is") return `${field} does not take ${operator}`;
	return null;
}

/** Why an action is malformed, or null when it is fine. */
export function validateAction(action: RuleAction): string | null {
	if (!RULE_ACTION_TYPES.includes(action.type)) return `Unknown action "${action.type}"`;
	if (VALUE_ACTIONS.includes(action.type) && !(action.value ?? "").trim()) return `${action.type} needs a value`;
	if ((action.type === "forward" || action.type === "copy_to_mailbox") && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test((action.value ?? "").trim())) {
		return `${action.type} needs an email address`;
	}
	if (action.type === "set_priority" && action.value !== "high" && action.value !== "low") return "set_priority takes high or low";
	if (CONNECTION_ACTION_TYPES.includes(action.type) && !/^con_[0-9a-f]{24}$/.test((action.value ?? "").trim())) {
		return `${action.type} needs a connection id (con_…); see the connections list`;
	}
	if (action.type === "reply_with_template" && !/^[a-z0-9][a-z0-9-]{0,99}$/.test((action.value ?? "").trim().toLowerCase())) {
		return "reply_with_template needs a template slug";
	}
	return null;
}

/** Body and header conditions in these rules: the ones {@link MAX_RULE_HEAVY_CONDITIONS} counts. */
export function heavyConditionCount(rules: readonly Pick<Rule, "conditions" | "unless">[]): number {
	let n = 0;
	for (const rule of rules) {
		for (const condition of [...rule.conditions, ...(rule.unless ?? [])]) {
			if (condition.field === "body" || condition.field === "header") n++;
		}
	}
	return n;
}

const FIELD_LABELS: Record<RuleField, string> = {
	from: "From",
	from_domain: "Sender domain",
	from_name: "Sender name",
	to: "To",
	cc: "Cc",
	recipient: "Any recipient",
	delivered_to: "Delivered to",
	subject: "Subject",
	body: "Body",
	header: "Header",
	list_id: "List-Id",
	is_list: "Mailing list",
	automated: "Automated mail",
	is_reply: "A reply",
	reply_to_sent: "A reply to mail you sent",
	has_attachment: "Attachment",
	attachment_name: "Attachment name",
	attachment_type: "Attachment type",
	size: "Size",
	auth: "Sender check",
	spam: "Spam",
	sender_known: "Known sender",
	always: "Every message",
};

const OPERATOR_LABELS: Record<RuleOperator, string> = {
	contains: "contains",
	not_contains: "does not contain",
	equals: "is",
	not_equals: "is not",
	starts_with: "starts with",
	ends_with: "ends with",
	matches: "matches",
	domain_is: "domain is",
	exists: "exists",
	is_true: "is present",
	is_false: "is absent",
	greater_than: "is larger than",
	less_than: "is smaller than",
};

export function ruleFieldLabel(field: RuleField): string {
	return FIELD_LABELS[field] ?? field;
}

export function ruleOperatorLabel(operator: RuleOperator): string {
	return OPERATOR_LABELS[operator] ?? operator;
}

/** Human summary for the rule list, e.g. "Subject contains invoice → Archive". */
export function describeCondition(condition: RuleCondition): string {
	if (condition.field === "always") return "Every message";
	if (BOOLEAN_RULE_FIELDS.includes(condition.field)) {
		const label = FIELD_LABELS[condition.field] ?? condition.field;
		return condition.operator === "is_false" ? `Not: ${label.toLowerCase()}` : label;
	}
	const field = condition.field === "header" ? `Header ${condition.name ?? ""}`.trim() : (FIELD_LABELS[condition.field] ?? condition.field);
	const head = `${field} ${OPERATOR_LABELS[condition.operator] ?? condition.operator}`;
	return condition.operator === "is_true" || condition.operator === "exists"
		? head
		: `${head} “${condition.value ?? ""}”`;
}

export function describeAction(action: RuleAction): string {
	switch (action.type) {
		case "move_to_folder":
			return `Move to ${action.value ?? "folder"}`;
		case "archive":
			return "Archive";
		case "apply_label":
			return "Apply label";
		case "mark_read":
			return "Mark as read";
		case "star":
			return "Star";
		case "trash":
			return "Move to Trash";
		case "mark_spam":
			return "Mark as spam";
		case "mute_thread":
			return "Mute the conversation";
		case "set_priority":
			return `Set priority ${action.value ?? ""}`.trim();
		case "skip_auto_draft":
			return "Skip auto-draft";
		case "forward":
			return `Forward to ${action.value ?? ""}`.trim();
		case "copy_to_mailbox":
			return `Copy to ${action.value ?? ""}`.trim();
		case "reply_with_template":
			return `Reply with template ${action.value ?? ""}`.trim();
		case "notify":
			return `Notify through ${action.value ?? "a connection"}`;
		case "create_ticket":
			return `Create a ticket in ${action.value ?? "a connection"}`;
		default:
			return String((action as RuleAction).type);
	}
}

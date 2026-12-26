/**
 * Per-mailbox settings, one tab per URL (`settings/:tab`).
 *
 * Signatures and block rules live in the mailbox Durable Object and save
 * themselves; the rest is one settings blob behind a single Save. That state
 * lives here, in the route, so it survives switching tabs and the sticky Save
 * covers fields on every tab.
 */

import { useEffect, useRef, useState } from "react";
import { Link, Navigate, useLocation, useNavigate, useParams } from "react-router";
import { ArrowLeft, ChevronRight, Download, Plus, Save, Trash2 } from "lucide-react";
import { Switch } from "~/components/ui/switch";
import {
	PRIMARY_BUTTON_CLASS,
	ROW_ICON_ACTION_CLASS,
	SECONDARY_BUTTON_CLASS,
	SETTINGS_INPUT_CLASS,
	Pill,
	SettingRow,
	SettingRows,
	SettingsCard,
	SettingsField,
} from "~/components/settings/settings-ui";
import { cn } from "~/lib/utils";
import { LazyEditor } from "~/components/lazy";
import AutoReplySettingsSection, { normalizeAutoReply } from "~/components/settings/AutoReplySettings";
import RemoteImageSettings from "~/components/settings/RemoteImageSettings";
import RulesSettings from "~/components/settings/RulesSettings";
import TriageSettings from "~/components/settings/TriageSettings";
import MailboxDelegates from "~/components/settings/MailboxDelegates";
import MailboxAccessLog from "~/components/settings/MailboxAccessLog";
import MailboxLookRow from "~/components/settings/MailboxLookRow";
import MailboxAliases from "~/components/settings/MailboxAliases";
import ForwardAddresses, { forwardRequestNotice } from "~/components/settings/ForwardAddresses";
import TrackingSettingsSection from "~/components/settings/TrackingSettings";
import SendLimitsSettings from "~/components/settings/SendLimitsSettings";
import StorageSettings from "~/components/settings/StorageSettings";
import ImportSettingsSection from "~/components/settings/ImportSettings";
import AgentSendSettings, { type AgentSendValue } from "~/components/settings/AgentSendSettings";
import type { AutoReplySettings } from "shared/auto-reply";
import type { FollowupDefault } from "shared/followups";
import { sanitizeInlineHtml } from "~/lib/email-html";
import { errorMessage, showToast } from "~/lib/toast";
import { confirmAction } from "~/lib/confirm";
import {
	useAllowedSenders,
	useAllowSender,
	useBlockedSenders,
	useBlockSender,
	useDisallowSender,
	useUnblockSender,
} from "~/queries/blocked-senders";
import { useMailbox, useUpdateMailbox } from "~/queries/mailboxes";
import {
	useCreateSignature,
	useDeleteSignature,
	useSignatures,
	useUpdateSignature,
} from "~/queries/signatures";

const TABS = [
	{ id: "general", label: "General" },
	{ id: "filtering", label: "Filtering" },
	{ id: "ai", label: "AI & automation" },
	{ id: "privacy", label: "Privacy" },
	{ id: "sharing", label: "Sharing" },
	{ id: "limits", label: "Limits & storage" },
] as const;
type TabId = (typeof TABS)[number]["id"];

/**
 * Which tab each section anchor lives on, so `settings#triage` (the command
 * palette, the Screener, Approvals, Usage) still lands on the right section.
 */
const SECTION_TAB: Record<string, TabId> = {
	identity: "general",
	addresses: "general",
	signatures: "general",
	"auto-reply": "general",
	forwarding: "general",
	export: "general",
	import: "general",
	blocked: "filtering",
	allowed: "filtering",
	rules: "filtering",
	triage: "filtering",
	screener: "filtering",
	"remote-images": "filtering",
	"auto-draft": "ai",
	followups: "ai",
	"agent-prompt": "ai",
	"agent-sends": "ai",
	tracking: "privacy",
	delegates: "sharing",
	"send-limits": "limits",
	storage: "limits",
};

const FOLLOWUP_OPTIONS: { value: FollowupDefault; label: string; hint: string }[] = [
	{ value: "off", label: "Off", hint: "Only when you pick a time in the composer." },
	{ value: "3d", label: "3 days", hint: "Every message gets a 3-day reminder." },
	{ value: "auto", label: "Auto", hint: "After 3 days, only if the message asks for something." },
];

const LIST_ROW = "flex min-h-10 items-center gap-2 py-1.5";

/** `settings/access-log`: the mailbox's own activity, on a page of its own. */
function AccessLogPage({ mailboxId }: { mailboxId: string }) {
	return (
		<div className="h-full overflow-y-auto bg-bg-subtle">
			<div className="sticky top-0 z-10 border-b border-border bg-card/95 backdrop-blur">
				<div className="mx-auto max-w-[880px] px-4 py-3 sm:px-6">
					<Link
						to={`/mail/${encodeURIComponent(mailboxId)}/settings/sharing`}
						className="inline-flex items-center gap-1 text-xs font-medium text-text-secondary hover:text-text-primary"
					>
						<ArrowLeft size={13} aria-hidden />
						Mailbox settings
					</Link>
					<h1 className="mt-0.5 text-lg font-semibold tracking-tight text-text-primary">Access log</h1>
				</div>
			</div>
			<div className="mx-auto max-w-[880px] px-4 py-6 sm:px-6">
				<MailboxAccessLog mailboxId={mailboxId} />
			</div>
		</div>
	);
}

export default function MailSettingsRoute() {
	const { mailboxId, tab: tabParam } = useParams<{ mailboxId: string; tab?: string }>();
	const location = useLocation();
	const navigate = useNavigate();
	const { data: mailbox } = useMailbox(mailboxId);
	const updateMailbox = useUpdateMailbox();

	const { data: signatures = [], isPending: signaturesPending } =
		useSignatures(mailboxId);
	const createSignature = useCreateSignature();
	const updateSignature = useUpdateSignature();
	const deleteSignature = useDeleteSignature();

	const { data: blocked = [] } = useBlockedSenders(mailboxId);
	const blockSender = useBlockSender();
	const unblockSender = useUnblockSender();

	const { data: allowed = [] } = useAllowedSenders(mailboxId);
	const allowSender = useAllowSender();
	const disallowSender = useDisallowSender();

	const [displayName, setDisplayName] = useState("");
	const [autoDraft, setAutoDraft] = useState(true);
	const [autoReply, setAutoReply] = useState<AutoReplySettings>({
		enabled: false,
		subject: "",
		message: "",
	});
	const [forwardingEnabled, setForwardingEnabled] = useState(false);
	const [forwardingEmail, setForwardingEmail] = useState("");
	/** Set when a forward address was just asked to confirm. */
	const [forwardNotice, setForwardNotice] = useState<string | null>(null);
	const [agentPrompt, setAgentPrompt] = useState("");
	const [followupDefault, setFollowupDefault] = useState<FollowupDefault>("off");
	const [followupNudge, setFollowupNudge] = useState(false);
	const [agentSend, setAgentSend] = useState<AgentSendValue>({ mode: "approve", allowlist: [] });
	const [saving, setSaving] = useState(false);

	const [newSignatureName, setNewSignatureName] = useState("");
	const [newSignatureHtml, setNewSignatureHtml] = useState("");
	const [addingSignature, setAddingSignature] = useState(false);

	const [blockPattern, setBlockPattern] = useState("");
	const [allowPattern, setAllowPattern] = useState("");

	/**
	 * What the form held when it was loaded or last saved, so "Save changes"
	 * can say whether there is anything to save. It was always enabled, which
	 * on an untouched page read as unsaved work.
	 */
	const [baseline, setBaseline] = useState<string | null>(null);
	const snapshot = JSON.stringify([
		displayName,
		autoDraft,
		autoReply,
		forwardingEnabled,
		forwardingEmail.trim().toLowerCase(),
		agentPrompt.trim(),
		followupDefault,
		followupNudge,
		agentSend,
	]);
	const dirty = baseline !== null && snapshot !== baseline;

	useEffect(() => {
		if (!mailbox) return;
		setDisplayName(mailbox.settings?.fromName || mailbox.name || "");
		setAutoDraft(mailbox.settings?.autoDraft?.enabled ?? true);
		setAutoReply(normalizeAutoReply(mailbox.settings?.autoReply));
		setForwardingEnabled(mailbox.settings?.forwarding?.enabled ?? false);
		setForwardingEmail(mailbox.settings?.forwarding?.email || "");
		setAgentPrompt(mailbox.settings?.agentSystemPrompt || "");
		setFollowupDefault(mailbox.settings?.followups?.default ?? "off");
		setFollowupNudge(mailbox.settings?.followups?.draftNudge ?? false);
		setAgentSend({
			mode: mailbox.settings?.agentSend?.mode ?? "approve",
			allowlist: mailbox.settings?.agentSend?.allowlist ?? [],
		});
		// Same fields, same order as `snapshot`.
		setBaseline(
			JSON.stringify([
				mailbox.settings?.fromName || mailbox.name || "",
				mailbox.settings?.autoDraft?.enabled ?? true,
				normalizeAutoReply(mailbox.settings?.autoReply),
				mailbox.settings?.forwarding?.enabled ?? false,
				(mailbox.settings?.forwarding?.email || "").trim().toLowerCase(),
				(mailbox.settings?.agentSystemPrompt || "").trim(),
				mailbox.settings?.followups?.default ?? "off",
				mailbox.settings?.followups?.draftNudge ?? false,
				{
					mode: mailbox.settings?.agentSend?.mode ?? "approve",
					allowlist: mailbox.settings?.agentSend?.allowlist ?? [],
				},
			]),
		);
	}, [mailbox]);

	const tab: TabId | null = !tabParam
		? "general"
		: (TABS.find((t) => t.id === tabParam)?.id ?? null);
	const hash = location.hash.slice(1);

	// Tabs stay mounted once opened (hidden when not current), so work in
	// progress on one tab, such as a file upload on General, survives a switch.
	const [visited, setVisited] = useState<{ mailboxId?: string; tabs: TabId[] }>({ tabs: [] });

	// On a phone the tab bar scrolls sideways: keep the selected tab in view,
	// so a deep link to a later tab still shows where you are.
	const tabBarRef = useRef<HTMLUListElement>(null);
	useEffect(() => {
		const bar = tabBarRef.current;
		const el = bar?.querySelector<HTMLElement>('[aria-current="page"]');
		if (!bar || !el) return;
		const left = el.offsetLeft - bar.offsetLeft;
		if (left < bar.scrollLeft || left + el.offsetWidth > bar.scrollLeft + bar.clientWidth) {
			bar.scrollTo({ left: Math.max(0, left - 16) });
		}
	}, [tab]);
	if (tab && (visited.mailboxId !== mailboxId || !visited.tabs.includes(tab))) {
		setVisited((v) =>
			v.mailboxId === mailboxId ? { mailboxId, tabs: [...v.tabs, tab] } : { mailboxId, tabs: [tab] },
		);
	}

	// A hash naming a section on another tab: go to that tab, keeping the hash.
	// Then scroll to the section once it has rendered.
	useEffect(() => {
		if (!mailboxId || !tab || !hash) return;
		const home = SECTION_TAB[hash];
		if (home && home !== tab) {
			navigate(
				`/mail/${encodeURIComponent(mailboxId)}/settings/${home}${location.search}#${hash}`,
				{ replace: true },
			);
			return;
		}
		const t = setTimeout(() => document.getElementById(hash)?.scrollIntoView({ block: "start" }), 50);
		return () => clearTimeout(t);
	}, [mailboxId, tab, hash, location.search, navigate]);

	if (!mailboxId) return null;
	if (tabParam === "access-log") return <AccessLogPage mailboxId={mailboxId} />;
	if (!tab) return <Navigate to={`/mail/${encodeURIComponent(mailboxId)}/settings`} replace />;

	const forwardingTarget = forwardingEmail.trim().toLowerCase();
	const forwardsToSelf =
		forwardingTarget.length > 0 &&
		forwardingTarget === mailbox?.email?.toLowerCase();
	const forwardingError = forwardsToSelf
		? "A mailbox can't forward to itself."
		: forwardingEnabled && forwardingTarget.length === 0
			? "Enter an address to forward to, or turn forwarding off."
			: null;

	const save = async () => {
		if (!mailbox) return;
		if (forwardingError) {
			showToast({ kind: "error", message: forwardingError });
			return;
		}
		setSaving(true);
		try {
			const saved = await updateMailbox.mutateAsync({
				mailboxId,
				// Only the fields this screen owns. The route merges the patch into
				// the stored blob, so spreading `mailbox.settings` back in is no
				// longer needed to protect the signature — and would now fail,
				// because the route rejects unknown keys and a blob written before
				// the schema existed may carry some.
				settings: {
					fromName: displayName,
					// Empty string, not `undefined`: clearing the textarea has to clear
					// the stored prompt, and an absent key means "leave it alone".
					agentSystemPrompt: agentPrompt.trim(),
					agentSend,
					autoDraft: { enabled: autoDraft },
					autoReply,
					forwarding: { enabled: forwardingEnabled, email: forwardingTarget },
					followups: { default: followupDefault, draftNudge: followupNudge },
				},
			});
			setBaseline(snapshot);
			// A new forwarding address waits for its own confirmation; say so
			// rather than letting "Settings saved" read as "forwarding works".
			const notice = saved.forwarding_address ? forwardRequestNotice(saved.forwarding_address) : null;
			if (notice) setForwardNotice(notice);
			showToast({ kind: notice ? "info" : "success", message: notice ?? "Settings saved" });
		} catch (err) {
			showToast({
				kind: "error",
				message: errorMessage(err, "Could not save settings."),
			});
		} finally {
			setSaving(false);
		}
	};

	const base = `/mail/${encodeURIComponent(mailboxId)}/settings`;
	const followupHint = FOLLOWUP_OPTIONS.find((o) => o.value === followupDefault)?.hint;

	const removeButton = (label: string, onClick: () => void, text: string) => (
		<button
			type="button"
			onClick={onClick}
			aria-label={label}
			className="shrink-0 rounded-[6px] px-2 py-1 text-[13px] font-medium text-text-secondary hover:bg-bg-muted hover:text-text-primary"
		>
			{text}
		</button>
	);

	const general = (
		<>
			<SettingsCard id="identity" title="Identity">
				<div className="grid gap-3 sm:grid-cols-2">
					<SettingsField
						label="Display name"
						value={displayName}
						onChange={(e) => setDisplayName(e.target.value)}
					/>
					<SettingsField
						label="Address"
						value={mailbox?.email ?? mailboxId}
						readOnly
						// Read-only, not disabled: the address is real data the reader
						// may want to copy, and a disabled field's grey text read as
						// an empty placeholder.
						inputClassName="cursor-default bg-bg-subtle text-text-secondary"
					/>
				</div>
				<MailboxLookRow mailboxId={mailboxId} />
			</SettingsCard>

			{/*
			  Aliases save themselves (one PUT replaces the list), so they sit
			  outside the Save form like signatures and sender rules.
			*/}
			<MailboxAliases mailboxId={mailboxId} mailboxEmail={mailbox?.email ?? mailboxId} />

			<SettingsCard
				id="signatures"
				title="Signatures"
				description="The default is added to new messages."
				action={
					<button
						type="button"
						onClick={() => setAddingSignature((v) => !v)}
						className={SECONDARY_BUTTON_CLASS}
					>
						<Plus size={13} aria-hidden />
						New
					</button>
				}
			>
				<ul className="divide-y divide-border">
					{signatures.map((sig) => (
						<li key={sig.id} className={cn(LIST_ROW, "first:pt-0")}>
							<span className="min-w-0 flex-1">
								<span className="block truncate text-sm font-medium text-text-primary">{sig.name}</span>
								<span
									className="block max-h-5 overflow-hidden text-xs text-text-tertiary"
									// Signature previews are authored by the mailbox owner and
									// stored as HTML; rendering the markup is the point.
									//
									// Sanitised anyway: this renders inline rather than in the
									// sandboxed message iframe, and `PUT /signatures/:id` is
									// reachable by anything holding a session, so "the owner
									// wrote it" is an assumption rather than a guarantee.
									dangerouslySetInnerHTML={{
										__html: sanitizeInlineHtml(sig.body_html),
									}}
								/>
							</span>
							{sig.is_default ? (
								<Pill tone="violet">Default</Pill>
							) : (
								<button
									type="button"
									onClick={() =>
										updateSignature.mutate({
											mailboxId,
											signatureId: sig.id,
											patch: { is_default: true },
										})
									}
									className="shrink-0 rounded-[6px] px-2 py-1 text-[13px] font-medium text-text-secondary hover:bg-bg-muted hover:text-text-primary"
								>
									Make default
								</button>
							)}
							<button
								type="button"
								onClick={async () => {
									const ok = await confirmAction({
										title: `Delete the signature "${sig.name}"?`,
										description: "Messages and drafts that already contain it are not changed.",
										confirmLabel: "Delete signature",
									});
									if (ok) deleteSignature.mutate({ mailboxId, signatureId: sig.id });
								}}
								aria-label={`Delete ${sig.name}`}
								className={cn(ROW_ICON_ACTION_CLASS, "hover:text-destructive")}
							>
								<Trash2 size={13} />
							</button>
						</li>
					))}
					{signatures.length === 0 && !addingSignature && signaturesPending && (
						<li aria-busy="true" className="h-9 animate-pulse rounded-[6px] bg-bg-muted" />
					)}
					{signatures.length === 0 && !addingSignature && !signaturesPending && (
						<li className="text-sm text-text-tertiary">No signatures yet.</li>
					)}
				</ul>

				{addingSignature && (
					<form
						className="mt-3 space-y-2"
						onSubmit={(e) => {
							e.preventDefault();
							if (!newSignatureName.trim()) return;
							createSignature.mutate(
								{
									mailboxId,
									name: newSignatureName.trim(),
									body_html: newSignatureHtml,
									is_default: signatures.length === 0,
								},
								{
									onSuccess: () => {
										setNewSignatureName("");
										setNewSignatureHtml("");
										setAddingSignature(false);
									},
									onError: (err) =>
										showToast({
											kind: "error",
											message: errorMessage(err, "Could not save that signature."),
										}),
								},
							);
						}}
					>
						<input
							value={newSignatureName}
							onChange={(e) => setNewSignatureName(e.target.value)}
							placeholder="Signature name"
							aria-label="Signature name"
							className={SETTINGS_INPUT_CLASS}
						/>
						<LazyEditor value={newSignatureHtml} onChange={setNewSignatureHtml} ariaLabel="Signature" />
						<div className="flex justify-end gap-2">
							<button
								type="button"
								onClick={() => setAddingSignature(false)}
								className={SECONDARY_BUTTON_CLASS}
							>
								Cancel
							</button>
							<button type="submit" disabled={!newSignatureName.trim()} className={PRIMARY_BUTTON_CLASS}>
								Save signature
							</button>
						</div>
					</form>
				)}
			</SettingsCard>

			<AutoReplySettingsSection value={autoReply} onChange={setAutoReply} />

			<SettingsCard
				id="forwarding"
				title="Forward incoming mail"
				description="Send a copy of every new message to another address."
				action={
					<Switch
						checked={forwardingEnabled}
						onCheckedChange={setForwardingEnabled}
						aria-label="Forward incoming mail"
					/>
				}
			>
				{forwardingEnabled && (
					<div>
						<input
							type="email"
							value={forwardingEmail}
							onChange={(e) => setForwardingEmail(e.target.value)}
							placeholder="ops@example.com"
							aria-label="Forward to"
							aria-invalid={forwardingError ? true : undefined}
							className={SETTINGS_INPUT_CLASS}
						/>
						{forwardingError ? (
							<p className="mt-1.5 text-[11px] text-destructive">{forwardingError}</p>
						) : null}
					</div>
				)}
				<ForwardAddresses mailboxId={mailboxId} notice={forwardNotice} onNotice={setForwardNotice} />
			</SettingsCard>

			<SettingsCard
				id="export"
				title="Export"
				description="Download every message as an mbox file, without attachments."
				action={
					/*
					  A plain link, not a fetch.

					  The response is a stream that can run to hundreds of megabytes, so
					  the browser has to own it: `fetch` would buffer the whole archive
					  into a Blob in the tab before the reader saw a file, which is the
					  one thing the streaming endpoint exists to avoid. A download the
					  browser manages also gets a progress indicator and resumability for
					  free, and cannot be lost by navigating away.
					*/
					<a
						href={`/api/v1/mailboxes/${encodeURIComponent(mailboxId)}/export`}
						download
						className={SECONDARY_BUTTON_CLASS}
					>
						<Download size={13} aria-hidden />
						Download
					</a>
				}
			/>

			<ImportSettingsSection mailboxId={mailboxId} />
		</>
	);

	const filtering = (
		<>
			<SettingsCard
				id="blocked"
				title="Blocked senders"
				description="Mail from these goes to Spam and is never forwarded."
			>
				<form
					className="mb-3 flex items-center gap-2"
					onSubmit={(e) => {
						e.preventDefault();
						const pattern = blockPattern.trim();
						if (!pattern) return;
						blockSender.mutate(
							{ mailboxId, pattern },
							{
								onSuccess: () => setBlockPattern(""),
								onError: (err) =>
									showToast({
										kind: "error",
										message: errorMessage(err, "Could not block that sender."),
									}),
							},
						);
					}}
				>
					<input
						value={blockPattern}
						onChange={(e) => setBlockPattern(e.target.value)}
						placeholder="spam@example.com or @example.com"
						aria-label="Address or domain to block"
						className={cn(SETTINGS_INPUT_CLASS, "min-w-0 flex-1")}
					/>
					<button type="submit" disabled={!blockPattern.trim()} className={cn(PRIMARY_BUTTON_CLASS, "shrink-0")}>
						Block
					</button>
				</form>
				<ul className="divide-y divide-border">
					{blocked.map((rule) => (
						<li key={rule.id} className={LIST_ROW}>
							<span className="min-w-0 flex-1 truncate text-sm text-text-primary" title={rule.pattern}>
								{rule.pattern}
							</span>
							{removeButton(
								`Unblock ${rule.pattern}`,
								() => unblockSender.mutate({ mailboxId, blockId: rule.id }),
								"Unblock",
							)}
						</li>
					))}
					{blocked.length === 0 && <li className="py-1.5 text-sm text-text-tertiary">No blocked senders.</li>}
				</ul>
			</SettingsCard>

			{/*
			  Allowed senders. Mostly populated by "Not spam" rather than typed in
			  here, but it needs to be visible and editable: an accidental "Not
			  spam" would otherwise permanently exempt a sender from filtering with
			  nothing in the UI to show it or undo it.
			*/}
			<SettingsCard
				id="allowed"
				title="Allowed senders"
				description="Never marked as spam. “Not spam” adds senders here."
			>
				<form
					className="mb-3 flex items-center gap-2"
					onSubmit={(e) => {
						e.preventDefault();
						const pattern = allowPattern.trim();
						if (!pattern) return;
						allowSender.mutate(
							{ mailboxId, pattern },
							{
								onSuccess: () => setAllowPattern(""),
								onError: (err) =>
									showToast({
										kind: "error",
										message: errorMessage(err, "Could not allow that sender."),
									}),
							},
						);
					}}
				>
					<input
						value={allowPattern}
						onChange={(e) => setAllowPattern(e.target.value)}
						placeholder="sam@example.com or @example.com"
						aria-label="Address or domain to allow"
						className={cn(SETTINGS_INPUT_CLASS, "min-w-0 flex-1")}
					/>
					<button type="submit" disabled={!allowPattern.trim()} className={cn(PRIMARY_BUTTON_CLASS, "shrink-0")}>
						Allow
					</button>
				</form>
				<ul className="divide-y divide-border">
					{allowed.map((rule) => (
						<li key={rule.id} className={LIST_ROW}>
							<span className="min-w-0 flex-1 truncate text-sm text-text-primary" title={rule.pattern}>
								{rule.pattern}
							</span>
							{removeButton(
								`Remove ${rule.pattern}`,
								() => disallowSender.mutate({ mailboxId, allowId: rule.id }),
								"Remove",
							)}
						</li>
					))}
					{allowed.length === 0 && <li className="py-1.5 text-sm text-text-tertiary">No allowed senders.</li>}
				</ul>
			</SettingsCard>

			{/*
			  Rules sit next to the block list because they are the same kind of
			  thing — decisions made about mail before the user sees it — and
			  because a block rule is the degenerate case of a filter rule.
			  They save themselves, so they live outside the Save form.
			*/}
			<RulesSettings mailboxId={mailboxId} />

			{/* AI labels, inbox tabs and the Screener. Saves itself, after rules because rules win. */}
			<TriageSettings mailboxId={mailboxId} />

			{/*
			  Grouped with the sender lists above because it is the same shape of
			  decision — a per-sender exception to a default — and uses the same
			  address/@domain grammar. It saves itself: unlike the rest of this
			  page it lives in the browser, not the mailbox.
			*/}
			<RemoteImageSettings />
		</>
	);

	const ai = (
		<>
			<SettingsCard id="auto-draft" title="Drafts and follow-ups">
				<SettingRows>
					<SettingRow
						id="auto-draft-label"
						title="Automatic draft replies"
						description="The agent drafts replies to new mail. Never sent automatically."
						control={
							<Switch
								checked={autoDraft}
								onCheckedChange={setAutoDraft}
								aria-labelledby="auto-draft-label"
							/>
						}
					/>
					<div id="followups">
						<SettingRow
							id="followup-default-label"
							title="Follow-up reminders"
							description={followupHint}
							control={
								<select
									value={followupDefault}
									onChange={(e) => setFollowupDefault(e.target.value as FollowupDefault)}
									aria-labelledby="followup-default-label"
									className="h-9 rounded-[6px] border border-border bg-card px-2 text-sm text-text-primary outline-none focus:ring-2 focus:ring-ring/30 touch:h-11"
								>
									{FOLLOWUP_OPTIONS.map((o) => (
										<option key={o.value} value={o.value}>
											{o.label}
										</option>
									))}
								</select>
							}
						/>
					</div>
					<SettingRow
						id="followup-nudge-label"
						title="Draft a nudge"
						description="Drafts a follow-up when a reminder fires. Needs automatic drafts."
						control={
							<Switch
								checked={followupNudge}
								onCheckedChange={setFollowupNudge}
								aria-labelledby="followup-nudge-label"
							/>
						}
					/>
				</SettingRows>
			</SettingsCard>

			<SettingsCard
				id="agent-prompt"
				title="Agent prompt"
				description="Extra instructions for the agent here. Empty uses the default."
			>
				<textarea
					value={agentPrompt}
					onChange={(e) => setAgentPrompt(e.target.value)}
					rows={6}
					aria-label="Agent prompt"
					placeholder="You are an email assistant that helps manage this inbox…"
					className="w-full resize-y rounded-[6px] border border-border bg-card px-3 py-2 font-mono text-xs leading-relaxed text-text-primary outline-none focus:ring-2 focus:ring-ring/30"
				/>
			</SettingsCard>

			<AgentSendSettings value={agentSend} onChange={setAgentSend} />
		</>
	);

	const sharing = (
		<>
			<MailboxDelegates mailboxId={mailboxId} />
			<SettingsCard>
				<SettingRow
					title="Access log"
					description="Sends, deletions and setting changes in this mailbox."
					control={
						<Link
							to={`${base}/access-log`}
							className="inline-flex items-center gap-0.5 rounded-[6px] px-2 py-1 text-[13px] font-medium text-accent hover:bg-bg-muted"
						>
							View
							<ChevronRight size={14} aria-hidden />
						</Link>
					}
				/>
			</SettingsCard>
		</>
	);

	const content: Record<TabId, React.ReactNode> = {
		general,
		filtering,
		ai,
		privacy: <TrackingSettingsSection mailboxId={mailboxId} />,
		sharing,
		limits: (
			<>
				<SendLimitsSettings mailboxId={mailboxId} />
				<StorageSettings mailboxId={mailboxId} />
			</>
		),
	};

	return (
		<div className="h-full overflow-y-auto bg-bg-subtle">
			{/*
			  Sticky, so Save is reachable from the bottom of a long tab, and from
			  every tab: the blob fields are spread over several of them.
			*/}
			<div className="sticky top-0 z-10 border-b border-border bg-card/95 backdrop-blur">
				<div className="mx-auto flex max-w-[880px] items-center justify-between gap-3 px-4 pt-3 sm:px-6">
					<div className="min-w-0">
						<h1 className="truncate text-lg font-semibold tracking-tight text-text-primary">
							Mailbox settings
						</h1>
						<p className="truncate text-xs text-text-secondary">{mailboxId}</p>
					</div>
					<button
						type="button"
						onClick={save}
						disabled={saving || !dirty}
						title={dirty ? undefined : "No changes to save"}
						className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-[6px] bg-accent px-4 text-sm font-semibold text-accent-foreground hover:bg-accent-hover disabled:opacity-50"
					>
						<Save size={14} aria-hidden />
						{saving ? "Saving…" : (
							<>
								Save<span className="max-sm:hidden"> changes</span>
							</>
						)}
					</button>
				</div>
				<nav aria-label="Mailbox settings sections" className="mx-auto max-w-[880px]">
					<ul ref={tabBarRef} className="flex gap-1 overflow-x-auto px-2 [scrollbar-width:none] sm:px-4">
						{TABS.map((t) => {
							const current = t.id === tab;
							return (
								<li key={t.id} className="shrink-0">
									<Link
										to={`${base}/${t.id}`}
										aria-current={current ? "page" : undefined}
										className={cn(
											"inline-flex h-10 items-center whitespace-nowrap border-b-2 px-2.5 text-[13px] font-medium",
											current
												? "border-accent text-text-primary"
												: "border-transparent text-text-secondary hover:text-text-primary",
										)}
									>
										{t.label}
									</Link>
								</li>
							);
						})}
					</ul>
				</nav>
			</div>
			<div className="mx-auto max-w-[880px] px-4 py-6 sm:px-6 [&_section]:scroll-mt-32">
				{TABS.filter((t) => t.id === tab || (visited.mailboxId === mailboxId && visited.tabs.includes(t.id))).map((t) => (
					<div key={t.id} hidden={t.id !== tab} className="space-y-5">
						{content[t.id]}
					</div>
				))}
			</div>
		</div>
	);
}

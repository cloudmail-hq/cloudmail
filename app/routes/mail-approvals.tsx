/**
 * Pending approval: sends by API tokens, connected (OAuth/MCP) apps and the
 * in-app agent that wait for the user before anything leaves.
 *
 * Laid out like the mailbox: a list column, and a reading pane that shows the
 * held message inside the conversation it joins, as the next message. Each
 * item says who asked (the user, plus which API token or connected app) and
 * shows the message exactly as stored at hold time: templates rendered, the
 * agent draft already verified. Approving sends those bytes, once; only
 * tracking is added at send, and the pane says so. Editing saves first
 * (PATCH, re-verified) and the pane then shows the new stored message.
 *
 * The held message renders through `MessageCard` with `blockRemoteImages`, so
 * a held message cannot phone home just by being looked at, whatever the
 * saved image rules say.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router";
import { AlertTriangle, Bot, Check, ChevronLeft, Code, Flag, KeyRound, Paperclip, Pencil, Plug, RotateCcw, Send, ShieldCheck, X } from "lucide-react";
import type { Editor as TiptapEditor } from "@tiptap/core";
import EmailIframe from "~/components/EmailIframe";
import ApprovalConversation from "~/components/mail/ApprovalConversation";
import LazyEditor from "~/components/mail/LazyEditor";
import MessageCard from "~/components/mail/MessageCard";
import { Button } from "~/components/ui/button";
import { EmptyState } from "~/components/ui/page";
import { draftFromMessage, draftProblem, editsFromDraft, needsHtmlMode, tabForStatus, type ApprovalDraft } from "~/lib/approval-edit";
import { conversationLayout, heldAsEmail, listedHeldFiles, searchWithoutApproval } from "~/lib/approval-thread";
import { cn } from "~/lib/utils";
import { errorMessage, showToast } from "~/lib/toast";
import { confirmAction } from "~/lib/confirm";
import { approveNotice } from "~/lib/send-now-outcome";
import { editorBodyHtml } from "~/lib/editor-html";
import { useApproval, useApprovals, useApproveSend, useEditSend, useRejectSend, useRetrySend } from "~/queries/approvals";
import { useThreadReplies } from "~/queries/emails";
import { formatListDate } from "shared/dates";
import { Folders } from "shared/folders";
import { stoppedByRefusal } from "shared/send-errors";
import type { HeldMessage, SendApproval, SendApprovalStatus } from "~/services/api";

/** One word for the list row and the band: how the held message relates to mail. */
const KIND_LABELS: Record<SendApproval["kind"], string> = {
	send_email: "New email",
	send_reply: "Reply",
	forward_email: "Forward",
	send_template: "Template",
	schedule_send: "Scheduled",
	rest_send: "New email",
	rest_reply: "Reply",
	rest_forward: "Forward",
	rest_schedule: "Scheduled",
	rest_template: "Template",
	sequence_enroll: "Sequence",
};

const STATUS_TABS: { id: SendApprovalStatus | "all"; label: string }[] = [
	{ id: "pending", label: "Waiting" },
	{ id: "sent", label: "Approved" },
	{ id: "sent_unconfirmed", label: "Not confirmed" },
	{ id: "rejected", label: "Rejected" },
	{ id: "failed", label: "Failed" },
	{ id: "all", label: "All" },
];

/** Who asked, in words: "Hermes (connected app)" or "ci-bot (API token)". */
export function requesterLabel(a: SendApproval["requested_by"]): { name: string; via: string; Icon: typeof Bot } {
	if (a.via === "agent") return { name: "In-app assistant", via: "agent", Icon: Bot };
	if (a.method === "oauth") return { name: a.oauthClientName || a.oauthClientId || "Connected app", via: "connected app", Icon: Plug };
	if (a.method === "token") return { name: a.tokenName || a.tokenId || "API token", via: a.via === "api" ? "API token, REST" : "API token", Icon: KeyRound };
	return { name: "MCP client", via: a.method ?? "MCP", Icon: Plug };
}

/** The conversation a held message joins, when the mailbox holds one. */
function conversationOf(a: SendApproval): { threadId: string; inReplyTo: string | null } | null {
	if (!a.thread_id || a.enrollment) return null;
	return { threadId: a.thread_id, inReplyTo: a.in_reply_to ?? null };
}

function when(iso: string | null): string {
	return iso ? new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "";
}

const inputClass =
	"h-11 w-full rounded-[6px] bg-card px-3 text-sm ring-1 ring-border focus:outline-none focus:ring-2 focus:ring-accent md:h-9";

function EnrollmentPreview({ enrollment }: { enrollment: NonNullable<SendApproval["enrollment"]> }) {
	return (
		<section aria-label="Sequence" className="space-y-3 px-4 py-3">
			<p className="text-sm text-text-secondary">
				Enrolls <strong className="font-medium text-text-primary">{enrollment.person}</strong> in{" "}
				<strong className="font-medium text-text-primary">{enrollment.sequence_name}</strong>, sent from {enrollment.from}. Each step is
				sent on its own schedule after approval.
			</p>
			<ol className="space-y-3">
				{enrollment.steps.map((step) => (
					<li key={step.order} className="space-y-1">
						<p className="text-xs text-text-tertiary">
							Step {step.order} · {step.delayHours === 0 ? "right away" : `after ${step.delayHours} h`}
						</p>
						<p className="text-sm font-medium text-text-primary">{step.subject || "(no subject)"}</p>
						<div className="h-48 overflow-hidden rounded-[6px] ring-1 ring-border">
							<EmailIframe body={step.bodyHtml || "<p><em>(empty)</em></p>"} allowRemoteImages={false} />
						</div>
					</li>
				))}
			</ol>
		</section>
	);
}

/** Tallest a held message's frame grows before it scrolls inside. */
const HELD_FRAME_MAX = 2000;

/** One held message as the next card in the thread: expanded, marked Draft, images off, no actions. */
function HeldCard({ mailboxId, approval, message, index }: { mailboxId: string; approval: SendApproval; message: HeldMessage; index: number }) {
	const email = useMemo(() => heldAsEmail(approval, message, index, mailboxId), [approval, message, index, mailboxId]);
	const total = approval.messages.length;
	const extras = [
		// Templates render per recipient, so each message in a batch says its own subject.
		total > 1 ? `Subject: ${message.subject || "(no subject)"}` : null,
		message.bcc.length ? `Bcc ${message.bcc.join(", ")}` : null,
		message.send_at ? `Sends ${when(message.send_at)}` : null,
	].filter(Boolean);
	// Images the body draws with `cid:` show in the card; every other part,
	// inline or not, is named here, because the reviewer sees it nowhere else.
	const files = listedHeldFiles(message, email);
	return (
		<div aria-label={total > 1 ? `Message ${index + 1} of ${total}` : "Held message"} className="[&>article]:border-b-0">
			{/* No mailboxEmail: the card names the From the agent chose, not "You". */}
			<MessageCard
				email={email}
				mailboxId={mailboxId}
				expanded
				onToggle={() => {}}
				collapsible={false}
				isDraft
				blockRemoteImages
				wholeBody
				// A held body can't grow the pane without end; past this it scrolls inside.
				frameMaxHeight={HELD_FRAME_MAX}
				actions={null}
			/>
			{extras.length || files.length ? (
				<div className="space-y-1 px-4 pb-3 text-xs text-text-secondary">
					{extras.length ? <p>{extras.join(" · ")}</p> : null}
					{files.length ? (
						<p className="flex min-w-0 items-start gap-1">
							<Paperclip size={12} className="mt-0.5 shrink-0 text-text-tertiary" aria-hidden />
							<span className="min-w-0 break-words">Attached: {files.map((a) => a.filename).join(", ")}</span>
						</p>
					) : null}
				</div>
			) : null}
		</div>
	);
}

/** Asks whether to throw away unsaved edits to a held message. */
function confirmDiscard(): Promise<boolean> {
	return confirmAction({
		title: "Discard your changes?",
		description: "Your edits to this message are lost. The held message stays as it was.",
		confirmLabel: "Discard changes",
		cancelLabel: "Keep editing",
	});
}

function Detail({
	mailboxId,
	approval,
	onDone,
	onBack,
	onUnsavedChange,
}: {
	mailboxId: string;
	approval: SendApproval;
	onDone: () => void;
	onBack: () => void;
	/** Told whether there are unsaved edits, so leaving for another approval can ask first. */
	onUnsavedChange: (unsaved: boolean) => void;
}) {
	const approve = useApproveSend(mailboxId);
	const edit = useEditSend(mailboxId);
	const reject = useRejectSend(mailboxId);
	const retry = useRetrySend(mailboxId);
	const first = approval.messages[0];
	const [draft, setDraft] = useState<ApprovalDraft | null>(null);
	const [htmlMode, setHtmlMode] = useState(false);
	const [problem, setProblem] = useState<string | null>(null);
	// Forms the body had before the user typed: the stored HTML and the editor's
	// own rendering of it. Loading the body is not an edit.
	const baselines = useRef<string[]>([]);
	// Only the first editor of an edit session may add its rendering as a
	// baseline; a later one (after "Edit HTML" and back) renders the user's edit.
	const editorBaselined = useRef(false);
	// The draft body as of the last render, read when an editor mounts.
	const draftHtml = useRef<string | null>(null);
	// The message and revision the edit started from. Diffs and the save are
	// against this, so an agent revision arriving mid-edit is not overwritten.
	const [base, setBase] = useState<{ message: HeldMessage; revision: number } | null>(null);
	const editing = draft !== null;
	draftHtml.current = draft?.html ?? null;

	const close = useCallback(() => {
		setDraft(null);
		setBase(null);
		setProblem(null);
		setHtmlMode(false);
		baselines.current = [];
		editorBaselined.current = false;
	}, []);
	useEffect(close, [approval.id, close]);

	const who = requesterLabel(approval.requested_by);
	const conversation = useMemo(() => conversationOf(approval), [approval]);
	const pending = approval.status === "pending";
	const busy = approve.isPending || reject.isPending || retry.isPending || edit.isPending;
	const unsaved = editing && base && draft ? editsFromDraft(base.message, draft, baselines.current) : null;
	// The agent revised the message after this edit started.
	const revisedUnderneath = editing && base !== null && approval.revision !== base.revision;

	const hasUnsaved = !!unsaved;
	useEffect(() => {
		onUnsavedChange(hasUnsaved);
		return () => onUnsavedChange(false);
	}, [hasUnsaved, onUnsavedChange]);

	// Leaving the page with unsaved edits asks first.
	useEffect(() => {
		if (!unsaved) return;
		const onBeforeUnload = (e: BeforeUnloadEvent) => {
			e.preventDefault();
			e.returnValue = "";
		};
		window.addEventListener("beforeunload", onBeforeUnload);
		return () => window.removeEventListener("beforeunload", onBeforeUnload);
	}, [unsaved]);

	const startEditing = () => {
		if (!first) return;
		const next = draftFromMessage(first);
		baselines.current = [next.html];
		editorBaselined.current = false;
		setBase({ message: first, revision: approval.revision });
		setHtmlMode(needsHtmlMode(next.html));
		setProblem(null);
		setDraft(next);
	};
	// The editor normalises the stored HTML as it loads; record that form too,
	// but only while the body is still the stored one. A body already edited in
	// HTML mode is a change, whatever the editor renders it as.
	const onEditor = useCallback((ed: TiptapEditor | null) => {
		if (!ed || editorBaselined.current) return;
		editorBaselined.current = true;
		if (draftHtml.current !== baselines.current[0]) return;
		// The form the editor reports through onChange, so a load compares equal.
		const rendered = editorBodyHtml(ed);
		if (!baselines.current.includes(rendered)) baselines.current = [...baselines.current, rendered];
	}, []);
	const updateDraft = (patch: Partial<ApprovalDraft>) => {
		setProblem(null);
		setDraft((d) => (d ? { ...d, ...patch } : d));
	};
	/** Runs `go` once unsaved edits, if any, are confirmed lost. */
	const leave = async (go: () => void) => {
		if (unsaved && !(await confirmDiscard())) return;
		go();
	};
	const discard = () => leave(close);

	/** Saves the edit and returns the revision now stored, or null when it failed. */
	const save = async (): Promise<number | null> => {
		if (!draft || !base) return approval.revision;
		if (revisedUnderneath) {
			setProblem("The sender revised this message while you were editing. Discard your changes to see the new version.");
			return null;
		}
		const issue = draftProblem(draft);
		if (issue) {
			setProblem(issue);
			return null;
		}
		if (!unsaved) return base.revision;
		try {
			const { approval: saved } = await edit.mutateAsync({ id: approval.id, edits: { ...unsaved, revision: base.revision } });
			return saved.revision;
		} catch (e) {
			setProblem(errorMessage(e, "Could not save the edit."));
			return null;
		}
	};

	const send = async (revision: number) => {
		try {
			await approve.mutateAsync({ id: approval.id, revision });
			showToast({
				kind: "success",
				message:
					approval.kind === "sequence_enroll"
						? "Approved and enrolled."
						: first?.send_at
							? "Approved and scheduled."
							: "Approved and sent.",
			});
			close();
			onDone();
		} catch (e) {
			showToast(approveNotice(e));
		}
	};

	const onApprove = () => send(approval.revision);
	const onSave = async () => {
		const changed = !!unsaved;
		const revision = await save();
		if (revision === null) return;
		close();
		showToast({ kind: "success", message: changed ? "Saved. Check the preview, then approve." : "No changes to save." });
	};
	const onSaveAndSend = async () => {
		const revision = await save();
		if (revision === null) return;
		await send(revision);
	};
	const onReject = async () => {
		try {
			await reject.mutateAsync({ id: approval.id });
			showToast({ kind: "success", message: "Rejected. Nothing was sent." });
			onDone();
		} catch (e) {
			showToast({ kind: "error", message: errorMessage(e, "Could not reject it.") });
		}
	};


	const thread = useThreadReplies(mailboxId, conversation?.threadId ?? null);
	// Once sent, the reply is in the thread as its own Sent copy; the held card already shows it.
	const sentIds = useMemo(() => new Set((approval.sent_messages ?? []).map((m) => m.email_id).filter(Boolean)), [approval.sent_messages]);
	const layout = useMemo(
		() => conversationLayout(conversation ? (thread.data ?? []).filter((m) => !sentIds.has(m.id)) : [], conversation?.inReplyTo),
		[conversation, thread.data, sentIds],
	);
	const target = layout.messages.find((m) => m.id === layout.targetId) ?? null;
	const openHref = target
		? `/mail/${encodeURIComponent(mailboxId)}/${encodeURIComponent(target.folder_id || Folders.INBOX)}?m=${encodeURIComponent(target.id)}`
		: null;
	const count = layout.messages.length ? layout.messages.length + 1 : 0;
	const viaWord = approval.requested_by.via === "agent" ? "assistant" : who.via.split(",")[0];

	return (
		<article aria-labelledby="approval-subject" className="flex h-full min-h-0 flex-col bg-card">
			<div className="shrink-0 border-b border-border px-2 lg:hidden">
				<button type="button" onClick={() => void leave(onBack)} className="inline-flex h-11 items-center gap-1 px-2 text-sm text-text-secondary hover:text-text-primary">
					<ChevronLeft size={16} aria-hidden />
					All approvals
				</button>
			</div>

			{/* The reading pane's header: subject, the thread size in quiet brackets, and where to read it in mail. */}
			<header className="flex shrink-0 flex-wrap items-baseline gap-x-3 gap-y-1 border-b border-border px-4 py-2.5">
				<h2
					id="approval-subject"
					className="min-w-0 flex-1 break-words text-lg font-medium leading-snug tracking-tight text-text-primary [overflow-wrap:anywhere]"
				>
					{(editing ? draft?.subject : approval.subject) || "(no subject)"}
					{count > 1 ? (
						<span className="ml-1.5 font-normal tabular-nums text-text-tertiary">
							<span aria-hidden>[{count}]</span>
							<span className="sr-only">{` (${count} messages)`}</span>
						</span>
					) : null}
				</h2>
				{openHref ? (
					<Link to={openHref} className="shrink-0 text-xs text-accent hover:underline max-sm:inline-flex max-sm:h-11 max-sm:items-center">
						Open in mail
					</Link>
				) : null}
			</header>

			<div className="min-h-0 flex-1 overflow-y-auto pb-6 smooth-scroll">
				{/* A thread whose only message is the approved copy has nothing to show above the held card. */}
				{conversation && !(thread.data?.length && layout.messages.length === 0) ? (
					<ApprovalConversation
						mailboxId={mailboxId}
						threadId={conversation.threadId}
						layout={layout}
						isLoading={thread.isLoading}
						isError={thread.isError}
						onRetry={() => thread.refetch()}
					/>
				) : null}

				{/* The held message, as the next message in the thread, in a block that says it has not been sent. */}
				<section aria-label="Held message" className="m-3 overflow-clip rounded-[10px] bg-card ring-2 ring-accent max-sm:mx-0 max-sm:rounded-none max-sm:border-y-2 max-sm:border-accent max-sm:ring-0">
					<div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 bg-accent-subtle px-4 py-2 text-[13px] text-accent-subtle-fg">
						<span className="inline-flex items-center gap-1.5">
							<who.Icon size={13} className="shrink-0 self-center" aria-hidden />
							{pending ? (
								<span>
									Not sent yet. Draft by <strong className="font-semibold">{who.name}</strong>
								</span>
							) : approval.status === "sent" ? (
								<span>
									{/* A scheduled send or an enrollment is only queued at approval. */}
									{approval.enrollment ? "Approved and enrolled" : first?.send_at ? "Approved and scheduled" : "Sent. Approved"}
									{approval.decided_by ? ` by ${approval.decided_by}` : ""}
									{approval.decided_at ? `, ${when(approval.decided_at)}` : ""}
								</span>
							) : approval.status === "rejected" ? (
								<span>Rejected. Not sent.</span>
							) : approval.status === "failed" ? (
								<span>Not sent. The provider refused it.</span>
							) : approval.status === "sent_unconfirmed" ? (
								<span>
									Approved{approval.decided_by ? ` by ${approval.decided_by}` : ""}. Delivery not confirmed.
								</span>
							) : (
								<span>Sending.</span>
							)}
						</span>
						<span className="text-xs">
							{KIND_LABELS[approval.kind] ?? approval.kind} · {viaWord}
							{approval.requested_by.user ? ` for ${approval.requested_by.user}` : ""}
							{pending ? ` · Expires ${when(approval.expires_at)}` : ""}
						</span>
					</div>

					{approval.reason === "injection_suspected" ||
					(approval.edit_unchecked && pending) ||
					(approval.revision > 1 && approval.revised_by) ||
					approval.status === "sent_unconfirmed" ||
					(approval.error && approval.status !== "rejected") ? (
						<div className="space-y-2 px-4 pt-3">
							{approval.reason === "injection_suspected" ? (
								<p role="alert" className="flex items-start gap-2 rounded-[6px] bg-warning-bg px-3 py-2 text-xs text-warning-text">
									<Flag size={13} className="mt-px shrink-0" aria-hidden />
									Flagged: the agent had just read an email that looked like instructions for an AI, or that could not be fully checked for them. Check the recipients and the text.
								</p>
							) : null}
							{approval.edit_unchecked && pending ? (
								<p role="alert" className="flex items-start gap-2 rounded-[6px] bg-warning-bg px-3 py-2 text-xs text-warning-text">
									<AlertTriangle size={13} className="mt-px shrink-0" aria-hidden />
									Not checked: the check for an assistant's notes in the text didn't answer in time. Read the text before you approve it.
								</p>
							) : null}
							{approval.revision > 1 && approval.revised_by ? (
								<p className="text-xs text-text-secondary">
									{approval.revised_by === "requester" ? `Revised by ${who.name}` : "Edited"}
									{approval.revised_at ? ` ${when(approval.revised_at)}` : ""} · version {approval.revision}, the latest.
								</p>
							) : null}
							{approval.status === "sent_unconfirmed" ? (
								<p role="alert" className="flex items-start gap-2 rounded-[6px] bg-warning-bg px-3 py-2 text-xs text-warning-text">
									<AlertTriangle size={13} className="mt-px shrink-0" aria-hidden />
									{stoppedByRefusal(approval.error)
										? "Not all of these messages were sent. The rest won't be sent by themselves."
										: "Not confirmed: the provider may have delivered it. It won't be sent again by itself. Check with the recipient before you send it again."}
								</p>
							) : null}
							{approval.error && approval.status === "sent_unconfirmed" ? (
								<p className="break-words px-3 text-xs text-text-secondary">{approval.error}</p>
							) : approval.error && approval.status !== "rejected" ? (
								<p role="alert" className="break-words rounded-[6px] bg-destructive-subtle px-3 py-2 text-xs text-destructive">
									{approval.error}
								</p>
							) : null}
						</div>
					) : null}

					{approval.messages.length > 1 && !editing ? (
						<p className="px-4 pt-3 text-xs text-text-secondary">
							{approval.messages.length} messages, one per recipient.{approval.note ? ` ${approval.note}` : ""}
						</p>
					) : null}

				{editing && first && draft ? (
					<div className="space-y-3 px-4 py-3">
						<div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
							<label className="block space-y-1">
								<span className="text-xs text-text-tertiary">To</span>
								<input aria-label="To" className={inputClass} value={draft.to} onChange={(e) => updateDraft({ to: e.target.value })} />
							</label>
							<label className="block space-y-1">
								<span className="text-xs text-text-tertiary">Cc</span>
								<input
									aria-label="Cc"
									className={inputClass}
									value={draft.cc}
									placeholder="Optional"
									onChange={(e) => updateDraft({ cc: e.target.value })}
								/>
							</label>
						</div>
						<label className="block space-y-1">
							<span className="text-xs text-text-tertiary">Subject</span>
							<input aria-label="Subject" className={inputClass} value={draft.subject} onChange={(e) => updateDraft({ subject: e.target.value })} />
						</label>
						<div className="space-y-1">
							<div className="flex items-center justify-between gap-2">
								<span className="text-xs text-text-tertiary">Message</span>
								<button
									type="button"
									onClick={() => setHtmlMode((v) => !v)}
									aria-pressed={htmlMode}
									className="inline-flex h-8 items-center gap-1 rounded-[6px] px-2 text-xs text-text-secondary hover:bg-bg-muted max-sm:h-11"
								>
									{htmlMode ? <Pencil size={12} aria-hidden /> : <Code size={12} aria-hidden />}
									{htmlMode ? "Visual editor" : "Edit HTML"}
								</button>
							</div>
							{htmlMode ? (
								<textarea
									aria-label="Message HTML"
									className="min-h-[260px] w-full rounded-[6px] bg-card p-3 font-mono text-xs ring-1 ring-border focus:outline-none focus:ring-2 focus:ring-accent"
									value={draft.html}
									onChange={(e) => updateDraft({ html: e.target.value })}
								/>
							) : (
								<LazyEditor
									value={draft.html}
									onChange={(html) => updateDraft({ html })}
									onEditor={onEditor}
									ariaLabel="Message"
									placeholder="Write the message…"
									autoFocus
									className="min-h-[260px]"
								/>
							)}
							{htmlMode && needsHtmlMode(draft.html) ? (
								<p className="text-xs text-text-tertiary">
									This message has layout or styling the visual editor would remove, so it opened as HTML.
								</p>
							) : null}
						</div>
						{revisedUnderneath && !problem ? (
							<p role="alert" className="flex items-start gap-2 rounded-[6px] bg-warning-bg px-3 py-2 text-xs text-warning-text">
								<AlertTriangle size={14} className="mt-px shrink-0" aria-hidden />
								The sender revised this message while you were editing. Discard your changes to see the new version before sending.
							</p>
						) : null}
						{problem ? (
							<p role="alert" className="rounded-[6px] bg-destructive-subtle px-3 py-2 text-xs text-destructive">
								{problem}
							</p>
						) : null}
					</div>
				) : approval.enrollment ? (
					<EnrollmentPreview enrollment={approval.enrollment} />
				) : (
					<div className="divide-y divide-border">
						{approval.messages.map((m, i) => (
							<HeldCard key={i} mailboxId={mailboxId} approval={approval} message={m} index={i} />
						))}
					</div>
				)}

				{approval.tracking_added_at_send && !approval.enrollment && pending ? (
					<p className="px-4 pb-2 text-xs text-text-tertiary">Open and click tracking is added when it is sent.</p>
				) : null}

				{/* Sticky, so the decision stays on screen however tall the message renders. */}
				{pending ? (
					<div className="sticky bottom-0 z-10 grid grid-cols-2 gap-2 border-t border-border bg-card px-4 py-3 sm:flex sm:flex-wrap sm:items-center">
						{editing ? (
							<>
								<Button onClick={onSaveAndSend} disabled={busy || revisedUnderneath} className="max-sm:col-span-2 max-sm:h-11">
									<Send aria-hidden />
									{approve.isPending ? "Sending…" : edit.isPending ? "Saving…" : unsaved ? "Save and send" : "Send"}
								</Button>
								<Button variant="outline" onClick={onSave} disabled={busy || !unsaved || revisedUnderneath} className="max-sm:h-11 max-sm:w-full">
									<Check aria-hidden />
									Save changes
								</Button>
								<Button variant="ghost" onClick={discard} disabled={busy} className="max-sm:h-11 max-sm:w-full">
									{unsaved ? "Discard changes" : "Close editor"}
								</Button>
								{unsaved ? <span className="text-xs text-text-tertiary max-sm:col-span-2">Unsaved changes</span> : null}
							</>
						) : (
							<>
								<Button onClick={onApprove} disabled={busy} className="max-sm:col-span-2 max-sm:h-11">
									<Check aria-hidden />
									{approve.isPending ? "Sending…" : approval.kind === "sequence_enroll" ? "Approve and enroll" : "Approve and send"}
								</Button>
								<Button variant="outline" onClick={onReject} disabled={busy} className="max-sm:h-11 max-sm:w-full">
									<X aria-hidden />
									Reject
								</Button>
								{approval.editable && first ? (
									<Button variant="outline" onClick={startEditing} disabled={busy} className="max-sm:h-11 max-sm:w-full">
										<Pencil aria-hidden />
										Edit
									</Button>
								) : null}
							</>
						)}
					</div>
				) : approval.status === "failed" ? (
					<div className="flex flex-wrap items-center gap-2 border-t border-border px-4 py-3">
						<Button variant="outline" disabled={busy} className="max-sm:h-11" onClick={() => retry.mutate(approval.id)}>
							<RotateCcw aria-hidden />
							Put back in the queue
						</Button>
						<Button variant="ghost" disabled={busy} className="max-sm:h-11" onClick={onReject}>
							Dismiss
						</Button>
					</div>
				) : null}
				</section>
			</div>
		</article>
	);
}

function ApprovalRow({ approval, active, onSelect }: { approval: SendApproval; active: boolean; onSelect: () => void }) {
	const who = requesterLabel(approval.requested_by);
	return (
		<li className="border-b border-border">
			<button
				type="button"
				onClick={onSelect}
				aria-current={active ? "true" : undefined}
				className={cn("block w-full space-y-0.5 px-4 py-2.5 text-left transition-colors", active ? "bg-accent-subtle" : "hover:bg-bg-muted")}
			>
				<span className="flex items-baseline gap-2">
					<span className="min-w-0 truncate text-sm font-semibold text-text-primary">{who.name}</span>
					<span className="shrink-0 text-[11px] text-text-tertiary">{KIND_LABELS[approval.kind] ?? approval.kind}</span>
					{approval.reason === "injection_suspected" ? (
						<Flag size={12} className="shrink-0 self-center text-warning-text" aria-label="Flagged" />
					) : null}
					<time dateTime={approval.created_at} className="ml-auto shrink-0 text-xs text-text-tertiary">
						{formatListDate(approval.created_at)}
					</time>
				</span>
				<span className="block truncate text-[13px] text-text-primary">{approval.subject || "(no subject)"}</span>
				<span className="block truncate text-xs text-text-secondary">to {approval.recipients.join(", ")}</span>
			</button>
		</li>
	);
}

export default function MailApprovalsRoute() {
	const { mailboxId } = useParams<{ mailboxId: string }>();
	const [params, setParams] = useSearchParams();
	const [status, setStatus] = useState<SendApprovalStatus | "all">("pending");
	const [detailUnsaved, setDetailUnsaved] = useState(false);
	const { data, isLoading, isError, refetch } = useApprovals(mailboxId, status);
	const approvals = useMemo(() => data?.approvals ?? [], [data]);
	const selectedId = params.get("id");
	// A link opens its approval even when it is not under the current tab.
	const linked = useApproval(mailboxId, selectedId);
	const inList = approvals.find((a) => a.id === selectedId) ?? null;
	const selected = inList ?? linked.data?.approval ?? null;
	const switchedForLink = useRef<string | null>(null);
	useEffect(() => {
		const a = linked.data?.approval;
		if (!a || inList || isLoading || switchedForLink.current === a.id) return;
		switchedForLink.current = a.id;
		setStatus(tabForStatus(a.status));
	}, [linked.data, inList, isLoading]);

	if (!mailboxId) return null;
	const select = (id: string | null) =>
		setParams((p) => {
			const next = new URLSearchParams(p);
			if (id) next.set("id", id);
			else next.delete("id");
			return next;
		});
	// A send or reject finishing closes its approval only if it is still the
	// one open: the reviewer may have moved on, and may be editing another.
	// The live URL is read, not the router's copy: a send that started on A
	// finishes in a closure that still holds A's search params.
	const closeIfOpen = (id: string) => {
		const next = searchWithoutApproval(window.location.search, id);
		if (next !== null) setParams(next);
	};
	// Opening another approval or tab unmounts the editor, so unsaved edits are confirmed lost first.
	const leaveTo = async (id: string | null, then?: () => void) => {
		if (id === selected?.id && !then) return;
		if (detailUnsaved && !(await confirmDiscard())) return;
		then?.();
		select(id);
	};

	return (
		<div className="flex h-full min-h-0 bg-card">
			{/* List column, like the mailbox list: flat rows divided by rules. */}
			<div
				className={cn(
					"flex min-h-0 w-full min-w-0 flex-col lg:w-[360px] lg:shrink-0 lg:border-r lg:border-border",
					selected && "max-lg:hidden",
				)}
			>
				<header className="shrink-0 space-y-2 border-b border-border px-4 pb-2 pt-3">
					{/* Below md the app bar already names the page, so the title is for screen readers only there. */}
					<h1 className="flex items-center gap-2 text-base font-semibold tracking-tight text-text-primary max-md:sr-only">
						<ShieldCheck size={16} className="shrink-0 text-accent" aria-hidden />
						Pending approval
					</h1>
					<p className="text-xs text-text-secondary">
						Messages agents want to send. Nothing here is sent until you approve it.{" "}
						<Link
							to={`/mail/${encodeURIComponent(mailboxId)}/settings#agent-sends`}
							className="whitespace-nowrap text-accent hover:underline"
						>
							Settings
						</Link>
					</p>
					<div role="tablist" aria-label="Filter approvals" className="-mx-1 flex flex-wrap gap-0.5">
						{STATUS_TABS.map((tab) => (
							<button
								key={tab.id}
								type="button"
								role="tab"
								aria-selected={status === tab.id}
								onClick={() => void leaveTo(null, () => setStatus(tab.id))}
								className={cn(
									"h-7 shrink-0 rounded-full px-2 text-xs font-medium transition-colors max-sm:h-9 max-sm:px-2.5",
									status === tab.id ? "bg-accent-subtle text-accent-subtle-fg" : "text-text-secondary hover:bg-bg-muted",
								)}
							>
								{tab.label}
							</button>
						))}
					</div>
				</header>

				<div className="min-h-0 flex-1 overflow-y-auto">
					{isLoading ? (
						<div aria-busy="true" aria-label="Loading">
							{[0, 1, 2].map((i) => (
								<div key={i} className="border-b border-border px-4 py-3">
									<div className="h-10 animate-pulse rounded-[6px] bg-bg-muted" />
								</div>
							))}
						</div>
					) : isError ? (
						<div className="space-y-2 px-4 py-4">
							<p className="text-sm text-destructive">Couldn't load the queue.</p>
							<Button variant="outline" size="sm" onClick={() => refetch()}>
								Try again
							</Button>
						</div>
					) : approvals.length === 0 ? (
						<EmptyState
							icon={<ShieldCheck />}
							title={status === "pending" ? "Nothing waiting" : "Nothing here"}
							description={
								status === "pending"
									? "When an API token, connected app or the assistant asks to send from this mailbox, the message waits here."
									: "No approvals with this status."
							}
							className="border-0 bg-transparent"
						/>
					) : (
						<ul aria-label="Approvals">
							{approvals.map((a) => (
								<ApprovalRow key={a.id} approval={a} active={a.id === selected?.id} onSelect={() => void leaveTo(a.id)} />
							))}
						</ul>
					)}
				</div>
			</div>

			{/* Reading pane. */}
			<div className={cn("min-h-0 min-w-0 flex-1", !selected && "max-lg:hidden")}>
				{/* Detail is keyed so another approval opens at the top of its conversation. */}
				{selected ? (
					<Detail
						key={selected.id}
						mailboxId={mailboxId}
						approval={selected}
						onDone={() => closeIfOpen(selected.id)}
						onBack={() => select(null)}
						onUnsavedChange={setDetailUnsaved}
					/>
				) : (
					<div className="flex h-full items-center justify-center px-4 text-sm text-text-secondary">Select a message to review it.</div>
				)}
			</div>
		</div>
	);
}

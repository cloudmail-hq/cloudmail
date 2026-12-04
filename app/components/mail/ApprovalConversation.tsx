/**
 * The conversation a held reply or forward belongs to, shown on the approval
 * page above the draft, so the reviewer can check the draft against what it
 * answers without leaving the page.
 *
 * Read-only: the cards carry no Reply or Forward, because acting on the thread
 * here would go around the held send being reviewed. Bodies render the same
 * way the reader renders them (sanitised, sandboxed, remote images withheld
 * until asked for).
 */

import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router";
import { ChevronUp, ExternalLink, MessagesSquare } from "lucide-react";
import MessageCard from "~/components/mail/MessageCard";
import { conversationLayout, MODE_LABELS, type ConversationMode } from "~/lib/approval-thread";
import { useThreadReplies } from "~/queries/emails";
import { Folders } from "shared/folders";

interface Props {
	mailboxId: string;
	threadId: string;
	inReplyTo: string | null;
	/** Picks the heading: a reply, a forward, or a send that only joins the thread. */
	mode: ConversationMode;
}

export default function ApprovalConversation({ mailboxId, threadId, inReplyTo, mode }: Props) {
	const { data, isLoading, isError, refetch } = useThreadReplies(mailboxId, threadId);
	const layout = useMemo(() => conversationLayout(data ?? [], inReplyTo), [data, inReplyTo]);
	const [expanded, setExpanded] = useState<Set<string>>(new Set());
	const [showAll, setShowAll] = useState(false);

	// The answered message opens; the rest stay as one-line snippets. Reset only
	// when the conversation or its target changes, not on a background refetch.
	useEffect(() => {
		setExpanded(layout.targetId ? new Set([layout.targetId]) : new Set());
		setShowAll(false);
	}, [threadId, layout.targetId]);

	if (isLoading) {
		return (
			<section aria-label="Conversation" aria-busy="true" className="space-y-2">
				<div className="h-14 animate-pulse rounded-[8px] bg-bg-muted" />
				<div className="h-32 animate-pulse rounded-[8px] bg-bg-muted" />
			</section>
		);
	}
	if (isError) {
		return (
			<section aria-label="Conversation" className="flex flex-wrap items-center gap-2 rounded-[8px] bg-bg-subtle px-3 py-2 text-xs text-text-secondary">
				Couldn't load the conversation this answers.
				<button type="button" onClick={() => refetch()} className="text-accent underline max-sm:h-11">
					Try again
				</button>
			</section>
		);
	}
	if (layout.messages.length === 0) {
		return (
			<p className="rounded-[8px] bg-bg-subtle px-3 py-2 text-xs text-text-secondary">
				The conversation this answers isn't in this mailbox.
			</p>
		);
	}

	const visible = showAll ? layout.messages : layout.messages.slice(layout.hiddenCount);
	const hidden = showAll ? 0 : layout.hiddenCount;
	const target = layout.messages.find((m) => m.id === layout.targetId) ?? null;
	const openHref = target
		? `/mail/${encodeURIComponent(mailboxId)}/${encodeURIComponent(target.folder_id || Folders.INBOX)}?m=${encodeURIComponent(target.id)}`
		: null;
	const toggle = (id: string) =>
		setExpanded((prev) => {
			const next = new Set(prev);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});
	const allOpen = layout.messages.every((m) => expanded.has(m.id));

	return (
		<section aria-labelledby="approval-conversation" className="space-y-2">
			<div className="flex flex-wrap items-center gap-x-3 gap-y-1">
				<h3 id="approval-conversation" className="flex items-center gap-1.5 text-xs font-medium text-text-secondary">
					<MessagesSquare size={13} aria-hidden />
					{MODE_LABELS[mode].conversation}
					<span className="font-normal text-text-tertiary">
						· {layout.messages.length} message{layout.messages.length === 1 ? "" : "s"}
					</span>
				</h3>
				<div className="ml-auto flex items-center gap-3 text-xs">
					{layout.messages.length > 1 ? (
						<button
							type="button"
							onClick={() => {
								// Collapse goes back to the view the page opened with: older messages folded, the answered one open.
								setShowAll(!allOpen);
								setExpanded(allOpen ? new Set(layout.targetId ? [layout.targetId] : []) : new Set(layout.messages.map((m) => m.id)));
							}}
							className="text-text-secondary hover:text-text-primary max-sm:h-11"
						>
							{allOpen ? "Collapse" : "Expand all"}
						</button>
					) : null}
					{openHref ? (
						<Link to={openHref} className="inline-flex items-center gap-1 text-accent hover:underline max-sm:h-11">
							Open in mail
							<ExternalLink size={12} aria-hidden />
						</Link>
					) : null}
				</div>
			</div>
			<div className="overflow-hidden rounded-[8px] ring-1 ring-border [&>article:last-child]:border-b-0">
				{hidden > 0 ? (
					<button
						type="button"
						onClick={() => setShowAll(true)}
						className="flex w-full items-center justify-center gap-1 border-b border-border bg-bg-subtle px-4 py-2 text-xs text-text-secondary hover:bg-bg-muted max-sm:h-11"
					>
						<ChevronUp size={13} aria-hidden />
						Show {hidden} earlier message{hidden === 1 ? "" : "s"}
					</button>
				) : null}
				{visible.map((msg) => (
					<MessageCard
						key={msg.id}
						email={msg}
						mailboxId={mailboxId}
						mailboxEmail={mailboxId}
						expanded={expanded.has(msg.id)}
						onToggle={() => toggle(msg.id)}
						collapsible={layout.messages.length > 1}
						isDraft={msg.folder_id === Folders.DRAFT}
					/>
				))}
			</div>
		</section>
	);
}

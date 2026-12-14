/**
 * The conversation a held message joins, as the reading pane shows a thread:
 * one `MessageCard` per message, oldest first, the answered message (or the
 * newest) open and older ones folded behind "Show N earlier messages". The
 * approval page puts the held message under it, as the next message.
 *
 * Read-only: the cards carry no Reply, Forward or draft actions, because
 * acting on the thread here would go around the held send being reviewed.
 * Bodies render the same way the reader renders them (sanitised, sandboxed,
 * remote images withheld until asked for).
 */

import { useEffect, useState } from "react";
import { ChevronUp } from "lucide-react";
import MessageCard from "~/components/mail/MessageCard";
import type { ConversationLayout } from "~/lib/approval-thread";
import { Folders } from "shared/folders";

interface Props {
	mailboxId: string;
	threadId: string;
	layout: ConversationLayout;
	isLoading: boolean;
	isError: boolean;
	onRetry: () => void;
}

export default function ApprovalConversation({ mailboxId, threadId, layout, isLoading, isError, onRetry }: Props) {
	const [expanded, setExpanded] = useState<Set<string>>(new Set());
	const [showAll, setShowAll] = useState(false);

	// The answered message and the newest open; the rest stay as one-line
	// snippets. Reset only when the conversation or its target changes. A new
	// reply that arrives on a refetch opens without closing what the reader opened.
	const newestId = layout.messages.at(-1)?.id ?? null;
	const startOpen = () => new Set([layout.targetId, newestId].filter((id): id is string => !!id));
	useEffect(() => {
		setExpanded(startOpen());
		setShowAll(false);
		// eslint-disable-next-line react-hooks/exhaustive-deps -- a new newest message is handled below
	}, [threadId, layout.targetId]);
	useEffect(() => {
		if (newestId) setExpanded((prev) => (prev.has(newestId) ? prev : new Set(prev).add(newestId)));
	}, [newestId]);

	if (isLoading) {
		return (
			<div aria-label="Conversation" aria-busy="true" className="space-y-2 px-4 py-3">
				<div className="h-12 animate-pulse rounded-[8px] bg-bg-muted" />
				<div className="h-28 animate-pulse rounded-[8px] bg-bg-muted" />
			</div>
		);
	}
	if (isError) {
		return (
			<p className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-3 text-xs text-text-secondary">
				Couldn't load the conversation.
				<button type="button" onClick={onRetry} className="text-accent underline max-sm:h-11">
					Try again
				</button>
			</p>
		);
	}
	if (layout.messages.length === 0) {
		return <p className="border-b border-border px-4 py-3 text-xs text-text-secondary">The conversation isn't in this mailbox.</p>;
	}

	const visible = showAll ? layout.messages : layout.messages.slice(layout.hiddenCount);
	const hidden = showAll ? 0 : layout.hiddenCount;
	const toggle = (id: string) =>
		setExpanded((prev) => {
			const next = new Set(prev);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});

	const allOpen = layout.messages.every((m) => expanded.has(m.id));

	return (
		<section aria-label="Conversation">
			{/* Card headers open on click only; this keeps every body reachable by keyboard. */}
			{layout.messages.length > 1 ? (
				<div className="flex justify-end border-b border-border px-4 py-1">
					<button
						type="button"
						aria-expanded={allOpen}
						onClick={() => {
							setShowAll(!allOpen);
							setExpanded(allOpen ? startOpen() : new Set(layout.messages.map((m) => m.id)));
						}}
						className="h-7 text-xs text-text-secondary hover:text-text-primary max-sm:h-11"
					>
						{allOpen ? "Collapse" : "Expand all"}
					</button>
				</div>
			) : null}
			{hidden > 0 ? (
				<button
					type="button"
					onClick={() => setShowAll(true)}
					className="flex w-full items-center justify-center gap-1 border-b border-border px-4 py-2 text-xs text-text-secondary hover:bg-bg-muted max-sm:h-11"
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
					collapsible
					isDraft={msg.folder_id === Folders.DRAFT}
					// Read-only: no Reply or Forward, and no Download row under each card.
					actions={null}
				/>
			))}
		</section>
	);
}

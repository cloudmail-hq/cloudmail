/**
 * "This message couldn't be sent."
 *
 * With the undo delay on, and for a scheduled message, the composer closed long
 * before the message was refused, so whoever wrote it believes that it went
 * out. The reason is on the draft, but nobody looks in Drafts for a message
 * they think is sent. This says it over the mailbox, wherever they are in it.
 *
 * The state is on the server with the message, so the notice survives a reload
 * and is on every device. It goes when the draft is changed, sent or deleted,
 * when someone dismisses it, and by itself after a week.
 */

import { useState } from "react";
import { MailWarning } from "lucide-react";
import { useEditDraft } from "~/hooks/useEditDraft";
import { useDismissFailedSend, useFailedSends } from "~/queries/scheduled-sends";
import type { ScheduledSend } from "~/types";

export function failedHeadline(count: number): string {
	return count === 1 ? "A message couldn't be sent. It is in Drafts." : `${count} messages couldn't be sent. They are in Drafts.`;
}

/** In place of a list that could not be loaded. */
export function LoadAgain({ loading, onClick }: { loading: boolean; onClick: () => void }) {
	return (
		<button type="button" onClick={onClick} className="mt-1 text-sm font-medium underline underline-offset-2">
			{loading ? "Loading…" : "Show them"}
		</button>
	);
}

interface Props {
	mailboxId: string;
	/** From the mailbox's state poll. */
	count: number;
	/** Read that state again now. */
	onDismissed: () => void;
}

export default function FailedSendsNotice({ mailboxId, count, onDismissed }: Props) {
	const { data, isError, isFetching, refetch } = useFailedSends(mailboxId, count);
	const [open, setOpen] = useState(false);
	// An empty list is newer than the count: the last one has just been dealt with.
	if (count <= 0 || data?.length === 0) return null;
	const sends = data ?? [];

	return (
		<div role="status" aria-live="polite" data-testid="failed-sends-notice" className="shrink-0 border-b border-border bg-destructive/5 px-4 py-2.5 text-text-primary">
			<div className="flex items-start gap-2">
				<MailWarning size={14} className="mt-0.5 shrink-0 text-destructive" aria-hidden />
				<div className="min-w-0 flex-1">
					<p className="text-sm font-medium">{failedHeadline(count)}</p>
					{count === 1 && sends.length === 1 ? (
						<FailedSendRow mailboxId={mailboxId} send={sends[0]!} onDismissed={onDismissed} />
					) : isError && sends.length === 0 ? (
						<LoadAgain loading={isFetching} onClick={() => void refetch()} />
					) : (
						sends.length > 0 && (
							<>
								<button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open} className="mt-1 text-sm font-medium underline underline-offset-2">
									{open ? "Hide" : "Review"}
								</button>
								{open && (
									<ul className="mt-2 max-h-[40vh] space-y-2 overflow-y-auto">
										{sends.map((send) => (
											<li key={send.email_id} className="border-t border-border pt-2">
												<FailedSendRow mailboxId={mailboxId} send={send} onDismissed={onDismissed} />
											</li>
										))}
									</ul>
								)}
							</>
						)
					)}
				</div>
			</div>
		</div>
	);
}

const BUTTON = "rounded-[6px] border border-border bg-background px-2.5 py-1 text-xs font-semibold hover:bg-bg-muted disabled:opacity-60";

export function FailedSendRow({ mailboxId, send, onDismissed }: { mailboxId: string; send: ScheduledSend; onDismissed: () => void }) {
	const editDraft = useEditDraft(mailboxId);
	const dismiss = useDismissFailedSend();
	const what = send.subject || "(no subject)";
	return (
		<div>
			<p className="mt-1 truncate text-sm">
				<span className="font-medium">{what}</span>
				<span className="font-light"> to {send.recipient}</span>
			</p>
			{send.last_error && <p className="mt-1 break-words text-xs font-light">{send.last_error}</p>}
			<div className="mt-2 flex flex-wrap gap-2">
				<button
					type="button"
					aria-label={`Open draft: ${what}`}
					onClick={() => void editDraft(send.email_id, (draft) => ({ mode: draft.in_reply_to ? "reply" : "new", draftEmail: draft }))}
					className={BUTTON}
				>
					Open draft
				</button>
				<button
					type="button"
					disabled={dismiss.isPending}
					aria-label={`Dismiss: ${what}`}
					onClick={() => dismiss.mutate({ mailboxId, emailId: send.email_id }, { onSettled: onDismissed })}
					className={BUTTON}
				>
					Dismiss
				</button>
			</div>
		</div>
	);
}

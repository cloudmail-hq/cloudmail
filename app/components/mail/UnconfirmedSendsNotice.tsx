/**
 * "We don't know if this message was sent."
 *
 * A send can end with no clear answer from the mail provider: the connection
 * dropped, or it timed out, or the provider reported an internal error. The
 * message may or may not have gone out, and the app does not send it again by
 * itself, because that could deliver it twice. By then the composer has
 * closed, so this notice is the only thing that tells the sender.
 *
 * The state is on the server with the message (`status: unconfirmed`), so the
 * notice is there after a reload and on every device, and it has no dismiss:
 * it goes when someone chooses "Send again" or "It was sent".
 *
 * Two forms from one component: the banner over the mail workspace (one
 * message, or a count that opens the list), and the same notice on the
 * message itself in the reading pane (`emailId`).
 */

import { useState } from "react";
import { AlertTriangle } from "lucide-react";
import { unconfirmedHeadline, unconfirmedReason } from "~/lib/unconfirmed-sends";
import { useMarkUnconfirmedSent, useSendUnconfirmedAgain, useUnconfirmedSends } from "~/queries/scheduled-sends";
import type { ScheduledSend } from "~/types";

interface Props {
	mailboxId: string;
	/** From the mailbox's state poll: how many such sends are waiting. */
	count: number;
	/** Show only the notice for this message (the reading pane). */
	emailId?: string;
}

export default function UnconfirmedSendsNotice({ mailboxId, count, emailId }: Props) {
	const { data, isError, refetch, isFetching } = useUnconfirmedSends(mailboxId, count);
	const [open, setOpen] = useState(false);

	if (count <= 0) return null;
	const all = data ?? [];
	const shown = emailId ? all.filter((s) => s.email_id === emailId) : all;
	// On a message: only when that message is one of them.
	if (emailId && shown.length === 0) return null;
	// An empty list is newer than the count: the last one has just been dealt
	// with. But the notice must not vanish because the list could not be loaded.
	if (!emailId && shown.length === 0 && !isError) return null;
	const total = emailId ? 1 : Math.max(count, shown.length);

	const single = shown.length === 1 && total === 1 ? shown[0] : null;

	return (
		<div
			role="status"
			aria-live="polite"
			data-testid="unconfirmed-sends-notice"
			className="shrink-0 border-b border-warning-border bg-warning-bg px-4 py-2.5 text-warning-text"
		>
			<div className="flex items-start gap-2">
				<AlertTriangle size={14} className="mt-0.5 shrink-0" aria-hidden />
				<div className="min-w-0 flex-1">
					<p className="text-sm font-medium">{unconfirmedHeadline(total)}</p>
					{single ? (
						<UnconfirmedSendRow mailboxId={mailboxId} send={single} showSubject={!emailId} />
					) : shown.length === 0 ? (
						<button
							type="button"
							onClick={() => void refetch()}
							className="mt-1 text-sm font-medium underline underline-offset-2"
						>
							{isFetching ? "Loading…" : "Show them"}
						</button>
					) : (
						<>
							<button
								type="button"
								onClick={() => setOpen((v) => !v)}
								aria-expanded={open}
								className="mt-1 text-sm font-medium underline underline-offset-2"
							>
								{open ? "Hide" : "Review"}
							</button>
							{open && (
								<ul className="mt-2 space-y-2">
									{shown.map((send) => (
										<li key={send.email_id} className="border-t border-warning-border pt-2">
											<UnconfirmedSendRow mailboxId={mailboxId} send={send} showSubject />
										</li>
									))}
								</ul>
							)}
						</>
					)}
				</div>
			</div>
		</div>
	);
}

export function UnconfirmedSendRow({ mailboxId, send, showSubject }: { mailboxId: string; send: ScheduledSend; showSubject: boolean }) {
	const again = useSendUnconfirmedAgain();
	const sent = useMarkUnconfirmedSent();
	const busy = again.isPending || sent.isPending;
	const what = send.subject || "(no subject)";
	const vars = { mailboxId, emailId: send.email_id, attempts: send.attempts };

	return (
		<div>
			{showSubject && (
				<p className="mt-1 truncate text-sm">
					<span className="font-medium">{what}</span>
					<span className="font-light"> to {send.recipient}</span>
				</p>
			)}
			{unconfirmedReason(send.last_error) && (
				<p className="mt-1 break-words text-xs font-light">{unconfirmedReason(send.last_error)}</p>
			)}
			<div className="mt-2 flex flex-wrap gap-2">
				<button
					type="button"
					disabled={busy}
					aria-label={`Send again: ${what}`}
					onClick={() => again.mutate(vars)}
					className="rounded-[6px] border border-warning-border bg-background px-2.5 py-1 text-xs font-semibold text-text-primary hover:bg-bg-muted disabled:opacity-60"
				>
					{again.isPending ? "Sending…" : "Send again"}
				</button>
				<button
					type="button"
					disabled={busy}
					aria-label={`It was sent: ${what}`}
					onClick={() => sent.mutate(vars)}
					className="rounded-[6px] border border-warning-border bg-background px-2.5 py-1 text-xs font-semibold text-text-primary hover:bg-bg-muted disabled:opacity-60"
				>
					It was sent
				</button>
			</div>
		</div>
	);
}

/**
 * The bar over the mailbox for sends that need a person: refused for good, or
 * ended with no clear answer. One bar, also when there are both: on a phone two
 * of them would push the mail off the screen.
 */

import { useState } from "react";
import { MailWarning } from "lucide-react";
import FailedSendsNotice, { FailedSendRow, LoadAgain } from "~/components/mail/FailedSendsNotice";
import UnconfirmedSendsNotice, { UnconfirmedSendRow } from "~/components/mail/UnconfirmedSendsNotice";
import { useFailedSends, useUnconfirmedSends } from "~/queries/scheduled-sends";

interface Props {
	mailboxId: string;
	/** Both from the mailbox's state poll. */
	failed: number;
	unconfirmed: number;
	/** Read that state again now. */
	onDismissed: () => void;
}

export default function SendNotices({ mailboxId, failed, unconfirmed, onDismissed }: Props) {
	if (failed > 0 && unconfirmed > 0) {
		return <Both mailboxId={mailboxId} failed={failed} unconfirmed={unconfirmed} onDismissed={onDismissed} />;
	}
	return (
		<>
			<UnconfirmedSendsNotice mailboxId={mailboxId} count={unconfirmed} />
			<FailedSendsNotice mailboxId={mailboxId} count={failed} onDismissed={onDismissed} />
		</>
	);
}

export function bothHeadline(failed: number, unconfirmed: number): string {
	return `${failed} not sent, ${unconfirmed} not confirmed.`;
}

function Both({ mailboxId, failed, unconfirmed, onDismissed }: Props) {
	const refusedList = useFailedSends(mailboxId, failed);
	const unclearList = useUnconfirmedSends(mailboxId, unconfirmed);
	const refused = refusedList.data ?? [];
	const unclear = unclearList.data ?? [];
	const [open, setOpen] = useState(false);

	return (
		<div role="status" aria-live="polite" data-testid="send-notices" className="shrink-0 border-b border-border bg-destructive/5 px-4 py-2.5 text-text-primary">
			<p className="flex flex-wrap items-center gap-x-2 text-sm font-medium">
				<MailWarning size={14} className="shrink-0 text-destructive" aria-hidden />
				{bothHeadline(failed, unconfirmed)}
				<button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open} className="font-medium underline underline-offset-2">
					{open ? "Hide" : "Review"}
				</button>
			</p>
			{open && (
				<div className="mt-2 max-h-[50vh] space-y-3 overflow-y-auto">
					<section className="space-y-2">
						<h2 className="text-xs font-semibold">Not sent. In Drafts.</h2>
						{refusedList.isError && refused.length === 0 && <LoadAgain loading={refusedList.isFetching} onClick={() => void refusedList.refetch()} />}
						{refused.map((send) => (
							<FailedSendRow key={send.email_id} mailboxId={mailboxId} send={send} onDismissed={onDismissed} />
						))}
					</section>
					<section className="space-y-2 border-t border-border pt-2">
						<h2 className="text-xs font-semibold">We don't know if these were sent. Check with the recipients before you send them again.</h2>
						{unclearList.isError && unclear.length === 0 && <LoadAgain loading={unclearList.isFetching} onClick={() => void unclearList.refetch()} />}
						{unclear.map((send) => (
							<UnconfirmedSendRow key={send.email_id} mailboxId={mailboxId} send={send} showSubject />
						))}
					</section>
				</div>
			)}
		</div>
	);
}

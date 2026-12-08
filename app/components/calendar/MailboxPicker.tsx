/**
 * Which mailbox's calendar or contacts a page shows: the one in `?mailbox=`,
 * else the last mailbox opened, else the first readable one. A select appears
 * when there is more than one.
 */

import { useSearchParams } from "react-router";
import { useLastMailboxStore } from "~/hooks/useLastMailboxStore";
import { mailTarget } from "~/lib/app-nav";
import { useMailboxes } from "~/queries/mailboxes";

export function usePageMailbox(): { mailboxId: string | null; mailboxes: { id: string; email: string }[]; setMailbox: (id: string) => void; loading: boolean } {
	const [params, setParams] = useSearchParams();
	const last = useLastMailboxStore((s) => s.lastMailboxId);
	const { data, isLoading } = useMailboxes();
	const mailboxes = (data ?? []).map((m) => ({ id: m.id, email: m.email }));
	const asked = params.get("mailbox");
	const mailboxId = asked && mailboxes.some((m) => m.id === asked) ? asked : mailTarget(last, mailboxes);
	const setMailbox = (id: string) => {
		const next = new URLSearchParams(params);
		next.set("mailbox", id);
		setParams(next, { replace: true });
	};
	return { mailboxId, mailboxes, setMailbox, loading: isLoading };
}

export default function MailboxPicker({
	mailboxId,
	mailboxes,
	onChange,
}: {
	mailboxId: string | null;
	mailboxes: { id: string; email: string }[];
	onChange: (id: string) => void;
}) {
	if (mailboxes.length < 2 || !mailboxId) return null;
	return (
		<label className="inline-flex items-center gap-1.5 text-xs text-text-secondary">
			<span className="sr-only">Mailbox</span>
			<select
				className="h-8 max-w-[220px] truncate rounded-[6px] border border-border bg-card px-2 text-xs text-text-primary"
				value={mailboxId}
				onChange={(e) => onChange(e.target.value)}
			>
				{mailboxes.map((m) => (
					<option key={m.id} value={m.id}>
						{m.email}
					</option>
				))}
			</select>
		</label>
	);
}

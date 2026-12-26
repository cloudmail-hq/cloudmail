import { useState } from "react";
import MailboxLookDialog from "~/components/mail/MailboxLookDialog";
import MailboxPicture from "~/components/mail/MailboxPicture";
import { SECONDARY_BUTTON_CLASS } from "~/components/settings/settings-ui";
import { groupMailboxes, mailboxName } from "~/lib/mailbox-groups";
import { useCanManageMailbox, useMailboxes } from "~/queries/mailboxes";
import { useProducts } from "~/queries/products";

/** The mailbox's picture and internal name on its settings page. Saves by itself. */
export default function MailboxLookRow({ mailboxId }: { mailboxId: string }) {
	const [open, setOpen] = useState(false);
	const { data: mailboxes = [] } = useMailboxes();
	const { data: products } = useProducts();
	const canManage = useCanManageMailbox();
	const mailbox = mailboxes.find((m) => m.id.toLowerCase() === mailboxId.toLowerCase());
	if (!mailbox) return null;
	const color = groupMailboxes(mailboxes, products).find((g) => g.mailboxes.includes(mailbox))?.color ?? "#4F46E5";
	return (
		<div className="mt-4 flex items-center gap-3">
			<MailboxPicture mailbox={mailbox} color={color} />
			<div className="min-w-0 flex-1">
				<p className="truncate text-[13px] font-medium text-text-primary">{mailboxName(mailbox)}</p>
				<p className="text-xs text-text-secondary">Picture and name inside the app. Recipients never see them.</p>
			</div>
			{canManage(mailbox.id) && (
				<button type="button" onClick={() => setOpen(true)} className={SECONDARY_BUTTON_CLASS}>
					Change
				</button>
			)}
			{open && <MailboxLookDialog mailbox={mailbox} color={color} onClose={() => setOpen(false)} />}
		</div>
	);
}

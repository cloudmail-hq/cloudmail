import MailboxPicture from "~/components/mail/MailboxPicture";
import ProductBadge from "~/components/mail/ProductBadge";
import type { PicturedMailbox } from "~/hooks/useMailboxPictures";
import { mailboxName } from "~/lib/mailbox-groups";

/**
 * Which mailbox a message is in, on lists that mix them: its picture and name,
 * then the domain. On a phone only the picture and name, for the width.
 *
 * The product badge stays for the case the tag can't show: mail to an alias of
 * another product than the mailbox's own.
 */
export default function MailboxTag({
	mailboxId,
	found,
	product,
}: {
	/** Shown when the mailbox list has not loaded. */
	mailboxId: string;
	found: PicturedMailbox | undefined;
	product: { id: string; name: string; accentColor?: string | null } | null;
}) {
	if (!found) return <span className="min-w-0 truncate text-xs text-text-secondary">{mailboxId}</span>;
	const { mailbox, group } = found;
	return (
		<>
			<span
				title={mailbox.email}
				className="inline-flex min-w-0 max-w-[14rem] shrink-0 items-center gap-1.5 self-center text-xs text-text-secondary max-sm:max-w-[7rem]"
			>
				<MailboxPicture mailbox={mailbox} color={group.color} size="sm" />
				<span aria-hidden className="truncate">
					{mailboxName(mailbox)}
					<span className="max-sm:hidden"> · {group.label}</span>
				</span>
				<span className="sr-only">in {mailbox.email}</span>
			</span>
			{product && product.id !== group.productId && <ProductBadge product={product} className="max-sm:hidden" />}
		</>
	);
}

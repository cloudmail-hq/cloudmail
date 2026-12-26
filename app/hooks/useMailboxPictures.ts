import { useMemo } from "react";
import { badgeColor } from "shared/products";
import { groupMailboxes, type MailboxGroup } from "~/lib/mailbox-groups";
import { useMailboxes } from "~/queries/mailboxes";
import { useProducts } from "~/queries/products";
import type { Mailbox } from "~/types";

/**
 * The colour of a product's dot: its domain's in the lists beside it, else its
 * badge colour when no mailbox is on one of its domains.
 */
export function useProductColor(): (product: { id: string; domains: readonly string[]; accentColor?: string | null }) => string {
	const { data: mailboxes } = useMailboxes();
	const { data: products } = useProducts();
	const groups = useMemo(() => groupMailboxes(mailboxes ?? [], products), [mailboxes, products]);
	return (product) => groups.find((g) => product.domains.includes(g.domain))?.color ?? badgeColor(product);
}

export interface PicturedMailbox {
	mailbox: Mailbox;
	group: MailboxGroup<Mailbox>;
}

/**
 * Looks a mailbox up by address, with the domain it is grouped under. Built
 * from every mailbox, not the chosen domain's, so one mailbox has the same
 * colour everywhere.
 */
export function useMailboxPictures(): (mailboxId: string | null | undefined) => PicturedMailbox | undefined {
	const { data: mailboxes } = useMailboxes();
	const { data: products } = useProducts();
	const byId = useMemo(
		() =>
			new Map(
				groupMailboxes(mailboxes ?? [], products).flatMap((group) =>
					group.mailboxes.map((mailbox) => [mailbox.id.toLowerCase(), { mailbox, group }] as const),
				),
			),
		[mailboxes, products],
	);
	return (id) => (id ? byId.get(id.toLowerCase()) : undefined);
}

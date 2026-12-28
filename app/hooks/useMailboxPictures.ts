import { useMemo } from "react";
import { badgeColor } from "shared/products";
import { groupMailboxes, pickGroups, type MailboxGroup } from "~/lib/mailbox-groups";
import { useDomains } from "~/queries/domains";
import { useMailboxes } from "~/queries/mailboxes";
import { useProducts } from "~/queries/products";
import { useDashboardUser } from "~/queries/people";
import type { Mailbox } from "~/types";

/**
 * The domain looks this caller may see. The domains list is admin-only, so for
 * everyone else a domain shows its product's logo and colour, or a letter.
 */
function useDomainLooks() {
	const isAdmin = useDashboardUser()?.role === "admin";
	const { data } = useDomains({ enabled: isAdmin });
	return data?.domains ?? [];
}

/** Every mailbox by domain, whatever domain is chosen, so one has the same colour everywhere. */
function useAllGroups(): MailboxGroup<Mailbox>[] {
	const { data: mailboxes } = useMailboxes();
	const { data: products } = useProducts();
	const domainLooks = useDomainLooks();
	return useMemo(() => groupMailboxes(mailboxes ?? [], products, domainLooks), [mailboxes, products, domainLooks]);
}

/** `mailboxes` by domain, with the colours and labels they have on every other page. */
export function useMailboxGroups(mailboxes: Mailbox[]): MailboxGroup<Mailbox>[] {
	const all = useAllGroups();
	const { data: products } = useProducts();
	const domainLooks = useDomainLooks();
	return useMemo(() => {
		const groups = pickGroups(all, mailboxes);
		// Until the full list has loaded (or when it lags behind), nothing may go missing.
		const complete = groups.reduce((n, g) => n + g.mailboxes.length, 0) === mailboxes.length;
		return complete ? groups : groupMailboxes(mailboxes, products, domainLooks);
	}, [all, mailboxes, products, domainLooks]);
}

/**
 * The colour of a product's dot: its domain's in the lists beside it, else its
 * badge colour when no mailbox is on one of its domains.
 */
export function useProductColor(): (product: { id: string; domains: readonly string[]; accentColor?: string | null }) => string {
	const groups = useAllGroups();
	return (product) => groups.find((g) => product.domains.includes(g.domain))?.color ?? badgeColor(product);
}

export interface PicturedMailbox {
	mailbox: Mailbox;
	group: MailboxGroup<Mailbox>;
}

/** Looks a mailbox up by address, with the domain it is grouped under. */
export function useMailboxPictures(): (mailboxId: string | null | undefined) => PicturedMailbox | undefined {
	const groups = useAllGroups();
	const byId = useMemo(
		() => new Map(groups.flatMap((group) => group.mailboxes.map((mailbox) => [mailbox.id.toLowerCase(), { mailbox, group }] as const))),
		[groups],
	);
	return (id) => (id ? byId.get(id.toLowerCase()) : undefined);
}

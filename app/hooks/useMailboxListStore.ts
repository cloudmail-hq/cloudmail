import { create } from "zustand";
import { persist } from "zustand/middleware";

/** Where a domain can be folded. The page and the pane are folded separately. */
export type FoldPlace = "page" | "pane";

interface MailboxListStore {
	/** Mailbox ids kept at the top, lowercased, in the order they were pinned. */
	pinnedIds: string[];
	folded: Record<FoldPlace, string[]>;
	togglePin: (id: string) => void;
	toggleFold: (place: FoldPlace, domain: string) => void;
}

const flip = (list: readonly string[], value: string) =>
	list.includes(value) ? list.filter((v) => v !== value) : [...list, value];

/**
 * How this browser arranges the mailbox lists: pins and folded domains.
 *
 * A display preference like `useMailboxVisibilityStore`, and kept the same way.
 * An id whose mailbox is gone matches nothing, so it needs no clean-up.
 */
export const useMailboxListStore = create<MailboxListStore>()(
	persist(
		(set) => ({
			pinnedIds: [],
			folded: { page: [], pane: [] },
			togglePin: (id) => set((s) => ({ pinnedIds: flip(s.pinnedIds, id.toLowerCase()) })),
			toggleFold: (place, domain) =>
				set((s) => ({ folded: { ...s.folded, [place]: flip(s.folded[place], domain) } })),
		}),
		{
			name: "mailbox-list",
			partialize: (s) => ({ pinnedIds: s.pinnedIds, folded: s.folded }),
		},
	),
);

/** The pinned mailboxes that exist, in pin order. */
export function pinnedMailboxes<T extends { id: string }>(mailboxes: readonly T[], pinnedIds: readonly string[]): T[] {
	const byId = new Map(mailboxes.map((m) => [m.id.toLowerCase(), m]));
	return pinnedIds.flatMap((id) => byId.get(id) ?? []);
}

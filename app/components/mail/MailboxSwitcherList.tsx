import { Search } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import MailboxPicture, { DomainPicture } from "~/components/mail/MailboxPicture";
import { DropdownMenuItem } from "~/components/ui/dropdown-menu";
import { pinnedMailboxes, useMailboxListStore } from "~/hooks/useMailboxListStore";
import { filterGroups, groupMailboxes, MAILBOX_SEARCH_FROM, mailboxName, unreadIn } from "~/lib/mailbox-groups";
import { useInboxUnread, useProducts } from "~/queries/products";
import type { Mailbox } from "~/types";

/**
 * The mailboxes in the switcher menu, by domain, with a search box when there
 * are many. Renders inside a `DropdownMenuContent`.
 */
export default function MailboxSwitcherList({
	mailboxes,
	currentId,
	onNavigate,
}: {
	mailboxes: Mailbox[];
	currentId: string;
	onNavigate?: () => void;
}) {
	const navigate = useNavigate();
	const { data: products } = useProducts();
	const { data: unreadByMailbox } = useInboxUnread();
	const pinnedIds = useMailboxListStore((s) => s.pinnedIds);
	const [query, setQuery] = useState("");
	const box = useRef<HTMLDivElement>(null);
	const input = useRef<HTMLInputElement>(null);

	const searchable = mailboxes.length >= MAILBOX_SEARCH_FROM;
	const groups = groupMailboxes(mailboxes, products);
	const groupOf = new Map(groups.flatMap((g) => g.mailboxes.map((m) => [m.id, g] as const)));
	const results = filterGroups(groups, query);
	const pinned = query.trim() ? [] : pinnedMailboxes(mailboxes, pinnedIds);

	/**
	 * The menu's own type-ahead jumps between items. Here typing searches, also
	 * after the pointer moved the focus from the box to an item or to the menu
	 * itself. On the menu element, and native, so it runs before the menu's
	 * handler; React's would only see keys pressed inside this list.
	 */
	useEffect(() => {
		const menu = box.current?.closest<HTMLElement>('[role="menu"]');
		if (!menu || !searchable) return;
		const firstItem = () => box.current?.querySelector<HTMLElement>('[role="menuitem"]');
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
			const typing = e.target === input.current;
			if (typing && (e.key === "ArrowDown" || e.key === "Enter")) {
				e.preventDefault();
				e.stopPropagation();
				if (e.key === "ArrowDown") firstItem()?.focus();
				// Clicked rather than navigated to, so the menu closes as usual.
				else if (input.current?.value.trim()) firstItem()?.click();
			} else if (typing && e.key !== "Escape" && e.key !== "Tab") {
				e.stopPropagation();
			} else if (!typing && (e.key === "Backspace" || (e.key.length === 1 && e.key !== " "))) {
				// The key then types into the box, which has the focus by that time.
				e.stopPropagation();
				input.current?.focus();
			}
		};
		menu.addEventListener("keydown", onKeyDown, true);
		return () => menu.removeEventListener("keydown", onKeyDown, true);
	}, [searchable]);

	const open = (id: string) => {
		navigate(`/mail/${encodeURIComponent(id)}/inbox`);
		onNavigate?.();
	};

	const item = (m: Mailbox, label: string) => {
		const unread = unreadIn([m], unreadByMailbox);
		return (
			<DropdownMenuItem
				key={m.id}
				className="cursor-pointer"
				title={m.email}
				aria-label={[m.look?.name, m.email, unread > 0 && `${unread} unread`].filter(Boolean).join(", ")}
				aria-current={m.id === currentId ? "true" : undefined}
				onClick={() => open(m.id)}
			>
				<MailboxPicture mailbox={m} color={groupOf.get(m.id)?.color ?? "#4F46E5"} size="sm" />
				<span className={m.id === currentId ? "min-w-0 flex-1 truncate font-semibold" : "min-w-0 flex-1 truncate"}>{label}</span>
				{unread > 0 && (
					<span className="shrink-0 text-xs font-semibold tabular-nums text-text-secondary">{unread > 999 ? "999+" : unread}</span>
				)}
			</DropdownMenuItem>
		);
	};

	return (
		<div ref={box}>
			{searchable && (
				<div className="relative p-1">
					<Search size={14} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-text-tertiary" aria-hidden />
					<input
						ref={input}
						// Not on a phone, where it would open the keyboard over the list.
						autoFocus={!window.matchMedia("(pointer: coarse)").matches}
						value={query}
						onChange={(e) => setQuery(e.target.value)}
						placeholder="Find a mailbox"
						aria-label="Find a mailbox by address or domain"
						autoCapitalize="none"
						autoComplete="off"
						spellCheck={false}
						className="h-8 w-full rounded-[6px] border border-border bg-card pl-7 pr-2 text-[13px] text-text-primary outline-none placeholder:text-text-tertiary focus:ring-2 focus:ring-text-primary/15 touch:h-11"
					/>
				</div>
			)}
			<div className="max-h-[min(420px,55dvh)] overflow-y-auto">
				{pinned.length > 0 && (
					<>
						<p className="px-2 pb-1 pt-1.5 text-xs font-medium text-text-tertiary">Pinned</p>
						{pinned.map((m) => item(m, groups.length > 1 ? `${mailboxName(m)} · ${groupOf.get(m.id)?.label}` : mailboxName(m)))}
					</>
				)}
				{results.map((group) => (
					<div key={group.domain} role="group" aria-label={group.domain}>
						<p title={group.domain} className="flex items-center gap-2 px-2 pb-1 pt-2 text-xs font-medium text-text-secondary">
							<DomainPicture group={group} className="h-4 w-4 rounded-[5px] text-[10px]" />
							<span className="truncate">{group.label}</span>
						</p>
						{group.mailboxes.map((m) => item(m, mailboxName(m)))}
					</div>
				))}
				{results.length === 0 && <p className="px-2 py-3 text-sm text-text-secondary">No mailbox matches.</p>}
			</div>
		</div>
	);
}

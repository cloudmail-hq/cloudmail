import { ChevronDown, MoreHorizontal, Palette, Search, X } from "lucide-react";
import { useMemo, useState } from "react";
import { useNavigate } from "react-router";
import DomainLookDialog from "~/components/mail/DomainLookDialog";
import { DomainPicture } from "~/components/mail/MailboxPicture";
import MailboxLookDialog from "~/components/mail/MailboxLookDialog";
import MailboxTile from "~/components/mail/MailboxTile";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import { pinnedMailboxes, useMailboxListStore } from "~/hooks/useMailboxListStore";
import { useMailboxVisibilityStore } from "~/hooks/useMailboxVisibilityStore";
import { confirmAction } from "~/lib/confirm";
import { useMailboxGroups } from "~/hooks/useMailboxPictures";
import { filterGroups, MAILBOX_SEARCH_FROM, unreadIn } from "~/lib/mailbox-groups";
import { canHideMailbox, isMailboxHidden, visibleMailboxes } from "~/lib/mailbox-visibility";
import { cn } from "~/lib/utils";
import { useDomains } from "~/queries/domains";
import { useCanManageMailbox, useDeleteMailbox } from "~/queries/mailboxes";
import { useInboxUnread } from "~/queries/products";
import type { Mailbox } from "~/types";

const GRID = "divide-y divide-border sm:grid sm:grid-cols-2 sm:gap-2 sm:divide-y-0 lg:grid-cols-3 xl:grid-cols-4";

/**
 * Every mailbox, grouped by domain: pinned ones first, then a section per
 * domain that folds. Search and the domain buttons appear once there are enough
 * mailboxes to look for one.
 */
export default function MailboxDirectory({ mailboxes, isAdmin }: { mailboxes: Mailbox[]; isAdmin: boolean }) {
	const navigate = useNavigate();
	const { hiddenMailboxIds, toggle, showAll } = useMailboxVisibilityStore();
	const { pinnedIds, folded, togglePin, toggleFold } = useMailboxListStore();
	const { data: unreadByMailbox } = useInboxUnread();
	const deleteMailbox = useDeleteMailbox();
	const [query, setQuery] = useState("");
	const [domain, setDomain] = useState<string | null>(null);
	const [editing, setEditing] = useState<string | null>(null);
	const [editingSite, setEditingSite] = useState<string | null>(null);
	const canManage = useCanManageMailbox();
	const edited = mailboxes.find((m) => m.id === editing);

	const groups = useMailboxGroups(mailboxes);
	// The domains list is admin-only; for everyone else the menus stay hidden.
	const { data: domainData } = useDomains({ enabled: isAdmin });
	const domainOf = useMemo(
		() => new Map((domainData?.domains ?? []).map((d) => [d.hostname, d] as const)),
		[domainData],
	);
	const editedSite = editingSite ? groups.find((g) => g.domain === editingSite) : undefined;
	const groupOf = useMemo(
		() => new Map(groups.flatMap((g) => g.mailboxes.map((m) => [m.id, g] as const))),
		[groups],
	);
	const shown = visibleMailboxes(mailboxes, hiddenMailboxIds);
	const hiddenCount = mailboxes.length - shown.length;

	const searchable = mailboxes.length >= MAILBOX_SEARCH_FROM;
	const search = searchable ? query.trim() : "";
	// A domain whose last mailbox was just deleted must not leave the page empty.
	const only = searchable && groups.some((g) => g.domain === domain) ? domain : null;
	const sections = filterGroups(only ? groups.filter((g) => g.domain === only) : groups, search);
	const found = sections.reduce((n, g) => n + g.mailboxes.length, 0);
	const pinned = search || only ? [] : pinnedMailboxes(mailboxes, pinnedIds);

	const tile = (box: Mailbox, domainLabel?: string) => (
		<MailboxTile
			key={box.id}
			mailbox={box}
			color={groupOf.get(box.id)?.color ?? "#4F46E5"}
			domainLabel={domainLabel}
			pinned={pinnedIds.includes(box.id.toLowerCase())}
			hidden={isMailboxHidden(hiddenMailboxIds, box.id)}
			canHide={canHideMailbox(hiddenMailboxIds, mailboxes, box.id)}
			canDelete={isAdmin}
			canManage={canManage(box.id)}
			onChangeLook={() => setEditing(box.id)}
			onTogglePin={() => togglePin(box.id)}
			onToggleHidden={() => toggle(mailboxes, box.id)}
			onDelete={async () => {
				const ok = await confirmAction({
					title: `Delete ${box.email}?`,
					description: "Every message, draft and attachment in it is removed. This cannot be undone.",
					confirmLabel: "Delete mailbox",
				});
				if (ok) deleteMailbox.mutate(box.id);
			}}
		/>
	);

	return (
		<>
			{searchable && (
				<div className="mb-5 space-y-2.5">
					<form
						role="search"
						onSubmit={(e) => {
							e.preventDefault();
							const first = sections[0]?.mailboxes[0];
							if (search && first) navigate(`/mail/${encodeURIComponent(first.id)}/inbox`);
						}}
						className="relative"
					>
						<Search size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-text-tertiary" aria-hidden />
						<input
							value={query}
							onChange={(e) => setQuery(e.target.value)}
							onKeyDown={(e) => {
								if (e.key === "Escape") setQuery("");
							}}
							placeholder="Find a mailbox"
							aria-label="Find a mailbox by address or domain"
							autoCapitalize="none"
							autoComplete="off"
							spellCheck={false}
							className="h-10 w-full rounded-[8px] border border-border bg-card pl-9 pr-10 text-sm text-text-primary outline-none placeholder:text-text-tertiary focus:ring-2 focus:ring-text-primary/15 touch:h-11"
						/>
						{query && (
							<button
								type="button"
								onClick={() => setQuery("")}
								aria-label="Clear search"
								className="absolute right-1 top-1/2 inline-flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-[6px] text-text-tertiary hover:text-text-primary"
							>
								<X size={15} aria-hidden />
							</button>
						)}
					</form>
					<p role="status" className="sr-only">
						{search ? `${found} mailbox${found === 1 ? "" : "es"} found` : ""}
					</p>
					{groups.length > 1 && (
						<div
							role="group"
							aria-label="Show one domain"
							className="no-scrollbar -mx-4 flex gap-1.5 overflow-x-auto px-4 sm:mx-0 sm:flex-wrap sm:px-0"
						>
							{[null, ...groups].map((g) => {
								const on = (g?.domain ?? null) === only;
								return (
									<button
										key={g?.domain ?? "all"}
										type="button"
										onClick={() => setDomain(g?.domain ?? null)}
										aria-pressed={on}
										title={g?.domain}
										className={cn(
											"inline-flex h-8 shrink-0 items-center rounded-[8px] px-3 text-[13px] font-medium touch:h-11",
											on ? "bg-accent text-accent-foreground" : "bg-bg-muted text-text-secondary hover:text-text-primary",
										)}
									>
										{g?.label ?? "All"}
									</button>
								);
							})}
						</div>
					)}
				</div>
			)}

			{/*
			  Hiding is a display preference and nothing else: a hidden mailbox
			  leaves the pane, the switcher and the unread total, and mail keeps
			  arriving in it.
			*/}
			{hiddenCount > 0 && (
				<div className="mb-4 flex items-center justify-between gap-3">
					<p className="text-xs text-text-tertiary">
						{hiddenCount} mailbox{hiddenCount === 1 ? " is" : "es are"} hidden from the dashboard.
					</p>
					<button
						type="button"
						onClick={showAll}
						className="shrink-0 rounded-[6px] border border-border bg-card px-2 py-1 text-[11px] font-medium text-text-secondary hover:bg-bg-muted"
					>
						Show all
					</button>
				</div>
			)}

			{pinned.length > 0 && (
				<section aria-label="Pinned" className="mb-6">
					<h2 className="mb-1 text-[15px] font-semibold text-text-primary sm:mb-2">Pinned</h2>
					<ul className={GRID}>
						{pinned.map((box) => tile(box, groups.length > 1 ? groupOf.get(box.id)?.label : undefined))}
					</ul>
				</section>
			)}

			{sections.map((group) => {
				// A search or a chosen domain asks to see what matches, folded or not.
				const foldable = groups.length > 1 && !search && !only;
				const open = !foldable || !folded.page.includes(group.domain);
				const unread = unreadIn(group.mailboxes.filter((m) => shown.includes(m)), unreadByMailbox);
				const heading = (
					<>
						<DomainPicture group={group} />
						<span className="min-w-0 truncate text-[15px] font-semibold text-text-primary">{group.title}</span>
						<span className="min-w-0 flex-1 truncate text-[13px] text-text-secondary">{group.domain}</span>
						{unread > 0 && (
							<span className="shrink-0 text-xs font-medium tabular-nums text-text-secondary">
								{unread.toLocaleString()} unread
							</span>
						)}
					</>
				);
				return (
					<section key={group.domain} aria-label={group.domain} className="mb-6">
						<div className="mb-1 flex items-center gap-1 sm:mb-2">
							<h2 className="min-w-0 flex-1">
								{foldable ? (
									<button
										type="button"
										onClick={() => toggleFold("page", group.domain)}
										aria-expanded={open}
										className="flex min-h-9 w-full items-center gap-2.5 rounded-[8px] text-left outline-none focus-visible:ring-2 focus-visible:ring-ring touch:min-h-11"
									>
										{heading}
										<ChevronDown size={16} className={cn("shrink-0 text-text-tertiary", !open && "-rotate-90")} aria-hidden />
									</button>
								) : (
									<span className="flex min-h-9 items-center gap-2.5">{heading}</span>
								)}
							</h2>
							{isAdmin && domainOf.has(group.domain) && (
								<DropdownMenu>
									<DropdownMenuTrigger asChild>
										<button
											type="button"
											aria-label={`Actions for ${group.domain}`}
											className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-[6px] text-text-tertiary hover:bg-bg-muted hover:text-text-primary touch:h-11 touch:w-11"
										>
											<MoreHorizontal size={16} aria-hidden />
										</button>
									</DropdownMenuTrigger>
									<DropdownMenuContent align="end" className="w-52">
										<DropdownMenuItem onClick={() => setEditingSite(group.domain)} className="cursor-pointer">
											<Palette aria-hidden />
											Site icon and colour
										</DropdownMenuItem>
									</DropdownMenuContent>
								</DropdownMenu>
							)}
						</div>
						{open && <ul className={GRID}>{group.mailboxes.map((box) => tile(box))}</ul>}
					</section>
				);
			})}

			{edited && (
				<MailboxLookDialog
					key={edited.id}
					mailbox={edited}
					color={groupOf.get(edited.id)?.color ?? "#4F46E5"}
					onClose={() => setEditing(null)}
				/>
			)}

			{editedSite && domainOf.has(editedSite.domain) && (
				<DomainLookDialog
					key={editedSite.domain}
					group={editedSite}
					domainId={editedSite.domain}
					look={domainOf.get(editedSite.domain)!.look}
					onClose={() => setEditingSite(null)}
				/>
			)}

			{sections.length === 0 && (
				<div className="py-12 text-center">
					<p className="text-sm text-text-secondary">No mailbox matches "{query.trim()}".</p>
				</div>
			)}
		</>
	);
}

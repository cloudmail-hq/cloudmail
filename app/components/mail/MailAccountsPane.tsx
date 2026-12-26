import { Link, useNavigate } from "react-router";
import {
	ChevronDown,
	Inboxes as Layers,
	PencilCompose as PenSquare,
	SettingsGear as Settings2,
} from "~/components/icons/zero";
import { composerPreloadProps } from "~/components/lazy";
import MailboxPicture, { DomainPicture } from "~/components/mail/MailboxPicture";
import { ModulePane, ModulePaneRow } from "~/components/ModuleBar";
import { useLastMailboxStore } from "~/hooks/useLastMailboxStore";
import { pinnedMailboxes, useMailboxListStore } from "~/hooks/useMailboxListStore";
import { useMailboxVisibilityStore } from "~/hooks/useMailboxVisibilityStore";
import { useUIStore } from "~/hooks/useUIStore";
import { useZoneStore } from "~/hooks/useZoneStore";
import { MANAGE_MAILBOXES_PATH, mailHref, mailTarget, totalUnread } from "~/lib/app-nav";
import { groupMailboxes, mailboxName, unreadIn } from "~/lib/mailbox-groups";
import { visibleMailboxes } from "~/lib/mailbox-visibility";
import { useMailboxes } from "~/queries/mailboxes";
import type { Mailbox } from "~/types";
import { useInboxUnread, useProducts } from "~/queries/products";
import { cn } from "~/lib/utils";

/**
 * Mail's pane on the pages that span mailboxes (the mailbox list, All inboxes,
 * search across inboxes): every inbox at the top, then the pinned mailboxes,
 * then each domain with its mailboxes and their unread counts. A domain folds.
 * Outlook's account list at the head of the folder pane, in the same 208px slot
 * as a mailbox's own folder pane.
 *
 * Its head matches `MailSidebar`'s: an account card, then Compose, at the same
 * size and position, so moving between a mailbox and these pages changes the
 * list in the pane and nothing else.
 */
export default function MailAccountsPane({ active }: { active: "all" | "manage" | "search" }) {
	const navigate = useNavigate();
	const { selectedZone } = useZoneStore();
	const { data: mailboxes = [] } = useMailboxes(selectedZone?.domain);
	const hidden = useMailboxVisibilityStore((s) => s.hiddenMailboxIds);
	const lastMailboxId = useLastMailboxStore((s) => s.lastMailboxId);
	const startCompose = useUIStore((s) => s.startCompose);
	const { data: unreadByMailbox } = useInboxUnread();
	const visible = visibleMailboxes(mailboxes, hidden);
	const target = mailTarget(lastMailboxId, mailboxes);
	const { data: products } = useProducts();
	const { pinnedIds, folded, toggleFold } = useMailboxListStore();
	const groups = groupMailboxes(visible, products);
	const groupOf = new Map(groups.flatMap((g) => g.mailboxes.map((m) => [m.id, g] as const)));
	const pinned = pinnedMailboxes(visible, pinnedIds);

	const row = (m: Mailbox, label: string) => (
		<li key={m.id}>
			<ModulePaneRow
				link={{ label, to: `/mail/${encodeURIComponent(m.id)}/inbox`, count: unreadIn([m], unreadByMailbox) }}
				title={m.email}
				picture={<MailboxPicture mailbox={m} color={groupOf.get(m.id)?.color ?? "#4F46E5"} size="sm" />}
				className="pl-2"
			/>
		</li>
	);

	const header = (
		<>
			{/* Same box as the mailbox switcher in `MailSidebar`. */}
			<div className="shrink-0 px-2.5 pt-2.5">
				<div className="flex w-full items-center gap-2 rounded-[8px] border border-border bg-card px-2.5 py-2">
					<Layers size={14} className="shrink-0 text-violet" aria-hidden />
					<span className="min-w-0 flex-1">
						<span className="block truncate text-xs font-semibold text-text-primary">All mailboxes</span>
						<span className="block truncate text-[11px] font-light text-text-tertiary">
							{visible.length} mailbox{visible.length === 1 ? "" : "es"}
							{groups.length === 1 ? ` on ${groups[0].domain}` : groups.length > 1 ? `, ${groups.length} domains` : ""}
						</span>
					</span>
				</div>
			</div>
			<div className="shrink-0 px-2.5 py-2.5">
				<button
					type="button"
					disabled={!target}
					onClick={() => {
						if (!target) return;
						navigate(mailHref(target));
						startCompose();
					}}
					{...composerPreloadProps}
					className="flex h-10 w-full items-center justify-center gap-2 rounded-[8px] bg-accent px-3 text-[13px] font-semibold text-accent-foreground shadow-sm transition-colors hover:bg-accent-hover disabled:opacity-60"
				>
					<PenSquare size={14} />
					Compose
				</button>
			</div>
		</>
	);

	return (
		<ModulePane
			title="Mail"
			navLabel="Mailboxes"
			header={header}
			links={[
				{
					id: "all",
					label: "All inboxes",
					to: "/mail/all/inbox",
					icon: Layers,
					count: totalUnread(unreadByMailbox, hidden),
					active: active === "all",
				},
			]}
			footer={
				<ModulePaneFooterLink />
			}
		>
			{pinned.length > 0 && (
				<>
					<p className="px-2.5 pb-1 pt-3 text-xs font-medium text-text-tertiary">Pinned</p>
					{/* With the domain's name: a pin has no heading above it to say which "support" it is. */}
					<ul className="space-y-0.5">
						{pinned.map((m) => row(m, groups.length > 1 ? `${mailboxName(m)} · ${groupOf.get(m.id)?.label}` : mailboxName(m)))}
					</ul>
				</>
			)}
			{groups.map((group) => {
				// One domain is not a group: nothing to fold or tell apart.
				const only = groups.length === 1;
				const open = only || !folded.pane.includes(group.domain);
				const unread = unreadIn(group.mailboxes, unreadByMailbox);
				return (
					<div key={group.domain} className="pt-2">
						{!only && (
							<button
								type="button"
								onClick={() => toggleFold("pane", group.domain)}
								aria-expanded={open}
								title={group.domain}
								className="flex h-8 w-full items-center gap-2.5 rounded-[6px] pl-2 pr-1 text-left text-[13px] font-semibold text-text-primary hover:bg-bg-muted"
							>
								<DomainPicture group={group} className="h-5 w-5 rounded-[6px] text-[11px]" />
								<span className="min-w-0 flex-1 truncate">{group.label}</span>
								{/* Open, each mailbox shows its own count; the sum is for a folded one. */}
								{!open && unread > 0 && (
									<span className="shrink-0 text-xs tabular-nums">
										{unread > 999 ? "999+" : unread}
										<span className="sr-only"> unread</span>
									</span>
								)}
								<ChevronDown size={13} className={cn("shrink-0 text-text-tertiary", !open && "-rotate-90")} aria-hidden />
							</button>
						)}
						{open && <ul className="space-y-0.5">{group.mailboxes.map((m) => row(m, mailboxName(m)))}</ul>}
					</div>
				);
			})}
		</ModulePane>
	);
}

/** Mailbox management at the foot, where a mailbox's own pane has its settings. */
function ModulePaneFooterLink() {
	return (
		<Link
			to={MANAGE_MAILBOXES_PATH}
			// Plain, like "Mailbox settings" in a mailbox's pane: a way out, not a place.
			className="flex h-8 w-full items-center gap-3 rounded-[6px] px-2.5 text-[13px] text-text-secondary hover:bg-bg-muted hover:text-text-primary"
		>
			<Settings2 size={15} className="shrink-0" aria-hidden />
			Manage mailboxes
		</Link>
	);
}

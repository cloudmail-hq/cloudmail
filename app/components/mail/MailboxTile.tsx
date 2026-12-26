import { useQuery } from "@tanstack/react-query";
import { Eye, EyeOff, MoreHorizontal, Palette, Pin, PinOff, Settings2, Trash2 } from "lucide-react";
import { Link } from "react-router";
import MailboxPicture from "~/components/mail/MailboxPicture";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import { localPart, mailboxName } from "~/lib/mailbox-groups";
import { cn } from "~/lib/utils";
import api from "~/services/api";
import type { Mailbox } from "~/types";

/**
 * Sends that failed or have no known outcome, and the unread count.
 *
 * Its own query per mailbox, because these counts live in per-mailbox Durable
 * Objects and no endpoint adds them up. `/state` is two single-row reads, which
 * is what makes that acceptable.
 */
function MailboxCounts({ mailboxId }: { mailboxId: string }) {
	const { data } = useQuery({
		queryKey: ["mailbox-state", mailboxId],
		queryFn: () => api.getMailboxState(mailboxId),
		// Cheap, but not so cheap it should refetch on every focus change while
		// the user reads down a list of a dozen mailboxes.
		staleTime: 30_000,
	});
	const unread = data?.inboxUnread ?? 0;
	const unconfirmed = data?.sendsUnconfirmed ?? 0;
	const failed = data?.sendsFailed ?? 0;

	return (
		<>
			{failed > 0 && (
				<span
					title="These couldn't be sent. Open the mailbox to see why."
					className="shrink-0 rounded-full border border-destructive/40 bg-destructive/5 px-1.5 py-0.5 text-[11px] font-semibold tabular-nums text-destructive"
				>
					{failed > 99 ? "99+" : failed} not sent
				</span>
			)}
			{unconfirmed > 0 && (
				<span
					title="We don't know if these were sent. Open the mailbox to decide."
					className="shrink-0 rounded-full border border-warning-border bg-warning-bg px-1.5 py-0.5 text-[11px] font-semibold tabular-nums text-warning-text"
				>
					{unconfirmed > 99 ? "99+" : unconfirmed} not confirmed
				</span>
			)}
			{unread > 0 && (
				<span className="shrink-0 rounded-full bg-accent-subtle px-1.5 py-0.5 text-[11px] font-semibold tabular-nums text-accent-subtle-fg">
					{unread > 999 ? "999+" : unread}
					<span className="sr-only"> unread</span>
				</span>
			)}
		</>
	);
}

/**
 * One mailbox on the Mailboxes page: a card in a grid from `sm`, a plain row on
 * a phone, where a card inside the page would take width from the name.
 *
 * The whole tile is a link, so it opens in a new tab like any other. The menu
 * sits above it.
 */
export default function MailboxTile({
	mailbox,
	color,
	domainLabel,
	pinned,
	hidden,
	canHide,
	canDelete,
	canManage,
	onTogglePin,
	onToggleHidden,
	onDelete,
	onChangeLook,
}: {
	mailbox: Mailbox;
	color: string;
	/** Under the name, where no heading above says which domain this is. */
	domainLabel?: string;
	pinned: boolean;
	hidden: boolean;
	canHide: boolean;
	canDelete: boolean;
	canManage: boolean;
	onTogglePin: () => void;
	onToggleHidden: () => void;
	onDelete: () => void;
	onChangeLook: () => void;
}) {
	// Under an internal name, the address it stands for.
	const detail = [mailbox.look?.name && localPart(mailbox.email), domainLabel, hidden && "Hidden"].filter(Boolean).join(" · ");
	const path = `/mail/${encodeURIComponent(mailbox.id)}`;
	return (
		<li
			className={cn(
				"group relative flex min-w-0 items-center gap-3 py-2.5 transition-colors",
				"sm:rounded-[10px] sm:border sm:border-border sm:bg-card sm:p-2.5 sm:hover:bg-bg-subtle",
			)}
		>
			<Link
				to={`${path}/inbox`}
				title={mailbox.email}
				className={cn(
					"flex min-w-0 flex-1 items-center gap-3 outline-none after:absolute after:inset-0 after:rounded-[10px] focus-visible:after:ring-2 focus-visible:after:ring-ring",
					hidden && "opacity-55",
				)}
			>
				<MailboxPicture mailbox={mailbox} color={color} />
				<span className="min-w-0 flex-1">
					<span aria-hidden className="block truncate text-sm font-semibold text-text-primary">
						{mailboxName(mailbox)}
					</span>
					<span className="sr-only">{[mailbox.look?.name, mailbox.email].filter(Boolean).join(", ")}</span>
					{detail && (
						<span aria-hidden={!hidden} className="block truncate text-xs text-text-secondary">
							{detail}
						</span>
					)}
				</span>
			</Link>
			<MailboxCounts mailboxId={mailbox.id} />
			<DropdownMenu>
				<DropdownMenuTrigger asChild>
					<button
						type="button"
						aria-label={`Actions for ${mailbox.email}`}
						className="relative z-[1] -ml-1.5 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-[6px] text-text-tertiary hover:bg-bg-muted hover:text-text-primary touch:h-11 touch:w-11"
					>
						<MoreHorizontal size={16} aria-hidden />
					</button>
				</DropdownMenuTrigger>
				<DropdownMenuContent align="end" className="w-56">
					<DropdownMenuItem onClick={onTogglePin} className="cursor-pointer">
						{pinned ? <PinOff aria-hidden /> : <Pin aria-hidden />}
						{pinned ? "Unpin" : "Pin to the top"}
					</DropdownMenuItem>
					{canManage && (
						<DropdownMenuItem onClick={onChangeLook} className="cursor-pointer">
							<Palette aria-hidden />
							Picture and name
						</DropdownMenuItem>
					)}
					<DropdownMenuItem disabled={!canHide} onClick={onToggleHidden} className="cursor-pointer">
						{hidden ? <Eye aria-hidden /> : <EyeOff aria-hidden />}
						{hidden ? "Show on the dashboard" : "Hide from the dashboard"}
					</DropdownMenuItem>
					{!canHide && (
						<p className="px-2 pb-1.5 text-xs text-text-tertiary">At least one mailbox has to stay visible.</p>
					)}
					<DropdownMenuItem asChild className="cursor-pointer">
						<Link to={`${path}/settings`}>
							<Settings2 aria-hidden />
							Mailbox settings
						</Link>
					</DropdownMenuItem>
					{canDelete && (
						<>
							<DropdownMenuSeparator />
							<DropdownMenuItem
								onClick={onDelete}
								className="cursor-pointer text-destructive focus:text-destructive"
							>
								<Trash2 aria-hidden />
								Delete mailbox
							</DropdownMenuItem>
						</>
					)}
				</DropdownMenuContent>
			</DropdownMenu>
		</li>
	);
}

/**
 * Contacts: list, search and edit one mailbox's address book, with "New
 * contact" and `?add=<address>&name=<name>` for "Add to contacts" links from a
 * message or the People page. The same cards sync to contacts apps over
 * CardDAV.
 */

import { useEffect, useMemo, useState } from "react";
import { useNavigate, useSearchParams } from "react-router";
import { useUIStore } from "~/hooks/useUIStore";
import { mailHref } from "~/lib/app-nav";
import { ArrowLeft, BookUser, Mail, Phone, Plus, Search, Trash2, X } from "lucide-react";
import DashboardLayout from "~/components/DashboardLayout";
import { ModuleBar } from "~/components/ModuleBar";
import ContactForm, { type ContactSeed } from "~/components/calendar/ContactForm";
import MailboxPicker, { usePageMailbox } from "~/components/calendar/MailboxPicker";
import { PRIMARY_BUTTON_CLASS, SETTINGS_INPUT_CLASS } from "~/components/settings/settings-ui";
import SenderAvatar from "~/components/mail/SenderAvatar";
import { cn } from "~/lib/utils";
import { confirmAction } from "~/lib/confirm";
import { toast } from "~/lib/toast";
import { BULK_CONTACT_DELETE_MAX, useContacts, useDeleteContacts } from "~/queries/calendar";
import type { ContactView } from "../../shared/calendar-api";

export function meta() {
	return [{ title: "Contacts" }];
}

/**
 * The detail pane. `contact` is the copy the panel was opened with (a saved
 * one included), so it shows even when the loaded list does not hold it: a
 * search it does not match, or a page not fetched yet.
 */
type Panel = { kind: "none" } | { kind: "view"; id: string; contact?: ContactView } | { kind: "edit"; id: string; contact?: ContactView } | { kind: "new"; seed?: ContactSeed };

/**
 * The same round picture the mail list shows for this address (SenderAvatar):
 * a drawn face, with initials underneath while it loads or when pictures are
 * off. A contact card is not an authenticated message, so no logo or photo.
 */
function Avatar({ c }: { c: ContactView }) {
	return <SenderAvatar address={c.emails[0]?.value ?? ""} name={c.fn} verified={false} className="h-8 w-8 text-[11px]" />;
}

/** An icon button in the selection bar. */
function BarButton({ label, onClick, disabled, danger, children }: { label: string; onClick: () => void; disabled?: boolean; danger?: boolean; children: React.ReactNode }) {
	return (
		<button
			type="button"
			onClick={onClick}
			disabled={disabled}
			title={label}
			aria-label={label}
			className={cn(
				"inline-flex h-7 w-7 items-center justify-center rounded-[6px] text-text-secondary transition-colors disabled:opacity-40 touch:h-11 touch:w-11",
				danger ? "hover:bg-destructive/10 hover:text-destructive" : "hover:bg-bg-muted hover:text-text-primary",
			)}
		>
			{children}
		</button>
	);
}

export default function ContactsPage() {
	const { mailboxId, mailboxes, setMailbox, loading } = usePageMailbox();
	const [params, setParams] = useSearchParams();
	const [query, setQuery] = useState("");
	const [debounced, setDebounced] = useState("");
	const [panel, setPanel] = useState<Panel>({ kind: "none" });
	// Ticked contacts, for the selection bar; another mailbox's book drops them.
	const [checked, setChecked] = useState<Set<string>>(new Set());
	const deleteMany = useDeleteContacts();
	// Another mailbox's book: the open contact is not in it.
	const [panelMailbox, setPanelMailbox] = useState(mailboxId);
	if (panelMailbox !== mailboxId) {
		setPanelMailbox(mailboxId);
		if (panel.kind === "view" || panel.kind === "edit") setPanel({ kind: "none" });
		if (checked.size > 0) setChecked(new Set());
	}
	const navigate = useNavigate();
	const startCompose = useUIStore((s) => s.startCompose);

	useEffect(() => {
		const t = setTimeout(() => setDebounced(query.trim()), 200);
		return () => clearTimeout(t);
	}, [query]);

	// "Add to contacts" from a message or the People page.
	useEffect(() => {
		const add = params.get("add");
		if (!add) return;
		setPanel({ kind: "new", seed: { email: add, fn: params.get("name") ?? undefined } });
		const next = new URLSearchParams(params);
		next.delete("add");
		next.delete("name");
		setParams(next, { replace: true });
	}, [params, setParams]);

	const { data, isLoading, isError, error, hasNextPage, fetchNextPage, isFetchingNextPage } = useContacts(mailboxId ?? undefined, debounced);
	const contacts = useMemo(() => data?.pages.flatMap((p) => p.contacts) ?? [], [data]);
	const total = data?.pages.at(-1)?.total ?? 0;
	const selectedId = panel.kind === "view" || panel.kind === "edit" ? panel.id : null;
	const kept = panel.kind === "view" || panel.kind === "edit" ? panel.contact : undefined;
	// The list's copy when it has one (it is refreshed after a save), else the one the panel kept.
	const selected = useMemo(() => contacts.find((c) => c.id === selectedId) ?? (kept?.id === selectedId ? kept : null) ?? null, [contacts, selectedId, kept]);

	const detail = (() => {
		if (!mailboxId) return null;
		if (panel.kind === "new") {
			return (
				<div className="px-4 py-3 md:py-4">
					<h2 className="mb-3 text-[15px] font-semibold text-text-primary">New contact</h2>
					<ContactForm mailboxId={mailboxId} contact={null} seed={panel.seed} onDone={(saved) => setPanel(saved ? { kind: "view", id: saved.id, contact: saved } : { kind: "none" })} />
				</div>
			);
		}
		if (panel.kind === "edit" && selected) {
			return (
				<div className="px-4 py-3 md:py-4">
					<h2 className="mb-3 text-[15px] font-semibold text-text-primary">Edit contact</h2>
					<ContactForm mailboxId={mailboxId} contact={selected} onDone={(saved) => setPanel(saved ? { kind: "view", id: saved.id, contact: saved } : { kind: "none" })} />
				</div>
			);
		}
		if (panel.kind === "view" && selected) {
			return (
				<div className="space-y-4 px-4 py-3 md:py-4">
					<div className="flex items-center gap-3">
						<Avatar c={selected} />
						<div className="min-w-0 flex-1">
							<h2 className="truncate text-[17px] font-semibold text-text-primary">{selected.fn || selected.emails[0]?.value}</h2>
							{(selected.title || selected.org) && <p className="truncate text-sm text-text-secondary">{[selected.title, selected.org].filter(Boolean).join(", ")}</p>}
						</div>
						<button type="button" className="text-sm font-medium text-accent hover:underline" onClick={() => setPanel({ kind: "edit", id: selected.id, contact: selected })}>
							Edit
						</button>
					</div>
					<ul className="space-y-1.5 text-sm md:pl-11">
						{selected.emails.map((e) => (
							<li key={e.value} className="flex items-center gap-2">
								<Mail size={13} className="text-text-tertiary" aria-hidden />
								<button
									type="button"
									className="text-accent hover:underline"
									onClick={() => {
										navigate(mailHref(mailboxId));
										startCompose({ mode: "new", originalEmail: null, prefill: { to: e.value } });
									}}
								>
									{e.value}
								</button>
								{e.types.length > 0 && <span className="text-[11px] text-text-tertiary">{e.types.join(", ")}</span>}
							</li>
						))}
						{selected.phones.map((p) => (
							<li key={p.value} className="flex items-center gap-2">
								<Phone size={13} className="text-text-tertiary" aria-hidden />
								<a className="text-text-primary hover:underline" href={`tel:${p.value.replace(/[^\d+]/g, "")}`}>
									{p.value}
								</a>
								{p.types.length > 0 && <span className="text-[11px] text-text-tertiary">{p.types.join(", ")}</span>}
							</li>
						))}
					</ul>
					{selected.note && <p className="whitespace-pre-wrap text-sm text-text-secondary md:pl-11">{selected.note}</p>}
				</div>
			);
		}
		return (
			<div className="flex h-full flex-col items-center justify-center gap-3 px-8 text-center">
				<span className="flex h-11 w-11 items-center justify-center rounded-full bg-accent-subtle text-accent-subtle-fg" aria-hidden>
					<BookUser size={20} />
				</span>
				<p className="text-base font-semibold text-text-primary">Your contacts</p>
				<p className="max-w-[320px] text-sm text-text-secondary">
					Pick someone, or add a contact. They sync to Apple Contacts, Thunderbird and Android over CardDAV with an app password.
				</p>
			</div>
		);
	})();

	const showDetail = panel.kind !== "none";

	// Only ticks on loaded rows count; a search can hide ticked ones. Offset
	// pages can repeat a contact at the boundary, so each id counts once.
	const seen = new Set<string>();
	const ticked = contacts.filter((c) => checked.has(c.id) && !seen.has(c.id) && (seen.add(c.id), true));
	const allTicked = contacts.length > 0 && contacts.every((c) => checked.has(c.id));
	const toggle = (id: string) =>
		setChecked((prev) => {
			const next = new Set(prev);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});
	const tickedAddresses = ticked.map((c) => c.emails[0]?.value).filter((v): v is string => !!v);
	const deleteTicked = async () => {
		if (!mailboxId || ticked.length === 0) return;
		// One action deletes at most BULK_CONTACT_DELETE_MAX; the rest stay ticked.
		const batch = ticked.slice(0, BULK_CONTACT_DELETE_MAX);
		const n = batch.length;
		const left = ticked.length - n;
		const ok = await confirmAction({
			title: n === 1 ? `Delete ${batch[0].fn || batch[0].emails[0]?.value || "this contact"}?` : `Delete ${n} contacts?`,
			description: `They are removed from this address book and from every app that syncs it. Mail from them is kept.${left > 0 ? ` ${n} is the most one delete removes, so ${left} more stay selected.` : ""}`,
			confirmLabel: n === 1 ? "Delete contact" : `Delete ${n} contacts`,
		});
		if (!ok) return;
		const ids = batch.map((c) => c.id);
		const { deleted, failed } = await deleteMany.mutateAsync({ mailboxId, ids }).catch(() => ({ deleted: [] as string[], failed: ids.length }));
		// Only what was deleted leaves the selection; failures stay ticked to retry.
		setChecked((prev) => {
			const rest = new Set(prev);
			for (const id of deleted) rest.delete(id);
			return rest;
		});
		// The panel as it is now: a form opened while the delete ran, or one for
		// a contact that failed to delete, stays open.
		setPanel((p) => ((p.kind === "view" || p.kind === "edit") && deleted.includes(p.id) ? { kind: "none" } : p));
		if (failed > 0) toast.error(failed === ids.length ? "Could not delete the contacts." : `Could not delete ${failed} of ${ids.length} contacts.`);
	};

	return (
		<DashboardLayout fillViewport>
			{/*
			  From `md`, the list and the contact are two rounded panels on the
			  page colour, 8px in from the window and 8px apart, like Mail and
			  People. A phone keeps one flush surface.
			*/}
			<div className="flex min-h-0 w-full flex-1 flex-col bg-card md:bg-background">
				<ModuleBar label="Contacts" navLabel="Contacts" icon={BookUser} />
				<h1 className="sr-only">Contacts</h1>
				<div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2 md:border-b-0 md:px-2 md:pb-2 md:pt-0">
					<label className="relative order-last w-full min-w-0 sm:order-none sm:w-auto sm:flex-1">
						<Search size={14} className="pointer-events-none absolute left-2.5 top-2.5 text-text-tertiary" aria-hidden />
						<span className="sr-only">Search contacts</span>
						<input type="search" className={`${SETTINGS_INPUT_CLASS} pl-8`} placeholder="Search by name, address or phone" value={query} onChange={(e) => setQuery(e.target.value)} />
					</label>
					<MailboxPicker mailboxId={mailboxId} mailboxes={mailboxes} onChange={setMailbox} />
					<button type="button" className={PRIMARY_BUTTON_CLASS} disabled={!mailboxId} onClick={() => setPanel({ kind: "new" })}>
						<Plus size={14} aria-hidden /> New contact
					</button>
				</div>
				{isError && <p className="mx-3 mt-2 text-xs text-destructive md:mx-2 md:mb-2 md:mt-0">{(error as Error)?.message || "Could not load contacts."}</p>}
				{!loading && !mailboxId ? (
					<p className="p-4 text-sm text-text-secondary md:mx-2 md:mb-2 md:rounded-xl md:bg-card">You have no mailbox to keep contacts in yet.</p>
				) : (
					<div className="flex min-h-0 flex-1 md:gap-2 md:px-2 md:pb-2">
						<div className={cn("min-h-0 w-full shrink-0 overflow-y-auto bg-card md:w-[340px] md:rounded-xl", showDetail ? "hidden md:block" : "block")}>
							{isLoading ? (
								<p className="px-4 py-3 text-sm text-text-secondary">Loading…</p>
							) : contacts.length === 0 ? (
								<p className="px-4 py-3 text-sm text-text-secondary">{debounced ? "No contact matches." : "No contacts yet."}</p>
							) : (
								<>
									{ticked.length > 0 && (
										<div className="sticky top-0 z-20 flex items-center gap-1 border-b border-border bg-bg-subtle px-3 py-1.5 touch:py-0">
											<label className="flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center touch:h-11 touch:w-11">
												<input
													type="checkbox"
													checked={allTicked}
													onChange={() => setChecked(allTicked ? new Set() : new Set(contacts.map((c) => c.id)))}
													aria-label={allTicked ? "Deselect every contact" : "Select every contact shown"}
													className="h-4 w-4 cursor-pointer accent-violet"
												/>
											</label>
											<span className="mr-auto text-xs font-semibold text-text-primary" aria-live="polite">
												{ticked.length} selected
											</span>
											<BarButton
												label="Email selected"
												disabled={tickedAddresses.length === 0}
												onClick={() => {
													navigate(mailHref(mailboxId));
													startCompose({ mode: "new", originalEmail: null, prefill: { to: tickedAddresses.join(", ") } });
												}}
											>
												<Mail size={14} aria-hidden />
											</BarButton>
											<BarButton label="Delete selected" danger disabled={deleteMany.isPending} onClick={() => void deleteTicked()}>
												<Trash2 size={14} aria-hidden />
											</BarButton>
											<BarButton label="Clear selection" onClick={() => setChecked(new Set())}>
												<X size={14} aria-hidden />
											</BarButton>
										</div>
									)}
									<ul aria-label="Contacts" className="space-y-px px-1.5 py-1">
										{contacts.map((c) => {
											const isChecked = checked.has(c.id);
											const selecting = ticked.length > 0;
											const name = c.fn || c.emails[0]?.value || "Unnamed";
											return (
												<li
													key={c.id}
													className={cn(
														"group relative flex items-center gap-2.5 rounded-lg px-3 py-2 hover:bg-bg-muted",
														selectedId === c.id ? "bg-accent-subtle" : isChecked && "bg-accent-subtle/60",
													)}
												>
													{/*
													  Avatar and checkbox share one slot, as in the mail list:
													  the avatar at rest, the checkbox on hover or focus, and on
													  every row once anything is ticked.
													*/}
													<div className="group/slot relative z-10 flex h-8 w-8 shrink-0 items-center justify-center">
														<span className={cn("transition-opacity", selecting ? "opacity-0" : "group-hover:opacity-0 group-focus-within/slot:opacity-0")}>
															<Avatar c={c} />
														</span>
														<input
															id={`contact-check-${c.id}`}
															type="checkbox"
															checked={isChecked}
															onChange={() => toggle(c.id)}
															aria-label={`Select ${name}`}
															className={cn("absolute h-4 w-4 cursor-pointer accent-violet", !selecting && "opacity-0 transition-opacity group-hover:opacity-100 focus:opacity-100")}
														/>
														<label htmlFor={`contact-check-${c.id}`} aria-hidden className="absolute inset-0 block cursor-pointer touch:-inset-1.5" />
													</div>
													<button
														type="button"
														onClick={() => setPanel({ kind: "view", id: c.id })}
														aria-current={selectedId === c.id || undefined}
														// The hit area covers the row; the slot sits above it.
														className="min-w-0 flex-1 text-left outline-none after:absolute after:inset-0 after:content-[''] focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-violet/60"
													>
														<span className="block truncate text-sm font-medium text-text-primary">{name}</span>
														<span className="block truncate text-xs text-text-tertiary">{c.emails[0]?.value ?? c.org}</span>
													</button>
												</li>
											);
										})}
									</ul>
								</>
							)}
							{hasNextPage && (
								<div className="flex items-center justify-between gap-2 px-4 py-2 text-[11px] text-text-tertiary">
									<span>
										Showing {contacts.length} of {total}.
									</span>
									<button type="button" className="font-medium text-accent hover:underline disabled:opacity-50" disabled={isFetchingNextPage} onClick={() => void fetchNextPage()}>
										{isFetchingNextPage ? "Loading…" : "Show more"}
									</button>
								</div>
							)}
						</div>
						<div className={cn("min-w-0 flex-1 overflow-y-auto bg-card md:rounded-xl", showDetail ? "block" : "hidden md:block")}>
							{showDetail && (
								// A row of its own, so the arrow lines up with the content below.
								<div className="border-b border-border px-2 md:hidden">
									<button type="button" className="inline-flex h-11 items-center gap-1.5 rounded-[6px] px-2 text-sm font-medium text-text-secondary hover:bg-bg-muted hover:text-text-primary" onClick={() => setPanel({ kind: "none" })}>
										<ArrowLeft size={16} aria-hidden /> All contacts
									</button>
								</div>
							)}
							{detail}
						</div>
					</div>
				)}
			</div>
		</DashboardLayout>
	);
}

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
import { BookUser, Mail, Phone, Plus, Search } from "lucide-react";
import DashboardLayout from "~/components/DashboardLayout";
import { ModuleBar } from "~/components/ModuleBar";
import ContactForm, { type ContactSeed } from "~/components/calendar/ContactForm";
import MailboxPicker, { usePageMailbox } from "~/components/calendar/MailboxPicker";
import { PRIMARY_BUTTON_CLASS, SETTINGS_INPUT_CLASS } from "~/components/settings/settings-ui";
import SenderAvatar from "~/components/mail/SenderAvatar";
import { cn } from "~/lib/utils";
import { useContacts } from "~/queries/calendar";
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

export default function ContactsPage() {
	const { mailboxId, mailboxes, setMailbox, loading } = usePageMailbox();
	const [params, setParams] = useSearchParams();
	const [query, setQuery] = useState("");
	const [debounced, setDebounced] = useState("");
	const [panel, setPanel] = useState<Panel>({ kind: "none" });
	// Another mailbox's book: the open contact is not in it.
	const [panelMailbox, setPanelMailbox] = useState(mailboxId);
	if (panelMailbox !== mailboxId) {
		setPanelMailbox(mailboxId);
		if (panel.kind === "view" || panel.kind === "edit") setPanel({ kind: "none" });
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
				<div className="p-4 md:p-6">
					<h2 className="mb-3 text-[15px] font-semibold text-text-primary">New contact</h2>
					<ContactForm mailboxId={mailboxId} contact={null} seed={panel.seed} onDone={(saved) => setPanel(saved ? { kind: "view", id: saved.id, contact: saved } : { kind: "none" })} />
				</div>
			);
		}
		if (panel.kind === "edit" && selected) {
			return (
				<div className="p-4 md:p-6">
					<h2 className="mb-3 text-[15px] font-semibold text-text-primary">Edit contact</h2>
					<ContactForm mailboxId={mailboxId} contact={selected} onDone={(saved) => setPanel(saved ? { kind: "view", id: saved.id, contact: saved } : { kind: "none" })} />
				</div>
			);
		}
		if (panel.kind === "view" && selected) {
			return (
				<div className="space-y-4 p-4 md:p-6">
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
					<ul className="space-y-1.5 text-sm">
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
					{selected.note && <p className="whitespace-pre-wrap text-sm text-text-secondary">{selected.note}</p>}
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

	return (
		<DashboardLayout fillViewport>
			<div className="flex min-h-0 w-full flex-1 flex-col bg-card">
				<ModuleBar label="Contacts" navLabel="Contacts" icon={BookUser} />
				<h1 className="sr-only">Contacts</h1>
				<div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2 md:px-4">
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
				{isError && <p className="mx-3 mt-2 text-xs text-destructive">{(error as Error)?.message || "Could not load contacts."}</p>}
				{!loading && !mailboxId ? (
					<p className="p-6 text-sm text-text-secondary">You have no mailbox to keep contacts in yet.</p>
				) : (
					<div className="flex min-h-0 flex-1">
						<div className={cn("min-h-0 w-full shrink-0 overflow-y-auto border-r border-border md:w-[340px]", showDetail ? "hidden md:block" : "block")}>
							{isLoading ? (
								<p className="p-4 text-sm text-text-secondary">Loading…</p>
							) : contacts.length === 0 ? (
								<p className="p-4 text-sm text-text-secondary">{debounced ? "No contact matches." : "No contacts yet."}</p>
							) : (
								<ul aria-label="Contacts">
									{contacts.map((c) => (
										<li key={c.id}>
											<button
												type="button"
												onClick={() => setPanel({ kind: "view", id: c.id })}
												aria-current={selectedId === c.id || undefined}
												className={cn("flex w-full items-center gap-2.5 px-3 py-2 text-left hover:bg-bg-subtle", selectedId === c.id && "bg-bg-muted")}
											>
												<Avatar c={c} />
												<span className="min-w-0 flex-1">
													<span className="block truncate text-sm font-medium text-text-primary">{c.fn || c.emails[0]?.value || "Unnamed"}</span>
													<span className="block truncate text-xs text-text-tertiary">{c.emails[0]?.value ?? c.org}</span>
												</span>
											</button>
										</li>
									))}
								</ul>
							)}
							{hasNextPage && (
								<div className="flex items-center justify-between gap-2 px-3 py-2 text-[11px] text-text-tertiary">
									<span>
										Showing {contacts.length} of {total}.
									</span>
									<button type="button" className="font-medium text-accent hover:underline disabled:opacity-50" disabled={isFetchingNextPage} onClick={() => void fetchNextPage()}>
										{isFetchingNextPage ? "Loading…" : "Show more"}
									</button>
								</div>
							)}
						</div>
						<div className={cn("min-w-0 flex-1 overflow-y-auto", showDetail ? "block" : "hidden md:block")}>
							{showDetail && (
								<button type="button" className="m-3 text-xs font-medium text-text-secondary hover:text-text-primary md:hidden" onClick={() => setPanel({ kind: "none" })}>
									← All contacts
								</button>
							)}
							{detail}
						</div>
					</div>
				)}
			</div>
		</DashboardLayout>
	);
}

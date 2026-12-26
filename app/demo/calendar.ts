/**
 * The demo's calendars and contacts, held in memory like the mail.
 *
 * Events are iCalendar text and contacts are vCards, as on a real deployment,
 * and the same shared code reads and writes them (shared/calendar-events.ts,
 * shared/vcard.ts), so repeats, time zones, edits and answers behave as they
 * do in the product. What is in them at the start is in ./calendar-seed.ts.
 */

import type {
	CalendarInfo,
	ContactInputBody,
	ContactView,
	EventInputBody,
	EventView,
	OccurrenceView,
	RecipientSuggestion,
} from "../../shared/calendar-api";
import { buildCalendarObject, EventInputError, extractCalendarObject, occurrencesBetween, stripMethod } from "../../shared/calendar-events";
import { partstatFor, type ReplyStatus, setPartstat } from "../../shared/itip";
import { applyContactInput, parseVCard, summarizeVCard, writeVCard } from "../../shared/vcard";
import { type CalendarSeed, seedCalendars } from "./calendar-seed";
import { DemoError, demoId, type Row } from "./store";

const DAY = 86_400_000;
const BOOK_ID = "contacts";

interface StoredEvent {
	id: string;
	calendarId: string;
	ics: string;
	revision: number;
	updatedAt: string;
}

interface StoredContact {
	id: string;
	vcard: string;
	revision: number;
	updatedAt: string;
}

interface Collection {
	calendars: Omit<CalendarInfo, "count" | "syncToken">[];
	events: Map<string, StoredEvent>;
	contacts: Map<string, StoredContact>;
}

const iso = (ms: number) => new Date(ms).toISOString();

export class DemoCalendar {
	private boxes = new Map<string, Collection>();
	/** Invitation text by attachment file name, for the invitation mail in the seed. */
	readonly invitations: Map<string, string>;

	constructor(
		private clock: () => number,
		private timeZone: string,
		private directory: () => { address: string; name: string }[],
	) {
		const seed: CalendarSeed = seedCalendars(clock(), timeZone);
		this.invitations = seed.invitations;
		for (const [mailboxId, box] of Object.entries(seed.boxes)) {
			const c: Collection = { calendars: box.calendars.map((x, i) => ({ description: "", timezone: timeZone, isDefault: i === 0, ...x })), events: new Map(), contacts: new Map() };
			for (const e of box.events) {
				const id = demoId("evt");
				const { calendar_id, partstat, ...input } = e;
				c.events.set(id, { id, calendarId: calendar_id, ics: this.build(null, mailboxId, input, `${id}@northwind.example`, partstat), revision: 1, updatedAt: iso(clock() - DAY) });
			}
			for (const person of box.contacts) this.putContact(c, null, person, iso(clock() - 9 * DAY));
			this.boxes.set(mailboxId.toLowerCase(), c);
		}
	}

	private box(mailboxId: string): Collection {
		const key = mailboxId.toLowerCase();
		let c = this.boxes.get(key);
		if (!c) {
			c = { calendars: [{ id: "default", name: "Calendar", description: "", color: null, timezone: this.timeZone, isDefault: true }], events: new Map(), contacts: new Map() };
			this.boxes.set(key, c);
		}
		return c;
	}

	private build(base: string | null, mailboxId: string, body: EventInputBody & { organizer?: { email: string; name?: string } }, uid: string, partstat?: Record<string, ReplyStatus>): string {
		try {
			return buildCalendarObject(
				base,
				{
					summary: body.summary,
					description: body.description,
					location: body.location,
					start: body.start,
					end: body.end,
					allDay: body.all_day,
					timezone: body.timezone ?? (base ? undefined : this.timeZone),
					rrule: body.rrule,
					attendees: body.attendees?.map((a) => ({ ...a, ...(partstat?.[a.email] ? { partstat: partstat[a.email], rsvp: false } : {}) })),
					...(body.attendees?.length && !base ? { organizer: body.organizer ?? { email: mailboxId.toLowerCase() } } : {}),
				},
				uid,
				new Date(this.clock()),
				this.timeZone,
			);
		} catch (e) {
			if (e instanceof EventInputError) throw new DemoError(400, e.message);
			throw e;
		}
	}

	// ── calendars ───────────────────────────────────────────────────

	private info(c: Collection, cal: Collection["calendars"][number]): CalendarInfo {
		return { ...cal, syncToken: 1, count: [...c.events.values()].filter((e) => e.calendarId === cal.id).length };
	}

	calendars(mailboxId: string): CalendarInfo[] {
		const c = this.box(mailboxId);
		return c.calendars.map((cal) => this.info(c, cal));
	}

	createCalendar(mailboxId: string, body: Row): CalendarInfo {
		const c = this.box(mailboxId);
		const cal = {
			id: demoId("cal"),
			name: String(body.name ?? "").trim() || "Calendar",
			description: String(body.description ?? ""),
			color: typeof body.color === "string" ? body.color : null,
			timezone: String(body.timezone ?? this.timeZone),
			isDefault: false,
		};
		c.calendars.push(cal);
		return this.info(c, cal);
	}

	updateCalendar(mailboxId: string, id: string, body: Row): CalendarInfo {
		const c = this.box(mailboxId);
		const cal = c.calendars.find((x) => x.id === id);
		if (!cal) throw new DemoError(404, "No such calendar");
		if (typeof body.name === "string" && body.name.trim()) cal.name = body.name.trim();
		if (typeof body.color === "string" || body.color === null) cal.color = body.color;
		return this.info(c, cal);
	}

	deleteCalendar(mailboxId: string, id: string): void {
		const c = this.box(mailboxId);
		const at = c.calendars.findIndex((x) => x.id === id);
		if (at < 0) throw new DemoError(404, "No such calendar");
		if (c.calendars.length === 1) throw new DemoError(409, "A mailbox keeps at least one calendar", "last");
		c.calendars.splice(at, 1);
		for (const e of [...c.events.values()]) if (e.calendarId === id) c.events.delete(e.id);
		if (!c.calendars.some((x) => x.isDefault)) c.calendars[0].isDefault = true;
	}

	// ── events ──────────────────────────────────────────────────────

	private event(mailboxId: string, id: string): StoredEvent {
		const e = this.box(mailboxId).events.get(id);
		if (!e) throw new DemoError(404, "No such event");
		return e;
	}

	private view(e: StoredEvent): EventView {
		const read = extractCalendarObject(e.ics, this.timeZone);
		if (!read.ok) throw new DemoError(400, "The event could not be read.");
		const i = read.info;
		return {
			id: e.id,
			calendar_id: e.calendarId,
			uid: i.uid,
			etag: `"${e.id}-${e.revision}"`,
			summary: i.summary,
			location: i.location,
			description: i.description,
			start: iso(i.start.ms),
			end: iso(i.endMs),
			all_day: i.start.allDay,
			timezone: i.start.zone && !i.start.zone.startsWith("fixed:") ? i.start.zone : null,
			rrule: i.rrule,
			status: i.status,
			organizer: i.organizer,
			attendees: i.attendees,
			sequence: i.sequence,
			updated_at: e.updatedAt,
			ics: e.ics,
		};
	}

	occurrences(mailboxId: string, fromText: string | null, toText: string | null, calendarIds: string[] = []): { occurrences: OccurrenceView[]; truncated: boolean } {
		const from = fromText ? Date.parse(fromText) : this.clock() - 7 * DAY;
		const to = toText ? Date.parse(toText) : this.clock() + 31 * DAY;
		if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) throw new DemoError(400, "`from` and `to` must be ISO 8601 times, `from` first");
		const occurrences: OccurrenceView[] = [];
		for (const e of this.box(mailboxId).events.values()) {
			if (calendarIds.length && !calendarIds.includes(e.calendarId)) continue;
			const read = extractCalendarObject(e.ics, this.timeZone);
			if (!read.ok) continue;
			for (const o of occurrencesBetween(e.ics, from, to, this.timeZone)) {
				occurrences.push({
					event_id: e.id,
					calendar_id: e.calendarId,
					start: iso(o.start),
					end: iso(o.end),
					all_day: o.allDay,
					summary: o.summary,
					location: o.location,
					status: o.status,
					recurring: !!read.info.rrule,
					recurrence_id: iso(o.recurrenceId),
					modified: o.modified,
				});
			}
		}
		occurrences.sort((a, b) => a.start.localeCompare(b.start));
		return { occurrences: occurrences.slice(0, 2000), truncated: occurrences.length > 2000 };
	}

	getEvent(mailboxId: string, id: string): EventView {
		return this.view(this.event(mailboxId, id));
	}

	createEvent(mailboxId: string, body: EventInputBody): EventView {
		const c = this.box(mailboxId);
		const calendarId = body.calendar_id ?? c.calendars.find((x) => x.isDefault)!.id;
		if (!c.calendars.some((x) => x.id === calendarId)) throw new DemoError(404, "No such calendar or address book");
		const id = demoId("evt");
		const e = { id, calendarId, ics: this.build(null, mailboxId, body, `${id}@northwind.example`), revision: 1, updatedAt: iso(this.clock()) };
		c.events.set(id, e);
		return this.view(e);
	}

	updateEvent(mailboxId: string, id: string, body: EventInputBody): EventView {
		const e = this.event(mailboxId, id);
		e.ics = this.build(e.ics, mailboxId, body, this.view(e).uid);
		e.revision += 1;
		e.updatedAt = iso(this.clock());
		return this.view(e);
	}

	deleteEvent(mailboxId: string, id: string): void {
		this.event(mailboxId, id);
		this.box(mailboxId).events.delete(id);
	}

	// ── invitations ─────────────────────────────────────────────────

	private byUid(mailboxId: string, invitation: string): StoredEvent | undefined {
		const read = extractCalendarObject(invitation, this.timeZone);
		if (!read.ok) return undefined;
		return [...this.box(mailboxId).events.values()].find((e) => this.view(e).uid === read.info.uid);
	}

	/** The answer this mailbox gave to an invitation, read from its calendar copy. */
	answer(mailboxId: string, invitation: string): { status: string | null; event_id: string | null } {
		const stored = this.byUid(mailboxId, invitation);
		const status = stored ? partstatFor(stored.ics, invitation, mailboxId) : null;
		return { status: status && status !== "NEEDS-ACTION" ? status : null, event_id: stored?.id ?? null };
	}

	/** Put the invitation in the calendar with an answer. The organiser is never told: the demo sends nothing. */
	accept(mailboxId: string, invitation: string, status: ReplyStatus): string {
		const c = this.box(mailboxId);
		const stored = this.byUid(mailboxId, invitation);
		const base = stored?.ics ?? stripMethod(invitation);
		const ics = setPartstat(base, mailboxId, status) ?? base;
		const id = stored?.id ?? demoId("evt");
		c.events.set(id, { id, calendarId: stored?.calendarId ?? c.calendars.find((x) => x.isDefault)!.id, ics, revision: (stored?.revision ?? 0) + 1, updatedAt: iso(this.clock()) });
		return id;
	}

	// ── contacts ────────────────────────────────────────────────────

	private putContact(c: Collection, existing: StoredContact | null, body: ContactInputBody, at: string): StoredContact {
		const id = existing?.id ?? demoId("con");
		const card = applyContactInput(
			existing ? parseVCard(existing.vcard) : null,
			{
				fn: body.fn ?? (existing ? undefined : ""),
				givenName: body.given_name,
				familyName: body.family_name,
				org: body.org,
				title: body.title,
				emails: body.emails,
				phones: body.phones,
				note: body.note,
			},
			id,
			at,
		);
		const stored = { id, vcard: writeVCard(card), revision: (existing?.revision ?? 0) + 1, updatedAt: at };
		c.contacts.set(id, stored);
		return stored;
	}

	private contactView(stored: StoredContact): ContactView {
		const s = summarizeVCard(parseVCard(stored.vcard)!);
		return {
			id: stored.id,
			book_id: BOOK_ID,
			uid: s.uid ?? stored.id,
			etag: `"${stored.id}-${stored.revision}"`,
			fn: s.fn,
			given_name: s.givenName,
			family_name: s.familyName,
			org: s.org,
			title: s.title,
			emails: s.emails,
			phones: s.phones,
			note: s.note,
			updated_at: stored.updatedAt,
			vcard: stored.vcard,
		};
	}

	contacts(mailboxId: string, q: string, limit = 100, offset = 0): { contacts: ContactView[]; total: number } {
		const needle = q.trim().toLowerCase();
		const all = [...this.box(mailboxId).contacts.values()]
			.map((x) => this.contactView(x))
			.filter((x) => !needle || [x.fn, x.org, ...x.emails.map((e) => e.value), ...x.phones.map((p) => p.value)].some((v) => v.toLowerCase().includes(needle)))
			.sort((a, b) => a.fn.localeCompare(b.fn, undefined, { sensitivity: "base" }));
		return { contacts: all.slice(offset, offset + limit), total: all.length };
	}

	private contact(mailboxId: string, id: string): StoredContact {
		const stored = this.box(mailboxId).contacts.get(id);
		if (!stored) throw new DemoError(404, "No such contact");
		return stored;
	}

	getContact(mailboxId: string, id: string): ContactView {
		return this.contactView(this.contact(mailboxId, id));
	}

	saveContact(mailboxId: string, id: string | null, body: ContactInputBody): ContactView {
		if (!id && !body.fn && !body.given_name && !body.family_name && !body.emails?.length) throw new DemoError(400, "Give the contact a name or an address");
		return this.contactView(this.putContact(this.box(mailboxId), id ? this.contact(mailboxId, id) : null, body, iso(this.clock())));
	}

	deleteContact(mailboxId: string, id: string): void {
		this.contact(mailboxId, id);
		this.box(mailboxId).contacts.delete(id);
	}

	/** Addresses for the composer and the event dialog: contacts first, then the team's own mailboxes. */
	suggestions(mailboxId: string, q: string, limit = 8): RecipientSuggestion[] {
		const needle = q.trim().toLowerCase();
		if (!needle) return [];
		const out: RecipientSuggestion[] = [];
		const add = (address: string, name: string, source: RecipientSuggestion["source"]) => {
			if (out.length < limit && !out.some((x) => x.address === address)) out.push({ address, name, source });
		};
		for (const c of this.contacts(mailboxId, needle).contacts) for (const e of c.emails) add(e.value, c.fn, "contact");
		for (const e of this.directory()) if (`${e.name} ${e.address}`.toLowerCase().includes(needle)) add(e.address, e.name, "directory");
		return out;
	}
}

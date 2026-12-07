/**
 * Calendars and contacts over the REST API.
 *
 *   GET    /api/v1/mailboxes/:mailboxId/calendars                    the mailbox's calendars
 *   POST   /api/v1/mailboxes/:mailboxId/calendars                    make one
 *   PATCH  /api/v1/mailboxes/:mailboxId/calendars/:calendarId        rename, recolour, change zone
 *   DELETE /api/v1/mailboxes/:mailboxId/calendars/:calendarId        delete it and its events
 *   GET    /api/v1/mailboxes/:mailboxId/events?from&to&calendar      occurrences in a window
 *   POST   /api/v1/mailboxes/:mailboxId/events                       make an event
 *   GET    /api/v1/mailboxes/:mailboxId/events/:eventId              one event, with its ICS
 *   PATCH  /api/v1/mailboxes/:mailboxId/events/:eventId              change it
 *   DELETE /api/v1/mailboxes/:mailboxId/events/:eventId
 *   GET    /api/v1/mailboxes/:mailboxId/address-books
 *   GET    /api/v1/mailboxes/:mailboxId/contacts?q&book&limit&offset search and list
 *   POST   /api/v1/mailboxes/:mailboxId/contacts                     make a contact
 *   GET    /api/v1/mailboxes/:mailboxId/contacts/:contactId          one contact, with its vCard
 *   PATCH  /api/v1/mailboxes/:mailboxId/contacts/:contactId
 *   DELETE /api/v1/mailboxes/:mailboxId/contacts/:contactId
 *   GET    /api/v1/mailboxes/:mailboxId/directory?q                  the deployment's mailboxes and groups
 *
 * Mounted behind `requireMailbox`. Reading needs `read`; writes need
 * `organise`, the same tier as labels and folders. The gates are the
 * path-scoped ones in workers/index.ts. Events and contacts are stored as
 * ICS and vCard text, the same objects CalDAV and CardDAV serve, so a change
 * here shows up in a calendar app on its next sync.
 */

import { Hono, type Context } from "hono";
import { z } from "zod";
import { EventInputError, buildCalendarObject, extractCalendarObject } from "../../shared/calendar-events";
import { applyContactInput, parseVCard, summarizeVCard, writeVCard } from "../../shared/vcard";
import { resolveZone } from "../../shared/timezones";
import type { CalendarView, ContactRow, CreateResult, EventRow } from "../durableObject/calendar";
import { loadDirectory, searchDirectory } from "../lib/directory";
import type { MailboxContext } from "../lib/mailbox";

type AppContext = Context<MailboxContext>;

export const calendarRoutes = new Hono<MailboxContext>();

const MB = "/api/v1/mailboxes/:mailboxId";
const DAY = 24 * 60 * 60 * 1000;
/** Longest window one events query may cover. */
const MAX_WINDOW_MS = 400 * DAY;

const CalendarBody = z
	.object({
		name: z.string().trim().min(1).max(120),
		description: z.string().max(2000).optional(),
		color: z.string().regex(/^#[0-9a-fA-F]{6}$/).nullable().optional(),
		timezone: z
			.string()
			.max(64)
			.refine((v) => resolveZone(v) !== null, "Not a time zone this server knows (use an IANA name such as Europe/London)")
			.optional(),
	})
	.strict();

const CalendarPatch = CalendarBody.partial().strict();

const AttendeeBody = z
	.object({
		email: z.string().trim().email().max(320),
		name: z.string().trim().max(200).optional(),
	})
	.strict();

const EventBody = z
	.object({
		calendar_id: z.string().max(64).optional(),
		summary: z.string().max(1000),
		description: z.string().max(20000).optional(),
		location: z.string().max(1000).optional(),
		start: z.string().max(40),
		end: z.string().max(40).optional(),
		all_day: z.boolean().optional(),
		timezone: z.string().max(64).nullable().optional(),
		rrule: z.string().max(500).nullable().optional(),
		attendees: z.array(AttendeeBody).max(200).optional(),
	})
	.strict();

const EventPatch = EventBody.omit({ calendar_id: true }).partial().strict();

const FieldBody = z.object({ value: z.string().trim().min(1).max(320), types: z.array(z.string().max(20)).max(5).optional() }).strict();

const ContactBody = z
	.object({
		book_id: z.string().max(64).optional(),
		fn: z.string().trim().max(500),
		given_name: z.string().max(200).optional(),
		family_name: z.string().max(200).optional(),
		org: z.string().max(500).optional(),
		title: z.string().max(200).optional(),
		emails: z.array(FieldBody).max(50).optional(),
		phones: z.array(FieldBody).max(50).optional(),
		note: z.string().max(10000).optional(),
	})
	.strict();

const ContactPatch = ContactBody.omit({ book_id: true }).partial().strict();

function iso(ms: number | null): string | null {
	return ms === null ? null : new Date(ms).toISOString();
}

function safeJson<T>(raw: string | null, fallback: T): T {
	if (!raw) return fallback;
	try {
		return JSON.parse(raw) as T;
	} catch {
		return fallback;
	}
}

/** An event as the API returns it. The ICS is the stored object. */
export function eventView(row: EventRow, timezone: string, withIcs: boolean) {
	const extracted = extractCalendarObject(row.ics, timezone);
	const info = extracted.ok ? extracted.info : null;
	return {
		id: row.id,
		calendar_id: row.calendar_id,
		uid: row.uid,
		etag: row.etag,
		summary: row.summary,
		location: row.location,
		description: info?.description ?? "",
		// The series' own start; the stored dtstart is the earliest occurrence, for range queries.
		start: iso(info ? info.start.ms : row.dtstart),
		end: info ? iso(info.endMs) : null,
		all_day: row.all_day === 1,
		timezone: info?.start.zone && !info.start.zone.startsWith("fixed:") ? info.start.zone : null,
		rrule: row.rrule,
		status: row.status,
		organizer: safeJson<{ email: string; name?: string } | null>(row.organizer, null),
		attendees: safeJson<unknown[]>(row.attendees, []),
		sequence: info?.sequence ?? 0,
		updated_at: iso(row.updated_at),
		...(withIcs ? { ics: row.ics } : {}),
	};
}

export function contactView(row: ContactRow, withVcard: boolean) {
	const card = parseVCard(row.vcard);
	const s = card ? summarizeVCard(card) : null;
	return {
		id: row.id,
		book_id: row.book_id,
		uid: row.uid,
		etag: row.etag,
		fn: row.fn,
		given_name: s?.givenName ?? "",
		family_name: s?.familyName ?? "",
		org: row.org,
		title: s?.title ?? "",
		emails: safeJson<unknown[]>(row.emails, []),
		phones: safeJson<unknown[]>(row.phones, []),
		note: s?.note ?? "",
		updated_at: iso(row.updated_at),
		...(withVcard ? { vcard: row.vcard } : {}),
	};
}

function parseTime(value: string | undefined, fallback: number): number | null {
	if (!value) return fallback;
	const ms = Date.parse(value);
	return Number.isNaN(ms) ? null : ms;
}

function putError(c: AppContext, status: string, reason?: string) {
	switch (status) {
		case "not_found":
			return c.json({ error: "No such calendar or address book", code: "not_found" }, 404);
		case "limit":
			return c.json({ error: "This collection is full", code: "limit" }, 409);
		case "uid_conflict":
			return c.json({ error: "Another item already has this UID", code: "uid_conflict" }, 409);
		case "precondition_failed":
			return c.json({ error: "It changed since you read it", code: "conflict" }, 409);
		default:
			return c.json({ error: `The item could not be stored (${reason ?? status})`, code: "invalid" }, 400);
	}
}

// ── Calendars ──────────────────────────────────────────────────────

calendarRoutes.get(`${MB}/calendars`, async (c: AppContext) => {
	return c.json({ calendars: await c.var.mailboxStub.calListCalendars() });
});

calendarRoutes.post(`${MB}/calendars`, async (c: AppContext) => {
	const body = CalendarBody.parse(await c.req.json());
	const id = crypto.randomUUID().slice(0, 18);
	const made = (await c.var.mailboxStub.calCreateCalendar(id, body)) as CreateResult<CalendarView>;
	if (!made.ok) return c.json({ error: made.reason === "limit" ? "This mailbox has as many calendars as it may" : "Could not make the calendar", code: made.reason }, made.reason === "limit" ? 409 : 400);
	return c.json(made.value, 201);
});

calendarRoutes.patch(`${MB}/calendars/:calendarId`, async (c: AppContext) => {
	const body = CalendarPatch.parse(await c.req.json());
	const updated = await c.var.mailboxStub.calUpdateCalendar(c.req.param("calendarId")!, body);
	if (!updated) return c.json({ error: "No such calendar" }, 404);
	return c.json(updated);
});

calendarRoutes.delete(`${MB}/calendars/:calendarId`, async (c: AppContext) => {
	const result = await c.var.mailboxStub.calDeleteCalendar(c.req.param("calendarId")!);
	if (result === "not_found") return c.json({ error: "No such calendar" }, 404);
	if (result === "last") return c.json({ error: "A mailbox keeps at least one calendar", code: "last" }, 409);
	return c.body(null, 204);
});

// ── Events ─────────────────────────────────────────────────────────

calendarRoutes.get(`${MB}/events`, async (c: AppContext) => {
	const now = Date.now();
	const from = parseTime(c.req.query("from"), now - 7 * DAY);
	const to = parseTime(c.req.query("to"), now + 31 * DAY);
	if (from === null || to === null || to <= from) return c.json({ error: "`from` and `to` must be ISO 8601 times, `from` first" }, 400);
	if (to - from > MAX_WINDOW_MS) return c.json({ error: "The window may cover at most 400 days" }, 400);
	const calendars = (c.req.queries("calendar") ?? []).filter(Boolean).slice(0, 50);
	const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 1000) || 1000, 1), 2000);
	const occurrences = await c.var.mailboxStub.calEventsBetween(from, to, calendars, limit);
	return c.json({
		occurrences: occurrences.map((o) => ({
			event_id: o.eventId,
			calendar_id: o.calendarId,
			start: iso(o.start),
			end: iso(o.end),
			all_day: o.allDay,
			summary: o.summary,
			location: o.location,
			status: o.status,
			recurring: o.recurring,
			recurrence_id: iso(o.recurrenceId),
			modified: o.modified,
		})),
	});
});

async function calendarZone(c: AppContext, calendarId: string): Promise<string> {
	const calendar = (await c.var.mailboxStub.calGetCalendar(calendarId)) as CalendarView | null;
	return calendar?.timezone ?? "UTC";
}

calendarRoutes.post(`${MB}/events`, async (c: AppContext) => {
	const body = EventBody.parse(await c.req.json());
	const stub = c.var.mailboxStub;
	const calendarId = body.calendar_id ?? (await stub.calDefaultCalendarId());
	const uid = `${crypto.randomUUID()}@cloudmail`;
	let ics: string;
	try {
		ics = buildCalendarObject(
			null,
			{
				summary: body.summary,
				description: body.description,
				location: body.location,
				start: body.start,
				end: body.end,
				allDay: body.all_day,
				timezone: body.timezone ?? (await calendarZone(c, calendarId)),
				rrule: body.rrule ?? undefined,
				...(body.attendees?.length ? { attendees: body.attendees, organizer: { email: c.req.param("mailboxId")!.toLowerCase() } } : {}),
			},
			uid,
			new Date(),
		);
	} catch (e) {
		if (e instanceof EventInputError) return c.json({ error: e.message }, 400);
		throw e;
	}
	const put = await stub.calPutEvent(calendarId, `${uid.replace(/@.*$/, "")}.ics`, ics, { ifNoneMatchAny: true });
	if (put.status !== "created" && put.status !== "updated") return putError(c, put.status, "reason" in put ? put.reason : undefined);
	const row = await stub.calEventById(put.id);
	return c.json(eventView(row!, await calendarZone(c, calendarId), true), 201);
});

calendarRoutes.get(`${MB}/events/:eventId`, async (c: AppContext) => {
	const row = await c.var.mailboxStub.calEventById(c.req.param("eventId")!);
	if (!row) return c.json({ error: "No such event" }, 404);
	return c.json(eventView(row, await calendarZone(c, row.calendar_id), true));
});

calendarRoutes.patch(`${MB}/events/:eventId`, async (c: AppContext) => {
	const body = EventPatch.parse(await c.req.json());
	const stub = c.var.mailboxStub;
	const row = await stub.calEventById(c.req.param("eventId")!);
	if (!row) return c.json({ error: "No such event" }, 404);
	let ics: string;
	try {
		ics = buildCalendarObject(
			row.ics,
			{
				summary: body.summary,
				description: body.description,
				location: body.location,
				start: body.start,
				end: body.end,
				allDay: body.all_day,
				timezone: body.timezone,
				rrule: body.rrule,
				attendees: body.attendees,
				...(body.attendees?.length && !row.organizer ? { organizer: { email: c.req.param("mailboxId")!.toLowerCase() } } : {}),
			},
			row.uid,
			new Date(),
			await calendarZone(c, row.calendar_id),
		);
	} catch (e) {
		if (e instanceof EventInputError) return c.json({ error: e.message }, 400);
		throw e;
	}
	const put = await stub.calPutEvent(row.calendar_id, row.name, ics, { ifMatch: [row.etag] });
	if (put.status !== "created" && put.status !== "updated") return putError(c, put.status, "reason" in put ? put.reason : undefined);
	return c.json(eventView((await stub.calEventById(row.id))!, await calendarZone(c, row.calendar_id), true));
});

calendarRoutes.delete(`${MB}/events/:eventId`, async (c: AppContext) => {
	const stub = c.var.mailboxStub;
	const row = await stub.calEventById(c.req.param("eventId")!);
	if (!row) return c.json({ error: "No such event" }, 404);
	await stub.calDeleteItem("event", row.calendar_id, row.name, {});
	return c.body(null, 204);
});

// ── Contacts ───────────────────────────────────────────────────────

calendarRoutes.get(`${MB}/address-books`, async (c: AppContext) => {
	return c.json({ address_books: await c.var.mailboxStub.calListBooks() });
});

calendarRoutes.get(`${MB}/contacts`, async (c: AppContext) => {
	const limit = Math.min(Math.max(Math.trunc(Number(c.req.query("limit") ?? 100)) || 100, 1), 500);
	const requestedOffset = Math.trunc(Number(c.req.query("offset") ?? 0));
	const offset = Number.isSafeInteger(requestedOffset) && requestedOffset >= 0 ? Math.min(requestedOffset, 1_000_000) : 0;
	const books = (c.req.queries("book") ?? []).filter(Boolean).slice(0, 50);
	const { contacts, total } = await c.var.mailboxStub.calSearchContacts(c.req.query("q") ?? "", books, limit, offset);
	return c.json({ contacts: contacts.map((r) => contactView(r, false)), total });
});

function contactInput(body: z.infer<typeof ContactPatch>) {
	return {
		fn: body.fn ?? "",
		givenName: body.given_name,
		familyName: body.family_name,
		org: body.org,
		title: body.title,
		emails: body.emails,
		phones: body.phones,
		note: body.note,
	};
}

calendarRoutes.post(`${MB}/contacts`, async (c: AppContext) => {
	const body = ContactBody.parse(await c.req.json());
	if (!body.fn && !body.given_name && !body.family_name && !body.emails?.length) return c.json({ error: "Give the contact a name or an address" }, 400);
	const stub = c.var.mailboxStub;
	const bookId = body.book_id ?? (await stub.calDefaultBookId());
	const uid = crypto.randomUUID();
	const card = writeVCard(applyContactInput(null, contactInput(body), uid, new Date().toISOString()));
	const put = await stub.calPutContact(bookId, `${uid}.vcf`, card, { ifNoneMatchAny: true });
	if (put.status !== "created" && put.status !== "updated") return putError(c, put.status, "reason" in put ? put.reason : undefined);
	return c.json(contactView((await stub.calContactById(put.id))!, true), 201);
});

calendarRoutes.get(`${MB}/contacts/:contactId`, async (c: AppContext) => {
	const row = await c.var.mailboxStub.calContactById(c.req.param("contactId")!);
	if (!row) return c.json({ error: "No such contact" }, 404);
	return c.json(contactView(row, true));
});

calendarRoutes.patch(`${MB}/contacts/:contactId`, async (c: AppContext) => {
	const body = ContactPatch.parse(await c.req.json());
	const stub = c.var.mailboxStub;
	const row = await stub.calContactById(c.req.param("contactId")!);
	if (!row) return c.json({ error: "No such contact" }, 404);
	const base = parseVCard(row.vcard);
	// Only what the patch names; `applyContactInput` keeps the rest of the card as stored.
	const merged = {
		fn: body.fn,
		givenName: body.given_name,
		familyName: body.family_name,
		org: body.org,
		title: body.title,
		emails: body.emails,
		phones: body.phones,
		note: body.note,
	};
	const card = writeVCard(applyContactInput(base, merged, row.uid, new Date().toISOString()));
	const put = await stub.calPutContact(row.book_id, row.name, card, { ifMatch: [row.etag] });
	if (put.status !== "created" && put.status !== "updated") return putError(c, put.status, "reason" in put ? put.reason : undefined);
	return c.json(contactView((await stub.calContactById(row.id))!, true));
});

calendarRoutes.delete(`${MB}/contacts/:contactId`, async (c: AppContext) => {
	const stub = c.var.mailboxStub;
	const row = await stub.calContactById(c.req.param("contactId")!);
	if (!row) return c.json({ error: "No such contact" }, 404);
	await stub.calDeleteItem("contact", row.book_id, row.name, {});
	return c.body(null, 204);
});

// ── Directory ──────────────────────────────────────────────────────

calendarRoutes.get(`${MB}/directory`, async (c: AppContext) => {
	const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 50) || 50, 1), 500);
	const entries = searchDirectory(await loadDirectory(c.env), c.req.query("q") ?? "", limit);
	return c.json({ entries: entries.map((e) => ({ address: e.address, name: e.name, kind: e.kind })) });
});

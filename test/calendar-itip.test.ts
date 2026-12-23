/**
 * Invitations and answers (RFC 5546), and the calendar page's layout helpers.
 */

import { describe, expect, it, vi } from "vitest";

const sent = vi.hoisted(() => ({ messages: [] as Record<string, unknown>[], failAt: null as number | null, noAnswer: false }));
vi.mock("../workers/email-sender", () => ({
	sendEmail: async (_via: unknown, params: Record<string, unknown>) => {
		// `failAt`: the provider refuses the nth send from now (1 = the next one).
		if (sent.failAt !== null && --sent.failAt === 0) {
			sent.failAt = null;
			throw Object.assign(new Error("Provider refused the message"), { code: "E_PROVIDER_REJECTED" });
		}
		if (sent.noAnswer) throw markHandedOver(new Error("Network connection lost."));
		sent.messages.push(params);
		return { messageId: `provider-${sent.messages.length}@example.com` };
	},
}));
const gate = vi.hoisted(() => ({ next: null as null | Record<string, unknown>, inputs: [] as Record<string, unknown>[] }));
vi.mock("../workers/lib/pre-send", () => ({
	preSend: async (_env: unknown, input: { to: string[] } & Record<string, unknown>) => {
		gate.inputs.push(input);
		if (gate.next) {
			const r = gate.next;
			gate.next = null;
			return r;
		}
		return { ok: true, outcome: "allow", clearance: {}, to: input.to, cc: [], bcc: [], suppressed: [], warnings: [] };
	},
}));

import { attendeeAddresses, buildReply, mergeInvitation, partstatFor, readReply, sequenceOf, setPartstat, withMethod } from "../shared/itip";
import { buildCalendarObject } from "../shared/calendar-events";
import { eventsOf, parseCalendarEvent, parseICalendar, prop, props, unfoldLines } from "../shared/icalendar";
import * as cal from "../workers/durableObject/calendar";
import { applyInboundReplies, sendInvitations, sendRsvp, type CalendarMailStub } from "../workers/lib/calendar-mail";
import { markHandedOver } from "../workers/lib/provider-send";
import { layoutDay, onDay, presetFor, rruleFor, viewRange } from "../app/lib/calendar-view";
import type { Env } from "../workers/types";
import { mailboxSqlite } from "./helpers/mailbox-sqlite";

const ME = "maya@example.com";
const NOW = new Date(Date.UTC(2026, 11, 1));

const INVITE = [
	"BEGIN:VCALENDAR",
	"VERSION:2.0",
	"PRODID:-//Google Inc//Google Calendar 70.9054//EN",
	"METHOD:REQUEST",
	"BEGIN:VEVENT",
	"DTSTART:20261210T150000Z",
	"DTEND:20261210T160000Z",
	"DTSTAMP:20261201T000000Z",
	"ORGANIZER;CN=Bob:mailto:bob@gmail.com",
	"UID:abc123@google.com",
	"ATTENDEE;CUTYPE=INDIVIDUAL;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE;CN=maya@example.com:mailto:maya@example.com",
	"ATTENDEE;CUTYPE=INDIVIDUAL;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED;CN=Bob:mailto:bob@gmail.com",
	"SEQUENCE:0",
	"SUMMARY:Coffee",
	"BEGIN:VALARM",
	"ACTION:DISPLAY",
	"TRIGGER:-PT10M",
	"END:VALARM",
	"END:VEVENT",
	"END:VCALENDAR",
	"",
].join("\r\n");

function stub(box: ReturnType<typeof mailboxSqlite>) {
	const ctx = box.ctx;
	const created: { folder: string; email: Record<string, unknown> }[] = [];
	let n = 0;
	const s: CalendarMailStub & { created: typeof created } = {
		created,
		async createEmail(folder, email) {
			created.push({ folder, email });
			return email;
		},
		async recordDelivery() {
			return null;
		},
		async calEventsByUid(uid) {
			return cal.eventsByUid(ctx, uid);
		},
		async calPutEvent(c, name, ics, pre) {
			return cal.putEvent(ctx, c, name, ics, pre, NOW.getTime(), `ev${++n}`);
		},
		async calDefaultCalendarId() {
			return cal.defaultCalendarId(ctx, NOW.getTime());
		},
	};
	return s;
}

const env = { BUCKET: { put: async () => {}, get: async () => null } } as unknown as Env;
const actor = { principal: null, credential: { method: "session", tokenId: null, tokenName: null }, via: "rest" } as never;

describe("iTIP objects", () => {
	it("builds a REPLY with only my attendee line and the event's identity", () => {
		const reply = buildReply(INVITE, ME, "ACCEPTED", NOW)!;
		const lines = unfoldLines(reply);
		expect(lines).toContain("METHOD:REPLY");
		expect(lines).toContain("UID:abc123@google.com");
		expect(lines.filter((l) => l.startsWith("ATTENDEE"))).toEqual(["ATTENDEE;PARTSTAT=ACCEPTED;CN=maya@example.com:mailto:maya@example.com"]);
		expect(reply).not.toContain("VALARM");
		expect(readReply(reply)).toEqual([{ uid: "abc123@google.com", sequence: 0, attendee: ME, partstat: "ACCEPTED", recurrenceId: null, recurrenceParams: {}, comment: "" }]);
		expect(buildReply(INVITE, "stranger@example.com", "ACCEPTED", NOW)).toBeNull();
	});

	it("sets METHOD for sending and drops the organiser's alarms", () => {
		const out = withMethod(INVITE.replace("METHOD:REQUEST\r\n", ""), "CANCEL", NOW)!;
		expect(out).toContain("METHOD:CANCEL");
		expect(out).toContain("STATUS:CANCELLED");
		expect(out).not.toContain("VALARM");
		expect(attendeeAddresses(INVITE)).toEqual([ME]);
		expect(setPartstat(INVITE, ME, "DECLINED")).toContain("PARTSTAT=DECLINED");
	});
});

describe("RSVP and invitations", () => {
	it("answers an invitation: a REPLY to the organiser, threaded, and the event in the calendar", async () => {
		sent.messages.length = 0;
		const box = mailboxSqlite();
		const s = stub(box);
		const r = await sendRsvp({
			env,
			stub: s,
			mailboxId: ME,
			actor,
			invitation: INVITE,
			status: "TENTATIVE",
			original: { id: "m1", message_id: "inv@google.com", thread_id: "t1", email_references: null, subject: "Invitation: Coffee" },
			now: NOW,
		});
		expect(r).toMatchObject({ ok: true });
		const msg = sent.messages[0]!;
		expect(msg.to).toEqual(["bob@gmail.com"]);
		expect(msg.subject).toBe("Tentative: Coffee");
		expect((msg.headers as Record<string, string>)["In-Reply-To"]).toBe("<inv@google.com>");
		const att = (msg.attachments as { type: string; content: string }[])[0]!;
		expect(att.type).toContain("method=REPLY");
		expect(atob(att.content)).toContain("PARTSTAT=TENTATIVE");
		expect(s.created[0]!.folder).toBe("sent");
		const [stored] = cal.eventsByUid(box.ctx, "abc123@google.com");
		expect(stored!.ics).not.toContain("METHOD");
		expect(parseCalendarEvent(stored!.ics)!.attendees.find((a) => a.email === ME)!.partstat).toBe("TENTATIVE");

		// Answering again updates the same event rather than adding a second.
		const again = await sendRsvp({ env, stub: s, mailboxId: ME, actor, invitation: INVITE, status: "DECLINED", original: { id: "m1", message_id: null, thread_id: null, email_references: null, subject: "" }, now: NOW });
		expect(again).toMatchObject({ ok: true });
		const all = cal.eventsByUid(box.ctx, "abc123@google.com");
		expect(all).toHaveLength(1);
		expect(parseCalendarEvent(all[0]!.ics)!.attendees.find((a) => a.email === ME)!.partstat).toBe("DECLINED");
	});

	it("sends REQUEST invitations for an event I organise and applies the answers that come back", async () => {
		sent.messages.length = 0;
		const box = mailboxSqlite();
		const s = stub(box);
		const ics = buildCalendarObject(null, { summary: "Planning", start: "2026-12-10T10:00:00Z", end: "2026-12-10T11:00:00Z", organizer: { email: ME }, attendees: [{ email: "ada@example.org" }, { email: "alan@example.org" }] }, "plan-1", NOW);
		cal.putEvent(box.ctx, "default", "plan.ics", ics, {}, NOW.getTime(), "e1");
		const event = cal.eventById(box.ctx, "e1")!;
		expect(await sendInvitations({ env, stub: s, mailboxId: ME, actor, event, method: "REQUEST", now: NOW })).toMatchObject({ ok: true });
		expect(sent.messages[0]!.to).toEqual(["ada@example.org", "alan@example.org"]);
		expect(atob((sent.messages[0]!.attachments as { content: string }[])[0]!.content)).toContain("METHOD:REQUEST");

		const answer = buildReply(withMethod(ics, "REQUEST", NOW)!, "ada@example.org", "ACCEPTED", NOW)!;
		// Only from the attendee's own address.
		expect(await applyInboundReplies(s, ME, "mallory@example.org", answer)).toBe(0);
		expect(await applyInboundReplies(s, ME, "ada@example.org", answer)).toBe(1);
		const after = parseCalendarEvent(cal.eventById(box.ctx, "e1")!.ics)!;
		expect(after.attendees.find((a) => a.email === "ada@example.org")!.partstat).toBe("ACCEPTED");
		expect(after.attendees.find((a) => a.email === "alan@example.org")!.partstat).toBe("NEEDS-ACTION");
	});

	it("refuses to send invitations for someone else's event", async () => {
		const box = mailboxSqlite();
		cal.putEvent(box.ctx, "default", "g.ics", INVITE.replace("METHOD:REQUEST\r\n", ""), {}, NOW.getTime(), "e1");
		const r = await sendInvitations({ env, stub: stub(box), mailboxId: ME, actor, event: cal.eventById(box.ctx, "e1")!, method: "REQUEST", now: NOW });
		expect(r).toMatchObject({ ok: false, code: "not_organizer" });
	});
});

describe("calendar page helpers", () => {
	it("shows six weeks in month view, Monday first", () => {
		const { days, from } = viewRange("month", new Date(2026, 11, 15));
		expect(days).toHaveLength(42);
		expect(from.getDay()).toBe(1);
		expect(days.some((d) => d.getMonth() === 11 && d.getDate() === 1)).toBe(true);
	});

	it("puts overlapping events side by side", () => {
		const at = (h: number, m = 0) => new Date(2026, 11, 7, h, m).toISOString();
		const o = (id: string, s: string, e: string) => ({ event_id: id, calendar_id: "c", start: s, end: e, all_day: false, summary: id, location: "", status: null, recurring: false, recurrence_id: s, modified: false });
		const placed = layoutDay([o("a", at(9), at(10)), o("b", at(9, 30), at(11)), o("c", at(12), at(13))], new Date(2026, 11, 7));
		const byId = Object.fromEntries(placed.map((p) => [p.o.event_id, p]));
		expect([byId.a!.col, byId.a!.cols, byId.b!.col, byId.b!.cols]).toEqual([0, 2, 1, 2]);
		expect([byId.c!.col, byId.c!.cols]).toEqual([0, 1]);
	});

	it("maps recurrence presets both ways", () => {
		const monday = new Date(2026, 11, 7);
		expect(rruleFor("weekly", monday, null)).toBe("FREQ=WEEKLY;BYDAY=MO");
		expect(presetFor("FREQ=WEEKLY;BYDAY=MO")).toBe("weekly");
		expect(presetFor("FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR")).toBe("weekdays");
		expect(presetFor("FREQ=MONTHLY;BYDAY=2TU")).toBe("custom");
		expect(rruleFor("custom", monday, "FREQ=MONTHLY;BYDAY=2TU")).toBe("FREQ=MONTHLY;BYDAY=2TU");
	});
});

const original = { id: "m1", message_id: null, thread_id: null, email_references: null, subject: "" };
const SERIES = INVITE.replace("SEQUENCE:0", "SEQUENCE:0\r\nRRULE:FREQ=WEEKLY");

describe("invitations: review fixes", () => {
	it("leaves the calendar alone when the gate refuses the answer", async () => {
		const box = mailboxSqlite();
		gate.next = { ok: false, outcome: "block", status: 429, error: "Slow down", code: "rate_limited" };
		const r = await sendRsvp({ env, stub: stub(box), mailboxId: ME, actor, invitation: INVITE, status: "ACCEPTED", original, now: NOW });
		expect(r).toMatchObject({ ok: false, status: 429 });
		expect(cal.eventsByUid(box.ctx, "abc123@google.com")).toHaveLength(0);
	});

	it("does not turn the event back when an older invitation is answered", async () => {
		const box = mailboxSqlite();
		const s = stub(box);
		const v1 = INVITE.replace("SEQUENCE:0", "SEQUENCE:1").replace("DTSTART:20261210T150000Z", "DTSTART:20261210T160000Z").replace("DTEND:20261210T160000Z", "DTEND:20261210T170000Z");
		await sendRsvp({ env, stub: s, mailboxId: ME, actor, invitation: v1, status: "TENTATIVE", original, now: NOW });
		await sendRsvp({ env, stub: s, mailboxId: ME, actor, invitation: INVITE, status: "ACCEPTED", original, now: NOW });
		const [stored] = cal.eventsByUid(box.ctx, "abc123@google.com");
		const event = parseCalendarEvent(stored!.ics)!;
		expect(stored!.ics).toContain("DTSTART:20261210T160000Z");
		expect(event.attendees.find((a) => a.email === ME)!.partstat).toBe("ACCEPTED");
	});

	it("merges an answer to one occurrence into the stored series", async () => {
		const box = mailboxSqlite();
		const s = stub(box);
		await sendRsvp({ env, stub: s, mailboxId: ME, actor, invitation: SERIES, status: "ACCEPTED", original, now: NOW });
		const occurrence = INVITE.replace("DTSTART:20261210T150000Z", "RECURRENCE-ID:20261217T150000Z\r\nDTSTART:20261217T170000Z").replace("DTEND:20261210T160000Z", "DTEND:20261217T180000Z").replace("SEQUENCE:0", "SEQUENCE:1");
		await sendRsvp({ env, stub: s, mailboxId: ME, actor, invitation: occurrence, status: "DECLINED", original, now: NOW });
		const [stored] = cal.eventsByUid(box.ctx, "abc123@google.com");
		expect(stored!.ics).toContain("RRULE:FREQ=WEEKLY");
		expect(stored!.ics).toContain("RECURRENCE-ID:20261217T150000Z");
		expect(mergeInvitation(stored!.ics, INVITE)).toBeTruthy();
		// Only the one occurrence is declined; the series stays accepted.
		const root = parseICalendar(stored!.ics)!;
		const mine = (e: ReturnType<typeof eventsOf>[number]) => props(e, "ATTENDEE").find((a) => a.value.toLowerCase().endsWith(ME))!.params.PARTSTAT;
		const [series, one] = [eventsOf(root).find((e) => !prop(e, "RECURRENCE-ID"))!, eventsOf(root).find((e) => prop(e, "RECURRENCE-ID"))!];
		expect([mine(series), mine(one)]).toEqual(["ACCEPTED", "DECLINED"]);
	});

	it("leaves out an occurrence invitation older than the stored series", () => {
		const stored = SERIES.replace("METHOD:REQUEST\r\n", "").replace("SEQUENCE:0", "SEQUENCE:2");
		const old = INVITE.replace("DTSTART:20261210T150000Z", "RECURRENCE-ID:20261217T150000Z\r\nDTSTART:20261217T170000Z").replace("SEQUENCE:0", "SEQUENCE:1");
		expect(mergeInvitation(stored, old)).toBeNull();
	});

	it("matches an occurrence answer by instant, and refuses one that is not in the series", () => {
		const zoned = [
			"BEGIN:VCALENDAR", "VERSION:2.0",
			"BEGIN:VEVENT", "UID:z", "DTSTART;TZID=America/New_York:20261210T100000", "DTEND;TZID=America/New_York:20261210T110000", "RRULE:FREQ=WEEKLY", `ORGANIZER:mailto:${ME}`, "ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:ada@example.org", "END:VEVENT",
			"BEGIN:VEVENT", "UID:z", "RECURRENCE-ID;TZID=America/New_York:20261217T100000", "DTSTART;TZID=America/New_York:20261217T120000", "DTEND;TZID=America/New_York:20261217T130000", `ORGANIZER:mailto:${ME}`, "ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:ada@example.org", "END:VEVENT",
			"END:VCALENDAR", "",
		].join("\r\n");
		const out = setPartstat(zoned, "ada@example.org", "ACCEPTED", "20261217T150000Z")!;
		expect(eventsOf(parseICalendar(out)!)).toHaveLength(2);
		expect(out.match(/PARTSTAT=ACCEPTED/g)).toHaveLength(1);
		// 1 January 2027 at 09:00 UTC is no occurrence of a Thursday 10:00 New York series.
		expect(setPartstat(zoned, "ada@example.org", "ACCEPTED", "20270101T090000Z")).toBeNull();
	});

	it("raises SEQUENCE on a cancellation", () => {
		expect(withMethod(INVITE, "CANCEL", NOW)).toContain("SEQUENCE:1");
	});

	it("records a reply to one occurrence of a series, and ignores a reply to an older revision", async () => {
		const box = mailboxSqlite();
		const s = stub(box);
		const series = buildCalendarObject(null, { summary: "Standup", start: "2026-12-10T15:00:00Z", end: "2026-12-10T15:15:00Z", rrule: "FREQ=WEEKLY", organizer: { email: ME }, attendees: [{ email: "ada@example.org" }] }, "standup", NOW);
		cal.putEvent(box.ctx, "default", "s.ics", series, {}, NOW.getTime(), "e1");
		const one = buildReply(withMethod(series, "REQUEST", NOW)!, "ada@example.org", "DECLINED", NOW)!.replace("BEGIN:VEVENT\r\n", "BEGIN:VEVENT\r\nRECURRENCE-ID:20261217T150000Z\r\n");
		expect(await applyInboundReplies(s, ME, "ada@example.org", one)).toBe(1);
		const ics = cal.eventById(box.ctx, "e1")!.ics;
		expect(ics).toContain("RECURRENCE-ID:20261217T150000Z");
		expect(ics).toContain("RRULE:FREQ=WEEKLY");
		// Declined on that date only: the series keeps its answer.
		const events = eventsOf(parseICalendar(ics)!);
		const ada = (e: (typeof events)[number]) => props(e, "ATTENDEE").find((a) => /ada@example\.org/i.test(a.value))?.params.PARTSTAT;
		expect(ada(events.find((e) => !prop(e, "RECURRENCE-ID"))!)).toBe("NEEDS-ACTION");
		expect(ada(events.find((e) => prop(e, "RECURRENCE-ID"))!)).toBe("DECLINED");

		// Revise the event (SEQUENCE 1); a late answer to revision 0 is ignored.
		const revised = buildCalendarObject(ics, { location: "Room 2" }, "standup", NOW);
		const row = cal.eventById(box.ctx, "e1")!;
		cal.putEvent(box.ctx, "default", "s.ics", revised, { ifMatch: [row.etag] }, NOW.getTime(), "x");
		expect(sequenceOf(cal.eventById(box.ctx, "e1")!.ics)).toBe(1);
		const stale = buildReply(withMethod(series, "REQUEST", NOW)!, "ada@example.org", "ACCEPTED", NOW)!;
		expect(await applyInboundReplies(s, ME, "ada@example.org", stale)).toBe(0);
	});

	it("retries a reply that lost an etag race", async () => {
		const box = mailboxSqlite();
		const base = stub(box);
		const ics = buildCalendarObject(null, { summary: "Planning", start: "2026-12-10T10:00:00Z", end: "2026-12-10T11:00:00Z", organizer: { email: ME }, attendees: [{ email: "ada@example.org" }, { email: "alan@example.org" }] }, "plan-2", NOW);
		cal.putEvent(box.ctx, "default", "p.ics", ics, {}, NOW.getTime(), "e1");
		let raced = false;
		const s: CalendarMailStub = {
			...base,
			async calPutEvent(c, name, text, pre) {
				if (!raced) {
					raced = true;
					// Another answer lands between this one's read and its write.
					const row = cal.eventById(box.ctx, "e1")!;
					cal.putEvent(box.ctx, "default", "p.ics", setPartstat(row.ics, "alan@example.org", "ACCEPTED")!, {}, NOW.getTime(), "x");
				}
				return base.calPutEvent(c, name, text, pre);
			},
		};
		const answer = buildReply(withMethod(ics, "REQUEST", NOW)!, "ada@example.org", "TENTATIVE", NOW)!;
		expect(await applyInboundReplies(s, ME, "ada@example.org", answer)).toBe(1);
		const after = parseCalendarEvent(cal.eventById(box.ctx, "e1")!.ics)!;
		expect(after.attendees.find((a) => a.email === "ada@example.org")!.partstat).toBe("TENTATIVE");
		expect(after.attendees.find((a) => a.email === "alan@example.org")!.partstat).toBe("ACCEPTED");
	});

	it("holds only the first batch for approval and says how many are left", async () => {
		sent.messages.length = 0;
		const box = mailboxSqlite();
		const guests = Array.from({ length: 70 }, (_, i) => ({ email: `h${i}@example.org` }));
		const ics = buildCalendarObject(null, { summary: "Town hall", start: "2026-12-10T10:00:00Z", end: "2026-12-10T11:00:00Z", organizer: { email: ME }, attendees: guests }, "th", NOW);
		cal.putEvent(box.ctx, "default", "th.ics", ics, {}, NOW.getTime(), "e1");
		gate.next = { ok: false, outcome: "hold_for_approval", status: 202, code: "held_for_approval", response: { status: "pending_approval" } };
		const r = await sendInvitations({ env, stub: stub(box), mailboxId: ME, actor, event: cal.eventById(box.ctx, "e1")!, method: "REQUEST", now: NOW });
		expect(r).toMatchObject({ ok: false, code: "approval_batch" });
		expect(sent.messages).toHaveLength(0);
	});

	it("sends a large guest list in batches of 50, and carries a hold payload", async () => {
		sent.messages.length = 0;
		gate.inputs.length = 0;
		const box = mailboxSqlite();
		const guests = Array.from({ length: 120 }, (_, i) => ({ email: `g${i}@example.org` }));
		const ics = buildCalendarObject(null, { summary: "All hands", start: "2026-12-10T10:00:00Z", end: "2026-12-10T11:00:00Z", organizer: { email: ME }, attendees: guests }, "ah", NOW);
		cal.putEvent(box.ctx, "default", "ah.ics", ics, {}, NOW.getTime(), "e1");
		const r = await sendInvitations({ env, stub: stub(box), mailboxId: ME, actor, event: cal.eventById(box.ctx, "e1")!, method: "REQUEST", now: NOW });
		expect(r).toMatchObject({ ok: true });
		expect(sent.messages.map((m) => (m.to as string[]).length)).toEqual([50, 50, 20]);
		const hold = gate.inputs[0]!.hold as { action: string; payload: { composed: unknown[] } };
		expect(hold.action).toBe("send_email");
		expect(hold.payload.composed).toHaveLength(1);
	});

	it("reports a held invitation instead of sending it", async () => {
		sent.messages.length = 0;
		const box = mailboxSqlite();
		const ics = buildCalendarObject(null, { summary: "Sync", start: "2026-12-10T10:00:00Z", end: "2026-12-10T11:00:00Z", organizer: { email: ME }, attendees: [{ email: "ada@example.org" }] }, "sync", NOW);
		cal.putEvent(box.ctx, "default", "y.ics", ics, {}, NOW.getTime(), "e1");
		gate.next = { ok: false, outcome: "hold_for_approval", status: 202, code: "held_for_approval", response: { status: "pending_approval", approvalId: "a1" } };
		const r = await sendInvitations({ env, stub: stub(box), mailboxId: ME, actor, event: cal.eventById(box.ctx, "e1")!, method: "REQUEST", now: NOW });
		expect(r).toMatchObject({ ok: true, held: true, response: { status: "pending_approval" } });
		expect(sent.messages).toHaveLength(0);
	});

	it("reads an empty RECURRENCE-ID as none", () => {
		const reply = buildReply(INVITE, ME, "ACCEPTED", NOW)!.replace("BEGIN:VEVENT\r\n", "BEGIN:VEVENT\r\nRECURRENCE-ID:\r\n");
		expect(readReply(reply)[0]!.recurrenceId).toBeNull();
	});
});

describe("calendar page helpers on clock-change days", () => {
	it("keeps a day to its own midnight-to-midnight and places events by the clock", () => {
		// Pinned to London, where 29 March 2026 is a 23-hour day: elapsed minutes
		// would put 10:00 at the 11:00 row, and start + 24 h would reach into the 30th.
		const zone = process.env.TZ;
		process.env.TZ = "Europe/London";
		try {
			expect(new Date(2026, 2, 29, 10).getTimezoneOffset()).toBe(-60);
		const o = (id: string, s: Date, e: Date, allDay = false) => ({ event_id: id, calendar_id: "c", start: s.toISOString(), end: e.toISOString(), all_day: allDay, summary: id, location: "", status: null, recurring: false, recurrence_id: s.toISOString(), modified: false });
		const day = new Date(2026, 2, 29);
		const ten = new Date(2026, 2, 29, 10, 0);
		const late = new Date(2026, 2, 29, 23, 15);
		const nextAllDay = new Date(Date.UTC(2026, 2, 30));
		const list = [o("ten", ten, new Date(2026, 2, 29, 11, 0)), o("late", late, new Date(2026, 2, 29, 23, 45)), o("next", nextAllDay, new Date(Date.UTC(2026, 2, 31)), true)];
		const placed = Object.fromEntries(layoutDay(list, day).map((p) => [p.o.event_id, p]));
		expect(placed.ten!.top).toBe(600);
		expect(placed.late!.top).toBe(23 * 60 + 15);
		expect(onDay(list, day).map((x) => x.event_id)).toEqual(["ten", "late"]);
		} finally {
			if (zone === undefined) delete process.env.TZ;
			else process.env.TZ = zone;
		}
	});
});

describe("review fixes (fourth round)", () => {
	it("a weekly event whose start moves to another weekday takes the new day", () => {
		const tuesday = new Date(Date.UTC(2026, 11, 8, 9));
		expect(rruleFor("weekly", tuesday, "FREQ=WEEKLY;BYDAY=MO", "UTC", true)).toBe("FREQ=WEEKLY;BYDAY=TU");
		// A start that did not move keeps the stored rule.
		expect(rruleFor("weekly", tuesday, "FREQ=WEEKLY;BYDAY=MO", "UTC", false)).toBe("FREQ=WEEKLY;BYDAY=MO");
		// The day is read in the event's zone: 01:00 Tuesday UTC is Monday in New York.
		expect(rruleFor("weekly", new Date(Date.UTC(2026, 11, 8, 1)), null, "America/New_York")).toBe("FREQ=WEEKLY;BYDAY=MO");
		expect(rruleFor("weekly", tuesday, "FREQ=WEEKLY", "UTC", true)).toBe("FREQ=WEEKLY");
		// A UTC event's day is its UTC weekday, wherever the browser is.
		expect(rruleFor("weekly", new Date(Date.UTC(2026, 11, 8, 1)), null, "UTC")).toBe("FREQ=WEEKLY;BYDAY=TU");
	});

	it("invites a guest who is only on one occurrence", async () => {
		sent.messages.length = 0;
		const box = mailboxSqlite();
		const ics = [
			"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//t//EN",
			"BEGIN:VEVENT", "UID:extra", "DTSTAMP:20261201T000000Z", "DTSTART:20261210T150000Z", "DTEND:20261210T160000Z", "RRULE:FREQ=WEEKLY", "SUMMARY:Sync", `ORGANIZER:mailto:${ME}`, "ATTENDEE:mailto:ada@example.org", "END:VEVENT",
			"BEGIN:VEVENT", "UID:extra", "DTSTAMP:20261201T000000Z", "RECURRENCE-ID:20261217T150000Z", "DTSTART:20261217T150000Z", "DTEND:20261217T160000Z", "SUMMARY:Sync", `ORGANIZER:mailto:${ME}`, "ATTENDEE:mailto:ada@example.org", "ATTENDEE:mailto:bob@example.org", "END:VEVENT",
			"END:VCALENDAR", "",
		].join("\r\n");
		cal.putEvent(box.ctx, "default", "x.ics", ics, {}, NOW.getTime(), "e1");
		const r = await sendInvitations({ env, stub: stub(box), mailboxId: ME, actor, event: cal.eventById(box.ctx, "e1")!, method: "REQUEST", now: NOW });
		expect(r).toMatchObject({ ok: true });
		expect(sent.messages.flatMap((m) => m.to as string[]).sort()).toEqual(["ada@example.org", "bob@example.org"]);
	});

	it("reads the answer for the occurrence an invitation names", () => {
		const stored = [
			"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//t//EN",
			"BEGIN:VEVENT", "UID:w", "DTSTAMP:20261201T000000Z", "DTSTART:20261210T150000Z", "DTEND:20261210T160000Z", "RRULE:FREQ=WEEKLY", "ORGANIZER:mailto:bob@gmail.com", `ATTENDEE;PARTSTAT=ACCEPTED:mailto:${ME}`, "END:VEVENT",
			"BEGIN:VEVENT", "UID:w", "DTSTAMP:20261201T000000Z", "RECURRENCE-ID:20261217T150000Z", "DTSTART:20261217T150000Z", "DTEND:20261217T160000Z", "ORGANIZER:mailto:bob@gmail.com", `ATTENDEE;PARTSTAT=DECLINED:mailto:${ME}`, "END:VEVENT",
			"END:VCALENDAR", "",
		].join("\r\n");
		const occurrence = [
			"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//t//EN", "METHOD:REQUEST",
			"BEGIN:VEVENT", "UID:w", "DTSTAMP:20261201T000000Z", "RECURRENCE-ID:20261217T150000Z", "DTSTART:20261217T150000Z", "DTEND:20261217T160000Z", "ORGANIZER:mailto:bob@gmail.com", `ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:${ME}`, "END:VEVENT",
			"END:VCALENDAR", "",
		].join("\r\n");
		const other = occurrence.replace(/20261217T15/g, "20261224T15");
		const whole = stored.split("BEGIN:VEVENT").slice(0, 2).join("BEGIN:VEVENT") + "END:VCALENDAR\r\n";
		expect(partstatFor(stored, occurrence, ME)).toBe("DECLINED");
		// An occurrence with no component of its own takes the series' answer.
		expect(partstatFor(stored, other, ME)).toBe("ACCEPTED");
		expect(partstatFor(stored, whole, ME)).toBe("ACCEPTED");
		expect(partstatFor(stored, occurrence, "nobody@example.org")).toBeNull();
	});
});

describe("review fixes (fifth round)", () => {
	it("a send with no clear answer is only marked: sent again, an old answer could replace a newer one", async () => {
		const box = mailboxSqlite();
		const s = stub(box);
		const outcomes: unknown[] = [];
		s.recordDelivery = async (_id: string, outcome: unknown) => void outcomes.push(outcome);
		sent.noAnswer = true;
		await sendRsvp({ env, stub: s, mailboxId: ME, actor, invitation: INVITE, status: "ACCEPTED", original, now: NOW });
		sent.noAnswer = false;
		expect(outcomes).toEqual([{ error: expect.stringMatching(/^It is not known/), unconfirmed: true, ask: false }]);
	});

	it("a refused send is reported, and the answer is not stored", async () => {
		sent.messages.length = 0;
		const box = mailboxSqlite();
		sent.failAt = 1;
		const r = await sendRsvp({ env, stub: stub(box), mailboxId: ME, actor, invitation: INVITE, status: "ACCEPTED", original, now: NOW });
		expect(r).toMatchObject({ ok: false, code: "send_failed" });
		expect(cal.eventsByUid(box.ctx, "abc123@google.com")).toHaveLength(0);
	});

	it("a failed later batch names the guests not reached, and sending to them repeats nobody", async () => {
		sent.messages.length = 0;
		const box = mailboxSqlite();
		const guests = Array.from({ length: 120 }, (_, i) => ({ email: `p${i}@example.org` }));
		const ics = buildCalendarObject(null, { summary: "Offsite", start: "2026-12-10T10:00:00Z", end: "2026-12-10T11:00:00Z", organizer: { email: ME }, attendees: guests }, "off", NOW);
		cal.putEvent(box.ctx, "default", "off.ics", ics, {}, NOW.getTime(), "e1");
		sent.failAt = 2;
		const r = await sendInvitations({ env, stub: stub(box), mailboxId: ME, actor, event: cal.eventById(box.ctx, "e1")!, method: "REQUEST", now: NOW });
		expect(r).toMatchObject({ ok: false, code: "send_failed" });
		const remaining = (r as { remaining?: string[] }).remaining!;
		expect(remaining).toHaveLength(70);
		expect(remaining[0]).toBe("p50@example.org");
		const again = await sendInvitations({ env, stub: stub(box), mailboxId: ME, actor, event: cal.eventById(box.ctx, "e1")!, method: "REQUEST", only: remaining, now: NOW });
		expect(again).toMatchObject({ ok: true });
		const reached = sent.messages.flatMap((m) => m.to as string[]);
		expect(reached).toHaveLength(120);
		expect(new Set(reached).size).toBe(120);
	});

	it("a held first batch names the guests still to invite", async () => {
		sent.messages.length = 0;
		const box = mailboxSqlite();
		const guests = Array.from({ length: 70 }, (_, i) => ({ email: `q${i}@example.org` }));
		const ics = buildCalendarObject(null, { summary: "Review", start: "2026-12-10T10:00:00Z", end: "2026-12-10T11:00:00Z", organizer: { email: ME }, attendees: guests }, "rv", NOW);
		cal.putEvent(box.ctx, "default", "rv.ics", ics, {}, NOW.getTime(), "e1");
		gate.next = { ok: false, outcome: "hold_for_approval", status: 202, code: "held_for_approval", response: { status: "pending_approval" } };
		const r = await sendInvitations({ env, stub: stub(box), mailboxId: ME, actor, event: cal.eventById(box.ctx, "e1")!, method: "REQUEST", now: NOW });
		expect(r).toMatchObject({ ok: false, code: "approval_batch" });
		expect((r as { remaining?: string[] }).remaining).toEqual(guests.slice(50).map((g) => g.email));
	});

	it("a held answer stores nothing", async () => {
		const box = mailboxSqlite();
		gate.next = { ok: false, outcome: "hold_for_approval", status: 202, code: "held_for_approval", response: { status: "pending_approval" } };
		const r = await sendRsvp({ env, stub: stub(box), mailboxId: ME, actor, invitation: INVITE, status: "ACCEPTED", original, now: NOW });
		expect(r).toMatchObject({ ok: true, held: true });
		expect(cal.eventsByUid(box.ctx, "abc123@google.com")).toHaveLength(0);
	});
});

describe("review fixes (sixth round)", () => {
	it("a retry list never invites someone who is no longer a guest", async () => {
		sent.messages.length = 0;
		const box = mailboxSqlite();
		const ics = buildCalendarObject(null, { summary: "Sync", start: "2026-12-10T10:00:00Z", end: "2026-12-10T11:00:00Z", organizer: { email: ME }, attendees: [{ email: "ada@example.org" }, { email: "bob@example.org" }] }, "s6", NOW);
		cal.putEvent(box.ctx, "default", "s6.ics", ics, {}, NOW.getTime(), "e1");
		const r = await sendInvitations({ env, stub: stub(box), mailboxId: ME, actor, event: cal.eventById(box.ctx, "e1")!, method: "REQUEST", only: ["gone@example.org", "BOB@example.org"], now: NOW });
		expect(r).toMatchObject({ ok: true });
		expect(sent.messages.flatMap((m) => m.to as string[])).toEqual(["bob@example.org"]);
	});

	it("says when the reply went but the event could not be kept", async () => {
		const box = mailboxSqlite();
		const base = stub(box);
		const s: CalendarMailStub = { ...base, calPutEvent: async () => ({ status: "limit" }) };
		const r = await sendRsvp({ env, stub: s, mailboxId: ME, actor, invitation: INVITE, status: "ACCEPTED", original, now: NOW });
		expect(r).toMatchObject({ ok: true, eventId: null, notStored: true });
	});

	it("a cancellation's SEQUENCE is kept, so a later invitation counts as newer", async () => {
		sent.messages.length = 0;
		const box = mailboxSqlite();
		const ics = buildCalendarObject(null, { summary: "Talk", start: "2026-12-10T10:00:00Z", end: "2026-12-10T11:00:00Z", organizer: { email: ME }, attendees: [{ email: "ada@example.org" }] }, "s7", NOW);
		cal.putEvent(box.ctx, "default", "s7.ics", ics, {}, NOW.getTime(), "e1");
		await sendInvitations({ env, stub: stub(box), mailboxId: ME, actor, event: cal.eventById(box.ctx, "e1")!, method: "CANCEL", now: NOW });
		expect(sequenceOf(cal.eventById(box.ctx, "e1")!.ics)).toBe(2);
		await sendInvitations({ env, stub: stub(box), mailboxId: ME, actor, event: cal.eventById(box.ctx, "e1")!, method: "REQUEST", now: NOW });
		const sentSeq = (m: Record<string, unknown>) => sequenceOf(atob((m.attachments as { content: string }[])[0]!.content));
		expect(sentSeq(sent.messages[0]!)).toBe(1);
		expect(sentSeq(sent.messages[1]!)).toBeGreaterThan(sentSeq(sent.messages[0]!));
	});
});

describe("review fixes (seventh round)", () => {
	it("an invitation from another organiser does not rewrite a stored event with the same UID", async () => {
		const box = mailboxSqlite();
		const s = stub(box);
		await sendRsvp({ env, stub: s, mailboxId: ME, actor, invitation: INVITE, status: "ACCEPTED", original, now: NOW });
		const forged = INVITE.replace("ORGANIZER;CN=Bob:mailto:bob@gmail.com", "ORGANIZER:mailto:mallory@evil.example").replace("SEQUENCE:0", "SEQUENCE:5").replace("SUMMARY:Coffee", "SUMMARY:Moved by Mallory");
		const r = await sendRsvp({ env, stub: s, mailboxId: ME, actor, invitation: forged, status: "ACCEPTED", original, now: NOW });
		expect(r).toMatchObject({ ok: true, notStored: true });
		const [stored] = cal.eventsByUid(box.ctx, "abc123@google.com");
		expect(stored!.ics).toContain("SUMMARY:Coffee");
		expect(stored!.ics).not.toContain("Mallory");
	});

	it("keeps the cancellation's SEQUENCE when a later batch fails or the send is held", async () => {
		for (const outcome of ["fail", "held"] as const) {
			sent.messages.length = 0;
			const box = mailboxSqlite();
			const guests = Array.from({ length: 70 }, (_, i) => ({ email: `c${i}@example.org` }));
			const ics = buildCalendarObject(null, { summary: "Big", start: "2026-12-10T10:00:00Z", end: "2026-12-10T11:00:00Z", organizer: { email: ME }, attendees: guests }, `big-${outcome}`, NOW);
			cal.putEvent(box.ctx, "default", "b.ics", ics, {}, NOW.getTime(), "e1");
			if (outcome === "fail") sent.failAt = 2;
			else gate.next = { ok: false, outcome: "hold_for_approval", status: 202, code: "held_for_approval", response: { status: "pending_approval" } };
			await sendInvitations({ env, stub: stub(box), mailboxId: ME, actor, event: cal.eventById(box.ctx, "e1")!, method: "CANCEL", now: NOW });
			expect(sequenceOf(cal.eventById(box.ctx, "e1")!.ics), outcome).toBe(2);
		}
	});
});

describe("review fixes (eighth round)", () => {
	it("keeps the cancellation's SEQUENCE when the event changed meanwhile", async () => {
		sent.messages.length = 0;
		const box = mailboxSqlite();
		const base = stub(box);
		const ics = buildCalendarObject(null, { summary: "Race", start: "2026-12-10T10:00:00Z", end: "2026-12-10T11:00:00Z", organizer: { email: ME }, attendees: [{ email: "ada@example.org" }, { email: "alan@example.org" }] }, "race", NOW);
		cal.putEvent(box.ctx, "default", "r.ics", ics, {}, NOW.getTime(), "e1");
		const event = cal.eventById(box.ctx, "e1")!;
		// An answer lands after the event was read for the cancellation.
		cal.putEvent(box.ctx, "default", "r.ics", setPartstat(event.ics, "alan@example.org", "ACCEPTED")!, { ifMatch: [event.etag] }, NOW.getTime(), "x");
		await sendInvitations({ env, stub: base, mailboxId: ME, actor, event, method: "CANCEL", now: NOW });
		const after = cal.eventById(box.ctx, "e1")!;
		expect(sequenceOf(after.ics)).toBe(2);
		expect(parseCalendarEvent(after.ics)!.attendees.find((a) => a.email === "alan@example.org")!.partstat).toBe("ACCEPTED");
	});
});

describe("review fixes (ninth round)", () => {
	it("a cancellation moves each occurrence past the SEQUENCE it was sent at", async () => {
		sent.messages.length = 0;
		const box = mailboxSqlite();
		const ics = [
			"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//t//EN",
			"BEGIN:VEVENT", "UID:seq", "DTSTAMP:20261201T000000Z", "DTSTART:20261210T150000Z", "DTEND:20261210T160000Z", "RRULE:FREQ=WEEKLY", "SUMMARY:W", `ORGANIZER:mailto:${ME}`, "ATTENDEE:mailto:ada@example.org", "SEQUENCE:0", "END:VEVENT",
			"BEGIN:VEVENT", "UID:seq", "DTSTAMP:20261201T000000Z", "RECURRENCE-ID:20261217T150000Z", "DTSTART:20261217T170000Z", "DTEND:20261217T180000Z", "SUMMARY:W", `ORGANIZER:mailto:${ME}`, "ATTENDEE:mailto:ada@example.org", "SEQUENCE:5", "END:VEVENT",
			"END:VCALENDAR", "",
		].join("\r\n");
		cal.putEvent(box.ctx, "default", "seq.ics", ics, {}, NOW.getTime(), "e1");
		await sendInvitations({ env, stub: stub(box), mailboxId: ME, actor, event: cal.eventById(box.ctx, "e1")!, method: "CANCEL", now: NOW });
		const cancel = atob((sent.messages[0]!.attachments as { content: string }[])[0]!.content);
		const stored = cal.eventById(box.ctx, "e1")!.ics;
		for (const [rid, params] of [[null, {}], ["20261217T150000Z", {}]] as const) {
			expect(sequenceOf(stored, rid, params), String(rid)).toBeGreaterThan(sequenceOf(cancel, rid, params));
		}
	});
});

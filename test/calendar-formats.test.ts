/**
 * iCalendar trees and writing, vCard, recurrence expansion and time zones.
 */

import { describe, expect, it } from "vitest";
import { buildCalendarObject, extractCalendarObject, occurrencesBetween, stripMethod } from "../shared/calendar-events";
import { escapeText, foldLine, parseICalendar, unfoldLines, writeICalendar } from "../shared/icalendar";
import { expandRRule, parseRRule } from "../shared/rrule";
import { resolveZone, wallTimeToInstant, zoneOffsetMinutes } from "../shared/timezones";
import { applyContactInput, parseVCard, summarizeVCard, writeVCard } from "../shared/vcard";

const ics = (...lines: string[]) => `${lines.join("\r\n")}\r\n`;

const APPLE_EVENT = ics(
	"BEGIN:VCALENDAR",
	"VERSION:2.0",
	"PRODID:-//Apple Inc.//macOS 15.0//EN",
	"CALSCALE:GREGORIAN",
	"BEGIN:VTIMEZONE",
	"TZID:Europe/London",
	"BEGIN:DAYLIGHT",
	"TZOFFSETFROM:+0000",
	"TZOFFSETTO:+0100",
	"DTSTART:19810329T010000",
	"END:DAYLIGHT",
	"BEGIN:STANDARD",
	"TZOFFSETFROM:+0100",
	"TZOFFSETTO:+0000",
	"DTSTART:19961027T020000",
	"END:STANDARD",
	"END:VTIMEZONE",
	"BEGIN:VEVENT",
	"UID:4F3A-1",
	"DTSTAMP:20260101T000000Z",
	"DTSTART;TZID=Europe/London:20260302T090000",
	"DTEND;TZID=Europe/London:20260302T093000",
	"RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=6",
	"SUMMARY:Stand-up\\, team",
	"X-APPLE-TRAVEL-ADVISORY-BEHAVIOR:AUTOMATIC",
	"BEGIN:VALARM",
	"ACTION:DISPLAY",
	"TRIGGER:-PT10M",
	"DESCRIPTION:Reminder",
	"END:VALARM",
	"END:VEVENT",
	"END:VCALENDAR",
);

describe("iCalendar tree", () => {
	it("round-trips an Apple event, keeping properties it does not interpret", () => {
		const root = parseICalendar(APPLE_EVENT)!;
		expect(root.components.map((c) => c.name)).toEqual(["VTIMEZONE", "VEVENT"]);
		const out = writeICalendar(root);
		expect(out).toContain("X-APPLE-TRAVEL-ADVISORY-BEHAVIOR:AUTOMATIC");
		expect(out).toContain("BEGIN:VALARM");
		expect(out).toContain("SUMMARY:Stand-up\\, team");
		expect(parseICalendar(out)).toEqual(root);
	});

	it("refuses mismatched BEGIN/END", () => {
		expect(parseICalendar(ics("BEGIN:VCALENDAR", "BEGIN:VEVENT", "END:VCALENDAR"))).toBeNull();
	});

	it("folds at 75 octets without splitting a UTF-8 character", () => {
		const line = `SUMMARY:${"é".repeat(60)}`;
		const folded = foldLine(line);
		for (const part of folded.split("\r\n")) expect(new TextEncoder().encode(part).byteLength).toBeLessThanOrEqual(75);
		expect(unfoldLines(folded)).toEqual([line]);
	});

	it("escapes text both ways", () => {
		expect(escapeText("a,b;c\\d\ne")).toBe("a\\,b\\;c\\\\d\\ne");
	});
});

describe("time zones", () => {
	it("resolves IANA ids, Windows names and vendor paths", () => {
		expect(resolveZone("Europe/London")).toBe("Europe/London");
		expect(resolveZone("Pacific Standard Time")).toBe("America/Los_Angeles");
		expect(resolveZone("/mozilla.org/20050126_1/Europe/Paris")).toBe("Europe/Paris");
		expect(resolveZone("Not/AZone")).toBeNull();
	});

	it("turns wall time into an instant across daylight saving", () => {
		const winter = wallTimeToInstant({ year: 2026, month: 1, day: 15, hour: 9, minute: 0, second: 0 }, "Europe/London");
		const summer = wallTimeToInstant({ year: 2026, month: 7, day: 15, hour: 9, minute: 0, second: 0 }, "Europe/London");
		expect(winter.toISOString()).toBe("2026-01-15T09:00:00.000Z");
		expect(summer.toISOString()).toBe("2026-07-15T08:00:00.000Z");
		expect(zoneOffsetMinutes(summer, "America/New_York")).toBe(-240);
	});
});

describe("RRULE", () => {
	const at = (y: number, m: number, d: number) => ({ year: y, month: m, day: d, hour: 9, minute: 0, second: 0 });
	const utc = (w: { year: number; month: number; day: number; hour: number; minute: number; second: number }) =>
		Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
	const days = (rule: string, start = at(2026, 1, 1), max = 10) =>
		expandRRule(parseRRule(rule)!, start, { toInstant: utc, max }).starts.map((w) => `${w.year}-${String(w.month).padStart(2, "0")}-${String(w.day).padStart(2, "0")}`);

	it("expands weekly BYDAY with COUNT", () => {
		expect(days("FREQ=WEEKLY;BYDAY=MO,WE;COUNT=4", at(2026, 3, 2))).toEqual(["2026-03-02", "2026-03-04", "2026-03-09", "2026-03-11"]);
	});

	it("expands the second Tuesday of each month", () => {
		expect(days("FREQ=MONTHLY;BYDAY=2TU;COUNT=3", at(2026, 1, 13))).toEqual(["2026-01-13", "2026-02-10", "2026-03-10"]);
	});

	it("expands the last weekday of the month with BYSETPOS", () => {
		expect(days("FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1;COUNT=3", at(2026, 1, 30))).toEqual(["2026-01-30", "2026-02-27", "2026-03-31"]);
	});

	it("skips months without the day, and stops at UNTIL", () => {
		expect(days("FREQ=MONTHLY;UNTIL=20260601T000000Z", at(2026, 1, 31))).toEqual(["2026-01-31", "2026-03-31", "2026-05-31"]);
	});

	it("expands yearly and every-other-day rules", () => {
		expect(days("FREQ=YEARLY;COUNT=3", at(2024, 2, 29))).toEqual(["2024-02-29", "2028-02-29", "2032-02-29"]);
		expect(days("FREQ=DAILY;INTERVAL=2;COUNT=3")).toEqual(["2026-01-01", "2026-01-03", "2026-01-05"]);
	});
});

describe("calendar objects", () => {
	it("extracts the start, end, and the end of a counted series in the event's zone", () => {
		const r = extractCalendarObject(APPLE_EVENT, "UTC");
		expect(r.ok).toBe(true);
		if (!r.ok) return;
		expect(r.info.uid).toBe("4F3A-1");
		expect(r.info.summary).toBe("Stand-up, team");
		expect(new Date(r.info.start.ms).toISOString()).toBe("2026-03-02T09:00:00.000Z");
		// Sixth Monday is 6 April, after the clocks change: 09:30 London = 08:30 UTC.
		expect(new Date(r.info.rangeEndMs!).toISOString()).toBe("2026-04-06T08:30:00.000Z");
	});

	it("keeps 9am local across the clock change when listing occurrences", () => {
		const occ = occurrencesBetween(APPLE_EVENT, Date.UTC(2026, 2, 1), Date.UTC(2026, 4, 1), "UTC");
		expect(occ.map((o) => new Date(o.start).toISOString().slice(0, 16))).toEqual([
			"2026-03-02T09:00",
			"2026-03-09T09:00",
			"2026-03-16T09:00",
			"2026-03-23T09:00",
			"2026-03-30T08:00",
			"2026-04-06T08:00",
		]);
	});

	it("drops EXDATEs and applies overrides", () => {
		const text = APPLE_EVENT.replace(
			"RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=6\r\n",
			"RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=6\r\nEXDATE;TZID=Europe/London:20260309T090000\r\n",
		).replace(
			"END:VCALENDAR",
			ics("BEGIN:VEVENT", "UID:4F3A-1", "RECURRENCE-ID;TZID=Europe/London:20260316T090000", "DTSTART;TZID=Europe/London:20260316T140000", "DTEND;TZID=Europe/London:20260316T143000", "SUMMARY:Moved", "END:VEVENT", "END:VCALENDAR").trimEnd(),
		);
		const occ = occurrencesBetween(text, Date.UTC(2026, 2, 1), Date.UTC(2026, 2, 20), "UTC");
		expect(occ.map((o) => [new Date(o.start).toISOString().slice(0, 16), o.summary])).toEqual([
			["2026-03-02T09:00", "Stand-up, team"],
			["2026-03-16T14:00", "Moved"],
		]);
	});

	it("keeps a UTC start in UTC when the calendar has another zone", () => {
		const text = ics("BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:u", "DTSTART:20261201T090000Z", "DURATION:PT1H", "RRULE:FREQ=DAILY;COUNT=3", "EXDATE:20261202T090000Z", "END:VEVENT", "END:VCALENDAR");
		const occ = occurrencesBetween(text, Date.UTC(2026, 11, 1), Date.UTC(2026, 11, 5), "America/New_York");
		expect(occ.map((o) => new Date(o.start).toISOString())).toEqual(["2026-12-01T09:00:00.000Z", "2026-12-03T09:00:00.000Z"]);
		const r = extractCalendarObject(text, "America/New_York");
		expect(r.ok && new Date(r.info.rangeEndMs!).toISOString()).toBe("2026-12-03T10:00:00.000Z");
	});

	it("finds today's occurrence of a series that began decades ago", () => {
		const text = ics("BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:old", "DTSTART:20000101T080000Z", "DURATION:PT30M", "RRULE:FREQ=DAILY", "END:VEVENT", "END:VCALENDAR");
		const occ = occurrencesBetween(text, Date.UTC(2026, 11, 7), Date.UTC(2026, 11, 9), "UTC");
		expect(occ.map((o) => new Date(o.start).toISOString())).toEqual(["2026-12-07T08:00:00.000Z", "2026-12-08T08:00:00.000Z"]);
		const weekly = text.replace("FREQ=DAILY", "FREQ=WEEKLY;BYDAY=MO");
		expect(occurrencesBetween(weekly, Date.UTC(2026, 11, 7), Date.UTC(2026, 11, 14), "UTC")).toHaveLength(1);
	});

	it("refuses a VTODO, two UIDs, or no start", () => {
		expect(
			extractCalendarObject(ics("BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:x", "DTSTART:20260101T000000Z", "END:VEVENT", "BEGIN:VTODO", "UID:x", "END:VTODO", "END:VCALENDAR"), "UTC"),
		).toEqual({ ok: false, reason: "unsupported_component" });
		const two = ics("BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:a", "DTSTART:20260101T000000Z", "END:VEVENT", "BEGIN:VEVENT", "UID:b", "DTSTART:20260101T000000Z", "END:VEVENT", "END:VCALENDAR");
		expect(extractCalendarObject(two, "UTC")).toEqual({ ok: false, reason: "uid" });
		expect(extractCalendarObject(ics("BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:a", "END:VEVENT", "END:VCALENDAR"), "UTC")).toEqual({ ok: false, reason: "no_start" });
	});

	it("builds a new event with a zone, then edits it keeping alarms and bumping SEQUENCE", () => {
		const now = new Date(Date.UTC(2026, 0, 1));
		const made = buildCalendarObject(null, { summary: "Lunch", start: "2026-07-01T11:00:00Z", end: "2026-07-01T12:00:00Z", timezone: "Europe/London", attendees: [{ email: "Bob@Example.com", name: "Bob" }] }, "u1", now);
		expect(made).toContain("DTSTART;TZID=Europe/London:20260701T120000");
		expect(made).toContain("BEGIN:VTIMEZONE");
		expect(unfoldLines(made).join("\n")).toMatch(/ATTENDEE;CUTYPE=INDIVIDUAL;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE;CN=Bob:mailto:bob@example.com/);
		const withAlarm = made.replace("END:VEVENT", "BEGIN:VALARM\r\nTRIGGER:-PT5M\r\nACTION:DISPLAY\r\nEND:VALARM\r\nEND:VEVENT");
		const edited = buildCalendarObject(withAlarm, { start: "2026-07-01T13:00:00Z" }, "u1", now);
		expect(edited).toContain("TRIGGER:-PT5M");
		expect(edited).toContain("SEQUENCE:1");
		expect(edited).toContain("DTEND;TZID=Europe/London:20260701T150000");
		expect(edited).toContain("SUMMARY:Lunch");
	});

	it("keeps a DURATION event's length, and a floating time's zone, when only the start or end changes", () => {
		const now = new Date(Date.UTC(2026, 0, 1));
		const dur = ics("BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:d", "DTSTART:20261210T100000Z", "DURATION:PT3H", "END:VEVENT", "END:VCALENDAR");
		expect(buildCalendarObject(dur, { start: "2026-12-11T10:00:00Z" }, "d", now)).toContain("DTEND:20261211T130000Z");
		const floating = ics("BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:f", "DTSTART:20261210T090000", "DTEND:20261210T100000", "END:VEVENT", "END:VCALENDAR");
		const edited = buildCalendarObject(floating, { end: "2026-12-10T10:00:00Z" }, "f", now, "Europe/Berlin");
		expect(edited).toContain("DTSTART;TZID=Europe/Berlin:20261210T090000");
		expect(edited).toContain("DTEND;TZID=Europe/Berlin:20261210T110000");
	});

	it("stores objects without METHOD", () => {
		expect(stripMethod(ics("BEGIN:VCALENDAR", "METHOD:REQUEST", "BEGIN:VEVENT", "UID:a", "END:VEVENT", "END:VCALENDAR"))).not.toContain("METHOD");
	});
});

describe("vCard", () => {
	const APPLE_CARD = ics(
		"BEGIN:VCARD",
		"VERSION:3.0",
		"PRODID:-//Apple Inc.//iOS 18//EN",
		"N:Lovelace;Ada;;;",
		"FN:Ada Lovelace",
		"ORG:Analytical Engines;",
		"item1.EMAIL;type=INTERNET;type=pref:ada@example.com",
		"item1.X-ABLabel:_$!<Other>!$_",
		"TEL;type=CELL;type=VOICE;type=pref:+44 20 7946 0000",
		"PHOTO;ENCODING=b;TYPE=JPEG:/9j/4AAQ",
		"UID:ada-1",
		"END:VCARD",
	);

	it("reads names, addresses and phones from an Apple card", () => {
		const s = summarizeVCard(parseVCard(APPLE_CARD)!);
		expect(s).toMatchObject({ uid: "ada-1", fn: "Ada Lovelace", givenName: "Ada", familyName: "Lovelace", org: "Analytical Engines" });
		expect(s.emails).toEqual([{ value: "ada@example.com", types: [], pref: true }]);
		expect(s.phones).toEqual([{ value: "+44 20 7946 0000", types: ["cell"], pref: true }]);
	});

	it("edits the shown fields and keeps the photo, dropping the orphaned label", () => {
		const card = applyContactInput(parseVCard(APPLE_CARD), { fn: "Ada King", emails: [{ value: "ada@new.example", types: ["work"] }] }, "ada-1");
		const out = writeVCard(card);
		expect(out).toContain("PHOTO;ENCODING=b;TYPE=JPEG:/9j/4AAQ");
		expect(out).toContain("FN:Ada King");
		expect(out).toContain("EMAIL;TYPE=internet,work:ada@new.example");
		expect(out).not.toContain("X-ABLabel");
		expect(out).not.toContain("ada@example.com");
		expect(summarizeVCard(parseVCard(out)!).uid).toBe("ada-1");
	});

	it("changes only the fields an edit names, keeping Apple's groups, labels and N parts", () => {
		const text = ics("BEGIN:VCARD", "VERSION:3.0", "UID:a", "FN:Ada", "N:Lovelace;Ada;King;Countess;", "ORG:Acme;Research", "item1.EMAIL;type=INTERNET:ada@x.com", "item1.X-ABLabel:_$!<Other>!$_", "item2.EMAIL;type=INTERNET:old@x.com", "item2.X-ABLabel:Old", "END:VCARD");
		const renamed = writeVCard(applyContactInput(parseVCard(text), { title: "Countess" }, "a"));
		expect(renamed).toContain("item1.EMAIL;TYPE=INTERNET:ada@x.com");
		expect(renamed).toContain("item1.X-ABLabel:_$!<Other>!$_");
		expect(renamed).toContain("N:Lovelace;Ada;King;Countess;");
		expect(renamed).toContain("ORG:Acme;Research");
		const fewer = writeVCard(applyContactInput(parseVCard(text), { emails: [{ value: "ada@x.com" }], org: "Initech" }, "a"));
		expect(fewer).toContain("item1.X-ABLabel");
		expect(fewer).not.toContain("old@x.com");
		expect(fewer).not.toContain("item2.X-ABLabel");
		expect(fewer).toContain("ORG:Initech;Research");
	});

	it("decodes vCard 2.1 quoted-printable names", () => {
		const s = summarizeVCard(parseVCard(ics("BEGIN:VCARD", "VERSION:2.1", "N;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:M=C3=BCller;J=C3=BCrgen;;;", "FN;CHARSET=UTF-8;ENCODING=QUOTED-PRINTABLE:J=C3=BCrgen M=C3=BC=", "ller", "UID:x", "END:VCARD"))!);
		expect(s).toMatchObject({ fn: "Jürgen Müller", givenName: "Jürgen", familyName: "Müller" });
	});

	it("reads vCard 2.1 bare parameters as types", () => {
		const s = summarizeVCard(parseVCard(ics("BEGIN:VCARD", "VERSION:2.1", "FN:X", "TEL;WORK;VOICE:123", "END:VCARD"))!);
		expect(s.phones).toEqual([{ value: "123", types: ["work"], pref: false }]);
	});
});

describe("review fixes (second round)", () => {
	it("joins soft breaks only on quoted-printable lines", async () => {
		const { parseVCard, summarizeVCard } = await import("../shared/vcard");
		const card = ["BEGIN:VCARD", "VERSION:2.1", "PHOTO;ENCODING=BASE64;TYPE=JPEG:/9j/4AAQSkZJRg==", "EMAIL;INTERNET:jo@x.com", "URL:https://e.com/?ref=", "UID:abc", "NOTE;ENCODING=QUOTED-PRINTABLE:caf=C3=A9 =", "au lait", "END:VCARD", ""].join("\r\n");
		const s = summarizeVCard(parseVCard(card)!);
		expect(s.emails.map((e) => e.value)).toEqual(["jo@x.com"]);
		expect(s.uid).toBe("abc");
		expect(s.note).toBe("café au lait");
	});

	it("always writes an FN", async () => {
		const { applyContactInput, writeVCard } = await import("../shared/vcard");
		const text = writeVCard(applyContactInput(null, { fn: "", emails: [{ value: "a@b.com" }] }, "u1"));
		expect(text).toMatch(/\r\nFN:a@b\.com\r\n/);
	});

	it("reads a repeated or skipped wall time the documented way, east and west of UTC", async () => {
		const { wallTimeToInstant } = await import("../shared/timezones");
		const at = (zone: string, y: number, mo: number, d: number, h: number, mi = 30) => wallTimeToInstant({ year: y, month: mo, day: d, hour: h, minute: mi, second: 0 }, zone).toISOString();
		// Fall back: the first (daylight) reading.
		expect(at("Europe/Berlin", 2026, 10, 25, 2)).toBe("2026-10-25T00:30:00.000Z");
		expect(at("Europe/London", 2026, 10, 25, 1)).toBe("2026-10-25T00:30:00.000Z");
		expect(at("America/New_York", 2026, 11, 1, 1)).toBe("2026-11-01T05:30:00.000Z");
		// Spring forward: an hour later than asked.
		expect(at("Europe/London", 2026, 3, 29, 1)).toBe("2026-03-29T01:30:00.000Z");
		expect(at("America/New_York", 2026, 3, 8, 2)).toBe("2026-03-08T07:30:00.000Z");
		// An ordinary time.
		expect(at("Asia/Kolkata", 2026, 6, 1, 9, 0)).toBe("2026-06-01T03:30:00.000Z");
	});

	it("keeps the shown date when an evening event becomes all day, and null zone means UTC", async () => {
		const { buildCalendarObject } = await import("../shared/calendar-events");
		const base = ["BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VEVENT", "UID:la", "DTSTART;TZID=America/Los_Angeles:20261210T200000", "DTEND;TZID=America/Los_Angeles:20261210T210000", "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");
		const now = new Date(Date.UTC(2026, 11, 1));
		expect(buildCalendarObject(base, { allDay: true }, "la", now)).toMatch(/DTSTART;VALUE=DATE:20261210/);
		const utc = buildCalendarObject(base, { timezone: null, start: "2026-12-11T04:00:00Z" }, "la", now);
		expect(utc).toMatch(/DTSTART:20261211T040000Z/);
	});
});

describe("review fixes (fourth round)", () => {
	const series = (extra: string[], overrides: string[][] = []) =>
		[
			"BEGIN:VCALENDAR",
			"VERSION:2.0",
			"BEGIN:VEVENT",
			"UID:s",
			"DTSTART:20261207T090000Z",
			"DTEND:20261207T100000Z",
			"RRULE:FREQ=WEEKLY;COUNT=4",
			...extra,
			"END:VEVENT",
			...overrides.flatMap((o) => ["BEGIN:VEVENT", "UID:s", ...o, "END:VEVENT"]),
			"END:VCALENDAR",
			"",
		].join("\r\n");
	const starts = async (ics: string) => {
		const { occurrencesBetween } = await import("../shared/calendar-events");
		return occurrencesBetween(ics, Date.UTC(2026, 11, 1), Date.UTC(2027, 0, 31), "UTC").map((o) => new Date(o.start).toISOString().slice(0, 16));
	};

	it("moves EXDATEs and overrides with the series", async () => {
		const { buildCalendarObject } = await import("../shared/calendar-events");
		const now = new Date(Date.UTC(2026, 11, 1));
		const ics = series(["EXDATE:20261221T090000Z"], [["RECURRENCE-ID:20261214T090000Z", "DTSTART:20261214T150000Z", "DTEND:20261214T160000Z", "SUMMARY:moved"]]);
		expect(await starts(ics)).toEqual(["2026-12-07T09:00", "2026-12-14T15:00", "2026-12-28T09:00"]);
		const moved = buildCalendarObject(ics, { start: "2026-12-07T10:00:00Z", end: "2026-12-07T11:00:00Z" }, "s", now);
		expect(await starts(moved)).toEqual(["2026-12-07T10:00", "2026-12-14T15:00", "2026-12-28T10:00"]);
	});

	it("drops overrides when the recurrence is cleared", async () => {
		const { buildCalendarObject } = await import("../shared/calendar-events");
		const ics = series([], [["RECURRENCE-ID:20261214T090000Z", "DTSTART:20261214T150000Z", "DTEND:20261214T160000Z"]]);
		const single = buildCalendarObject(ics, { rrule: null }, "s", new Date(Date.UTC(2026, 11, 1)));
		expect(await starts(single)).toEqual(["2026-12-07T09:00"]);
		expect(single).not.toContain("RECURRENCE-ID");
	});
});

describe("review fixes (fifth round)", () => {
	const now = new Date(Date.UTC(2026, 11, 1));
	const build = (lines: string[], overrides: string[][] = []) =>
		["BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VEVENT", "UID:s", ...lines, "END:VEVENT", ...overrides.flatMap((o) => ["BEGIN:VEVENT", "UID:s", ...o, "END:VEVENT"]), "END:VCALENDAR", ""].join("\r\n");
	const list = async (ics: string) => {
		const { occurrencesBetween } = await import("../shared/calendar-events");
		return occurrencesBetween(ics, Date.UTC(2026, 11, 1), Date.UTC(2027, 0, 31), "UTC").map((o) => new Date(o.start).toISOString().slice(0, 16));
	};

	it("keeps every instant when only the zone changes", async () => {
		const { buildCalendarObject } = await import("../shared/calendar-events");
		const ics = build(
			["DTSTART;TZID=Europe/London:20261207T090000", "DTEND;TZID=Europe/London:20261207T100000", "RRULE:FREQ=WEEKLY;COUNT=4", "EXDATE;TZID=Europe/London:20261214T090000"],
			[["RECURRENCE-ID:20261221T090000Z", "DTSTART:20261221T150000Z", "DTEND:20261221T160000Z"]],
		);
		const before = await list(ics);
		expect(before).toEqual(["2026-12-07T09:00", "2026-12-21T15:00", "2026-12-28T09:00"]);
		expect(await list(buildCalendarObject(ics, { timezone: "America/New_York" }, "s", now))).toEqual(before);
	});

	it("keeps exceptions when a series becomes all day, and back", async () => {
		const { buildCalendarObject } = await import("../shared/calendar-events");
		const ics = build(["DTSTART;TZID=America/New_York:20261207T090000", "DTEND;TZID=America/New_York:20261207T100000", "RRULE:FREQ=WEEKLY;COUNT=4", "EXDATE:20261214T140000Z"]);
		const allDay = buildCalendarObject(ics, { allDay: true }, "s", now);
		expect(await list(allDay)).toEqual(["2026-12-07T00:00", "2026-12-21T00:00", "2026-12-28T00:00"]);
		const timed = buildCalendarObject(allDay, { allDay: false, start: "2026-12-07T15:00:00Z", end: "2026-12-07T16:00:00Z", timezone: "UTC" }, "s", now);
		expect(await list(timed)).toEqual(["2026-12-07T15:00", "2026-12-21T15:00", "2026-12-28T15:00"]);
	});

	it("moves RDATEs with the series, so their overrides still match", async () => {
		const { buildCalendarObject } = await import("../shared/calendar-events");
		const ics = build(
			["DTSTART:20261207T090000Z", "DTEND:20261207T100000Z", "RRULE:FREQ=WEEKLY;COUNT=2", "RDATE:20261210T090000Z"],
			[["RECURRENCE-ID:20261210T090000Z", "DTSTART:20261210T150000Z", "DTEND:20261210T160000Z"]],
		);
		expect(await list(ics)).toEqual(["2026-12-07T09:00", "2026-12-10T15:00", "2026-12-14T09:00"]);
		const moved = buildCalendarObject(ics, { start: "2026-12-07T10:00:00Z", end: "2026-12-07T11:00:00Z" }, "s", now);
		expect(await list(moved)).toEqual(["2026-12-07T10:00", "2026-12-10T15:00", "2026-12-14T10:00"]);
	});
});

describe("review fixes (sixth round)", () => {
	const now = new Date(Date.UTC(2026, 11, 1));
	it("finds the series wherever it is in the file", async () => {
		const { extractCalendarObject } = await import("../shared/calendar-events");
		const text = ["BEGIN:VCALENDAR", "VERSION:2.0",
			"BEGIN:VEVENT", "UID:s", "RECURRENCE-ID:20261214T090000Z", "DTSTART:20261214T150000Z", "DTEND:20261214T160000Z", "SUMMARY:moved", "END:VEVENT",
			"BEGIN:VEVENT", "UID:s", "DTSTART:20261207T090000Z", "DTEND:20261207T100000Z", "RRULE:FREQ=WEEKLY", "SUMMARY:Weekly", "END:VEVENT",
			"END:VCALENDAR", ""].join("\r\n");
		const r = extractCalendarObject(text, "UTC");
		expect(r.ok && [r.info.rrule, r.info.summary, r.info.rangeEndMs]).toEqual(["FREQ=WEEKLY", "Weekly", null]);
	});

	it("edits an object that holds one occurrence of someone else's series", async () => {
		const { buildCalendarObject, occurrencesBetween } = await import("../shared/calendar-events");
		const one = ["BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VEVENT", "UID:o", "RECURRENCE-ID:20261214T090000Z", "DTSTART:20261214T090000Z", "DTEND:20261214T100000Z", "SUMMARY:One instance", "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");
		const renamed = buildCalendarObject(one, { summary: "Renamed" }, "o", now);
		expect(occurrencesBetween(renamed, Date.UTC(2026, 11, 1), Date.UTC(2026, 11, 31), "UTC").map((o) => o.summary)).toEqual(["Renamed"]);
		const moved = buildCalendarObject(one, { start: "2026-12-14T11:00:00Z", end: "2026-12-14T12:00:00Z" }, "o", now);
		expect(occurrencesBetween(moved, Date.UTC(2026, 11, 1), Date.UTC(2026, 11, 31), "UTC").map((o) => new Date(o.start).toISOString().slice(11, 16))).toEqual(["11:00"]);
		expect(() => buildCalendarObject(one, { rrule: "FREQ=DAILY" }, "o", now)).toThrow();
	});

	it("moves the RDATEs of a series that has no RRULE", async () => {
		const { buildCalendarObject, occurrencesBetween } = await import("../shared/calendar-events");
		const text = ["BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VEVENT", "UID:r", "DTSTART:20261207T090000Z", "DTEND:20261207T100000Z", "RDATE:20261210T090000Z", "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");
		const moved = buildCalendarObject(text, { start: "2026-12-07T10:00:00Z", end: "2026-12-07T11:00:00Z" }, "r", now);
		expect(occurrencesBetween(moved, Date.UTC(2026, 11, 1), Date.UTC(2026, 11, 31), "UTC").map((o) => new Date(o.start).toISOString().slice(5, 16))).toEqual(["12-07T10:00", "12-10T10:00"]);
	});
});

describe("review fixes (seventh round)", () => {
	it("keeps a moved occurrence when the limit is reached", () => {
		const ics = [
			"BEGIN:VCALENDAR",
			"VERSION:2.0",
			"PRODID:-//test//EN",
			"BEGIN:VEVENT",
			"UID:limit@test",
			"DTSTAMP:20261201T000000Z",
			"DTSTART:20261207T090000Z",
			"DTEND:20261207T100000Z",
			"RRULE:FREQ=WEEKLY;COUNT=10",
			"SUMMARY:Weekly",
			"END:VEVENT",
			"BEGIN:VEVENT",
			"UID:limit@test",
			"DTSTAMP:20261201T000000Z",
			"RECURRENCE-ID:20261214T090000Z",
			"DTSTART:20261214T150000Z",
			"DTEND:20261214T160000Z",
			"SUMMARY:moved",
			"END:VEVENT",
			"END:VCALENDAR",
			"",
		].join("\r\n");
		const occ = occurrencesBetween(ics, Date.UTC(2026, 11, 1), Date.UTC(2027, 2, 1), "UTC", 3);
		expect(occ.map((o) => [new Date(o.start).toISOString().slice(0, 13), o.summary])).toEqual([
			["2026-12-07T09", "Weekly"],
			["2026-12-14T15", "moved"],
			["2026-12-21T09", "Weekly"],
		]);
	});
});

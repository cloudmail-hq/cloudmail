/**
 * ActiveSync Calendar and Contacts items: the time zone blob, events and
 * cards to and from the device's form, and the migration that generalised
 * what a device holds.
 */

import { describe, expect, it } from "vitest";
import { decodeTimezone, encodeTimezone, rulesFor, timezoneBlob, utcBlob, zoneOfBlob } from "../shared/eas/timezone";
import { el, childText, child, childrenOf } from "../shared/eas/wbxml";
import { parseVCard, summarizeVCard } from "../shared/vcard";
import { occurrencesBetween } from "../shared/calendar-events";
import { mailboxMigrations } from "../workers/durableObject/migrations";
import { applyDeviceContact, applyDeviceEvent, calendarProperties, contactProperties, PimInputError, readDeviceEvent } from "../workers/lib/eas/pim";

const NOW = Date.UTC(2026, 11, 1);
const node = (props: ReturnType<typeof calendarProperties>) => el("AirSync:ApplicationData", props);

describe("time zone blob", () => {
	it("writes a zone's daylight rules and reads them back to the same zone", () => {
		const london = rulesFor("Europe/London", NOW);
		expect(london.bias).toBe(0);
		expect(london.daylightBias).toBe(-60);
		expect(london.daylight).toMatchObject({ month: 3, dayOfWeek: 0, week: 5, hour: 1 });
		expect(london.standard).toMatchObject({ month: 10, dayOfWeek: 0, week: 5, hour: 2 });
		for (const zone of ["Europe/London", "America/New_York", "Europe/Berlin", "Australia/Sydney", "Asia/Kolkata", "UTC"]) {
			expect(zoneOfBlob(timezoneBlob(zone, NOW), NOW)).toBe(zone);
		}
		expect(decodeTimezone(utcBlob())!.bias).toBe(0);
	});

	it("falls back to the blob's own offset for a zone it cannot name, and to UTC for junk", () => {
		const odd = timezoneBlob("Asia/Kathmandu", NOW);
		expect(zoneOfBlob(odd, NOW)).toBe("Asia/Kathmandu");
		const custom = timezoneBlob("Pacific/Chatham", NOW);
		expect(zoneOfBlob(custom, NOW)).toMatch(/^fixed:765$|^Pacific\//);
		expect(zoneOfBlob("not base64!", NOW)).toBe("UTC");
		expect(zoneOfBlob(undefined, NOW)).toBe("UTC");
	});
});

const ics = (lines: string[], extra: string[][] = []) =>
	["BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VEVENT", "UID:u1", ...lines, "END:VEVENT", ...extra.flatMap((e) => ["BEGIN:VEVENT", "UID:u1", ...e, "END:VEVENT"]), "END:VCALENDAR", ""].join("\r\n");

describe("events to the device", () => {
	const ctx = { mailbox: "me@example.com", calendarZone: "UTC", bodyLimit: 1000, now: NOW };

	it("sends a recurring meeting with its attendees, my answer, exceptions and a body", () => {
		const props = node(
			calendarProperties(
				ics(
					[
						"DTSTART;TZID=America/New_York:20261207T090000",
						"DTEND;TZID=America/New_York:20261207T100000",
						"RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=10",
						"EXDATE;TZID=America/New_York:20261214T090000",
						"SUMMARY:Standup",
						"DESCRIPTION:Bring notes",
						"ORGANIZER;CN=Bob:mailto:bob@example.org",
						"ATTENDEE;PARTSTAT=ACCEPTED;CN=Me:mailto:me@example.com",
						"ATTENDEE;PARTSTAT=NEEDS-ACTION;ROLE=OPT-PARTICIPANT:mailto:ada@example.org",
					],
					[["RECURRENCE-ID;TZID=America/New_York:20261221T090000", "DTSTART;TZID=America/New_York:20261221T110000", "DTEND;TZID=America/New_York:20261221T120000", "SUMMARY:Standup (late)"]],
				),
				ctx,
			),
		);
		expect(childText(props, "Calendar:StartTime")).toBe("20261207T140000Z");
		expect(zoneOfBlob(childText(props, "Calendar:Timezone"), NOW)).toBe("America/New_York");
		const rec = child(props, "Calendar:Recurrence")!;
		expect([childText(rec, "Calendar:Type"), childText(rec, "Calendar:DayOfWeek"), childText(rec, "Calendar:Occurrences")]).toEqual(["1", "2", "10"]);
		const exceptions = childrenOf(child(props, "Calendar:Exceptions")!, "Calendar:Exception");
		expect(exceptions.map((e) => [childText(e, "Calendar:ExceptionStartTime"), childText(e, "Calendar:Deleted") ?? "", childText(e, "Calendar:Subject") ?? ""])).toEqual([
			["20261214T140000Z", "1", ""],
			["20261221T140000Z", "", "Standup (late)"],
		]);
		expect(childText(props, "Calendar:MeetingStatus")).toBe("3");
		expect(childText(props, "Calendar:ResponseType")).toBe("3");
		const attendees = childrenOf(child(props, "Calendar:Attendees")!, "Calendar:Attendee");
		expect(attendees.map((a) => [childText(a, "Calendar:Email"), childText(a, "Calendar:AttendeeStatus"), childText(a, "Calendar:AttendeeType")])).toEqual([
			["me@example.com", "3", "1"],
			["ada@example.org", "5", "2"],
		]);
		expect(childText(child(props, "AirSyncBase:Body")!, "AirSyncBase:Data")).toBe("Bring notes");
	});

	it("sends an all-day event as midnight in the calendar's zone", () => {
		const props = node(calendarProperties(ics(["DTSTART;VALUE=DATE:20261225", "DTEND;VALUE=DATE:20261226", "SUMMARY:Holiday"]), { ...ctx, calendarZone: "Europe/Berlin" }));
		expect(childText(props, "Calendar:AllDayEvent")).toBe("1");
		expect(childText(props, "Calendar:StartTime")).toBe("20261224T230000Z");
		expect(childText(props, "Calendar:EndTime")).toBe("20261225T230000Z");
	});
});

describe("events from the device", () => {
	it("reads a new all-day event on the device's clock and a monthly rule", () => {
		const blob = timezoneBlob("Europe/Berlin", NOW);
		const data = el("AirSync:ApplicationData", [
			el("Calendar:Timezone", blob),
			el("Calendar:AllDayEvent", "1"),
			el("Calendar:StartTime", "20261224T230000Z"),
			el("Calendar:EndTime", "20261225T230000Z"),
			el("Calendar:Subject", "Holiday"),
			el("Calendar:Recurrence", [el("Calendar:Type", "3"), el("Calendar:DayOfWeek", "16"), el("Calendar:WeekOfMonth", "5"), el("Calendar:Interval", "2")]),
		]);
		const device = readDeviceEvent(data, "UTC", "me@example.com");
		expect(device.input).toMatchObject({ allDay: true, start: "2026-12-25", end: "2026-12-26", rrule: "FREQ=MONTHLY;BYDAY=-1TH;INTERVAL=2" });
	});

	it("records deleted and moved occurrences from the device", () => {
		const base = ics(["DTSTART:20261207T090000Z", "DTEND:20261207T100000Z", "RRULE:FREQ=WEEKLY;COUNT=4", "SUMMARY:Sync"]);
		const data = el("AirSync:ApplicationData", [
			el("Calendar:Exceptions", [
				el("Calendar:Exception", [el("Calendar:Deleted", "1"), el("Calendar:ExceptionStartTime", "20261214T090000Z")]),
				el("Calendar:Exception", [el("Calendar:ExceptionStartTime", "20261221T090000Z"), el("Calendar:StartTime", "20261221T150000Z"), el("Calendar:EndTime", "20261221T160000Z"), el("Calendar:Subject", "Sync (moved)")]),
			]),
		]);
		const out = applyDeviceEvent(base, readDeviceEvent(data, "UTC", "me@example.com"), "u1", new Date(NOW), "UTC");
		const starts = occurrencesBetween(out, Date.UTC(2026, 11, 1), Date.UTC(2027, 0, 31), "UTC").map((o) => [new Date(o.start).toISOString().slice(0, 16), o.summary]);
		expect(starts).toEqual([
			["2026-12-07T09:00", "Sync"],
			["2026-12-21T15:00", "Sync (moved)"],
			["2026-12-28T09:00", "Sync"],
		]);
	});

	it("refuses an event that ends before it starts", () => {
		const data = el("AirSync:ApplicationData", [el("Calendar:StartTime", "20261210T100000Z"), el("Calendar:EndTime", "20261210T090000Z")]);
		expect(() => readDeviceEvent(data, "UTC", "me@example.com")).toThrow();
	});
});

describe("contacts", () => {
	const CARD = [
		"BEGIN:VCARD",
		"VERSION:3.0",
		"UID:ada",
		"FN:Ada Lovelace",
		"N:Lovelace;Ada;Augusta;Lady;",
		"ORG:Analytical;Research",
		"TITLE:Mathematician",
		"EMAIL;TYPE=work:ada@example.org",
		"TEL;TYPE=cell:+44 1",
		"TEL;TYPE=work:+44 2",
		"ADR;TYPE=home:;;12 St James's Sq;London;;SW1Y 4JH;UK",
		"BDAY:1815-12-10",
		"PHOTO;ENCODING=b;TYPE=JPEG:AAAA",
		"END:VCARD",
		"",
	].join("\r\n");

	it("sends a card's fields in ActiveSync form", () => {
		const props = el("AirSync:ApplicationData", contactProperties(CARD, 0));
		expect(childText(props, "Contacts:FirstName")).toBe("Ada");
		expect(childText(props, "Contacts:MiddleName")).toBe("Augusta");
		expect(childText(props, "Contacts:Title")).toBe("Lady");
		expect(childText(props, "Contacts:CompanyName")).toBe("Analytical");
		expect(childText(props, "Contacts:Department")).toBe("Research");
		expect(childText(props, "Contacts:MobilePhoneNumber")).toBe("+44 1");
		expect(childText(props, "Contacts:BusinessPhoneNumber")).toBe("+44 2");
		expect(childText(props, "Contacts:HomeAddressCity")).toBe("London");
		expect(childText(props, "Contacts:Birthday")).toBe("1815-12-10T12:00:00.000Z");
	});

	it("applies a device's card and keeps what it has no field for", () => {
		const data = el("AirSync:ApplicationData", [
			el("Contacts:FirstName", "Ada"),
			el("Contacts:LastName", "King"),
			el("Contacts:Email1Address", "ada@example.org"),
			el("Contacts:HomePhoneNumber", "+44 3"),
			el("Contacts:HomeAddressCity", "Ockham"),
			el("Contacts:Birthday", "1815-12-10T00:00:00.000Z"),
		]);
		const out = applyDeviceContact(CARD, data, "ada", "2026-12-01T00:00:00Z");
		const s = summarizeVCard(parseVCard(out)!);
		expect(s.fn).toBe("Ada King");
		expect(s.phones.map((p) => p.value)).toEqual(["+44 3"]);
		expect(out).toContain("PHOTO;ENCODING=b;TYPE=JPEG:AAAA");
		expect(out).toContain(";;;Ockham;;;");
		expect(out).toContain("BDAY:1815-12-10");
		expect(s.emails[0]).toMatchObject({ value: "ada@example.org", types: ["work"] });
	});
});

describe("review fixes", () => {
	const series = ics(["DTSTART:20261207T090000Z", "DTEND:20261207T100000Z", "RRULE:FREQ=WEEKLY;COUNT=4", "SUMMARY:Sync"]);
	const span = (out: string) => occurrencesBetween(out, Date.UTC(2026, 11, 1), Date.UTC(2027, 0, 31), "UTC").map((o) => [new Date(o.start).toISOString().slice(0, 16), new Date(o.end).toISOString().slice(11, 16), o.summary]);

	it("a subject-only exception stays on its own date with the series' length", () => {
		const data = el("AirSync:ApplicationData", [
			el("Calendar:Exceptions", [el("Calendar:Exception", [el("Calendar:ExceptionStartTime", "20261214T090000Z"), el("Calendar:Subject", "Sync (renamed)")])]),
		]);
		const out = applyDeviceEvent(series, readDeviceEvent(data, "UTC", "me@example.com"), "u1", new Date(NOW), "UTC");
		expect(span(out)).toEqual([
			["2026-12-07T09:00", "10:00", "Sync"],
			["2026-12-14T09:00", "10:00", "Sync (renamed)"],
			["2026-12-21T09:00", "10:00", "Sync"],
			["2026-12-28T09:00", "10:00", "Sync"],
		]);
	});

	it("deleting an occurrence that has an override removes the override", () => {
		const moved = ics(["DTSTART:20261207T090000Z", "DTEND:20261207T100000Z", "RRULE:FREQ=WEEKLY;COUNT=4", "SUMMARY:Sync"], [["RECURRENCE-ID:20261214T090000Z", "DTSTART:20261214T150000Z", "DTEND:20261214T160000Z", "SUMMARY:Moved"]]);
		const data = el("AirSync:ApplicationData", [el("Calendar:Exceptions", [el("Calendar:Exception", [el("Calendar:Deleted", "1"), el("Calendar:ExceptionStartTime", "20261214T090000Z")])])]);
		const out = applyDeviceEvent(moved, readDeviceEvent(data, "UTC", "me@example.com"), "u1", new Date(NOW), "UTC");
		expect(span(out).map((x) => x[0])).toEqual(["2026-12-07T09:00", "2026-12-21T09:00", "2026-12-28T09:00"]);
		expect(out).not.toContain("RECURRENCE-ID");
	});

	it("keeps a birthday's date through a round trip and from phones east and west of UTC", () => {
		const card = ["BEGIN:VCARD", "VERSION:3.0", "UID:b", "FN:B", "BDAY:2000-12-10", "END:VCARD", ""].join("\r\n");
		const sent = childText(el("AirSync:ApplicationData", contactProperties(card, 0)), "Contacts:Birthday")!;
		for (const value of [sent, "2000-12-09T23:00:00.000Z", "2000-12-10T00:00:00.000Z", "2000-12-10T08:00:00.000Z", "2000-12-09T11:00:00.000Z", "2000-12-09T12:00:00.000Z", "2000-12-10T10:00:00.000Z"]) {
			const out = applyDeviceContact(card, el("AirSync:ApplicationData", [el("Contacts:FirstName", "B"), el("Contacts:Birthday", value)]), "b", "2026-12-01T00:00:00Z");
			expect(out, value).toContain("BDAY:2000-12-10");
		}
	});
});

describe("review fixes (second round)", () => {
	const ctx = { mailbox: "me@example.com", calendarZone: "UTC", bodyLimit: 1000, now: NOW };

	it("a truncated body from the phone leaves the stored one", () => {
		const long = "x".repeat(5000);
		const base = ics(["DTSTART:20261210T100000Z", "DTEND:20261210T110000Z", "SUMMARY:Plan", `DESCRIPTION:${long}`]);
		const data = el("AirSync:ApplicationData", [
			el("Calendar:Subject", "Plan (renamed)"),
			el("AirSyncBase:Body", [el("AirSyncBase:Type", "1"), el("AirSyncBase:Truncated", "1"), el("AirSyncBase:Data", long.slice(0, 1000))]),
		]);
		const out = applyDeviceEvent(base, readDeviceEvent(data, "UTC", "me@example.com"), "u1", new Date(NOW), "UTC");
		expect(out.replace(/\r\n /g, "")).toContain(`DESCRIPTION:${long}`);
		expect(out).toContain("SUMMARY:Plan (renamed)");
	});

	it("does not send a monthly every-weekday rule as a first-week rule", () => {
		const props = node(calendarProperties(ics(["DTSTART:20261207T090000Z", "DTEND:20261207T100000Z", "RRULE:FREQ=MONTHLY;BYDAY=MO,TU", "SUMMARY:x"]), ctx));
		expect(child(props, "Calendar:Recurrence")).toBeUndefined();
		const nth = node(calendarProperties(ics(["DTSTART:20261207T090000Z", "DTEND:20261207T100000Z", "RRULE:FREQ=MONTHLY;BYDAY=1MO", "SUMMARY:x"]), ctx));
		expect(childText(child(nth, "Calendar:Recurrence")!, "Calendar:WeekOfMonth")).toBe("1");
	});

	it("a change the event cannot take is refused for the item, not thrown", () => {
		const occurrence = ics(["RECURRENCE-ID:20261210T100000Z", "DTSTART:20261210T100000Z", "DTEND:20261210T110000Z", "SUMMARY:One date", "ORGANIZER:mailto:bob@example.org", "ATTENDEE:mailto:me@example.com"]);
		const data = el("AirSync:ApplicationData", [el("Calendar:StartTime", "20261210T100000Z"), el("Calendar:EndTime", "20261210T110000Z"), el("Calendar:Recurrence", [el("Calendar:Type", "0")])]);
		expect(() => applyDeviceEvent(occurrence, readDeviceEvent(data, "UTC", "me@example.com"), "u1", new Date(NOW), "UTC")).toThrow(PimInputError);
	});

	it("finds an all-day override east of UTC by its own date", () => {
		const base = ics(["DTSTART;VALUE=DATE:20261203", "DTEND;VALUE=DATE:20261204", "RRULE:FREQ=WEEKLY;COUNT=4", "SUMMARY:Day"], [["RECURRENCE-ID;VALUE=DATE:20261210", "DTSTART;VALUE=DATE:20261211", "DTEND;VALUE=DATE:20261212", "SUMMARY:Moved"]]);
		// Berlin midnight on 10 December is 23:00 UTC on the 9th.
		const data = el("AirSync:ApplicationData", [el("Calendar:Exceptions", [el("Calendar:Exception", [el("Calendar:Deleted", "1"), el("Calendar:ExceptionStartTime", "20261209T230000Z")])])]);
		const out = applyDeviceEvent(base, readDeviceEvent(data, "Europe/Berlin", "me@example.com"), "u1", new Date(NOW), "Europe/Berlin");
		expect(out).not.toContain("RECURRENCE-ID");
		expect(out.match(/EXDATE/g)).toHaveLength(1);
	});

	it("keeps a card's fourth address and its extra ORG units on a phone edit", () => {
		const card = ["BEGIN:VCARD", "VERSION:3.0", "UID:c", "FN:C", "ORG:Acme;Research;Platform", "EMAIL:a@x.org", "EMAIL:b@x.org", "EMAIL:c@x.org", "EMAIL:d@x.org", "END:VCARD", ""].join("\r\n");
		const data = el("AirSync:ApplicationData", [
			el("Contacts:FirstName", "C"),
			el("Contacts:CompanyName", "Acme"),
			el("Contacts:Department", "Research"),
			el("Contacts:Email1Address", "a@x.org"),
			el("Contacts:Email2Address", "b@x.org"),
			el("Contacts:Email3Address", "c@x.org"),
		]);
		const out = applyDeviceContact(card, data, "c", "2026-12-01T00:00:00Z");
		expect(summarizeVCard(parseVCard(out)!).emails.map((e) => e.value)).toEqual(["a@x.org", "b@x.org", "c@x.org", "d@x.org"]);
		expect(out).toContain("ORG:Acme;Research;Platform");
	});

	it("uses today's rules for an old series, and keeps the event's own zone on a tie", () => {
		const blob = timezoneBlob("America/New_York", NOW);
		expect(decodeTimezone(blob)!.daylight).toMatchObject({ month: 3, week: 2 });
		const old = node(calendarProperties(ics(["DTSTART;TZID=America/New_York:20050110T090000", "DTEND;TZID=America/New_York:20050110T100000", "RRULE:FREQ=WEEKLY", "SUMMARY:Old"]), ctx));
		expect(decodeTimezone(childText(old, "Calendar:Timezone"))!.daylight).toMatchObject({ month: 3, week: 2 });
		const paris = timezoneBlob("Europe/Paris", NOW);
		expect(zoneOfBlob(paris, NOW, "Europe/Paris")).toBe("Europe/Paris");
		expect(zoneOfBlob(paris, NOW, "Europe/Berlin")).toBe("Europe/Berlin");
	});

	it("matches a nameless blob against the common zones quickly, even cold", () => {
		// Chatham's rules with the names left out, as some phones send: no name
		// to look up, and no common zone matches, so every candidate is checked.
		const rules = decodeTimezone(timezoneBlob("Pacific/Chatham", NOW))!;
		const nameless = encodeTimezone({ ...rules, standardName: "", daylightName: "" });
		// A year no other test has filled the cache for.
		const cold = Date.UTC(2031, 5, 1);
		const t = performance.now();
		expect(zoneOfBlob(nameless, cold)).toMatch(/^fixed:/);
		expect(performance.now() - t).toBeLessThan(60);
	});
});

describe("review fixes (third round)", () => {
	it("sends a date UNTIL as the last day's start in the calendar's zone", () => {
		const ctx = { mailbox: "me@example.com", calendarZone: "America/New_York", bodyLimit: 0, now: NOW };
		const props = node(calendarProperties(ics(["DTSTART;VALUE=DATE:20261203", "DTEND;VALUE=DATE:20261204", "RRULE:FREQ=WEEKLY;UNTIL=20261231", "SUMMARY:Day"]), ctx));
		const rec = child(props, "Calendar:Recurrence")!;
		// Midnight on 31 December in New York is 05:00 UTC; the last day is kept.
		expect(childText(rec, "Calendar:Until")).toBe("20261231T050000Z");
		expect(childText(props, "Calendar:StartTime")).toBe("20261203T050000Z");
		const utc = node(calendarProperties(ics(["DTSTART:20261207T090000Z", "DTEND:20261207T100000Z", "RRULE:FREQ=WEEKLY;UNTIL=20261228T090000Z", "SUMMARY:x"]), { ...ctx, calendarZone: "UTC" }));
		expect(childText(child(utc, "Calendar:Recurrence")!, "Calendar:Until")).toBe("20261228T090000Z");
	});
});

describe("review fixes (fourth round)", () => {
	const ctx = { mailbox: "me@example.com", calendarZone: "UTC", bodyLimit: 0, now: NOW };
	const recurrenceFor = (rrule: string) => child(node(calendarProperties(ics(["DTSTART:20261207T090000Z", "DTEND:20261207T100000Z", `RRULE:${rrule}`, "SUMMARY:x"]), ctx)), "Calendar:Recurrence");

	it("sends no Recurrence for a rule a phone cannot express exactly", () => {
		for (const rrule of ["FREQ=DAILY;INTERVAL=2;BYDAY=TU", "FREQ=MONTHLY;BYMONTHDAY=1,15", "FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=-1", "FREQ=MONTHLY;BYMONTHDAY=-1", "FREQ=YEARLY;BYMONTH=1,7"]) {
			expect(recurrenceFor(rrule), rrule).toBeUndefined();
		}
		expect(recurrenceFor("FREQ=DAILY;BYDAY=MO,TU,WE,TH,FR")).toBeDefined();
		expect(recurrenceFor("FREQ=MONTHLY;BYMONTHDAY=15")).toBeDefined();
	});

	it("a phone edit keeps a rule the phone was never sent", () => {
		const base = ics(["DTSTART:20261207T090000Z", "DTEND:20261207T100000Z", "RRULE:FREQ=MONTHLY;BYMONTHDAY=1,15", "SUMMARY:Pay day"]);
		const data = el("AirSync:ApplicationData", [el("Calendar:Subject", "Pay day!"), el("Calendar:StartTime", "20261207T090000Z"), el("Calendar:EndTime", "20261207T100000Z")]);
		const out = applyDeviceEvent(base, readDeviceEvent(data, "UTC", "me@example.com"), "u1", new Date(NOW), "UTC");
		expect(out).toContain("RRULE:FREQ=MONTHLY;BYMONTHDAY=1,15");
		expect(out).toContain("SUMMARY:Pay day!");
		// A rule the phone was sent and dropped does end the series.
		const weekly = ics(["DTSTART:20261207T090000Z", "DTEND:20261207T100000Z", "RRULE:FREQ=WEEKLY", "SUMMARY:x"]);
		expect(applyDeviceEvent(weekly, readDeviceEvent(data, "UTC", "me@example.com"), "u1", new Date(NOW), "UTC")).not.toContain("RRULE");
	});

	it("sends a home fax as a home fax, and keeps numbers the phone has no field for", () => {
		const tels = Array.from({ length: 9 }, (_, i) => `TEL;TYPE=cell:+1 555 01${String(i).padStart(2, "0")}`);
		const card = ["BEGIN:VCARD", "VERSION:3.0", "UID:p", "FN:P", "TEL;TYPE=home,fax:+1 555 0999", ...tels, "END:VCARD", ""].join("\r\n");
		const props = el("AirSync:ApplicationData", contactProperties(card, 0));
		expect(childText(props, "Contacts:HomeFaxNumber")).toBe("+1 555 0999");
		expect(childText(props, "Contacts:MobilePhoneNumber")).toBe("+1 555 0100");
		// The phone echoes what it was sent; the numbers it was not sent stay.
		const echoed = el("AirSync:ApplicationData", [el("Contacts:FirstName", "P2"), ...props.children!.filter((c) => typeof c !== "string" && /Phone|Fax|Pager|Car|Radio|Assistant/.test(c.tag))]);
		const out = applyDeviceContact(card, echoed, "p", "2026-12-01T00:00:00Z");
		const values = summarizeVCard(parseVCard(out)!).phones.map((p) => p.value).sort();
		expect(values).toEqual(["+1 555 0999", ...tels.map((t) => t.split(":")[1]!)].sort());
	});

	it("keeps the department and units when the company is cleared", () => {
		const card = ["BEGIN:VCARD", "VERSION:3.0", "UID:o", "FN:O", "ORG:Acme;Research;Platform", "END:VCARD", ""].join("\r\n");
		const data = el("AirSync:ApplicationData", [el("Contacts:FirstName", "O"), el("Contacts:Department", "Research")]);
		expect(applyDeviceContact(card, data, "o", "2026-12-01T00:00:00Z")).toContain("ORG:;Research;Platform");
		const none = el("AirSync:ApplicationData", [el("Contacts:FirstName", "O")]);
		const plain = ["BEGIN:VCARD", "VERSION:3.0", "UID:o", "FN:O", "ORG:Acme", "END:VCARD", ""].join("\r\n");
		expect(applyDeviceContact(plain, none, "o", "2026-12-01T00:00:00Z")).not.toContain("ORG");
	});
});

describe("review fixes (fifth round)", () => {
	const ctx = { mailbox: "me@example.com", calendarZone: "UTC", bodyLimit: 0, now: NOW };

	it("sends no Recurrence for a BYSETPOS rule", () => {
		for (const rrule of ["FREQ=MONTHLY;BYDAY=MO,TU;BYSETPOS=2", "FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1"]) {
			const props = node(calendarProperties(ics(["DTSTART:20261207T090000Z", "DTEND:20261207T100000Z", `RRULE:${rrule}`, "SUMMARY:x"]), ctx));
			expect(child(props, "Calendar:Recurrence"), rrule).toBeUndefined();
		}
	});

	it("moves an all-day occurrence to the day the phone chose", () => {
		const base = ics(["DTSTART;VALUE=DATE:20261203", "DTEND;VALUE=DATE:20261204", "RRULE:FREQ=WEEKLY;COUNT=4", "SUMMARY:Day"]);
		const data = el("AirSync:ApplicationData", [
			el("Calendar:Exceptions", [el("Calendar:Exception", [el("Calendar:ExceptionStartTime", "20261210T000000Z"), el("Calendar:StartTime", "20261211T000000Z"), el("Calendar:EndTime", "20261212T000000Z")])]),
		]);
		const out = applyDeviceEvent(base, readDeviceEvent(data, "UTC", "me@example.com"), "u1", new Date(NOW), "UTC");
		expect(out).toContain("RECURRENCE-ID;VALUE=DATE:20261210");
		expect(out).toContain("DTSTART;VALUE=DATE:20261211");
		expect(out).toContain("DTEND;VALUE=DATE:20261212");
	});

	it("keeps a second address of the same kind, and the PO box", () => {
		const card = ["BEGIN:VCARD", "VERSION:3.0", "UID:a", "FN:A", "ADR;TYPE=home:;;1 Home St;Town;;111;UK", "ADR;TYPE=home:;;2 Home St;Town;;222;UK", "ADR;TYPE=work:PO Box 12;Floor 3;1 Main St;City;;333;UK", "END:VCARD", ""].join("\r\n");
		const sent = el("AirSync:ApplicationData", contactProperties(card, 0));
		const echoed = el("AirSync:ApplicationData", [el("Contacts:FirstName", "A2"), ...sent.children!.filter((c) => typeof c !== "string" && /Address/.test(c.tag))]);
		const out = applyDeviceContact(card, echoed, "a", "2026-12-01T00:00:00Z");
		expect(out).toContain("ADR;TYPE=home:;;1 Home St;Town;;111;UK");
		expect(out).toContain("ADR;TYPE=home:;;2 Home St;Town;;222;UK");
		expect(out).toContain("ADR;TYPE=work:PO Box 12;Floor 3;1 Main St;City;;333;UK");
		// A real change to the street replaces both street parts, and keeps the PO box.
		const moved = el("AirSync:ApplicationData", [el("Contacts:FirstName", "A2"), el("Contacts:BusinessAddressStreet", "9 New Rd"), el("Contacts:BusinessAddressCity", "City")]);
		expect(applyDeviceContact(card, moved, "a", "2026-12-01T00:00:00Z")).toContain("ADR;TYPE=work:PO Box 12;;9 New Rd;City;;;");
	});
});

describe("review fixes (sixth round)", () => {
	it("a device that asked for no body text gets no Body, and its echo keeps the stored one", () => {
		const ctx0 = { mailbox: "me@example.com", calendarZone: "UTC", bodyLimit: 0, now: NOW };
		const base = ics(["DTSTART:20261210T100000Z", "DTEND:20261210T110000Z", "SUMMARY:Plan", "DESCRIPTION:Keep me"]);
		const props = node(calendarProperties(base, ctx0));
		expect(child(props, "AirSyncBase:Body")).toBeUndefined();
		const out = applyDeviceEvent(base, readDeviceEvent(props, "UTC", "me@example.com"), "u1", new Date(NOW), "UTC");
		expect(out).toContain("DESCRIPTION:Keep me");
		const card = ["BEGIN:VCARD", "VERSION:3.0", "UID:n", "FN:N", "NOTE:Keep me too", "END:VCARD", ""].join("\r\n");
		const cprops = el("AirSync:ApplicationData", contactProperties(card, 0));
		expect(child(cprops, "AirSyncBase:Body")).toBeUndefined();
		expect(applyDeviceContact(card, cprops, "n", "2026-12-01T00:00:00Z")).toContain("NOTE:Keep me too");
	});

	it("an alarm after the start is not sent as a reminder, and a phone edit keeps it", () => {
		const ctx = { mailbox: "me@example.com", calendarZone: "UTC", bodyLimit: 0, now: NOW };
		const base = ics(["DTSTART:20261210T100000Z", "DTEND:20261210T110000Z", "SUMMARY:x"], []).replace("END:VEVENT", "BEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:PT15M\r\nEND:VALARM\r\nEND:VEVENT");
		const props = node(calendarProperties(base, ctx));
		expect(childText(props, "Calendar:Reminder")).toBeUndefined();
		const out = applyDeviceEvent(base, readDeviceEvent(props, "UTC", "me@example.com"), "u1", new Date(NOW), "UTC");
		expect(out).toContain("TRIGGER:PT15M");
	});
});

describe("review fixes (seventh round)", () => {
	it("sends no Recurrence for a yearly BYDAY rule without BYMONTH", () => {
		const ctx = { mailbox: "me@example.com", calendarZone: "UTC", bodyLimit: 0, now: NOW };
		const props = node(calendarProperties(ics(["DTSTART:20260310T090000Z", "DTEND:20260310T100000Z", "RRULE:FREQ=YEARLY;BYDAY=-1SU", "SUMMARY:x"]), ctx));
		expect(child(props, "Calendar:Recurrence")).toBeUndefined();
		const withMonth = node(calendarProperties(ics(["DTSTART:20260310T090000Z", "DTEND:20260310T100000Z", "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU", "SUMMARY:x"]), ctx));
		expect(childText(child(withMonth, "Calendar:Recurrence")!, "Calendar:Type")).toBe("6");
	});
});

describe("migration 56", () => {
	it("comes right after 55", () => {
		const names = mailboxMigrations.map((m) => m.name);
		expect(names.indexOf("56_eas_calendar_contacts")).toBe(names.indexOf("55_calendar_contacts") + 1);
	});
});

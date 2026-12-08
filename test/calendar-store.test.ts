/**
 * The calendar and contacts store (migration 55) over real SQLite: counters,
 * tombstones, token floors, collection limits and the API-facing queries.
 */

import { describe, expect, it } from "vitest";
import * as cal from "../workers/durableObject/calendar";
import { mailboxSqlite } from "./helpers/mailbox-sqlite";

const NOW = Date.UTC(2026, 11, 1);
const DAY = 24 * 60 * 60 * 1000;

const event = (uid: string, start = "20261210T100000Z") =>
	["BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VEVENT", `UID:${uid}`, `DTSTART:${start}`, "DURATION:PT1H", `SUMMARY:${uid}`, "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");
const card = (uid: string, fn: string, email: string) => ["BEGIN:VCARD", "VERSION:3.0", `UID:${uid}`, `FN:${fn}`, `EMAIL:${email}`, "END:VCARD", ""].join("\r\n");

describe("calendar store", () => {
	it("makes the defaults on first use and keeps the last calendar", () => {
		const { ctx } = mailboxSqlite();
		expect(cal.listCalendars(ctx, NOW).map((c) => c.id)).toEqual(["default"]);
		expect(cal.listAddressBooks(ctx, NOW).map((b) => b.id)).toEqual(["contacts"]);
		expect(cal.deleteCalendar(ctx, "default", NOW)).toBe("last");
		expect(cal.createCalendar(ctx, "work", { name: "Work" }, NOW)).toMatchObject({ ok: true });
		expect(cal.createCalendar(ctx, "work", {}, NOW)).toEqual({ ok: false, reason: "exists" });
		expect(cal.createCalendar(ctx, "../x", {}, NOW)).toEqual({ ok: false, reason: "invalid" });
		expect(cal.deleteCalendar(ctx, "default", NOW)).toBe("deleted");
		expect(cal.listCalendars(ctx, NOW)[0]).toMatchObject({ id: "work", isDefault: true });
	});

	it("bumps the counter on every change and reports tombstones", () => {
		const { ctx } = mailboxSqlite();
		const a = cal.putEvent(ctx, "default", "a.ics", event("a"), {}, NOW, "e1");
		const b = cal.putEvent(ctx, "default", "b.ics", event("b"), {}, NOW, "e2");
		expect(a).toMatchObject({ status: "created", modseq: 1 });
		expect(b).toMatchObject({ status: "created", modseq: 2 });
		expect(cal.deleteItem(ctx, "event", "default", "a.ics", {}, NOW)).toEqual({ status: "deleted", modseq: 3 });
		const since = cal.changesSince(ctx, "event", "default", 2, 100);
		expect(since).toMatchObject({ ok: true, token: 3, changed: [{ name: "a.ics", deleted: true }] });
		const fresh = cal.changesSince(ctx, "event", "default", 0, 100);
		expect(fresh.ok && fresh.changed.map((c) => c.name)).toEqual(["b.ics"]);
		// A PUT to the deleted name brings it back under the same row.
		expect(cal.putEvent(ctx, "default", "a.ics", event("a"), { ifNoneMatchAny: true }, NOW, "e9")).toMatchObject({ status: "created", id: "e1" });
	});

	it("pages a long change list and refuses tokens from the future or below the floor", () => {
		const { ctx } = mailboxSqlite();
		for (let i = 0; i < 5; i += 1) cal.putEvent(ctx, "default", `${i}.ics`, event(`u${i}`), {}, NOW, `e${i}`);
		const first = cal.changesSince(ctx, "event", "default", 0, 2);
		expect(first).toMatchObject({ ok: true, token: 2, truncated: true });
		const rest = cal.changesSince(ctx, "event", "default", 2, 10);
		expect(rest).toMatchObject({ ok: true, token: 5, truncated: false });
		expect(cal.changesSince(ctx, "event", "default", 99, 10)).toEqual({ ok: false, reason: "invalid_token" });

		cal.deleteItem(ctx, "event", "default", "0.ics", {}, NOW);
		expect(cal.purgeTombstones(ctx, NOW + 91 * DAY)).toBe(1);
		expect(cal.changesSince(ctx, "event", "default", 3, 10)).toEqual({ ok: false, reason: "invalid_token" });
		expect(cal.changesSince(ctx, "event", "default", 6, 10)).toMatchObject({ ok: true });
	});

	it("refuses an old token after a calendar is deleted and made again under the same id", () => {
		const { ctx } = mailboxSqlite();
		cal.createCalendar(ctx, "work", {}, NOW);
		for (let i = 0; i < 3; i += 1) cal.putEvent(ctx, "work", `${i}.ics`, event(`w${i}`), {}, NOW, `w${i}`);
		const old = cal.changesSince(ctx, "event", "work", 0, 100, NOW);
		expect(old.ok).toBe(true);
		cal.deleteCalendar(ctx, "work", NOW);
		cal.createCalendar(ctx, "work", {}, NOW + 1000);
		for (let i = 0; i < 5; i += 1) cal.putEvent(ctx, "work", `n${i}.ics`, event(`n${i}`), {}, NOW + 1000, `n${i}`);
		expect(cal.changesSince(ctx, "event", "work", old.ok ? old.token : 0, 100, NOW)).toEqual({ ok: false, reason: "invalid_token" });
	});

	it("lets an initial sync page past a raised token floor", () => {
		const { ctx } = mailboxSqlite();
		for (let i = 0; i < 4; i += 1) cal.putEvent(ctx, "default", `${i}.ics`, event(`u${i}`), {}, NOW, `e${i}`);
		cal.putEvent(ctx, "default", "gone.ics", event("gone"), {}, NOW, "eg");
		cal.deleteItem(ctx, "event", "default", "gone.ics", {}, NOW);
		cal.purgeTombstones(ctx, NOW + 91 * DAY);
		const first = cal.changesSince(ctx, "event", "default", 0, 2, NOW);
		expect(first).toMatchObject({ ok: true, truncated: true, initial: true });
		const started = first.ok ? first.started! : 0;
		const next = cal.changesSince(ctx, "event", "default", first.ok ? first.token : 0, 10, NOW, started);
		expect(next.ok && next.changed.map((c) => c.name)).toEqual(["2.ics", "3.ics"]);
		expect(cal.changesSince(ctx, "event", "default", first.ok ? first.token : 0, 10, NOW, false)).toEqual({ ok: false, reason: "invalid_token" });
	});

	it("finds events by window, recurring ones included", () => {
		const { ctx } = mailboxSqlite();
		cal.putEvent(ctx, "default", "near.ics", event("near"), {}, NOW, "e1");
		cal.putEvent(ctx, "default", "far.ics", event("far", "20280101T100000Z"), {}, NOW, "e2");
		const weekly = event("weekly", "20260105T090000Z").replace("DURATION:PT1H", "DURATION:PT1H\r\nRRULE:FREQ=WEEKLY;BYDAY=MO");
		cal.putEvent(ctx, "default", "weekly.ics", weekly, {}, NOW, "e3");
		const from = Date.UTC(2026, 11, 7);
		const to = Date.UTC(2026, 11, 14);
		expect(cal.queryEvents(ctx, "default", from, to, null).map((m) => m.name).sort()).toEqual(["near.ics", "weekly.ics"]);
		const occ = cal.eventsBetween(ctx, from, to, [], 100, NOW);
		expect(occ.map((o) => new Date(o.start).toISOString())).toEqual(["2026-12-07T09:00:00.000Z", "2026-12-10T10:00:00.000Z"]);
		expect(cal.eventsByUid(ctx, "weekly")).toHaveLength(1);
	});

	it("searches contacts by name and address, escaping LIKE characters", () => {
		const { ctx } = mailboxSqlite();
		cal.putContact(ctx, "contacts", "ada.vcf", card("ada", "Ada Lovelace", "ada@example.org"), {}, NOW, "c1");
		cal.putContact(ctx, "contacts", "pct.vcf", card("pct", "100% Real", "real@example.org"), {}, NOW, "c2");
		expect(cal.searchContacts(ctx, "lovelace", [], 10, 0, NOW).contacts.map((c) => c.id)).toEqual(["c1"]);
		expect(cal.searchContacts(ctx, "%", [], 10, 0, NOW).contacts.map((c) => c.id)).toEqual(["c2"]);
		expect(cal.contactsWithEmail(ctx, "ADA@example.org").map((c) => c.id)).toEqual(["c1"]);
		expect(cal.putContact(ctx, "contacts", "x.vcf", "BEGIN:VCARD\r\nFN:No uid\r\nEND:VCARD", {}, NOW, "c3")).toEqual({ status: "invalid", reason: "uid" });
	});

	it("renames an item within its calendar, and answers an open-ended time range", () => {
		const { ctx } = mailboxSqlite();
		const daily = event("d", "20260105T090000Z").replace("DURATION:PT1H", "DURATION:PT1H\r\nRRULE:FREQ=DAILY");
		cal.putEvent(ctx, "default", "d.ics", daily, {}, NOW, "e1");
		expect(cal.moveItemSafe(ctx, "event", "default", "d.ics", "default", "renamed.ics", true, NOW, "e2")).toMatchObject({ status: "created" });
		expect(cal.getItem(ctx, "event", "default", "d.ics")).toBeNull();
		expect(cal.queryEvents(ctx, "default", Date.UTC(2026, 11, 1), null, null).map((m) => m.name)).toEqual(["renamed.ics"]);
		expect(cal.queryEvents(ctx, "default", null, Date.UTC(2026, 0, 1), null)).toEqual([]);
	});

	it("moves an item between calendars, keeping its UID unique per calendar", () => {
		const { ctx } = mailboxSqlite();
		cal.createCalendar(ctx, "work", {}, NOW);
		cal.putEvent(ctx, "default", "a.ics", event("a"), {}, NOW, "e1");
		cal.putEvent(ctx, "work", "other.ics", event("a"), {}, NOW, "e2");
		// The destination already holds that UID under another name.
		expect(cal.moveItemSafe(ctx, "event", "default", "a.ics", "work", "a.ics", true, NOW, "e3")).toMatchObject({ status: "uid_conflict" });
		expect(cal.getItem(ctx, "event", "default", "a.ics")).not.toBeNull();
		cal.deleteItem(ctx, "event", "work", "other.ics", {}, NOW);
		expect(cal.moveItemSafe(ctx, "event", "default", "a.ics", "work", "a.ics", true, NOW, "e4")).toMatchObject({ status: "created" });
		expect(cal.getItem(ctx, "event", "default", "a.ics")).toBeNull();
	});
});

describe("calendar store (second review round)", () => {
	it("reports a deletion made between the pages of an initial sync", () => {
		const { ctx } = mailboxSqlite();
		for (let i = 0; i < 4; i += 1) cal.putEvent(ctx, "default", `${i}.ics`, event(`u${i}`), {}, NOW, `e${i}`);
		const first = cal.changesSince(ctx, "event", "default", 0, 2, NOW);
		expect(first.ok && first.changed.map((c) => c.name)).toEqual(["0.ics", "1.ics"]);
		cal.deleteItem(ctx, "event", "default", "0.ics", {}, NOW);
		const next = cal.changesSince(ctx, "event", "default", first.ok ? first.token : 0, 10, NOW, first.ok ? first.started! : true);
		expect(next.ok && next.changed.map((c) => [c.name, c.deleted])).toEqual([
			["2.ics", false],
			["3.ics", false],
			["0.ics", true],
		]);
	});

	it("finds a phone number with letters in any case", () => {
		const { ctx } = mailboxSqlite();
		cal.putContact(ctx, "contacts", "f.vcf", ["BEGIN:VCARD", "VERSION:3.0", "UID:f", "FN:Shop", "TEL:1-800-FLOWERS", "END:VCARD", ""].join("\r\n"), {}, NOW, "c1");
		cal.putContact(ctx, "contacts", "g.vcf", ["BEGIN:VCARD", "VERSION:3.0", "UID:g", "FN:Other", "TEL:1-800-FLOWERS", "END:VCARD", ""].join("\r\n").replace("FLOWERS", "flowers"), {}, NOW, "c2");
		expect(cal.searchContacts(ctx, "FLOWERS", [], 10, 0, NOW).total).toBe(2);
	});
});

describe("calendar store (fourth review round)", () => {
	it("makes an initial sync start over when a tombstone after its start is purged", () => {
		const { ctx } = mailboxSqlite();
		for (let i = 0; i < 4; i += 1) cal.putEvent(ctx, "default", `${i}.ics`, event(`u${i}`), {}, NOW, `e${i}`);
		const first = cal.changesSince(ctx, "event", "default", 0, 2, NOW);
		expect(first.ok && first.changed.map((c) => c.name)).toEqual(["0.ics", "1.ics"]);
		cal.deleteItem(ctx, "event", "default", "0.ics", {}, NOW);
		cal.purgeTombstones(ctx, NOW + 91 * DAY);
		expect(cal.changesSince(ctx, "event", "default", first.ok ? first.token : 0, 10, NOW, first.ok ? first.started! : true)).toEqual({ ok: false, reason: "invalid_token" });
	});

	it("matches contact search on values only, not the stored JSON", () => {
		const { ctx } = mailboxSqlite();
		cal.putContact(ctx, "contacts", "a.vcf", card("a", "Ada Lovelace", "ada@example.org"), {}, NOW, "c1");
		cal.putContact(ctx, "contacts", "v.vcf", card("v", "Valerie Smith", "vs@example.org"), {}, NOW, "c2");
		expect(cal.searchContacts(ctx, "val", [], 10, 0, NOW).contacts.map((c) => c.id)).toEqual(["c2"]);
		expect(cal.searchContacts(ctx, "pref", [], 10, 0, NOW).total).toBe(0);
		expect(cal.searchContacts(ctx, "ada@", [], 10, 0, NOW).contacts.map((c) => c.id)).toEqual(["c1"]);
	});
});

describe("review fixes (eighth round)", () => {
	it("keeps only a time zone the runtime knows", () => {
		const { ctx } = mailboxSqlite();
		cal.listCalendars(ctx, NOW);
		cal.createCalendar(ctx, "work", { name: "Work", timezone: "Not/AZone" }, NOW);
		expect(cal.getCalendar(ctx, "work", NOW)!.timezone).toBe("UTC");
		cal.updateCalendar(ctx, "work", { timezone: "W. Europe Standard Time" }, NOW);
		expect(cal.getCalendar(ctx, "work", NOW)!.timezone).toBe("Europe/Berlin");
		cal.updateCalendar(ctx, "work", { timezone: "Mars/Olympus" }, NOW);
		expect(cal.getCalendar(ctx, "work", NOW)!.timezone).toBe("Europe/Berlin");
		expect(cal.putEvent(ctx, "work", "a.ics", event("a"), {}, NOW, "e1")).toMatchObject({ status: "created" });
	});

	it("answers a time-range query exactly for timed events", () => {
		const { ctx } = mailboxSqlite();
		cal.listCalendars(ctx, NOW);
		cal.putEvent(ctx, "default", "a.ics", event("a", "20261210T100000Z"), {}, NOW, "e1");
		const ids = (from: number, to: number) => cal.queryEvents(ctx, "default", from, to, null).map((m) => m.name);
		// 10:00-11:00: a window ending at 10:00 or starting at 11:00 misses it.
		expect(ids(Date.UTC(2026, 11, 10, 0), Date.UTC(2026, 11, 10, 10))).toEqual([]);
		expect(ids(Date.UTC(2026, 11, 10, 11), Date.UTC(2026, 11, 11))).toEqual([]);
		expect(ids(Date.UTC(2026, 11, 10, 10, 30), Date.UTC(2026, 11, 10, 12))).toEqual(["a.ics"]);
	});
});

describe("review fixes (ninth round)", () => {
	it("finds an occurrence moved before the series' start, and an object of overrides alone", () => {
		const { ctx } = mailboxSqlite();
		cal.listCalendars(ctx, NOW);
		const moved = [
			"BEGIN:VCALENDAR", "VERSION:2.0",
			"BEGIN:VEVENT", "UID:m", "DTSTART:20261214T100000Z", "DURATION:PT1H", "RRULE:FREQ=WEEKLY;COUNT=3", "SUMMARY:Series", "END:VEVENT",
			"BEGIN:VEVENT", "UID:m", "RECURRENCE-ID:20261214T100000Z", "DTSTART:20261204T100000Z", "DURATION:PT1H", "SUMMARY:Moved early", "END:VEVENT",
			"END:VCALENDAR", "",
		].join("\r\n");
		cal.putEvent(ctx, "default", "m.ics", moved, {}, NOW, "e1");
		const only = [
			"BEGIN:VCALENDAR", "VERSION:2.0",
			"BEGIN:VEVENT", "UID:o", "RECURRENCE-ID:20261220T100000Z", "DTSTART:20261220T100000Z", "DURATION:PT1H", "SUMMARY:Later", "END:VEVENT",
			"BEGIN:VEVENT", "UID:o", "RECURRENCE-ID:20261210T100000Z", "DTSTART:20261210T100000Z", "DURATION:PT1H", "SUMMARY:Earlier", "END:VEVENT",
			"END:VCALENDAR", "",
		].join("\r\n");
		cal.putEvent(ctx, "default", "o.ics", only, {}, NOW, "e2");
		const dec = (d: number) => Date.UTC(2026, 11, d);
		expect(cal.queryEvents(ctx, "default", dec(3), dec(6), null).map((m) => m.name)).toEqual(["m.ics"]);
		expect(cal.queryEvents(ctx, "default", dec(9), dec(11), null).map((m) => m.name)).toEqual(["o.ics"]);
		expect(cal.eventsBetween(ctx, dec(3), dec(6), [], 100, NOW).map((o) => o.summary)).toEqual(["Moved early"]);
	});
});

describe("contact edits keep tel: URIs", () => {
	it("matches a vCard 4 tel: line by its number", async () => {
		const { applyContactInput, parseVCard, writeVCard } = await import("../shared/vcard");
		const card = parseVCard(["BEGIN:VCARD", "VERSION:4.0", "UID:t", "FN:T", "item1.TEL;VALUE=uri;TYPE=cell:tel:+1-555-0100", "item1.X-ABLabel:Work mobile", "END:VCARD", ""].join("\r\n"))!;
		const out = writeVCard(applyContactInput(card, { fn: "T2", phones: [{ value: "+1-555-0100", types: ["cell"] }] }, "t"));
		expect(out).toContain("item1.TEL;VALUE=uri;TYPE=cell:tel:+1-555-0100");
		expect(out).toContain("item1.X-ABLabel:Work mobile");
	});
});

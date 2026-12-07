/**
 * Calendar objects as the store and the calendar view see them.
 *
 * A stored event is the ICS text a client wrote (or the app wrote for it).
 * This module reads what the app needs out of it: the UID, when it starts and
 * ends as instants, how long the series runs, and the occurrences inside a
 * window. It also builds and edits ICS for events made in the app or over
 * the API, keeping every property it does not touch.
 *
 * Time zones: a TZID is resolved through `Intl` (IANA or Windows names). A
 * TZID the runtime does not know falls back to the fixed STANDARD offset of
 * the VTIMEZONE the object carries, then to the calendar's own zone. Floating
 * times use the calendar's zone. All-day events are dates, kept as UTC
 * midnight; callers widen time windows by a day's slack for them.
 *
 * Pure module: the Durable Object and the browser both use it.
 */

import {
	escapeText,
	eventsOf,
	formatDate,
	formatUtc,
	parseCalendarTime,
	parseICalendar,
	prop,
	props,
	removeProps,
	setProp,
	unescapeText,
	writeICalendar,
	type ICalComponent,
	type ICalProperty,
	type ParticipationStatus,
} from "./icalendar";
import { expandRRule, isBounded, parseRRule } from "./rrule";
import { parseUtcOffset, resolveZone, wallTimeIn, wallTimeToInstant, type WallTime } from "./timezones";

/** Largest calendar object accepted, in characters. */
export const MAX_ICS_CHARS = 512 * 1024;
/** Slack around a window for all-day events, whose dates have no zone. */
export const ALL_DAY_SLACK_MS = 14 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Bounds for an open-ended window: dates every runtime formats. */
export const SAFE_MIN_MS = Date.UTC(1800, 0, 1);
export const SAFE_MAX_MS = Date.UTC(2400, 0, 1);

export interface EventTime {
	ms: number;
	wall: WallTime;
	/** IANA zone, or a fixed-offset marker `+0100`, or null for UTC / all-day. */
	zone: string | null;
	allDay: boolean;
}

type Resolver = (wall: WallTime, tzid: string | undefined, utc: boolean) => { ms: number; zone: string | null };

/** How to turn a DATE-TIME in this object into an instant. */
export function resolverFor(root: ICalComponent, defaultZone: string): Resolver {
	const fixed = new Map<string, number>();
	for (const tz of root.components.filter((c) => c.name === "VTIMEZONE")) {
		const id = prop(tz, "TZID")?.value.trim();
		const standard = tz.components.find((c) => c.name === "STANDARD") ?? tz.components[0];
		const offset = standard ? parseUtcOffset(prop(standard, "TZOFFSETTO")?.value ?? "") : null;
		if (id && offset !== null) fixed.set(id, offset);
	}
	const fallback = resolveZone(defaultZone) ?? "UTC";
	return (wall, tzid, utc) => {
		if (utc) return { ms: Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second), zone: null };
		const zone = tzid ? resolveZone(tzid) : fallback;
		if (zone) return { ms: wallTimeToInstant(wall, zone).getTime(), zone };
		const offset = tzid ? fixed.get(tzid.replace(/^"|"$/g, "")) : undefined;
		if (offset !== undefined) {
			const ms = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second) - offset * 60000;
			return { ms, zone: `fixed:${offset}` };
		}
		return { ms: wallTimeToInstant(wall, fallback).getTime(), zone: fallback };
	};
}

function wallOf(raw: string): { wall: WallTime; utc: boolean; dateOnly: boolean } | null {
	const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(raw.trim());
	if (!m) return null;
	return {
		wall: { year: +m[1]!, month: +m[2]!, day: +m[3]!, hour: +(m[4] ?? 0), minute: +(m[5] ?? 0), second: +(m[6] ?? 0) },
		utc: !!m[7],
		dateOnly: !m[4],
	};
}

/** Read a DATE or DATE-TIME property as an instant. */
export function readTime(p: ICalProperty | undefined, resolve: Resolver): EventTime | null {
	if (!p) return null;
	const parsed = wallOf(p.value);
	if (!parsed) return null;
	const allDay = parsed.dateOnly || p.params.VALUE?.toUpperCase() === "DATE";
	if (allDay) {
		const w = { ...parsed.wall, hour: 0, minute: 0, second: 0 };
		return { ms: Date.UTC(w.year, w.month - 1, w.day), wall: w, zone: null, allDay: true };
	}
	const r = resolve(parsed.wall, p.params.TZID, parsed.utc);
	return { ms: r.ms, wall: parsed.wall, zone: r.zone, allDay: false };
}

/** An ISO 8601 duration (`PT1H30M`, `P1D`, `-PT15M`) in milliseconds, or null. */
export function parseDuration(value: string | undefined): number | null {
	if (!value) return null;
	const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(value.trim());
	if (!m) return null;
	const ms = ((+(m[2] ?? 0) * 7 + +(m[3] ?? 0)) * 86400 + +(m[4] ?? 0) * 3600 + +(m[5] ?? 0) * 60 + +(m[6] ?? 0)) * 1000;
	return m[1] === "-" ? -ms : ms;
}

export interface Attendee {
	email: string;
	name?: string;
	partstat: ParticipationStatus;
	role?: string;
	rsvp: boolean;
}

export interface CalendarObjectInfo {
	uid: string;
	summary: string;
	location: string;
	description: string;
	status: string | null;
	start: EventTime;
	/** Instant the first occurrence ends. */
	endMs: number;
	durationMs: number;
	rrule: string | null;
	/** End of the last occurrence, or null when the series never ends. */
	rangeEndMs: number | null;
	/** Start of the earliest occurrence: the series', or an RDATE or moved occurrence before it. */
	rangeStartMs: number;
	organizer: { email: string; name?: string } | null;
	attendees: Attendee[];
	sequence: number;
}

function address(value: string): string {
	const v = value.trim().replace(/^mailto:/i, "");
	return v.includes("@") ? v.toLowerCase() : "";
}

function partstat(value: string | undefined): ParticipationStatus {
	const v = value?.toUpperCase();
	return v === "ACCEPTED" || v === "DECLINED" || v === "TENTATIVE" || v === "DELEGATED" ? v : "NEEDS-ACTION";
}

export function attendeesOf(event: ICalComponent): Attendee[] {
	return props(event, "ATTENDEE")
		.map((p) => ({
			email: address(p.value),
			...(p.params.CN ? { name: unescapeText(p.params.CN).trim() } : {}),
			partstat: partstat(p.params.PARTSTAT),
			...(p.params.ROLE ? { role: p.params.ROLE.toUpperCase() } : {}),
			rsvp: p.params.RSVP?.toUpperCase() === "TRUE",
		}))
		.filter((a) => a.email);
}

export function organizerOf(event: ICalComponent): { email: string; name?: string } | null {
	const p = prop(event, "ORGANIZER");
	if (!p) return null;
	const email = address(p.value);
	if (!email) return null;
	return { email, ...(p.params.CN ? { name: unescapeText(p.params.CN).trim() } : {}) };
}

const text = (c: ICalComponent, name: string) => {
	const p = prop(c, name);
	return p ? unescapeText(p.value).trim() : "";
};

/**
 * Turns an occurrence's wall time into an instant the way DTSTART does: a
 * UTC start stays UTC, a TZID start uses that zone, a date is a date.
 */
function instantMaker(master: ICalComponent, start: EventTime, resolve: Resolver): (w: WallTime) => number {
	const p = prop(master, "DTSTART");
	const utc = /Z$/i.test(p?.value.trim() ?? "");
	const tzid = p?.params.TZID;
	return (w) => (start.allDay ? Date.UTC(w.year, w.month - 1, w.day) : resolve(w, tzid, utc).ms);
}

export type ExtractResult = { ok: true; info: CalendarObjectInfo } | { ok: false; reason: string };

/** Times of one VEVENT: its start, and how long it lasts. */
function timesOf(event: ICalComponent, resolve: Resolver): { start: EventTime; durationMs: number } | null {
	const start = readTime(prop(event, "DTSTART"), resolve);
	if (!start) return null;
	const end = readTime(prop(event, "DTEND"), resolve);
	const duration = parseDuration(prop(event, "DURATION")?.value);
	let durationMs: number;
	if (end && end.ms >= start.ms) durationMs = end.ms - start.ms;
	else if (duration !== null && duration >= 0) durationMs = duration;
	else durationMs = start.allDay ? DAY_MS : 0;
	return { start, durationMs };
}

/**
 * What a stored calendar object says, or why it cannot be stored.
 *
 * One object holds one event: a master VEVENT and any overrides of single
 * occurrences, all with the same UID (RFC 4791 §4.1). VTODO and VJOURNAL are
 * refused; this calendar is for events.
 */
export function extractCalendarObject(ics: string, defaultZone: string): ExtractResult {
	if (ics.length > MAX_ICS_CHARS) return { ok: false, reason: "too_large" };
	const root = parseICalendar(ics);
	if (!root) return { ok: false, reason: "not_icalendar" };
	const events = eventsOf(root);
	if (events.length === 0) return { ok: false, reason: "no_event" };
	if (root.components.some((c) => c.name === "VTODO" || c.name === "VJOURNAL")) return { ok: false, reason: "unsupported_component" };
	const uids = new Set(events.map((e) => prop(e, "UID")?.value.trim() ?? ""));
	if (uids.size !== 1 || uids.has("")) return { ok: false, reason: "uid" };
	const uid = [...uids][0]!;
	if (uid.length > 512) return { ok: false, reason: "uid" };
	const resolve = resolverFor(root, defaultZone);
	// The series is the VEVENT without RECURRENCE-ID, wherever it is in the
	// file (RFC 5545 fixes no order); an object of overrides alone has none.
	const master = events.find((e) => !prop(e, "RECURRENCE-ID")) ?? events[0]!;
	const times = timesOf(master, resolve);
	if (!times) return { ok: false, reason: "no_start" };
	const rruleText = prop(master, "RRULE")?.value.trim() || null;
	const isOverrideOnly = !!prop(master, "RECURRENCE-ID");
	let rangeEndMs: number | null = times.start.ms + times.durationMs;
	let rangeStartMs = times.start.ms;
	if (rruleText && !isOverrideOnly) {
		const rule = parseRRule(rruleText);
		if (rule && !isBounded(rule)) rangeEndMs = null;
		else if (rule) {
			const toInstant = instantMaker(master, times.start, resolve);
			const { starts, truncated } = expandRRule(rule, times.start.wall, { toInstant });
			rangeEndMs = truncated ? null : toInstant(starts[starts.length - 1]!) + times.durationMs;
		}
	}
	for (const rdate of props(master, "RDATE")) {
		for (const part of rdate.value.split(",")) {
			const t = readTime({ ...rdate, value: part.split("/")[0]! }, resolve);
			if (!t) continue;
			rangeStartMs = Math.min(rangeStartMs, t.ms);
			if (rangeEndMs !== null) rangeEndMs = Math.max(rangeEndMs, t.ms + times.durationMs);
		}
	}
	for (const override of events.filter((e) => e !== master && prop(e, "RECURRENCE-ID"))) {
		const t = timesOf(override, resolve);
		if (!t) continue;
		rangeStartMs = Math.min(rangeStartMs, t.start.ms);
		if (rangeEndMs !== null) rangeEndMs = Math.max(rangeEndMs, t.start.ms + t.durationMs);
	}
	const sequence = Number.parseInt(prop(master, "SEQUENCE")?.value ?? "0", 10);
	return {
		ok: true,
		info: {
			uid,
			summary: text(master, "SUMMARY"),
			location: text(master, "LOCATION"),
			description: text(master, "DESCRIPTION"),
			status: prop(master, "STATUS")?.value.trim().toUpperCase() || null,
			start: times.start,
			endMs: times.start.ms + times.durationMs,
			durationMs: times.durationMs,
			rrule: isOverrideOnly ? null : rruleText,
			rangeEndMs,
			rangeStartMs,
			organizer: organizerOf(master),
			attendees: attendeesOf(master),
			sequence: Number.isFinite(sequence) ? sequence : 0,
		},
	};
}

export interface Occurrence {
	/** The occurrence's original start (its RECURRENCE-ID), as an instant. */
	recurrenceId: number;
	start: number;
	end: number;
	allDay: boolean;
	summary: string;
	location: string;
	status: string | null;
	/** True when an override component changed this occurrence. */
	modified: boolean;
}

/**
 * Occurrences that overlap `[from, to)`, with EXDATEs removed and overrides
 * applied. At most `limit`.
 */
export function occurrencesBetween(ics: string, from: number, to: number, defaultZone: string, limit = 1000): Occurrence[] {
	const root = parseICalendar(ics);
	if (!root) return [];
	const events = eventsOf(root);
	const master = events.find((e) => !prop(e, "RECURRENCE-ID"));
	const resolve = resolverFor(root, defaultZone);
	const out: Occurrence[] = [];
	const overrides = new Map<number, ICalComponent>();
	for (const e of events) {
		const rid = readTime(prop(e, "RECURRENCE-ID"), resolve);
		if (rid) overrides.set(rid.ms, e);
	}
	const slack = (allDay: boolean) => (allDay ? ALL_DAY_SLACK_MS : 0);
	const push = (component: ICalComponent, rid: number, start: number, end: number, allDay: boolean, modified: boolean) => {
		if (start - slack(allDay) >= to || Math.max(end, start + 1) + slack(allDay) <= from) return;
		const status = prop(component, "STATUS")?.value.trim().toUpperCase() || null;
		out.push({ recurrenceId: rid, start, end, allDay, summary: text(component, "SUMMARY"), location: text(component, "LOCATION"), status, modified });
	};
	if (master) {
		const times = timesOf(master, resolve);
		if (times) {
			const exdates = new Set<number>();
			for (const ex of props(master, "EXDATE")) {
				for (const part of ex.value.split(",")) {
					const t = readTime({ ...ex, value: part }, resolve);
					if (t) exdates.add(t.ms);
				}
			}
			const rule = parseRRule(prop(master, "RRULE")?.value);
			const toInstant = instantMaker(master, times.start, resolve);
			const starts: number[] = [times.start.ms];
			if (rule) {
				// Expand over the window (less the event's length, so one that
				// started earlier and is still running counts), in the event's
				// own wall clock. Bounds are clamped to dates `Date` can hold.
				const zone = times.start.allDay || times.start.zone === null || times.start.zone.startsWith("fixed:") ? "UTC" : times.start.zone;
				const lo = Math.max(SAFE_MIN_MS, from - times.durationMs - DAY_MS);
				const hi = Math.min(SAFE_MAX_MS, to + DAY_MS);
				const { starts: walls } = expandRRule(rule, times.start.wall, {
					toInstant,
					after: wallTimeIn(new Date(lo), zone),
					before: wallTimeIn(new Date(hi), zone),
					max: Math.max(limit * 2, 100),
				});
				starts.splice(0, 1, ...walls.map(toInstant));
			}
			for (const rdate of props(master, "RDATE")) {
				for (const part of rdate.value.split(",")) {
					const t = readTime({ ...rdate, value: part.split("/")[0]! }, resolve);
					if (t) starts.push(t.ms);
				}
			}
			// At most `limit` plain occurrences; the overrides are added after,
			// and the merged list is cut to `limit` in time order.
			for (const s of [...new Set(starts)].sort((a, b) => a - b)) {
				if (out.length >= limit) break;
				if (exdates.has(s) || overrides.has(s)) continue;
				if (s - slack(times.start.allDay) >= to) break;
				push(master, s, s, s + times.durationMs, times.start.allDay, false);
			}
		}
	}
	for (const [rid, component] of overrides) {
		const t = timesOf(component, resolve);
		if (t) push(component, rid, t.start.ms, t.start.ms + t.durationMs, t.start.allDay, true);
	}
	return out.sort((a, b) => a.start - b.start).slice(0, limit);
}

// -- Building and editing ---------------------------------------------------

export interface EventInput {
	summary?: string;
	description?: string;
	location?: string;
	/** ISO 8601 date-time, or `YYYY-MM-DD` when `allDay`. */
	start?: string;
	end?: string;
	allDay?: boolean;
	/** IANA zone the times are shown in; omitted means UTC. */
	timezone?: string | null;
	/** RRULE value without the `RRULE:` prefix, or null to clear it. */
	rrule?: string | null;
	status?: "CONFIRMED" | "TENTATIVE" | "CANCELLED";
	organizer?: { email: string; name?: string } | null;
	attendees?: { email: string; name?: string; partstat?: ParticipationStatus; rsvp?: boolean }[];
}

export class EventInputError extends Error {}

const PRODID = "-//cloudmail//Calendar//EN";

function dateParts(value: string): { year: number; month: number; day: number } {
	const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(value.trim());
	if (!m) throw new EventInputError(`Not a date: ${value}`);
	return { year: +m[1]!, month: +m[2]!, day: +m[3]! };
}

function instantOf(value: string): Date {
	const d = new Date(value);
	if (Number.isNaN(d.getTime())) throw new EventInputError(`Not a date-time: ${value}`);
	return d;
}

function setTimeProp(event: ICalComponent, name: "DTSTART" | "DTEND", value: string, allDay: boolean, zone: string | null): void {
	if (allDay) {
		const p = dateParts(value);
		setProp(event, name, formatDate(p.year, p.month, p.day), { VALUE: "DATE" });
		return;
	}
	const instant = instantOf(value);
	if (!zone || zone === "UTC") {
		setProp(event, name, formatUtc(instant));
		return;
	}
	const w = wallTimeIn(instant, zone);
	const local = `${formatDate(w.year, w.month, w.day)}T${String(w.hour).padStart(2, "0")}${String(w.minute).padStart(2, "0")}${String(w.second).padStart(2, "0")}`;
	setProp(event, name, local, { TZID: zone });
}

function calAddress(email: string): string {
	return `mailto:${email.trim().toLowerCase()}`;
}

/**
 * A minimal VTIMEZONE for `zone`, so clients that do not carry the IANA
 * database (older Outlook) can still place the time. It records the zone's
 * current standard and daylight offsets without rules, which those clients
 * use only as a hint next to the TZID.
 */
function vtimezone(zone: string, around: Date): ICalComponent {
	const year = around.getUTCFullYear();
	const jan = new Date(Date.UTC(year, 0, 1));
	const jul = new Date(Date.UTC(year, 6, 1));
	const off = (d: Date) => {
		const w = wallTimeIn(d, zone);
		return Math.round((Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second) - d.getTime()) / 60000);
	};
	const fmt = (m: number) => `${m < 0 ? "-" : "+"}${String(Math.floor(Math.abs(m) / 60)).padStart(2, "0")}${String(Math.abs(m) % 60).padStart(2, "0")}`;
	const a = off(jan);
	const b = off(jul);
	const standard = Math.min(a, b);
	const component = (name: string, to: number, from: number): ICalComponent => ({
		name,
		properties: [
			{ name: "DTSTART", params: {}, value: "19700101T000000" },
			{ name: "TZOFFSETFROM", params: {}, value: fmt(from) },
			{ name: "TZOFFSETTO", params: {}, value: fmt(to) },
		],
		components: [],
	});
	const components = [component("STANDARD", standard, Math.max(a, b))];
	if (a !== b) components.push(component("DAYLIGHT", Math.max(a, b), standard));
	return { name: "VTIMEZONE", properties: [{ name: "TZID", params: {}, value: zone }], components };
}

const naiveMs = (w: WallTime) => Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);

function wallOfMs(ms: number): WallTime {
	const d = new Date(ms);
	return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), hour: d.getUTCHours(), minute: d.getUTCMinutes(), second: d.getUTCSeconds() };
}

function formatWall(w: WallTime, dateOnly: boolean): string {
	const p = (n: number) => String(n).padStart(2, "0");
	const date = formatDate(w.year, w.month, w.day);
	return dateOnly ? date : `${date}T${p(w.hour)}${p(w.minute)}${p(w.second)}`;
}

/**
 * Move a series' exceptions with it: its EXDATEs and RDATEs, and its
 * overrides' RECURRENCE-IDs, so a deleted occurrence stays deleted, an extra
 * one stays, and a changed one stays changed (what Google and Apple do).
 *
 * Each value is read on the old start's clock, moved by the step the start's
 * wall clock moved, and written in the new start's form: a date for an all-day
 * series, else a UTC time, a TZID time or a floating time like DTSTART. A
 * change of zone alone moves the wall clock by the zone difference and the
 * value by the same, so every instant stays put.
 */
function shiftExceptions(root: ICalComponent, master: ICalComponent, from: EventTime, to: EventTime, resolve: Resolver): void {
	const step = naiveMs(to.wall) - naiveMs(from.wall);
	const start = prop(master, "DTSTART");
	if (!start) return;
	const toUtc = /Z$/i.test(start.value.trim());
	const toZone = to.allDay || toUtc ? null : (start.params.TZID ?? null);
	const params = (): Record<string, string> => (to.allDay ? { VALUE: "DATE" } : toZone ? { TZID: toZone } : {});
	const clockOf = (t: EventTime): WallTime => {
		if (from.allDay || t.allDay) return t.wall;
		const zone = from.zone;
		if (!zone) return wallOfMs(t.ms);
		if (zone.startsWith("fixed:")) return wallOfMs(t.ms + Number(zone.slice(6)) * 60000);
		return wallTimeIn(new Date(t.ms), zone);
	};
	const write = (wall: WallTime): string => {
		if (to.allDay) return formatWall(wall, true);
		if (toUtc) {
			const ms = to.zone && !to.zone.startsWith("fixed:") ? wallTimeToInstant(wall, to.zone).getTime() : naiveMs(wall);
			return formatUtc(ms);
		}
		return formatWall(wall, false);
	};
	const move = (p: ICalProperty, value: string): string | null => {
		const t = readTime({ ...p, value }, resolve);
		if (!t) return null;
		let wall = wallOfMs(naiveMs(clockOf(t)) + step);
		// A date that becomes a timed occurrence takes the new start's time of day.
		if (t.allDay && !to.allDay) wall = { ...wall, hour: to.wall.hour, minute: to.wall.minute, second: to.wall.second };
		return write(wall);
	};
	const rewrite = (p: ICalProperty) => {
		const parts = p.value.split(",");
		// A PERIOD value (start/end) is left as written.
		if (parts.some((v) => v.includes("/"))) return;
		const moved = parts.map((v) => move(p, v.trim()));
		if (moved.some((v) => v === null)) return;
		p.value = moved.join(",");
		p.params = { ...Object.fromEntries(Object.entries(p.params).filter(([k]) => k !== "TZID" && k !== "VALUE")), ...params() };
	};
	for (const p of [...props(master, "EXDATE"), ...props(master, "RDATE")]) rewrite(p);
	for (const c of eventsOf(root)) {
		const rid = prop(c, "RECURRENCE-ID");
		if (rid) rewrite(rid);
	}
}

/**
 * Build a new calendar object, or apply `input` to an existing one.
 *
 * On an edit only the master VEVENT's fields named in `input` change; any
 * other property (alarms, X- properties a client wrote, overrides) is kept.
 * SEQUENCE goes up when the time, recurrence or place changes, which is what
 * tells attendees' calendars the invitation was revised (RFC 5546 §2.1.4).
 */
export function buildCalendarObject(base: string | null, input: EventInput, uid: string, now: Date, calendarZone = "UTC"): string {
	let root = base ? parseICalendar(base) : null;
	if (base && !root) throw new EventInputError("The stored event could not be read.");
	if (!root) {
		root = {
			name: "VCALENDAR",
			properties: [
				{ name: "VERSION", params: {}, value: "2.0" },
				{ name: "PRODID", params: {}, value: PRODID },
				{ name: "CALSCALE", params: {}, value: "GREGORIAN" },
			],
			components: [],
		};
	}
	removeProps(root, "METHOD");
	const all = eventsOf(root);
	let event = all.find((e) => !prop(e, "RECURRENCE-ID"));
	// An invitation to one occurrence is stored as that occurrence alone: an
	// edit changes it, and it has no series to repeat.
	const occurrenceOnly = !event && all.length > 0;
	if (occurrenceOnly) {
		if (all.length > 1) throw new EventInputError("This event is several single occurrences of a series; edit it in the calendar app that holds the series.");
		if (input.rrule) throw new EventInputError("This is one occurrence of someone else's series, so it cannot repeat.");
		event = all[0]!;
	}
	const isNew = !event;
	if (!event) {
		event = { name: "VEVENT", properties: [{ name: "UID", params: {}, value: uid }], components: [] };
		root.components.push(event);
		if (!input.start) throw new EventInputError("A new event needs a start.");
	}
	const zone = input.timezone === undefined ? null : input.timezone;
	if (zone && zone !== "UTC" && !resolveZone(zone)) throw new EventInputError(`Unknown time zone: ${zone}`);
	const resolvedZone = zone ? resolveZone(zone) : null;
	let revised = false;
	if (input.summary !== undefined) setProp(event, "SUMMARY", escapeText(input.summary.trim().slice(0, 1000)));
	if (input.description !== undefined) {
		if (input.description.trim()) setProp(event, "DESCRIPTION", escapeText(input.description.slice(0, 20000)));
		else removeProps(event, "DESCRIPTION");
	}
	if (input.location !== undefined) {
		if (input.location.trim()) setProp(event, "LOCATION", escapeText(input.location.trim().slice(0, 1000)));
		else removeProps(event, "LOCATION");
		revised = true;
	}
	if (input.start !== undefined || input.end !== undefined || input.allDay !== undefined || input.timezone !== undefined) {
		// Floating times are the calendar's own zone, as everywhere else.
		const resolve = resolverFor(root, calendarZone);
		const oldStart = readTime(prop(event, "DTSTART"), resolve);
		const oldEnd = readTime(prop(event, "DTEND"), resolve);
		const oldDuration = parseDuration(prop(event, "DURATION")?.value);
		const allDay = input.allDay ?? oldStart?.allDay ?? false;
		// A switch to all day keeps the date the event showed on, not its UTC date.
		const wallDate = (t: { wall: { year: number; month: number; day: number } }) =>
			`${String(t.wall.year).padStart(4, "0")}-${String(t.wall.month).padStart(2, "0")}-${String(t.wall.day).padStart(2, "0")}`;
		const startText = input.start ?? (oldStart ? (allDay ? wallDate(oldStart) : new Date(oldStart.ms).toISOString()) : undefined);
		if (!startText) throw new EventInputError("The event needs a start.");
		let endText = input.end;
		if (endText === undefined) {
			const length =
				oldStart && oldEnd
					? oldEnd.ms - oldStart.ms
					: oldStart && oldDuration !== null && oldDuration >= 0
						? oldDuration
						: allDay
							? DAY_MS
							: 60 * 60 * 1000;
			const s = allDay ? Date.UTC(dateParts(startText).year, dateParts(startText).month - 1, dateParts(startText).day) : instantOf(startText).getTime();
			endText = allDay ? new Date(s + Math.max(length, DAY_MS)).toISOString().slice(0, 10) : new Date(s + Math.max(0, length)).toISOString();
		}
		const startMs = allDay ? Date.UTC(dateParts(startText).year, dateParts(startText).month - 1, dateParts(startText).day) : instantOf(startText).getTime();
		const endMs = allDay ? Date.UTC(dateParts(endText).year, dateParts(endText).month - 1, dateParts(endText).day) : instantOf(endText).getTime();
		if (endMs < startMs || (allDay && endMs === startMs)) throw new EventInputError("The event ends before it starts.");
		// An explicit null means UTC; only an omitted zone keeps the event's own.
		const eventZone = allDay || input.timezone === null ? null : resolvedZone ?? (oldStart?.zone && !oldStart.zone.startsWith("fixed:") ? oldStart.zone : null);
		setTimeProp(event, "DTSTART", startText, allDay, eventZone);
		setTimeProp(event, "DTEND", endText, allDay, eventZone);
		removeProps(event, "DURATION");
		// A series that moves takes its exceptions with it: deleted, added and
		// changed occurrences are named by their original start.
		const newStart = readTime(prop(event, "DTSTART"), resolverFor(root, calendarZone));
		if (oldStart && newStart && (prop(event, "RRULE") || prop(event, "RDATE"))) shiftExceptions(root, event, oldStart, newStart, resolve);
		revised = true;
		if (eventZone && eventZone !== "UTC" && !root.components.some((c) => c.name === "VTIMEZONE" && prop(c, "TZID")?.value === eventZone)) {
			root.components.unshift(vtimezone(eventZone, new Date(startMs)));
		}
	}
	if (input.rrule !== undefined && !occurrenceOnly) {
		if (input.rrule) {
			const rule = parseRRule(input.rrule);
			if (!rule) throw new EventInputError("The recurrence rule is not one this calendar understands.");
			setProp(event, "RRULE", input.rrule.replace(/^RRULE:/i, "").trim().toUpperCase());
		} else {
			removeProps(event, "RRULE");
			removeProps(event, "EXDATE");
			removeProps(event, "RDATE");
			// A one-off has no occurrences to change: drop the overrides too.
			root.components = root.components.filter((c) => c.name !== "VEVENT" || !prop(c, "RECURRENCE-ID"));
		}
		revised = true;
	}
	if (input.status !== undefined) setProp(event, "STATUS", input.status);
	if (input.organizer !== undefined) {
		if (input.organizer) {
			setProp(event, "ORGANIZER", calAddress(input.organizer.email), input.organizer.name ? { CN: input.organizer.name } : {});
		} else removeProps(event, "ORGANIZER");
	}
	if (input.attendees !== undefined) {
		const existing = new Map(attendeesOf(event).map((a) => [a.email, a]));
		removeProps(event, "ATTENDEE");
		const seen = new Set<string>();
		for (const a of input.attendees.slice(0, 200)) {
			const email = a.email.trim().toLowerCase();
			if (!email.includes("@") || seen.has(email)) continue;
			seen.add(email);
			const prior = existing.get(email);
			const params: Record<string, string> = {
				CUTYPE: "INDIVIDUAL",
				ROLE: prior?.role ?? "REQ-PARTICIPANT",
				PARTSTAT: a.partstat ?? prior?.partstat ?? "NEEDS-ACTION",
			};
			if (a.rsvp ?? prior?.rsvp ?? true) params.RSVP = "TRUE";
			const name = a.name ?? prior?.name;
			if (name) params.CN = name.replace(/["\r\n]/g, "").slice(0, 200);
			event.properties.push({ name: "ATTENDEE", params, value: calAddress(email) });
		}
	}
	const sequence = Number.parseInt(prop(event, "SEQUENCE")?.value ?? "0", 10) || 0;
	if (!isNew && revised) setProp(event, "SEQUENCE", String(sequence + 1));
	else if (isNew) setProp(event, "SEQUENCE", "0");
	setProp(event, "DTSTAMP", formatUtc(now));
	setProp(event, "LAST-MODIFIED", formatUtc(now));
	if (isNew) setProp(event, "CREATED", formatUtc(now));
	return writeICalendar(root);
}

/** The object with its METHOD removed, as CalDAV stores it (RFC 4791 §4.1). */
export function stripMethod(ics: string): string {
	const root = parseICalendar(ics);
	if (!root || !prop(root, "METHOD")) return ics;
	removeProps(root, "METHOD");
	return writeICalendar(root);
}

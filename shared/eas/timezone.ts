/**
 * The time zone blob of an ActiveSync calendar item ([MS-ASDTYPE] 2.7): the
 * Windows TIME_ZONE_INFORMATION structure, 172 bytes, base64 in the
 * `Calendar:Timezone` element.
 *
 * It describes a zone by its rules (a bias, and when daylight time starts and
 * ends each year), not by name. Writing one, the current rules of the event's
 * IANA zone are read from the runtime's zone data. Reading one, the device's
 * zone is matched against common zones by those rules; when none matches, the
 * blob's own standard offset is used, which keeps every time correct outside
 * daylight time.
 *
 * Pure: the Worker and the tests use it.
 */

import { commonZones, resolveZone, wallTimeIn, windowsNameOf, zoneOffsetMinutes, zoneTransitions } from "../timezones";

export interface TimezoneRules {
	/** Minutes west of UTC in standard time (UTC+1 is -60). */
	bias: number;
	standardBias: number;
	daylightBias: number;
	/** When standard time starts: month 1-12, weekday 0=Sunday, week 1-5 (5 = last), hour, minute. Null without daylight time. */
	standard: SystemDate | null;
	daylight: SystemDate | null;
	standardName: string;
	daylightName: string;
}

export interface SystemDate {
	month: number;
	dayOfWeek: number;
	/** 1-4 for the nth weekday of the month, 5 for the last. */
	week: number;
	hour: number;
	minute: number;
}

const SIZE = 172;

function writeName(view: DataView, at: number, name: string): void {
	const text = name.slice(0, 31);
	for (let i = 0; i < text.length; i += 1) view.setUint16(at + i * 2, text.charCodeAt(i), true);
}

function readName(view: DataView, at: number): string {
	let out = "";
	for (let i = 0; i < 32; i += 1) {
		const c = view.getUint16(at + i * 2, true);
		if (c === 0) break;
		out += String.fromCharCode(c);
	}
	return out;
}

function writeDate(view: DataView, at: number, d: SystemDate | null): void {
	if (!d) return;
	view.setUint16(at, 0, true); // year 0: a yearly rule
	view.setUint16(at + 2, d.month, true);
	view.setUint16(at + 4, d.dayOfWeek, true);
	view.setUint16(at + 6, d.week, true);
	view.setUint16(at + 8, d.hour, true);
	view.setUint16(at + 10, d.minute, true);
}

function readDate(view: DataView, at: number): SystemDate | null {
	const month = view.getUint16(at + 2, true);
	if (month < 1 || month > 12) return null;
	return {
		month,
		dayOfWeek: Math.min(view.getUint16(at + 4, true), 6),
		week: Math.max(1, Math.min(view.getUint16(at + 6, true), 5)),
		hour: Math.min(view.getUint16(at + 8, true), 23),
		minute: Math.min(view.getUint16(at + 10, true), 59),
	};
}

function toBase64(bytes: Uint8Array): string {
	let s = "";
	for (const b of bytes) s += String.fromCharCode(b);
	return btoa(s);
}

function fromBase64(text: string): Uint8Array | null {
	try {
		const raw = atob(text.replace(/\s+/g, ""));
		const out = new Uint8Array(raw.length);
		for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
		return out;
	} catch {
		return null;
	}
}

export function encodeTimezone(rules: TimezoneRules): string {
	const bytes = new Uint8Array(SIZE);
	const view = new DataView(bytes.buffer);
	view.setInt32(0, rules.bias, true);
	writeName(view, 4, rules.standardName);
	writeDate(view, 68, rules.standard);
	view.setInt32(84, rules.standardBias, true);
	writeName(view, 88, rules.daylightName);
	writeDate(view, 152, rules.daylight);
	view.setInt32(168, rules.daylightBias, true);
	return toBase64(bytes);
}

export function decodeTimezone(text: string | undefined): TimezoneRules | null {
	if (!text) return null;
	const bytes = fromBase64(text);
	if (!bytes || bytes.byteLength < SIZE) return null;
	const view = new DataView(bytes.buffer, bytes.byteOffset, SIZE);
	const bias = view.getInt32(0, true);
	if (Math.abs(bias) > 16 * 60) return null;
	const standard = readDate(view, 68);
	const daylight = readDate(view, 152);
	const daylightBias = view.getInt32(168, true);
	return {
		bias,
		standardName: readName(view, 4),
		standard,
		standardBias: view.getInt32(84, true),
		daylightName: readName(view, 88),
		daylight: standard && daylight ? daylight : null,
		daylightBias: standard && daylight && Math.abs(daylightBias) <= 180 ? daylightBias : 0,
	};
}

/** The rule a transition follows: its month, weekday, which week, and local time before the change. */
function ruleOf(at: number, offsetBefore: number): SystemDate {
	const before = new Date(at + offsetBefore * 60000);
	const w = { year: before.getUTCFullYear(), month: before.getUTCMonth() + 1, day: before.getUTCDate(), hour: before.getUTCHours(), minute: before.getUTCMinutes() };
	const dayOfWeek = new Date(Date.UTC(w.year, w.month - 1, w.day)).getUTCDay();
	const daysInMonth = new Date(Date.UTC(w.year, w.month, 0)).getUTCDate();
	const week = w.day + 7 > daysInMonth ? 5 : Math.ceil(w.day / 7);
	return { month: w.month, dayOfWeek, week, hour: w.hour, minute: w.minute };
}

/**
 * The rules `zone` follows in the year of `around`, read from the runtime's
 * zone data. A zone without daylight time has no transition dates.
 */
const RULES_CACHE = new Map<string, TimezoneRules>();

export function rulesFor(zone: string, around: number): TimezoneRules {
	const year = new Date(around).getUTCFullYear();
	// One scan of the year per zone and year: matching a blob compares dozens.
	const key = `${zone}|${year}`;
	const cached = RULES_CACHE.get(key);
	if (cached) return cached;
	const rules = scanRules(zone, year);
	if (RULES_CACHE.size > 500) RULES_CACHE.clear();
	RULES_CACHE.set(key, rules);
	return rules;
}

function scanRules(zone: string, year: number): TimezoneRules {
	const start = Date.UTC(year, 0, 1);
	const end = Date.UTC(year + 1, 0, 1);
	const changes = zoneTransitions(zone, start, end);
	const name = windowsNameOf(zone) ?? zone;
	const offsetAt = (t: number) => {
		const w = wallTimeIn(new Date(t), zone);
		return Math.round((Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second) - t) / 60000);
	};
	if (changes.length < 2) {
		const offset = offsetAt(start);
		return { bias: 0 - offset || 0, standardBias: 0, daylightBias: 0, standard: null, daylight: null, standardName: name, daylightName: name };
	}
	const standardOffset = Math.min(changes[0]!.from, changes[0]!.to);
	const daylightOffset = Math.max(changes[0]!.from, changes[0]!.to);
	const toDaylight = changes.find((c) => c.to === daylightOffset)!;
	const toStandard = changes.find((c) => c.to === standardOffset)!;
	return {
		// `|| 0` keeps a zero bias from being -0.
		bias: -standardOffset || 0,
		standardBias: 0,
		daylightBias: -(daylightOffset - standardOffset) || 0,
		standard: ruleOf(toStandard.at, toStandard.from),
		daylight: ruleOf(toDaylight.at, toDaylight.from),
		standardName: name,
		daylightName: name,
	};
}

/**
 * The blob for an IANA zone. A phone applies its one yearly rule to every
 * occurrence, so the rules are the ones in force at `around` (callers pass
 * now, not the series' first start, which may predate a rule change).
 */
export function timezoneBlob(zone: string, around: number): string {
	return encodeTimezone(rulesFor(zone, around));
}

const UTC_BLOB = encodeTimezone({ bias: 0, standardBias: 0, daylightBias: 0, standard: null, daylight: null, standardName: "UTC", daylightName: "UTC" });

export function utcBlob(): string {
	return UTC_BLOB;
}

function sameDate(a: SystemDate | null, b: SystemDate | null): boolean {
	if (!a || !b) return a === b;
	return a.month === b.month && a.dayOfWeek === b.dayOfWeek && a.week === b.week && a.hour === b.hour && a.minute === b.minute;
}

/**
 * The zone a blob describes: an IANA zone whose rules match, or `fixed:<minutes>`
 * (minutes east of UTC) when none does.
 */
export function zoneOfBlob(text: string | undefined, around: number, prefer?: string | null): string {
	const rules = decodeTimezone(text);
	if (!rules) return "UTC";
	if (rules.bias === 0 && !rules.daylight) return "UTC";
	const matches = (zone: string) => {
		const r = rulesFor(zone, around);
		return r.bias === rules.bias && r.daylightBias === rules.daylightBias && sameDate(r.standard, rules.standard) && sameDate(r.daylight, rules.daylight);
	};
	// Paris and Berlin share their rules: the event's own zone wins a tie.
	if (prefer && !prefer.startsWith("fixed:") && matches(prefer)) return prefer;
	// The blob's own name, when it is a Windows or IANA name this runtime knows.
	const named = resolveZone(rules.standardName);
	if (named && matches(named)) return named;
	// Only zones whose offsets this year include the blob's standard offset
	// can match: two instant lookups rule out most zones without the year
	// scan a full match needs.
	const year = new Date(around).getUTCFullYear();
	const standard = -rules.bias;
	for (const zone of commonZones()) {
		const jan = zoneOffsetMinutes(new Date(Date.UTC(year, 0, 15)), zone);
		const jul = zoneOffsetMinutes(new Date(Date.UTC(year, 6, 15)), zone);
		if (jan !== standard && jul !== standard) continue;
		if (matches(zone)) return zone;
	}
	return `fixed:${-rules.bias}`;
}

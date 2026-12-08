/**
 * Calendar and Contacts items for mail apps over ActiveSync ([MS-ASCAL],
 * [MS-ASCNTC]): a stored event or card as the item a phone expects, and a
 * phone's item applied back to the stored text.
 *
 * The stored iCalendar or vCard stays the source of truth, as it is for
 * CalDAV and CardDAV. A phone sends a whole item, not a patch, so an item from
 * a phone is applied to the stored object field by field: what ActiveSync
 * names is replaced, and anything it has no element for (a CalDAV client's
 * alarms beyond the first, X- properties, photos, Apple labels) stays as it was.
 *
 * Pure: the Durable Object reads and writes the rows, the Worker the WBXML.
 */

import { el, child, childText, childrenOf, has, type EasNode } from "../../../shared/eas/wbxml";
import { timezoneBlob, utcBlob, zoneOfBlob } from "../../../shared/eas/timezone";
import { EventInputError, buildCalendarObject, readTime, resolverFor, type EventInput } from "../../../shared/calendar-events";
import { eventsOf, formatDate, formatUtc, parseICalendar, prop, props, removeProps, setProp, unescapeText, writeICalendar, type ICalComponent } from "../../../shared/icalendar";
import { parseRRule } from "../../../shared/rrule";
import { applyContactInput, parseVCard, splitStructured, summarizeVCard, unescapeVText, writeVCard, type ContactInput, type VCard, type VCardLine } from "../../../shared/vcard";
import { resolveZone, wallTimeIn, wallTimeToInstant } from "../../../shared/timezones";
import { clean } from "./item";

/** [MS-ASDTYPE] compact date-time, `20261210T150000Z`, as Calendar items write it. */
function compact(ms: number): string {
	return formatUtc(ms);
}

function parseCompact(text: string | undefined): number | null {
	if (!text) return null;
	const t = text.trim();
	const m = /^(\d{4})-?(\d{2})-?(\d{2})T(\d{2}):?(\d{2}):?(\d{2})(?:\.\d+)?Z$/.exec(t);
	if (!m) return null;
	const ms = Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!);
	return Number.isNaN(ms) ? null : ms;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const WEEKDAY_BITS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

// ── Calendar: stored → device ──────────────────────────────────────

export interface CalendarItemContext {
	/** The mailbox, to tell its own PARTSTAT and whether it organises. */
	mailbox: string;
	/** The calendar's zone, for floating times. */
	calendarZone: string;
	/** Body characters the device asked for; 0 sends none. */
	bodyLimit: number;
	now: number;
}

/** ResponseType ([MS-ASCAL] 2.2.2.38) for a PARTSTAT. */
function responseTypeOf(partstat: string | undefined, organiser: boolean): string {
	if (organiser) return "1";
	switch ((partstat ?? "").toUpperCase()) {
		case "TENTATIVE":
			return "2";
		case "ACCEPTED":
			return "3";
		case "DECLINED":
			return "4";
		default:
			return "5";
	}
}

function attendeeStatusOf(partstat: string | undefined): string {
	switch ((partstat ?? "").toUpperCase()) {
		case "TENTATIVE":
			return "2";
		case "ACCEPTED":
			return "3";
		case "DECLINED":
			return "4";
		default:
			return "5";
	}
}

function address(value: string): string {
	return value.trim().replace(/^mailto:/i, "").toLowerCase();
}

/**
 * Recurrence element for a series ([MS-ASCAL] 2.2.2.38), or null for a rule a
 * phone cannot express exactly. An event with such a rule is sent without a
 * Recurrence rather than with an approximation: a phone that saved the
 * approximation back would replace the real rule.
 */
/** Whether a phone was sent this rule (`recurrenceNode` refuses those it cannot express exactly). */
function phoneCanExpress(rrule: string): boolean {
	return recurrenceNode(rrule, { year: 2026, month: 1, day: 1, weekday: 4, hour: 0, minute: 0, second: 0 }, "UTC") !== null;
}

function recurrenceNode(rrule: string, start: { year: number; month: number; day: number; weekday: number; hour: number; minute: number; second: number }, zone: string): EasNode | null {
	const rule = parseRRule(rrule);
	if (!rule) return null;
	// Parts ActiveSync has no field for.
	if (/(^|;)(BYHOUR|BYMINUTE|BYSECOND|BYWEEKNO|BYYEARDAY)=/i.test(rrule)) return null;
	if (rule.bySetPos.length > 1 || rule.byMonth.length > 1 || rule.byMonthDay.length > 1) return null;
	if (rule.byMonthDay.some((d) => d < 1)) return null;
	const parts: (EasNode | null)[] = [];
	const dayBits = (days: [number, number][]) => days.reduce((b, [, wd]) => b | (1 << wd), 0);
	const ordinals = new Set(rule.byDay.map(([ord]) => ord));
	if (ordinals.size > 1) return null;
	// BYSETPOS picks among the days a rule makes (the 2nd of all Mondays and
	// Tuesdays), which WeekOfMonth cannot say; only an ordinal on BYDAY maps.
	if (rule.bySetPos.length) return null;
	const ordinal = rule.byDay.find(([ord]) => ord !== 0)?.[0] ?? 0;
	// WeekOfMonth is 1-4 or 5 (last); other ordinals have no form.
	if (ordinal < -1 || ordinal > 4) return null;
	let type: number;
	if (rule.freq === "DAILY") {
		// Daily on some weekdays is weekly only every week: every other day on a
		// Tuesday is not every other week on a Tuesday.
		if (rule.byDay.length && rule.interval > 1) return null;
		if (rule.byMonth.length || rule.byMonthDay.length || rule.bySetPos.length) return null;
		type = rule.byDay.length ? 1 : 0;
		if (rule.byDay.length) parts.push(el("Calendar:DayOfWeek", String(dayBits(rule.byDay))));
	} else if (rule.freq === "WEEKLY") {
		if (rule.byMonth.length || rule.byMonthDay.length || rule.bySetPos.length || ordinal !== 0) return null;
		type = 1;
		parts.push(el("Calendar:DayOfWeek", String(rule.byDay.length ? dayBits(rule.byDay) : 1 << start.weekday)));
	} else if (rule.freq === "MONTHLY") {
		if (rule.byMonth.length) return null;
		// Every Monday of the month (BYDAY with no ordinal and no BYSETPOS)
		// has no ActiveSync form: Type 3 names one week only.
		if (rule.byDay.length && ordinal === 0) return null;
		if (rule.byDay.length) {
			if (rule.byMonthDay.length) return null;
			type = 3;
			const week = ordinal === -1 ? 5 : ordinal;
			parts.push(el("Calendar:DayOfWeek", String(dayBits(rule.byDay))), el("Calendar:WeekOfMonth", String(week)));
		} else {
			if (rule.bySetPos.length) return null;
			type = 2;
			parts.push(el("Calendar:DayOfMonth", String(rule.byMonthDay[0] ?? start.day)));
		}
	} else {
		const month = rule.byMonth[0] ?? start.month;
		if (rule.byDay.length && ordinal === 0) return null;
		// Without BYMONTH, BYDAY picks the nth weekday of the year, which Type 6 cannot say.
		if (rule.byDay.length && !rule.byMonth.length) return null;
		if (rule.byDay.length) {
			if (rule.byMonthDay.length) return null;
			type = 6;
			const week = ordinal === -1 ? 5 : ordinal;
			parts.push(el("Calendar:DayOfWeek", String(dayBits(rule.byDay))), el("Calendar:WeekOfMonth", String(week)), el("Calendar:MonthOfYear", String(month)));
		} else {
			if (rule.bySetPos.length) return null;
			type = 5;
			parts.push(el("Calendar:DayOfMonth", String(rule.byMonthDay[0] ?? start.day)), el("Calendar:MonthOfYear", String(month)));
		}
	}
	const head: EasNode[] = [el("Calendar:Type", String(type))];
	if (rule.count) head.push(el("Calendar:Occurrences", String(Math.min(rule.count, 999))));
	if (rule.interval > 1) head.push(el("Calendar:Interval", String(Math.min(rule.interval, 999))));
	if (rule.until) {
		const u = rule.until;
		// A UTC UNTIL is an instant. A date (all-day series) or a local time is on
		// the event's clock: a date includes the occurrence that day, so it is that
		// day at the series' start time, and both are sent as that zone's instant.
		const wallUntil = u.dateOnly ? { ...u.wall, hour: start.hour, minute: start.minute, second: start.second } : u.wall;
		const ms = u.utc ? Date.UTC(u.wall.year, u.wall.month - 1, u.wall.day, u.wall.hour, u.wall.minute, u.wall.second) : wallTimeToInstant(wallUntil, zone).getTime();
		head.push(el("Calendar:Until", compact(ms)));
	}
	return el("Calendar:Recurrence", [...head, ...parts]);
}

/**
 * The body for a device. None when it asked for no body text (limit 0): a
 * Body with no Data would come back from a phone edit as an empty body.
 */
function bodyNode(text: string, limit: number): EasNode | null {
	const body = clean(text, 64_000);
	if (!body || limit <= 0) return null;
	const cut = body.length > limit;
	return el("AirSyncBase:Body", [
		el("AirSyncBase:Type", "1"),
		el("AirSyncBase:EstimatedDataSize", String(new TextEncoder().encode(body).byteLength)),
		cut ? el("AirSyncBase:Truncated", "1") : null,
		el("AirSyncBase:Data", cut ? body.slice(0, limit) : body),
	]);
}

/** Minutes before the start of the first display alarm, if it is relative to the start. */
function reminderOf(event: ICalComponent): number | null {
	for (const alarm of event.components.filter((c) => c.name === "VALARM")) {
		const trigger = prop(alarm, "TRIGGER");
		if (!trigger || trigger.params.RELATED?.toUpperCase() === "END" || trigger.params.VALUE?.toUpperCase() === "DATE-TIME") continue;
		const m = /^(-)?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(trigger.value.trim());
		if (!m) continue;
		const minutes = (+(m[2] ?? 0)) * 7 * 1440 + (+(m[3] ?? 0)) * 1440 + (+(m[4] ?? 0)) * 60 + (+(m[5] ?? 0)) + Math.ceil(+(m[6] ?? 0) / 60);
		// After the start has no minutes-before form: the phone is told none.
		if (m[1] || minutes === 0) return minutes;
		return null;
	}
	return null;
}

interface Times {
	start: number;
	end: number;
	allDay: boolean;
	zone: string | null;
}

function timesOf(event: ICalComponent, root: ICalComponent, calendarZone: string): Times | null {
	const resolve = resolverFor(root, calendarZone);
	const s = readTime(prop(event, "DTSTART"), resolve);
	if (!s) return null;
	const e = readTime(prop(event, "DTEND"), resolve);
	const dur = prop(event, "DURATION")?.value;
	let end = e?.ms ?? null;
	if (end === null && dur) {
		const m = /^(-)?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(dur.trim());
		if (m) end = s.ms + ((+(m[2] ?? 0)) * 7 * DAY_MS + (+(m[3] ?? 0)) * DAY_MS + (+(m[4] ?? 0)) * 3600000 + (+(m[5] ?? 0)) * 60000 + (+(m[6] ?? 0)) * 1000);
	}
	if (end === null || end < s.ms) end = s.ms + (s.allDay ? DAY_MS : 0);
	const zone = s.allDay ? null : s.zone && !s.zone.startsWith("fixed:") ? s.zone : s.zone === null ? "UTC" : null;
	return { start: s.ms, end, allDay: s.allDay, zone };
}

/**
 * The start an all-day event has on a phone: midnight in the device's zone.
 * The zone sent with it is the calendar's, so the date stays the same date.
 */
function allDayInstant(ms: number, zone: string): number {
	const d = new Date(ms);
	return wallTimeToInstant({ year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), hour: 0, minute: 0, second: 0 }, zone).getTime();
}

/** The `ApplicationData` children for a stored event. */
export function calendarProperties(ics: string, ctx: CalendarItemContext): EasNode[] {
	const root = parseICalendar(ics);
	const events = root ? eventsOf(root) : [];
	const master = events.find((e) => !prop(e, "RECURRENCE-ID")) ?? events[0];
	if (!root || !master) return [el("Calendar:Subject", "")];
	const t = timesOf(master, root, ctx.calendarZone);
	if (!t) return [el("Calendar:Subject", "")];
	const zone = t.allDay ? (resolveZone(ctx.calendarZone) ?? "UTC") : (t.zone ?? "UTC");
	// The rules in force now: a phone applies the blob to every occurrence.
	const blob = zone === "UTC" ? utcBlob() : timezoneBlob(zone, ctx.now);
	const start = t.allDay ? allDayInstant(t.start, zone) : t.start;
	const end = t.allDay ? allDayInstant(t.end, zone) : t.end;

	const organizer = prop(master, "ORGANIZER");
	const orgEmail = organizer ? address(organizer.value) : "";
	const mine = ctx.mailbox.toLowerCase();
	const organiser = !orgEmail || orgEmail === mine;
	const attendees = props(master, "ATTENDEE").filter((a) => address(a.value).includes("@"));
	const self = attendees.find((a) => address(a.value) === mine);
	const status = prop(master, "STATUS")?.value.trim().toUpperCase();
	const meeting = attendees.length > 0;
	const meetingStatus = !meeting ? "0" : status === "CANCELLED" ? (organiser ? "5" : "7") : organiser ? "1" : "3";
	const transp = prop(master, "TRANSP")?.value.trim().toUpperCase();
	const cls = prop(master, "CLASS")?.value.trim().toUpperCase();
	const wall = wallTimeIn(new Date(start), zone);
	const weekday = new Date(Date.UTC(wall.year, wall.month - 1, wall.day)).getUTCDay();
	const rrule = prop(master, "RRULE")?.value;
	const recurrence = rrule ? recurrenceNode(rrule, { ...wall, weekday }, zone) : null;
	const reminder = reminderOf(master);
	const categories = props(master, "CATEGORIES").flatMap((c) => c.value.split(",").map((v) => unescapeText(v).trim())).filter(Boolean);

	const exceptions: EasNode[] = [];
	if (recurrence) {
		const resolve = resolverFor(root, ctx.calendarZone);
		const asStart = (ms: number) => compact(t.allDay ? allDayInstant(ms, zone) : ms);
		for (const ex of props(master, "EXDATE")) {
			for (const v of ex.value.split(",")) {
				const time = readTime({ ...ex, value: v.trim() }, resolve);
				if (time) exceptions.push(el("Calendar:Exception", [el("Calendar:Deleted", "1"), el("Calendar:ExceptionStartTime", asStart(time.ms))]));
			}
		}
		for (const o of events.filter((e) => e !== master && prop(e, "RECURRENCE-ID"))) {
			const rid = readTime(prop(o, "RECURRENCE-ID"), resolve);
			const ot = timesOf(o, root, ctx.calendarZone);
			if (!rid || !ot) continue;
			const ostatus = prop(o, "STATUS")?.value.trim().toUpperCase();
			exceptions.push(
				el("Calendar:Exception", [
					ostatus === "CANCELLED" ? el("Calendar:Deleted", "1") : null,
					el("Calendar:ExceptionStartTime", asStart(rid.ms)),
					el("Calendar:Subject", clean(unescapeText(prop(o, "SUMMARY")?.value ?? ""), 2000)),
					el("Calendar:StartTime", compact(ot.allDay ? allDayInstant(ot.start, zone) : ot.start)),
					el("Calendar:EndTime", compact(ot.allDay ? allDayInstant(ot.end, zone) : ot.end)),
					prop(o, "LOCATION") ? el("Calendar:Location", clean(unescapeText(prop(o, "LOCATION")!.value), 2000)) : null,
				]),
			);
		}
	}

	const nodes: (EasNode | null)[] = [
		el("Calendar:Timezone", blob),
		el("Calendar:AllDayEvent", t.allDay ? "1" : "0"),
		bodyNode(unescapeText(prop(master, "DESCRIPTION")?.value ?? ""), ctx.bodyLimit),
		el("Calendar:BusyStatus", transp === "TRANSPARENT" ? "0" : status === "TENTATIVE" ? "1" : "2"),
		organizer ? el("Calendar:OrganizerName", clean(organizer.params.CN ? unescapeText(organizer.params.CN) : orgEmail, 256)) : null,
		organizer ? el("Calendar:OrganizerEmail", clean(orgEmail, 320)) : null,
		el("Calendar:DtStamp", compact(ctx.now)),
		el("Calendar:EndTime", compact(end)),
		prop(master, "LOCATION") ? el("Calendar:Location", clean(unescapeText(prop(master, "LOCATION")!.value), 2000)) : null,
		reminder !== null ? el("Calendar:Reminder", String(Math.min(reminder, 40_000))) : null,
		el("Calendar:Sensitivity", cls === "PRIVATE" ? "2" : cls === "CONFIDENTIAL" ? "3" : "0"),
		el("Calendar:Subject", clean(unescapeText(prop(master, "SUMMARY")?.value ?? ""), 2000)),
		el("Calendar:StartTime", compact(start)),
		el("Calendar:UID", clean(prop(master, "UID")?.value ?? "", 300)),
		el("Calendar:MeetingStatus", meetingStatus),
		attendees.length
			? el(
					"Calendar:Attendees",
					attendees.slice(0, 200).map((a) =>
						el("Calendar:Attendee", [
							el("Calendar:Email", clean(address(a.value), 320)),
							el("Calendar:Name", clean(a.params.CN ? unescapeText(a.params.CN) : address(a.value), 256)),
							el("Calendar:AttendeeStatus", attendeeStatusOf(a.params.PARTSTAT)),
							el("Calendar:AttendeeType", a.params.ROLE?.toUpperCase() === "OPT-PARTICIPANT" ? "2" : a.params.CUTYPE?.toUpperCase() === "RESOURCE" ? "3" : "1"),
						]),
					),
				)
			: null,
		categories.length ? el("Calendar:Categories", categories.slice(0, 50).map((c) => el("Calendar:Category", clean(c, 255)))) : null,
		recurrence,
		exceptions.length ? el("Calendar:Exceptions", exceptions) : null,
		meeting ? el("Calendar:ResponseRequested", self?.params.RSVP?.toUpperCase() === "FALSE" ? "0" : "1") : null,
		meeting ? el("Calendar:ResponseType", responseTypeOf(self?.params.PARTSTAT, organiser)) : null,
	];
	return nodes.filter((n): n is EasNode => !!n);
}

// ── Calendar: device → stored ──────────────────────────────────────

export class PimInputError extends Error {}

/**
 * The body the device sent, or undefined to leave the stored one: absent, or
 * marked Truncated (the phone holds only the cut-down copy this server sent).
 */
function bodyText(data: EasNode): string | undefined {
	const body = child(data, "AirSyncBase:Body");
	if (body) {
		if (childText(body, "AirSyncBase:Truncated")?.trim() === "1") return undefined;
		return childText(body, "AirSyncBase:Data") ?? "";
	}
	return childText(data, "Calendar:Body") ?? childText(data, "Contacts:Body");
}

const DAY_CODES = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

function rruleFromNode(node: EasNode): string | null {
	const type = childText(node, "Calendar:Type")?.trim();
	const interval = Number(childText(node, "Calendar:Interval") ?? 1) || 1;
	const count = Number(childText(node, "Calendar:Occurrences") ?? 0) || 0;
	const until = parseCompact(childText(node, "Calendar:Until"));
	const days = Number(childText(node, "Calendar:DayOfWeek") ?? 0) || 0;
	const week = Number(childText(node, "Calendar:WeekOfMonth") ?? 0) || 0;
	const dom = Number(childText(node, "Calendar:DayOfMonth") ?? 0) || 0;
	const moy = Number(childText(node, "Calendar:MonthOfYear") ?? 0) || 0;
	const byDay = (prefix = "") =>
		DAY_CODES.filter((_, i) => days & (1 << i))
			.map((d) => `${prefix}${d}`)
			.join(",");
	const ord = week === 5 ? "-1" : week > 0 ? String(week) : "";
	let rule: string;
	switch (type) {
		case "0":
			rule = days ? `FREQ=WEEKLY;BYDAY=${byDay()}` : "FREQ=DAILY";
			break;
		case "1":
			rule = `FREQ=WEEKLY${days ? `;BYDAY=${byDay()}` : ""}`;
			break;
		case "2":
			rule = `FREQ=MONTHLY${dom ? `;BYMONTHDAY=${dom}` : ""}`;
			break;
		case "3":
			rule = `FREQ=MONTHLY;BYDAY=${byDay(ord)}`;
			break;
		case "5":
			rule = `FREQ=YEARLY${moy ? `;BYMONTH=${moy}` : ""}${dom ? `;BYMONTHDAY=${dom}` : ""}`;
			break;
		case "6":
			rule = `FREQ=YEARLY${moy ? `;BYMONTH=${moy}` : ""};BYDAY=${byDay(ord)}`;
			break;
		default:
			return null;
	}
	if (interval > 1) rule += `;INTERVAL=${Math.min(interval, 999)}`;
	if (count > 0) rule += `;COUNT=${Math.min(count, 999)}`;
	else if (until !== null) rule += `;UNTIL=${compact(until)}`;
	return parseRRule(rule) ? rule : null;
}

function isoDate(ms: number, zone: string): string {
	const w = wallTimeIn(new Date(ms), zone);
	return `${String(w.year).padStart(4, "0")}-${String(w.month).padStart(2, "0")}-${String(w.day).padStart(2, "0")}`;
}

/** What an event from a phone says, read for `buildCalendarObject`. */
export interface DeviceEvent {
	input: EventInput;
	uid: string | null;
	reminder: number | null;
	busy: string | null;
	sensitivity: string | null;
	exceptions: { start: number; deleted: boolean; subject?: string; startTime?: number; endTime?: number; location?: string }[];
	categories: string[] | null;
}

export function readDeviceEvent(
	data: EasNode | undefined,
	calendarZone: string,
	mailbox: string,
	opts: { now?: number; prefer?: string | null } = {},
): DeviceEvent {
	if (!data) throw new PimInputError("no ApplicationData");
	const startMs = parseCompact(childText(data, "Calendar:StartTime"));
	const endMs = parseCompact(childText(data, "Calendar:EndTime"));
	const allDay = childText(data, "Calendar:AllDayEvent")?.trim() === "1";
	// Read against today's rules (the blob carries the phone's current ones),
	// preferring the event's stored zone when its rules match.
	const zone = zoneOfBlob(childText(data, "Calendar:Timezone"), opts.now ?? Date.now(), opts.prefer);
	const named = zone.startsWith("fixed:") ? null : zone;
	const input: EventInput = {};
	const subject = childText(data, "Calendar:Subject");
	if (subject !== undefined) input.summary = subject;
	const location = childText(data, "Calendar:Location");
	if (location !== undefined) input.location = location;
	const body = bodyText(data);
	if (body !== undefined) input.description = body;
	if (startMs !== null) {
		if (endMs !== null && endMs < startMs) throw new PimInputError("ends before it starts");
		input.allDay = allDay;
		if (allDay) {
			// Midnight on the device's clock names the date.
			const z = named ?? calendarZone;
			input.start = isoDate(startMs, z);
			input.end = isoDate(endMs !== null && endMs > startMs ? endMs : startMs + DAY_MS, z);
			if (input.end === input.start) input.end = isoDate(startMs + DAY_MS, z);
		} else {
			input.start = new Date(startMs).toISOString();
			input.end = new Date(endMs ?? startMs + 60 * 60 * 1000).toISOString();
			input.timezone = named && named !== "UTC" ? named : null;
		}
	}
	const recurrence = child(data, "Calendar:Recurrence");
	if (recurrence) {
		const rule = rruleFromNode(recurrence);
		if (!rule) throw new PimInputError("recurrence");
		input.rrule = rule;
	} else if (has(data, "Calendar:StartTime")) {
		input.rrule = null;
	}
	const attendeesNode = child(data, "Calendar:Attendees");
	if (attendeesNode) {
		input.attendees = childrenOf(attendeesNode, "Calendar:Attendee")
			.map((a) => ({ email: (childText(a, "Calendar:Email") ?? "").trim().toLowerCase(), name: childText(a, "Calendar:Name")?.trim() || undefined }))
			.filter((a) => a.email.includes("@"))
			.slice(0, 200);
		if (input.attendees.length && !childText(data, "Calendar:OrganizerEmail")) input.organizer = { email: mailbox.toLowerCase() };
	}
	const exceptions: DeviceEvent["exceptions"] = [];
	for (const ex of childrenOf(child(data, "Calendar:Exceptions"), "Calendar:Exception")) {
		const start = parseCompact(childText(ex, "Calendar:ExceptionStartTime"));
		if (start === null) continue;
		exceptions.push({
			start,
			deleted: childText(ex, "Calendar:Deleted")?.trim() === "1",
			subject: childText(ex, "Calendar:Subject"),
			startTime: parseCompact(childText(ex, "Calendar:StartTime")) ?? undefined,
			endTime: parseCompact(childText(ex, "Calendar:EndTime")) ?? undefined,
			location: childText(ex, "Calendar:Location"),
		});
	}
	const reminderText = childText(data, "Calendar:Reminder");
	const categoriesNode = child(data, "Calendar:Categories");
	return {
		input,
		uid: childText(data, "Calendar:UID")?.trim() || childText(data, "Calendar:ClientUid")?.trim() || null,
		reminder: reminderText === undefined ? null : Math.max(0, Math.min(Number(reminderText) || 0, 40_000)),
		busy: childText(data, "Calendar:BusyStatus")?.trim() ?? null,
		sensitivity: childText(data, "Calendar:Sensitivity")?.trim() ?? null,
		exceptions,
		categories: categoriesNode ? childrenOf(categoriesNode, "Calendar:Category").map((c) => (c.text ?? "").trim()).filter(Boolean).slice(0, 50) : null,
	};
}

/**
 * Apply an event from a phone to the stored object (or make a new one).
 * Returns the new iCalendar text.
 */
export function applyDeviceEvent(base: string | null, device: DeviceEvent, uid: string, now: Date, calendarZone: string): string {
	if (!base && !device.input.start) throw new PimInputError("A new event needs a start.");
	// A rule the phone was never shown (it has no ActiveSync form, so the
	// event went out without a Recurrence) is not cleared by the phone's edit.
	if (base && device.input.rrule === null) {
		const root = parseICalendar(base);
		const master = root ? eventsOf(root).find((e) => !prop(e, "RECURRENCE-ID")) : undefined;
		const stored = master ? prop(master, "RRULE")?.value.trim() : undefined;
		if (stored && !phoneCanExpress(stored)) delete device.input.rrule;
	}
	let ics: string;
	try {
		ics = buildCalendarObject(base, device.input, uid, now, calendarZone);
	} catch (e) {
		// A change the event cannot take (a repeat on one occurrence of someone
		// else's series) is refused for this item, not the whole Sync.
		if (e instanceof EventInputError) throw new PimInputError(e.message);
		throw e;
	}
	const root = parseICalendar(ics)!;
	const master = eventsOf(root).find((e) => !prop(e, "RECURRENCE-ID"))!;
	if (device.busy !== null) {
		if (device.busy === "0") setProp(master, "TRANSP", "TRANSPARENT");
		else removeProps(master, "TRANSP");
	}
	if (device.sensitivity !== null) {
		const cls = device.sensitivity === "2" ? "PRIVATE" : device.sensitivity === "3" ? "CONFIDENTIAL" : null;
		if (cls) setProp(master, "CLASS", cls);
		else removeProps(master, "CLASS");
	}
	if (device.categories !== null) {
		removeProps(master, "CATEGORIES");
		if (device.categories.length) master.properties.push({ name: "CATEGORIES", params: {}, value: device.categories.map((c) => c.replace(/[\\,;]/g, (m) => `\\${m}`)).join(",") });
	}
	if (device.reminder !== null) {
		// The first alarm is the one a phone shows; others a calendar app added stay.
		const alarms = master.components.filter((c) => c.name === "VALARM");
		const first = alarms[0];
		const trigger = `-PT${device.reminder}M`;
		if (first) setProp(first, "TRIGGER", trigger);
		else
			master.components.push({
				name: "VALARM",
				properties: [
					{ name: "ACTION", params: {}, value: "DISPLAY" },
					{ name: "DESCRIPTION", params: {}, value: "Reminder" },
					{ name: "TRIGGER", params: {}, value: trigger },
				],
				components: [],
			});
	}
	if (device.exceptions.length && prop(master, "RRULE")) {
		const resolve = resolverFor(root, calendarZone);
		const start = readTime(prop(master, "DTSTART"), resolve);
		const allDay = start?.allDay ?? false;
		const asValue = (ms: number) => {
			if (allDay) {
				const w = wallTimeIn(new Date(ms), start?.zone && !start.zone.startsWith("fixed:") ? start.zone : calendarZone);
				return { value: formatDate(w.year, w.month, w.day), params: { VALUE: "DATE" } as Record<string, string> };
			}
			return { value: compact(ms), params: {} as Record<string, string> };
		};
		const existing = new Map<number, ICalComponent>();
		for (const o of eventsOf(root)) {
			const rid = readTime(prop(o, "RECURRENCE-ID"), resolve);
			if (rid) existing.set(rid.ms, o);
		}
		const exdates = new Set<number>();
		for (const ex of props(master, "EXDATE")) for (const v of ex.value.split(",")) {
			const t = readTime({ ...ex, value: v.trim() }, resolve);
			if (t) exdates.add(t.ms);
		}
		for (const ex of device.exceptions) {
			// An all-day occurrence goes out as midnight on the zone's clock, so its
			// date is read on that clock (a day early in UTC east of Greenwich).
			const key = allDay
				? (() => {
						const w = wallTimeIn(new Date(ex.start), start?.zone && !start.zone.startsWith("fixed:") ? start.zone : calendarZone);
						return Date.UTC(w.year, w.month - 1, w.day);
					})()
				: ex.start;
			if (ex.deleted) {
				// A deleted occurrence loses its override too, or it would still show.
				const gone = existing.get(key);
				if (gone) {
					root.components = root.components.filter((c) => c !== gone);
					existing.delete(key);
				}
				if (exdates.has(key)) continue;
				const v = asValue(ex.start);
				master.properties.push({ name: "EXDATE", params: v.params, value: v.value });
				exdates.add(key);
				continue;
			}
			let o = existing.get(key);
			if (!o) {
				// A copy of the series at this occurrence: its own start, the series' length.
				o = { name: "VEVENT", properties: master.properties.filter((p) => !["RRULE", "RDATE", "EXDATE", "DTSTART", "DTEND", "DURATION"].includes(p.name)).map((p) => ({ ...p, params: { ...p.params } })), components: [] };
				const v = asValue(ex.start);
				o.properties.push({ name: "RECURRENCE-ID", params: v.params, value: v.value });
				// The occurrence's own start: its date, or its instant in UTC.
				o.properties.push(allDay ? { name: "DTSTART", params: { VALUE: "DATE" }, value: v.value } : { name: "DTSTART", params: {}, value: compact(ex.start) });
				const end = readTime(prop(master, "DTEND"), resolve);
				const duration = prop(master, "DURATION");
				if (duration) o.properties.push({ name: "DURATION", params: {}, value: duration.value });
				else if (end && start) {
					const length = end.ms - start.ms;
					if (allDay) {
						const days = Math.max(1, Math.round(length / 86400000));
						const d = new Date(Date.UTC(+v.value.slice(0, 4), +v.value.slice(4, 6) - 1, +v.value.slice(6, 8) + days));
						o.properties.push({ name: "DTEND", params: { VALUE: "DATE" }, value: formatDate(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()) });
					} else o.properties.push({ name: "DTEND", params: {}, value: compact(ex.start + length) });
				}
				root.components.push(o);
				existing.set(key, o);
			}
			if (ex.subject !== undefined) setProp(o, "SUMMARY", ex.subject.replace(/[\\,;]/g, (m) => `\\${m}`).replace(/\r?\n/g, "\\n"));
			if (ex.location !== undefined) setProp(o, "LOCATION", ex.location.replace(/[\\,;]/g, (m) => `\\${m}`).replace(/\r?\n/g, "\\n"));
			if (ex.startTime !== undefined && !allDay) {
				removeProps(o, "DTSTART");
				setProp(o, "DTSTART", compact(ex.startTime));
				if (ex.endTime !== undefined) {
					removeProps(o, "DURATION");
					removeProps(o, "DTEND");
					setProp(o, "DTEND", compact(ex.endTime));
				}
			} else if (ex.startTime !== undefined && allDay) {
				// An all-day occurrence moved to another day: midnight on the zone's clock names the date.
				const z = start?.zone && !start.zone.startsWith("fixed:") ? start.zone : calendarZone;
				const day = (ms: number) => {
					const w = wallTimeIn(new Date(ms), z);
					return formatDate(w.year, w.month, w.day);
				};
				const first = day(ex.startTime);
				const after = ex.endTime !== undefined && ex.endTime > ex.startTime ? day(ex.endTime) : null;
				removeProps(o, "DTSTART");
				removeProps(o, "DURATION");
				removeProps(o, "DTEND");
				o.properties.push({ name: "DTSTART", params: { VALUE: "DATE" }, value: first });
				const next = new Date(Date.UTC(+first.slice(0, 4), +first.slice(4, 6) - 1, +first.slice(6, 8) + 1));
				o.properties.push({ name: "DTEND", params: { VALUE: "DATE" }, value: after && after > first ? after : formatDate(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate()) });
			}
		}
	}
	ics = writeICalendar(root);
	return ics;
}

// ── Contacts ───────────────────────────────────────────────────────

/** Which phone types land in which ActiveSync field, first match wins. */
const PHONE_FIELDS: { tag: string; types: string[] }[] = [
	{ tag: "Contacts:MobilePhoneNumber", types: ["cell", "mobile", "iphone"] },
	{ tag: "Contacts:BusinessPhoneNumber", types: ["work"] },
	{ tag: "Contacts:Business2PhoneNumber", types: ["work"] },
	{ tag: "Contacts:HomePhoneNumber", types: ["home"] },
	{ tag: "Contacts:Home2PhoneNumber", types: ["home"] },
	{ tag: "Contacts:BusinessFaxNumber", types: ["fax"] },
	{ tag: "Contacts:PagerNumber", types: ["pager"] },
	{ tag: "Contacts:CarPhoneNumber", types: ["car"] },
];
const PHONE_TYPE_OF: Record<string, string[]> = {
	"Contacts:MobilePhoneNumber": ["cell"],
	"Contacts:BusinessPhoneNumber": ["work"],
	"Contacts:Business2PhoneNumber": ["work"],
	"Contacts:HomePhoneNumber": ["home"],
	"Contacts:Home2PhoneNumber": ["home"],
	"Contacts:BusinessFaxNumber": ["work", "fax"],
	"Contacts:HomeFaxNumber": ["home", "fax"],
	"Contacts:PagerNumber": ["pager"],
	"Contacts:CarPhoneNumber": ["car"],
	"Contacts:RadioPhoneNumber": ["radio"],
	"Contacts:AssistantPhoneNumber": ["assistant"],
};
const EMAIL_TAGS = ["Contacts:Email1Address", "Contacts:Email2Address", "Contacts:Email3Address"];

/** Phones placed into ActiveSync fields; the rest go into the free slots. */
function placePhones(phones: { value: string; types: string[] }[]): Map<string, string> {
	const placed = new Map<string, string>();
	const left: string[] = [];
	for (const p of phones) {
		// A fax goes to the home or work fax field, never to a voice field.
		if (p.types.includes("fax")) {
			const tag = p.types.includes("home") ? "Contacts:HomeFaxNumber" : "Contacts:BusinessFaxNumber";
			const other = tag === "Contacts:HomeFaxNumber" ? "Contacts:BusinessFaxNumber" : "Contacts:HomeFaxNumber";
			const free = !placed.has(tag) ? tag : !placed.has(other) ? other : null;
			if (free) placed.set(free, p.value);
			continue;
		}
		const slot = PHONE_FIELDS.find((f) => !placed.has(f.tag) && f.tag !== "Contacts:BusinessFaxNumber" && f.types.some((t) => p.types.includes(t)));
		if (slot) placed.set(slot.tag, p.value);
		else left.push(p.value);
	}
	for (const value of left) {
		const free = ["Contacts:MobilePhoneNumber", "Contacts:HomePhoneNumber", "Contacts:BusinessPhoneNumber", "Contacts:Home2PhoneNumber", "Contacts:Business2PhoneNumber"].find((t) => !placed.has(t));
		if (!free) break;
		placed.set(free, value);
	}
	return placed;
}

function line(card: VCard, name: string): VCardLine | undefined {
	return card.lines.find((l) => l.name === name);
}

function vText(card: VCard, name: string): string {
	const l = line(card, name);
	return l ? unescapeVText(l.value).trim() : "";
}

/** The `ApplicationData` children for a stored card. */
export function contactProperties(vcard: string, bodyLimit: number): EasNode[] {
	const card = parseVCard(vcard);
	if (!card) return [el("Contacts:FileAs", "")];
	const s = summarizeVCard(card);
	const n = line(card, "N") ? splitStructured(line(card, "N")!.value) : [];
	const org = line(card, "ORG") ? splitStructured(line(card, "ORG")!.value) : [];
	const bday = vText(card, "BDAY").replace(/-/g, "");
	const bdayMs = /^\d{8}$/.test(bday) ? Date.UTC(+bday.slice(0, 4), +bday.slice(4, 6) - 1, +bday.slice(6, 8)) : null;
	const url = vText(card, "URL");
	const nick = vText(card, "NICKNAME");
	const adr = card.lines.filter((l) => l.name === "ADR");
	const addressNodes: EasNode[] = [];
	const usedAdr = new Set<string>();
	for (const a of adr) {
		const kind = adrKind(a);
		if (usedAdr.has(kind)) continue;
		usedAdr.add(kind);
		const p = splitStructured(a.value);
		const street = [p[1], p[2]].filter(Boolean).join("\n");
		const fields: [string, string | undefined][] = [
			[`${kind}AddressStreet`, street],
			[`${kind}AddressCity`, p[3]],
			[`${kind}AddressState`, p[4]],
			[`${kind}AddressPostalCode`, p[5]],
			[`${kind}AddressCountry`, p[6]],
		];
		for (const [tag, value] of fields) if (value?.trim()) addressNodes.push(el(`Contacts:${tag}`, clean(value.trim(), 1024)));
	}
	const phones = placePhones(s.phones.map((p) => ({ value: p.value, types: p.types })));
	const nodes: (EasNode | null)[] = [
		bodyLimit >= 0 && s.note ? bodyNode(s.note, bodyLimit) : null,
		bdayMs !== null ? el("Contacts:Birthday", new Date(bdayMs + 12 * 3600000).toISOString()) : null,
		org[0]?.trim() ? el("Contacts:CompanyName", clean(org[0].trim(), 1024)) : null,
		org[1]?.trim() ? el("Contacts:Department", clean(org[1].trim(), 1024)) : null,
		...s.emails.slice(0, 3).map((e, i) => el(EMAIL_TAGS[i]!, clean(e.value, 320))),
		el("Contacts:FileAs", clean(s.fn || [s.familyName, s.givenName].filter(Boolean).join(", "), 1024)),
		s.givenName ? el("Contacts:FirstName", clean(s.givenName, 1024)) : null,
		s.familyName ? el("Contacts:LastName", clean(s.familyName, 1024)) : null,
		n[2]?.trim() ? el("Contacts:MiddleName", clean(n[2].trim(), 1024)) : null,
		n[3]?.trim() ? el("Contacts:Title", clean(n[3].trim(), 1024)) : null,
		n[4]?.trim() ? el("Contacts:Suffix", clean(n[4].trim(), 1024)) : null,
		s.title ? el("Contacts:JobTitle", clean(s.title, 1024)) : null,
		...[...phones].map(([tag, value]) => el(tag, clean(value, 256))),
		...addressNodes,
		url ? el("Contacts:WebPage", clean(url, 2048)) : null,
		nick ? el("Contacts2:NickName", clean(nick, 1024)) : null,
	];
	return nodes.filter((x): x is EasNode => !!x);
}

/** The ActiveSync address kind an ADR line maps to: work, home, or anything else. */
function adrKind(l: VCardLine): "Business" | "Home" | "Other" {
	const types = l.params.filter(([k]) => k.toUpperCase() === "TYPE").flatMap(([, v]) => v.toLowerCase().split(","));
	return types.includes("work") ? "Business" : types.includes("home") ? "Home" : "Other";
}

const ADR_KINDS: { kind: string; type: string }[] = [
	{ kind: "Business", type: "work" },
	{ kind: "Home", type: "home" },
	{ kind: "Other", type: "other" },
];

/**
 * Apply a contact from a phone to the stored card (or make a new one).
 * Fields the phone sent replace the card's; a field it left out of a full
 * item is cleared, as [MS-ASCMD] 2.2.3.7.2 says a Change carries every field.
 */
export function applyDeviceContact(base: string | null, data: EasNode | undefined, uid: string, revIso: string): string {
	if (!data) throw new PimInputError("no ApplicationData");
	const text = (tag: string) => childText(data, tag)?.trim() ?? "";
	const card0 = base ? parseVCard(base) : null;
	const prior = card0 ? summarizeVCard(card0) : null;
	const emails = EMAIL_TAGS.map((t) => text(t))
		.map((v) => v.replace(/^.*<([^>]+)>.*$/, "$1").trim())
		.filter((v) => v.includes("@"))
		.map((value) => ({ value, types: prior?.emails.find((e) => e.value === value.toLowerCase())?.types ?? [] }));
	// The phone has three address fields: the card's fourth and later ones
	// were never shown to it, so they stay.
	for (const e of prior?.emails.slice(EMAIL_TAGS.length) ?? []) {
		if (!emails.some((x) => x.value.toLowerCase() === e.value.toLowerCase())) emails.push({ value: e.value, types: e.types });
	}
	const phones = Object.entries(PHONE_TYPE_OF)
		.map(([tag, types]) => ({ value: text(tag), types }))
		.filter((p) => p.value);
	// Numbers the card has that did not fit a phone field were never sent, so they stay.
	if (prior) {
		const sent = new Set(placePhones(prior.phones.map((p) => ({ value: p.value, types: p.types }))).values());
		for (const p of prior.phones) {
			if (!sent.has(p.value) && !phones.some((x) => x.value === p.value)) phones.push({ value: p.value, types: p.types });
		}
	}
	const first = text("Contacts:FirstName");
	const last = text("Contacts:LastName");
	const fileAs = text("Contacts:FileAs");
	const input: ContactInput = {
		givenName: first,
		familyName: last,
		fn: [first, text("Contacts:MiddleName"), last].filter(Boolean).join(" ") || fileAs || text("Contacts:CompanyName"),
		org: text("Contacts:CompanyName"),
		title: text("Contacts:JobTitle"),
		emails,
		phones,
	};
	const note = bodyText(data);
	if (note !== undefined) input.note = note;
	const card = applyContactInput(card0, input, uid, revIso);
	const set = (name: string, value: string | null, params: [string, string][] = []) => {
		card.lines = card.lines.filter((l) => l.name !== name);
		if (value) card.lines.push({ group: "", name, params, value });
	};
	const esc = (v: string) => v.replace(/\\/g, "\\\\").replace(/,/g, "\\,").replace(/;/g, "\\;").replace(/\r?\n/g, "\\n");
	// N's middle name, prefix and suffix, and ORG's department.
	const nLine = line(card, "N");
	if (nLine) {
		const parts = splitStructured(nLine.value);
		while (parts.length < 5) parts.push("");
		parts[2] = text("Contacts:MiddleName");
		parts[3] = text("Contacts:Title");
		parts[4] = text("Contacts:Suffix");
		nLine.value = parts.map(esc).join(";");
	}
	// ORG: the company and department from the phone, units after them from
	// the card (no phone field). An empty company with a department or units
	// left keeps the line; applyContactInput removes it when org is empty.
	const before = card0 ? line(card0, "ORG") : undefined;
	const priorParts = before ? splitStructured(before.value) : [];
	const dept = text("Contacts:Department");
	const rest = priorParts.slice(2);
	const company = text("Contacts:CompanyName");
	if (company || dept || rest.length) {
		const value = [company, ...(dept || rest.length ? [dept] : []), ...rest].map(esc).join(";");
		const orgLine = line(card, "ORG");
		if (orgLine) orgLine.value = value;
		else card.lines.push({ group: before?.group ?? "", name: "ORG", params: before?.params ?? [], value });
	}
	const birthday = childText(data, "Contacts:Birthday");
	if (birthday !== undefined || base === null) {
		const ms = birthday ? Date.parse(birthday) : NaN;
		// Phones send local midnight as UTC: 23:00Z the day before at UTC+1,
		// 11:00Z the day before at UTC+13 and 12:00Z at UTC+12, 08:00Z the same
		// day in California, 10:00Z in Hawaii. So 11:00Z and later is the next
		// day. This server sends noon UTC, so an unchanged echo of the stored
		// birthday keeps it. (UTC+14 and UTC-11 fall on the wrong side; few people live there.)
		const stored = card0 ? vText(card0, "BDAY").replace(/-/g, "") : "";
		const storedNoon = /^\d{8}$/.test(stored) ? Date.UTC(+stored.slice(0, 4), +stored.slice(4, 6) - 1, +stored.slice(6, 8), 12) : null;
		const d = Number.isNaN(ms)
			? null
			: ms === storedNoon
				? new Date(storedNoon)
				: (() => {
						const t = new Date(ms);
						const east = t.getUTCHours() >= 11;
						return new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate() + (east ? 1 : 0)));
					})();
		set("BDAY", d ? `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}` : null);
	}
	set("URL", text("Contacts:WebPage") ? esc(text("Contacts:WebPage")) : null);
	set("NICKNAME", text("Contacts2:NickName") ? esc(text("Contacts2:NickName")) : null);
	// Addresses: the phone holds one per kind, the first of that kind on the
	// card (contactProperties sent it). That one takes the phone's fields; a
	// second address of the same kind was never sent, so it stays. The PO box
	// has no phone field and is kept, as is the extended part while the
	// street the phone shows is unchanged.
	for (const { kind, type } of ADR_KINDS) {
		const street = text(`Contacts:${kind}AddressStreet`).replace(/\r?\n/g, "\n");
		const at = card.lines.findIndex((l) => l.name === "ADR" && adrKind(l) === kind);
		const old = at >= 0 ? splitStructured(card.lines[at]!.value) : [];
		while (old.length < 7) old.push("");
		const shown = [old[1], old[2]].filter(Boolean).join("\n");
		const [ext, line1] = street === shown ? [old[1]!, old[2]!] : ["", street.replace(/\n/g, ", ")];
		const fields = [line1, text(`Contacts:${kind}AddressCity`), text(`Contacts:${kind}AddressState`), text(`Contacts:${kind}AddressPostalCode`), text(`Contacts:${kind}AddressCountry`)];
		const parts = [old[0]!, ext, ...fields];
		const value = fields.some(Boolean) || ext ? parts.map(esc).join(";") : null;
		if (at >= 0) {
			if (value) card.lines[at] = { ...card.lines[at]!, value };
			else if (!old[0]) card.lines.splice(at, 1);
			else card.lines[at] = { ...card.lines[at]!, value: [old[0]!, "", "", "", "", "", ""].map(esc).join(";") };
		} else if (value) card.lines.push({ group: "", name: "ADR", params: type === "other" ? [] : [["TYPE", type]], value });
	}
	return writeVCard(card);
}

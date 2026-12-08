/**
 * iTIP (RFC 5546): the scheduling messages calendars exchange by email.
 *
 * - An organiser sends `METHOD:REQUEST` to invite, and again to change the
 *   event; `METHOD:CANCEL` to call it off.
 * - An attendee answers with `METHOD:REPLY`, carrying only their own ATTENDEE
 *   line with PARTSTAT set (§3.2.3).
 *
 * The objects are built from the stored event, so what an attendee receives is
 * what is in the organiser's calendar. Sent as an iMIP message (RFC 6047): a
 * `text/calendar; method=…` part, which Gmail, Outlook and Apple Mail turn into
 * their own Accept/Decline buttons.
 *
 * Pure module: the Worker and the browser both use it.
 */

import { occurrencesBetween, readTime, resolverFor, SAFE_MAX_MS, SAFE_MIN_MS } from "./calendar-events";
import { eventsOf, formatUtc, parseICalendar, prop, props, removeProps, setProp, unescapeText, writeICalendar, type ICalComponent, type ICalProperty, type ParticipationStatus } from "./icalendar";

export type ReplyStatus = "ACCEPTED" | "TENTATIVE" | "DECLINED";

export const REPLY_LABELS: Record<ReplyStatus, string> = {
	ACCEPTED: "Accepted",
	TENTATIVE: "Tentative",
	DECLINED: "Declined",
};

function addressOf(value: string): string {
	return value.trim().replace(/^mailto:/i, "").toLowerCase();
}

function cloneComponent(c: ICalComponent): ICalComponent {
	return { name: c.name, properties: c.properties.map((p) => ({ ...p, params: { ...p.params } })), components: c.components.map(cloneComponent) };
}

/** Properties a REPLY carries from the invitation (RFC 5546 §3.2.3). */
const REPLY_KEEP = new Set(["UID", "SEQUENCE", "DTSTART", "DTEND", "DURATION", "SUMMARY", "ORGANIZER", "RECURRENCE-ID", "RRULE", "LOCATION"]);

/**
 * A REPLY from `attendee` to an invitation, with `status`. Null when the
 * object has no event, no organiser, or does not list `attendee`.
 */
export function buildReply(invitation: string, attendee: string, status: ReplyStatus, now: Date, comment?: string): string | null {
	const root = parseICalendar(invitation);
	if (!root) return null;
	const me = attendee.toLowerCase();
	const out: ICalComponent = {
		name: "VCALENDAR",
		properties: [
			{ name: "VERSION", params: {}, value: "2.0" },
			{ name: "PRODID", params: {}, value: "-//cloudmail//Calendar//EN" },
			{ name: "METHOD", params: {}, value: "REPLY" },
		],
		components: root.components.filter((c) => c.name === "VTIMEZONE").map(cloneComponent),
	};
	let found = false;
	for (const event of eventsOf(root)) {
		if (!prop(event, "ORGANIZER")) continue;
		const mine = props(event, "ATTENDEE").find((a) => addressOf(a.value) === me);
		if (!mine) continue;
		found = true;
		const reply: ICalComponent = { name: "VEVENT", properties: event.properties.filter((p) => REPLY_KEEP.has(p.name)).map((p) => ({ ...p, params: { ...p.params } })), components: [] };
		const params: Record<string, string> = { PARTSTAT: status };
		if (mine.params.CN) params.CN = mine.params.CN;
		reply.properties.push({ name: "ATTENDEE", params, value: `mailto:${me}` });
		setProp(reply, "DTSTAMP", formatUtc(now));
		if (comment?.trim()) setProp(reply, "COMMENT", comment.trim().slice(0, 1000).replace(/\\/g, "\\\\").replace(/[;,]/g, (c) => `\\${c}`).replace(/\r?\n/g, "\\n"));
		out.components.push(reply);
	}
	return found ? writeICalendar(out) : null;
}

/** The same object with METHOD set, for sending a REQUEST or CANCEL. */
export function withMethod(ics: string, method: "REQUEST" | "CANCEL", now: Date): string | null {
	const root = parseICalendar(ics);
	if (!root) return null;
	removeProps(root, "METHOD");
	root.properties.push({ name: "METHOD", params: {}, value: method });
	for (const event of eventsOf(root)) {
		setProp(event, "DTSTAMP", formatUtc(now));
		if (method === "CANCEL") {
			setProp(event, "STATUS", "CANCELLED");
			// A cancellation is a newer revision than the invitation (RFC 5546 §2.1.4).
			setProp(event, "SEQUENCE", String((Number.parseInt(prop(event, "SEQUENCE")?.value ?? "0", 10) || 0) + 1));
		}
		// Remove alarms: they are the organiser's own reminders.
		event.components = event.components.filter((c) => c.name !== "VALARM");
	}
	return writeICalendar(root);
}

/** A RECURRENCE-ID value, or null when absent or empty. */
function recurrenceIdOf(event: ICalComponent): string | null {
	return prop(event, "RECURRENCE-ID")?.value.trim() || null;
}

/**
 * Set one attendee's PARTSTAT in a stored event. Returns the new text, or null
 * when nothing changed.
 *
 * `recurrenceId` undefined changes every component (the series and its
 * changed occurrences); null only the series; a value only that occurrence.
 * An answer to an occurrence of the series that has no component of its own
 * yet gets one: a copy of the series at that time, as RFC 5545 overrides are.
 * A value that is not an occurrence of the series changes nothing.
 */
export function setPartstat(ics: string, attendee: string, status: ParticipationStatus, recurrenceId?: string | null, ridParams: Record<string, string> = {}): string | null {
	const root = parseICalendar(ics);
	if (!root) return null;
	const who = attendee.toLowerCase();
	const wanted = recurrenceId === undefined ? undefined : recurrenceId?.trim() || null;
	const at = wanted ? instantOf(root, { name: "RECURRENCE-ID", params: ridParams, value: wanted }) : null;
	let changed = false;
	let matched = false;
	for (const event of eventsOf(root)) {
		if (wanted !== undefined && !sameOccurrence(root, event, wanted === null ? null : at)) continue;
		matched = true;
		for (const a of props(event, "ATTENDEE")) {
			if (addressOf(a.value) !== who) continue;
			if (a.params.PARTSTAT?.toUpperCase() === status) continue;
			a.params.PARTSTAT = status;
			delete a.params.RSVP;
			changed = true;
		}
	}
	if (!matched && wanted && at !== null) {
		const master = eventsOf(root).find((e) => !recurrenceIdOf(e));
		if (master && isOccurrence(ics, at) && props(master, "ATTENDEE").some((a) => addressOf(a.value) === who)) {
			root.components.push(occurrenceOf(master, wanted, ridParams));
			return setPartstat(writeICalendar(root), attendee, status, wanted, ridParams);
		}
	}
	return changed ? writeICalendar(root) : null;
}

/**
 * The attendee's PARTSTAT in a stored event for what an invitation names: the
 * series, or the occurrence(s) the invitation carries. An occurrence with no
 * component of its own takes the series' answer. Null when the attendee is not
 * on it.
 */
export function partstatFor(stored: string, invitation: string, attendee: string): ParticipationStatus | null {
	const root = parseICalendar(stored);
	const inv = parseICalendar(invitation);
	if (!root || !inv) return null;
	const who = attendee.toLowerCase();
	const statusIn = (event: ICalComponent | undefined) => {
		const a = event ? props(event, "ATTENDEE").find((x) => addressOf(x.value) === who) : undefined;
		return a ? ((a.params.PARTSTAT?.toUpperCase() || "NEEDS-ACTION") as ParticipationStatus) : null;
	};
	const events = eventsOf(root);
	const master = events.find((e) => !recurrenceIdOf(e));
	const named = eventsOf(inv);
	if (named.length === 0 || named.some((e) => !recurrenceIdOf(e))) return statusIn(master ?? events[0]);
	// An invitation for occurrences only: the first one's answer.
	const rid = prop(named[0]!, "RECURRENCE-ID")!;
	const at = instantOf(inv, rid);
	const own = at === null ? undefined : events.find((e) => sameOccurrence(root, e, at));
	return statusIn(own) ?? statusIn(master);
}

/** The instant a RECURRENCE-ID (or DTSTART-like) property names, its TZID applied. */
function instantOf(root: ICalComponent, p: ICalProperty): number | null {
	return readTime(p, resolverFor(root, "UTC"))?.ms ?? null;
}

/** Whether `event` is the series (`at` null) or the occurrence at instant `at`. */
function sameOccurrence(root: ICalComponent, event: ICalComponent, at: number | null): boolean {
	const rid = prop(event, "RECURRENCE-ID");
	if (at === null) return !rid || !rid.value.trim();
	if (!rid || !rid.value.trim()) return false;
	return instantOf(root, rid) === at;
}

/** Whether the series has an occurrence starting at `at` (overrides aside). */
function isOccurrence(ics: string, at: number): boolean {
	const lo = Math.max(SAFE_MIN_MS, at - 1);
	const hi = Math.min(SAFE_MAX_MS, at + 1);
	return occurrencesBetween(ics, lo, hi, "UTC", 10).some((o) => o.recurrenceId === at);
}

/**
 * A copy of the series for one occurrence (RFC 5545 §3.8.4.4): its own
 * RECURRENCE-ID and start, no rule. The end keeps the series' length.
 */
function occurrenceOf(master: ICalComponent, recurrenceId: string, ridParams: Record<string, string> = {}): ICalComponent {
	const copy = cloneComponent(master);
	copy.properties = copy.properties.filter((p) => !["RRULE", "RDATE", "EXDATE", "RECURRENCE-ID"].includes(p.name));
	const start = prop(master, "DTSTART");
	// The value is written in the form the answer gave it: a UTC time, or a time in its own TZID.
	const params: Record<string, string> = /Z$/.test(recurrenceId) ? {} : ridParams.TZID ? { TZID: ridParams.TZID } : start ? { ...start.params } : {};
	if (ridParams.VALUE) params.VALUE = ridParams.VALUE;
	copy.properties.push({ name: "RECURRENCE-ID", params, value: recurrenceId });
	const end = prop(master, "DTEND");
	const s0 = start ? icalMs(start.value) : null;
	const e0 = end ? icalMs(end.value) : null;
	const s1 = icalMs(recurrenceId);
	setProp(copy, "DTSTART", recurrenceId, params);
	if (end && s0 !== null && e0 !== null && s1 !== null) {
		const value = formatLike(recurrenceId, s1 + (e0 - s0));
		setProp(copy, "DTEND", value, /Z$/.test(recurrenceId) ? {} : { ...end.params });
	}
	return copy;
}

/** A DATE or DATE-TIME read as if UTC; only differences are used. */
function icalMs(value: string): number | null {
	const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2}))?/.exec(value.trim());
	return m ? Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +(m[4] ?? 0), +(m[5] ?? 0), +(m[6] ?? 0)) : null;
}

function formatLike(sample: string, ms: number): string {
	const d = new Date(ms);
	const p = (n: number) => String(n).padStart(2, "0");
	const date = `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}`;
	if (!sample.includes("T")) return date;
	return `${date}T${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}${sample.endsWith("Z") ? "Z" : ""}`;
}

/** SEQUENCE of the series (or the occurrence named), 0 when absent. */
export function sequenceOf(ics: string, recurrenceId?: string | null, ridParams: Record<string, string> = {}): number {
	const root = parseICalendar(ics);
	if (!root) return 0;
	const events = eventsOf(root);
	const at = recurrenceId ? instantOf(root, { name: "RECURRENCE-ID", params: ridParams, value: recurrenceId }) : null;
	const event = (at !== null ? events.find((e) => sameOccurrence(root, e, at)) : undefined) ?? events.find((e) => !recurrenceIdOf(e)) ?? events[0];
	return event ? Number.parseInt(prop(event, "SEQUENCE")?.value ?? "0", 10) || 0 : 0;
}

/**
 * Put an invitation's components into the stored copy of the event. A
 * component for one occurrence replaces only that occurrence; a series
 * replaces the series and keeps the stored occurrences it does not mention.
 * A component older than the stored one (lower SEQUENCE) is left out, so
 * answering an old invitation never turns the event back. Returns null when
 * nothing in the invitation is newer.
 */
export function mergeInvitation(stored: string, invitation: string): string | null {
	const base = parseICalendar(stored);
	const incoming = parseICalendar(invitation);
	if (!base || !incoming) return null;
	const seq = (e: ICalComponent) => Number.parseInt(prop(e, "SEQUENCE")?.value ?? "0", 10) || 0;
	const series = eventsOf(base).find((e) => !recurrenceIdOf(e));
	let used = false;
	for (const event of eventsOf(incoming)) {
		const rid = prop(event, "RECURRENCE-ID");
		const instant = rid && rid.value.trim() ? instantOf(incoming, rid) : null;
		const at = base.components.findIndex((c) => c.name === "VEVENT" && sameOccurrence(base, c, instant));
		const current = at >= 0 ? base.components[at]! : null;
		// Older than what is stored: the stored occurrence, or the series for a new one.
		const against = current ?? (instant !== null ? series : null);
		if (against && seq(event) < seq(against)) continue;
		used = true;
		if (current) base.components[at] = cloneComponent(event);
		else base.components.push(cloneComponent(event));
	}
	for (const tz of incoming.components.filter((c) => c.name === "VTIMEZONE")) {
		const id = prop(tz, "TZID")?.value;
		if (!base.components.some((c) => c.name === "VTIMEZONE" && prop(c, "TZID")?.value === id)) base.components.unshift(cloneComponent(tz));
	}
	removeProps(base, "METHOD");
	return used ? writeICalendar(base) : null;
}

export interface ReplyInfo {
	uid: string;
	sequence: number;
	attendee: string;
	partstat: ParticipationStatus;
	recurrenceId: string | null;
	/** RECURRENCE-ID's parameters (TZID, VALUE), to read it as an instant. */
	recurrenceParams: Record<string, string>;
	comment: string;
}

/** The answers in an inbound REPLY: one per VEVENT, each naming one attendee. */
export function readReply(ics: string): ReplyInfo[] {
	const root = parseICalendar(ics);
	if (!root || prop(root, "METHOD")?.value.trim().toUpperCase() !== "REPLY") return [];
	const out: ReplyInfo[] = [];
	for (const event of eventsOf(root)) {
		const uid = prop(event, "UID")?.value.trim();
		const attendees = props(event, "ATTENDEE");
		if (!uid || attendees.length !== 1) continue;
		const a = attendees[0]!;
		const email = addressOf(a.value);
		if (!email.includes("@")) continue;
		const ps = (a.params.PARTSTAT ?? "").toUpperCase();
		const partstat: ParticipationStatus = ps === "ACCEPTED" || ps === "DECLINED" || ps === "TENTATIVE" || ps === "DELEGATED" ? ps : "NEEDS-ACTION";
		out.push({
			uid,
			sequence: Number.parseInt(prop(event, "SEQUENCE")?.value ?? "0", 10) || 0,
			attendee: email,
			partstat,
			recurrenceId: recurrenceIdOf(event),
			recurrenceParams: { ...(prop(event, "RECURRENCE-ID")?.params ?? {}) },
			comment: prop(event, "COMMENT") ? unescapeText(prop(event, "COMMENT")!.value) : "",
		});
	}
	return out;
}

/** The occurrences an object carries: null for the series, else each RECURRENCE-ID with its parameters. */
export function readComponents(ics: string): { recurrenceId: string | null; params: Record<string, string> }[] {
	const root = parseICalendar(ics);
	if (!root) return [];
	return eventsOf(root).map((e) => ({ recurrenceId: recurrenceIdOf(e), params: { ...(prop(e, "RECURRENCE-ID")?.params ?? {}) } }));
}

/** The organiser's address in an object, or null. */
export function organizerOf(ics: string): string | null {
	const root = parseICalendar(ics);
	const events = root ? eventsOf(root) : [];
	const event = events.find((e) => !recurrenceIdOf(e)) ?? events[0];
	const p = event ? prop(event, "ORGANIZER") : undefined;
	const a = p ? addressOf(p.value) : "";
	return a.includes("@") ? a : null;
}

/**
 * Attendee addresses, without the organiser: of the series by default, or of
 * every component with `everywhere` (a guest added to one occurrence only).
 */
export function attendeeAddresses(ics: string, everywhere = false): string[] {
	const root = parseICalendar(ics);
	const events = root ? eventsOf(root) : [];
	const master = events.find((e) => !recurrenceIdOf(e)) ?? events[0];
	if (!master) return [];
	const organizer = organizerOf(ics);
	const from = everywhere ? events : [master];
	return [...new Set(from.flatMap((e) => props(e, "ATTENDEE")).map((a) => addressOf(a.value)).filter((a) => a.includes("@") && a !== organizer))];
}

/** Base64 of UTF-8 text, for an attachment body. */
export function base64Utf8(text: string): string {
	const bytes = new TextEncoder().encode(text);
	let bin = "";
	for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(bin);
}

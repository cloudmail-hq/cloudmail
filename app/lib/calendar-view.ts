/**
 * Date arithmetic and layout for the calendar page, in the reader's local
 * time. Pure, so the grid and the overlap layout are unit-tested.
 */

import type { OccurrenceView } from "../../shared/calendar-api";

export type CalendarMode = "month" | "week" | "day";


export function startOfDay(d: Date): Date {
	return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

export function addDays(d: Date, n: number): Date {
	return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n, d.getHours(), d.getMinutes());
}

/** Monday-first week start. */
export function startOfWeek(d: Date, weekStartsOn = 1): Date {
	const day = startOfDay(d);
	const diff = (day.getDay() - weekStartsOn + 7) % 7;
	return addDays(day, -diff);
}

export function sameDay(a: Date, b: Date): boolean {
	return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/** The days a view shows, and the window to fetch. */
export function viewRange(mode: CalendarMode, anchor: Date, weekStartsOn = 1): { days: Date[]; from: Date; to: Date } {
	if (mode === "day") {
		const from = startOfDay(anchor);
		return { days: [from], from, to: addDays(from, 1) };
	}
	if (mode === "week") {
		const from = startOfWeek(anchor, weekStartsOn);
		return { days: Array.from({ length: 7 }, (_, i) => addDays(from, i)), from, to: addDays(from, 7) };
	}
	const first = new Date(anchor.getFullYear(), anchor.getMonth(), 1);
	const from = startOfWeek(first, weekStartsOn);
	// Six rows always, so the grid does not jump between months.
	const days = Array.from({ length: 42 }, (_, i) => addDays(from, i));
	return { days, from, to: addDays(from, 42) };
}

export function shiftAnchor(mode: CalendarMode, anchor: Date, step: -1 | 1): Date {
	if (mode === "day") return addDays(anchor, step);
	if (mode === "week") return addDays(anchor, 7 * step);
	return new Date(anchor.getFullYear(), anchor.getMonth() + step, 1);
}

/**
 * When an occurrence starts and ends on the reader's clock. All-day dates are
 * UTC midnight from the server; they are shown on the same calendar date here.
 */
export function localSpan(o: OccurrenceView): { start: Date; end: Date } {
	if (!o.all_day) return { start: new Date(o.start), end: new Date(o.end) };
	const s = new Date(o.start);
	const e = new Date(o.end);
	return {
		start: new Date(s.getUTCFullYear(), s.getUTCMonth(), s.getUTCDate()),
		end: new Date(e.getUTCFullYear(), e.getUTCMonth(), e.getUTCDate()),
	};
}

/** Occurrences touching a day, all-day ones first, then by start. */
export function onDay(list: OccurrenceView[], day: Date): OccurrenceView[] {
	const from = startOfDay(day).getTime();
	// The next local midnight: a day is 23 or 25 hours when the clocks change.
	const to = addDays(startOfDay(day), 1).getTime();
	return list
		.filter((o) => {
			const { start, end } = localSpan(o);
			const e = Math.max(end.getTime(), start.getTime() + 1);
			return start.getTime() < to && e > from;
		})
		.sort((a, b) => Number(b.all_day) - Number(a.all_day) || Date.parse(a.start) - Date.parse(b.start));
}

export interface PlacedEvent {
	o: OccurrenceView;
	/** Minutes from midnight. */
	top: number;
	height: number;
	/** Column within its overlap group, and how many columns the group has. */
	col: number;
	cols: number;
}

/**
 * Timed events of one day placed in columns so overlapping ones sit side by
 * side, the way Google and Apple lay out a day.
 */
export function layoutDay(list: OccurrenceView[], day: Date): PlacedEvent[] {
	const dayStart = startOfDay(day).getTime();
	const nextDay = addDays(startOfDay(day), 1).getTime();
	/**
	 * Minutes on the grid's clock, which is labelled 00:00 to 24:00: the
	 * wall-clock time, not the time elapsed since midnight, so on a day the
	 * clocks change a 10:00 event still sits in the 10:00 row.
	 */
	const clock = (t: number) => {
		if (t <= dayStart) return 0;
		if (t >= nextDay) return 24 * 60;
		const d = new Date(t);
		return d.getHours() * 60 + d.getMinutes() + d.getSeconds() / 60;
	};
	const items = onDay(list, day)
		.filter((o) => !o.all_day)
		.map((o) => {
			const { start, end } = localSpan(o);
			const top = clock(start.getTime());
			const bottom = Math.max(clock(Math.max(end.getTime(), start.getTime() + 15 * 60000)), top);
			return { o, top, height: Math.max(15, bottom - top), col: 0, cols: 1 };
		})
		.sort((a, b) => a.top - b.top || b.height - a.height);
	let group: typeof items = [];
	let groupEnd = -1;
	const flush = () => {
		const cols = group.reduce((m, g) => Math.max(m, g.col + 1), 1);
		for (const g of group) g.cols = cols;
		group = [];
	};
	for (const item of items) {
		if (item.top >= groupEnd && group.length) flush();
		const used = new Set(group.filter((g) => g.top + g.height > item.top).map((g) => g.col));
		let col = 0;
		while (used.has(col)) col += 1;
		item.col = col;
		group.push(item);
		groupEnd = Math.max(groupEnd, item.top + item.height);
	}
	if (group.length) flush();
	return items;
}

/** `YYYY-MM-DDTHH:mm` for a datetime-local input, in local time. */
export function toLocalInput(d: Date): string {
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** `YYYY-MM-DD` for a date input, in local time. */
export function toDateInput(d: Date): string {
	return toLocalInput(d).slice(0, 10);
}

export type RecurrencePreset = "none" | "daily" | "weekdays" | "weekly" | "monthly" | "yearly" | "custom";

const WEEKDAY = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

export function presetFor(rrule: string | null | undefined): RecurrencePreset {
	if (!rrule) return "none";
	const r = rrule.toUpperCase().replace(/^RRULE:/, "");
	if (r === "FREQ=DAILY") return "daily";
	if (r === "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR") return "weekdays";
	if (/^FREQ=WEEKLY(;BYDAY=(SU|MO|TU|WE|TH|FR|SA))?$/.test(r)) return "weekly";
	if (r === "FREQ=MONTHLY") return "monthly";
	if (r === "FREQ=YEARLY") return "yearly";
	return "custom";
}

/** The weekday of `at` in `zone` (the browser's when absent), 0 = Sunday. */
function weekdayIn(at: Date, zone: string | null | undefined): number {
	if (!zone) return at.getDay();
	try {
		const name = new Intl.DateTimeFormat("en-US", { timeZone: zone, weekday: "short" }).format(at);
		const i = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(name);
		return i >= 0 ? i : at.getDay();
	} catch {
		return at.getDay();
	}
}

/**
 * The RRULE for a preset. `zone` is the event's own zone: a weekly rule's day
 * is the start's weekday there. An existing weekly rule stays as it is unless
 * `startMoved`, so an edit from a browser in another zone does not rewrite it.
 */
export function rruleFor(preset: RecurrencePreset, start: Date, current: string | null, zone?: string | null, startMoved = true): string | null {
	switch (preset) {
		case "none":
			return null;
		case "daily":
			return "FREQ=DAILY";
		case "weekdays":
			return "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR";
		case "weekly":
			// A rule without a day follows DTSTART, so it stays; so does one
			// whose start did not move. A moved start takes its new weekday.
			if (current && presetFor(current) === "weekly" && (!startMoved || !/;BYDAY=/i.test(current))) return current;
			return `FREQ=WEEKLY;BYDAY=${WEEKDAY[weekdayIn(start, zone)]}`;
		case "monthly":
			return "FREQ=MONTHLY";
		case "yearly":
			return "FREQ=YEARLY";
		case "custom":
			return current;
	}
}

export const RECURRENCE_LABELS: Record<RecurrencePreset, string> = {
	none: "Does not repeat",
	daily: "Every day",
	weekdays: "Every weekday (Mon to Fri)",
	weekly: "Every week",
	monthly: "Every month",
	yearly: "Every year",
	custom: "Custom (set in a calendar app)",
};

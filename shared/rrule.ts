/**
 * Expanding an `RRULE` (RFC 5545 §3.3.10) into occurrences.
 *
 * Works on wall-clock times in the event's own zone, so "every Monday at 9"
 * stays at 9 across a daylight-saving change; the caller turns each wall time
 * into an instant with `shared/timezones.ts`.
 *
 * Covers what calendar apps write: FREQ DAILY/WEEKLY/MONTHLY/YEARLY, INTERVAL,
 * COUNT, UNTIL, BYDAY (with ordinals like `2TU` or `-1FR`), BYMONTHDAY
 * (negative too), BYMONTH, BYSETPOS and WKST. BYHOUR, BYMINUTE and BYSECOND
 * are ignored (every occurrence keeps the start's time of day), as are
 * BYWEEKNO and BYYEARDAY, which no mainstream client writes. Sub-daily
 * frequencies are not expanded.
 *
 * Pure module: the Worker and the browser both use it.
 */

import type { WallTime } from "./timezones";

export interface RRule {
	freq: "DAILY" | "WEEKLY" | "MONTHLY" | "YEARLY";
	interval: number;
	count: number | null;
	/** UNTIL, as given: a wall time with `utc` when it carried a `Z`. */
	until: { wall: WallTime; utc: boolean; dateOnly: boolean } | null;
	/** [ordinal or 0, weekday 0=Sunday..6]. */
	byDay: [number, number][];
	byMonthDay: number[];
	byMonth: number[];
	bySetPos: number[];
	wkst: number;
}

const DAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

/** Hard cap on occurrences produced by one expansion. */
export const MAX_OCCURRENCES = 5000;
/** Periods walked before giving up on a rule that never matches. */
const MAX_PERIODS = 20000;

function ints(value: string | undefined, min: number, max: number): number[] {
	if (!value) return [];
	return value
		.split(",")
		.map((v) => Number.parseInt(v.trim(), 10))
		.filter((n) => Number.isFinite(n) && n !== 0 && n >= min && n <= max);
}

function parseWall(value: string): { wall: WallTime; utc: boolean; dateOnly: boolean } | null {
	const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/.exec(value.trim());
	if (!m) return null;
	return {
		wall: {
			year: Number(m[1]),
			month: Number(m[2]),
			day: Number(m[3]),
			hour: Number(m[4] ?? 23),
			minute: Number(m[5] ?? 59),
			second: Number(m[6] ?? 59),
		},
		utc: !!m[7],
		dateOnly: !m[4],
	};
}

/** Parse an RRULE value. Null when FREQ is missing or not one this expands. */
export function parseRRule(value: string | null | undefined): RRule | null {
	if (!value) return null;
	const parts: Record<string, string> = {};
	for (const pair of value.replace(/^RRULE:/i, "").split(";")) {
		const eq = pair.indexOf("=");
		if (eq > 0) parts[pair.slice(0, eq).trim().toUpperCase()] = pair.slice(eq + 1).trim().toUpperCase();
	}
	const freq = parts.FREQ;
	if (freq !== "DAILY" && freq !== "WEEKLY" && freq !== "MONTHLY" && freq !== "YEARLY") return null;
	const byDay: [number, number][] = [];
	for (const raw of (parts.BYDAY ?? "").split(",")) {
		const m = /^([+-]?\d{1,2})?(SU|MO|TU|WE|TH|FR|SA)$/.exec(raw.trim());
		if (m) byDay.push([m[1] ? Number(m[1]) : 0, DAYS.indexOf(m[2]!)]);
	}
	const count = parts.COUNT ? Number.parseInt(parts.COUNT, 10) : null;
	return {
		freq,
		interval: Math.max(1, Math.min(1000, Number.parseInt(parts.INTERVAL ?? "1", 10) || 1)),
		count: count && count > 0 ? count : null,
		until: parts.UNTIL ? parseWall(parts.UNTIL) : null,
		byDay,
		byMonthDay: ints(parts.BYMONTHDAY, -31, 31),
		byMonth: ints(parts.BYMONTH, 1, 12),
		bySetPos: ints(parts.BYSETPOS, -366, 366),
		wkst: parts.WKST && DAYS.includes(parts.WKST) ? DAYS.indexOf(parts.WKST) : 1,
	};
}

// Calendar arithmetic on a naive day number (days since 1970-01-01).
const dayNumber = (y: number, m: number, d: number) => Math.floor(Date.UTC(y, m - 1, d) / 86400000);
function fromDayNumber(n: number): { year: number; month: number; day: number; weekday: number } {
	const date = new Date(n * 86400000);
	return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate(), weekday: date.getUTCDay() };
}
const daysInMonth = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();

/** Day numbers in a month matching the BYDAY list, ordinals counted within the month. */
function monthByDay(y: number, m: number, byDay: [number, number][]): number[] {
	const first = dayNumber(y, m, 1);
	const len = daysInMonth(y, m);
	const out: number[] = [];
	for (const [ord, wd] of byDay) {
		const matches: number[] = [];
		for (let d = 0; d < len; d += 1) if (fromDayNumber(first + d).weekday === wd) matches.push(first + d);
		if (ord === 0) out.push(...matches);
		else {
			const pick = ord > 0 ? matches[ord - 1] : matches[matches.length + ord];
			if (pick !== undefined) out.push(pick);
		}
	}
	return out;
}

function yearByDay(y: number, byDay: [number, number][]): number[] {
	const first = dayNumber(y, 1, 1);
	const len = dayNumber(y + 1, 1, 1) - first;
	const out: number[] = [];
	for (const [ord, wd] of byDay) {
		const matches: number[] = [];
		for (let d = 0; d < len; d += 1) if (fromDayNumber(first + d).weekday === wd) matches.push(first + d);
		if (ord === 0) out.push(...matches);
		else {
			const pick = ord > 0 ? matches[ord - 1] : matches[matches.length + ord];
			if (pick !== undefined) out.push(pick);
		}
	}
	return out;
}

function monthDays(y: number, m: number, byMonthDay: number[]): number[] {
	const len = daysInMonth(y, m);
	const out: number[] = [];
	for (const md of byMonthDay) {
		const d = md > 0 ? md : len + md + 1;
		if (d >= 1 && d <= len) out.push(dayNumber(y, m, d));
	}
	return out;
}

function intersect(a: number[], b: number[]): number[] {
	const set = new Set(b);
	return a.filter((x) => set.has(x));
}

/** The candidate days of one period, before BYSETPOS. */
function monthCandidates(rule: RRule, y: number, m: number, startDay: number): number[] {
	if (rule.byMonthDay.length && rule.byDay.length) return intersect(monthDays(y, m, rule.byMonthDay), monthByDay(y, m, rule.byDay));
	if (rule.byMonthDay.length) return monthDays(y, m, rule.byMonthDay);
	if (rule.byDay.length) return monthByDay(y, m, rule.byDay);
	return startDay <= daysInMonth(y, m) ? [dayNumber(y, m, startDay)] : [];
}

function periodCandidates(rule: RRule, k: number, start: { year: number; month: number; day: number; n: number }): number[] {
	let days: number[];
	switch (rule.freq) {
		case "DAILY": {
			const n = start.n + k * rule.interval;
			const d = fromDayNumber(n);
			days = [n];
			if (rule.byMonth.length && !rule.byMonth.includes(d.month)) days = [];
			if (rule.byMonthDay.length && !monthDays(d.year, d.month, rule.byMonthDay).includes(n)) days = [];
			if (rule.byDay.length && !rule.byDay.some(([, wd]) => wd === d.weekday)) days = [];
			break;
		}
		case "WEEKLY": {
			const startWeekday = fromDayNumber(start.n).weekday;
			const weekStart = start.n - ((startWeekday - rule.wkst + 7) % 7) + k * rule.interval * 7;
			const wanted = rule.byDay.length ? rule.byDay.map(([, wd]) => wd) : [startWeekday];
			days = [];
			for (let i = 0; i < 7; i += 1) {
				const d = fromDayNumber(weekStart + i);
				if (wanted.includes(d.weekday) && (!rule.byMonth.length || rule.byMonth.includes(d.month))) days.push(weekStart + i);
			}
			break;
		}
		case "MONTHLY": {
			const total = start.year * 12 + (start.month - 1) + k * rule.interval;
			const y = Math.floor(total / 12);
			const m = (total % 12) + 1;
			days = rule.byMonth.length && !rule.byMonth.includes(m) ? [] : monthCandidates(rule, y, m, start.day);
			break;
		}
		case "YEARLY": {
			const y = start.year + k * rule.interval;
			if (rule.byMonth.length) {
				days = [];
				for (const m of rule.byMonth) {
					const hasSelectors = rule.byDay.length || rule.byMonthDay.length;
					days.push(...(hasSelectors ? monthCandidates(rule, y, m, start.day) : start.day <= daysInMonth(y, m) ? [dayNumber(y, m, start.day)] : []));
				}
			} else if (rule.byMonthDay.length) {
				days = monthDays(y, start.month, rule.byMonthDay);
			} else if (rule.byDay.length) {
				days = yearByDay(y, rule.byDay);
			} else {
				days = start.day <= daysInMonth(y, start.month) ? [dayNumber(y, start.month, start.day)] : [];
			}
			break;
		}
	}
	days = [...new Set(days)].sort((a, b) => a - b);
	if (rule.bySetPos.length && days.length) {
		const picked: number[] = [];
		for (const pos of rule.bySetPos) {
			const d = pos > 0 ? days[pos - 1] : days[days.length + pos];
			if (d !== undefined) picked.push(d);
		}
		days = [...new Set(picked)].sort((a, b) => a - b);
	}
	return days;
}

export interface ExpandOptions {
	/**
	 * Stop once an occurrence starts after this wall time (inclusive bound on
	 * the start). Without it, expansion runs to COUNT, UNTIL or the cap.
	 */
	before?: WallTime;
	/**
	 * Return only occurrences starting at or after this wall time. Earlier ones
	 * are still walked (COUNT counts them) but not kept, so the cap applies to
	 * what is returned and a series that began years ago still reaches today.
	 */
	after?: WallTime;
	/** UNTIL with a `Z` is compared as an instant; the caller converts a wall time to one. */
	toInstant: (w: WallTime) => number;
	max?: number;
}

const wallKey = (w: WallTime) =>
	((((w.year * 100 + w.month) * 100 + w.day) * 100 + w.hour) * 100 + w.minute) * 100 + w.second;

/**
 * Occurrence start times of `rule` from `start` (which always counts as the
 * first), in order. `truncated` is true when the cap stopped it before the
 * rule's own end.
 */
export function expandRRule(rule: RRule, start: WallTime, options: ExpandOptions): { starts: WallTime[]; truncated: boolean } {
	const max = Math.min(options.max ?? MAX_OCCURRENCES, MAX_OCCURRENCES);
	const startN = dayNumber(start.year, start.month, start.day);
	const s = { year: start.year, month: start.month, day: start.day, n: startN };
	const untilInstant = rule.until ? (rule.until.utc ? Date.UTC(rule.until.wall.year, rule.until.wall.month - 1, rule.until.wall.day, rule.until.wall.hour, rule.until.wall.minute, rule.until.wall.second) : options.toInstant(rule.until.wall)) : null;
	const beforeKey = options.before ? wallKey(options.before) : null;
	const afterKey = options.after ? wallKey(options.after) : null;
	const startKey = wallKey(start);
	const keep = (key: number) => afterKey === null || key >= afterKey;
	const out: WallTime[] = keep(startKey) ? [start] : [];
	let emitted = 1;
	if (rule.count === 1) return { starts: out, truncated: false };
	// Without COUNT, the periods before `after` can be skipped outright for the
	// simple frequencies, which keeps a series from 1990 cheap to show in 2026.
	let k0 = 0;
	if (afterKey !== null && rule.count === null && !rule.bySetPos.length) {
		const afterN = dayNumber(options.after!.year, options.after!.month, options.after!.day);
		const gap = afterN - startN;
		if (gap > 0) {
			if (rule.freq === "DAILY") k0 = Math.max(0, Math.floor(gap / rule.interval) - 1);
			else if (rule.freq === "WEEKLY") k0 = Math.max(0, Math.floor(gap / (7 * rule.interval)) - 1);
			else if (rule.freq === "MONTHLY") k0 = Math.max(0, Math.floor(((options.after!.year - start.year) * 12 + options.after!.month - start.month) / rule.interval) - 1);
			else k0 = Math.max(0, Math.floor((options.after!.year - start.year) / rule.interval) - 1);
		}
	}
	for (let k = k0; k < k0 + MAX_PERIODS; k += 1) {
		for (const n of periodCandidates(rule, k, s)) {
			const d = fromDayNumber(n);
			const wall: WallTime = { year: d.year, month: d.month, day: d.day, hour: start.hour, minute: start.minute, second: start.second };
			const key = wallKey(wall);
			if (key <= startKey) continue;
			if (untilInstant !== null && options.toInstant(wall) > untilInstant) return { starts: out, truncated: false };
			if (beforeKey !== null && key > beforeKey) return { starts: out, truncated: false };
			emitted += 1;
			if (keep(key)) out.push(wall);
			if (rule.count !== null && emitted >= rule.count) return { starts: out, truncated: false };
			if (out.length >= max) return { starts: out, truncated: true };
		}
	}
	return { starts: out, truncated: true };
}

/** Whether a rule ends on its own (COUNT or UNTIL). */
export function isBounded(rule: RRule): boolean {
	return rule.count !== null || rule.until !== null;
}

/** RRULE text for the event dialog's presets. */
export function presetRRule(preset: "none" | "daily" | "weekdays" | "weekly" | "monthly" | "yearly", weekday: number): string | null {
	switch (preset) {
		case "daily":
			return "FREQ=DAILY";
		case "weekdays":
			return "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR";
		case "weekly":
			return `FREQ=WEEKLY;BYDAY=${DAYS[weekday]}`;
		case "monthly":
			return "FREQ=MONTHLY";
		case "yearly":
			return "FREQ=YEARLY";
		default:
			return null;
	}
}

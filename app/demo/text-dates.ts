/**
 * Keeps the dates people write in the demo's mail current.
 *
 * Message times are stored as offsets (time.ts), but the text of the mail also
 * names dates: "before December 12", "the October invoice". The text was
 * written as if today were {@link TEXT_WRITTEN_AT}. This moves every such date
 * by the same whole number of weeks, so weekdays named beside a date stay
 * right and mail that arrived an hour ago never asks for something last month.
 *
 * Only written dates change: a month with a day ("Dec 9–11", "January 6") or a
 * month on its own ("October"). "May" counts only with a day.
 */

/** The day the seeded mail was written for (scripts/demo/demo-data.mjs). */
export const TEXT_WRITTEN_AT = Date.UTC(2026, 10, 26);

const DAY = 86_400_000;
const LONG = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const SHORT = LONG.map((m) => m.slice(0, 3));
const DATE = new RegExp(`\\b(${LONG.join("|")}|${SHORT.join("|")})\\b(?: (\\d{1,2})(?:(–|-)(\\d{1,2}))?\\b(?!:))?`, "g");

/** How many days to move the text's dates when the page is opened at `now`: whole weeks. */
export function textShiftDays(now: number): number {
	return Math.round((now - TEXT_WRITTEN_AT) / DAY / 7) * 7;
}

/** The seed's year for a month: the text spans the months around its own November. */
function yearOf(month: number): number {
	return month >= 4 ? 2026 : 2027;
}

export function shiftDates(text: string, days: number): string {
	if (days === 0) return text;
	return text.replace(DATE, (match, name: string, first: string | undefined, dash: string | undefined, last: string | undefined) => {
		const long = LONG.includes(name) && name !== "May";
		const month = SHORT.indexOf(name.slice(0, 3));
		const names = long || name === "May" ? LONG : SHORT;
		const moved = (day: number) => new Date(Date.UTC(yearOf(month), month, day) + days * DAY);
		if (!first) return name === "May" ? match : names[moved(15).getUTCMonth()];
		const a = moved(Number(first));
		const from = `${names[a.getUTCMonth()]} ${a.getUTCDate()}`;
		if (!dash || !last) return from;
		const b = moved(Number(last));
		return a.getUTCMonth() === b.getUTCMonth() ? `${from}${dash}${b.getUTCDate()}` : `${from} – ${names[b.getUTCMonth()]} ${b.getUTCDate()}`;
	});
}

/** The same, for every string in a value made of plain objects and arrays. Keys are left alone. */
export function shiftDatesIn<T>(value: T, days: number): T {
	if (days === 0) return value;
	if (typeof value === "string") return shiftDates(value, days) as T;
	if (Array.isArray(value)) return value.map((v) => shiftDatesIn(v, days)) as T;
	if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
		return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shiftDatesIn(v, days)])) as T;
	}
	return value;
}

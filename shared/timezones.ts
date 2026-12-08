/**
 * Wall-clock time in a named zone, and back, using the runtime's own zone data
 * (`Intl`), which Workers, browsers and Node all carry in full.
 *
 * Calendar data names zones in two ways: IANA ids (`Europe/London`), which
 * Apple, Google and Thunderbird send, and Windows names (`GMT Standard Time`),
 * which Outlook and Exchange send. Both are resolved here; anything else is
 * reported as unknown so the caller can fall back to the VTIMEZONE the object
 * carries, or to UTC.
 *
 * Pure module, no Worker imports: the browser calendar uses it too.
 */

export interface WallTime {
	year: number;
	/** 1–12. */
	month: number;
	day: number;
	hour: number;
	minute: number;
	second: number;
}

/** Common Windows zone names, as Outlook writes them in TZID, to IANA ids. */
const WINDOWS_ZONES: Record<string, string> = {
	"UTC": "UTC",
	"Coordinated Universal Time": "UTC",
	"GMT Standard Time": "Europe/London",
	"Greenwich Standard Time": "Atlantic/Reykjavik",
	"W. Europe Standard Time": "Europe/Berlin",
	"Central Europe Standard Time": "Europe/Budapest",
	"Romance Standard Time": "Europe/Paris",
	"Central European Standard Time": "Europe/Warsaw",
	"E. Europe Standard Time": "Europe/Chisinau",
	"FLE Standard Time": "Europe/Kiev",
	"GTB Standard Time": "Europe/Bucharest",
	"Russian Standard Time": "Europe/Moscow",
	"Turkey Standard Time": "Europe/Istanbul",
	"Israel Standard Time": "Asia/Jerusalem",
	"South Africa Standard Time": "Africa/Johannesburg",
	"Arabian Standard Time": "Asia/Dubai",
	"Arab Standard Time": "Asia/Riyadh",
	"Iran Standard Time": "Asia/Tehran",
	"Pakistan Standard Time": "Asia/Karachi",
	"India Standard Time": "Asia/Kolkata",
	"Nepal Standard Time": "Asia/Kathmandu",
	"Bangladesh Standard Time": "Asia/Dhaka",
	"SE Asia Standard Time": "Asia/Bangkok",
	"China Standard Time": "Asia/Shanghai",
	"Singapore Standard Time": "Asia/Singapore",
	"Taipei Standard Time": "Asia/Taipei",
	"Tokyo Standard Time": "Asia/Tokyo",
	"Korea Standard Time": "Asia/Seoul",
	"AUS Eastern Standard Time": "Australia/Sydney",
	"E. Australia Standard Time": "Australia/Brisbane",
	"Cen. Australia Standard Time": "Australia/Adelaide",
	"W. Australia Standard Time": "Australia/Perth",
	"New Zealand Standard Time": "Pacific/Auckland",
	"Hawaiian Standard Time": "Pacific/Honolulu",
	"Alaskan Standard Time": "America/Anchorage",
	"Pacific Standard Time": "America/Los_Angeles",
	"US Mountain Standard Time": "America/Phoenix",
	"Mountain Standard Time": "America/Denver",
	"Central Standard Time": "America/Chicago",
	"Eastern Standard Time": "America/New_York",
	"Atlantic Standard Time": "America/Halifax",
	"Newfoundland Standard Time": "America/St_Johns",
	"SA Pacific Standard Time": "America/Bogota",
	"E. South America Standard Time": "America/Sao_Paulo",
	"Argentina Standard Time": "America/Argentina/Buenos_Aires",
	"Central Standard Time (Mexico)": "America/Mexico_City",
	"Canada Central Standard Time": "America/Regina",
};

/** The Windows name Outlook and Exchange use for an IANA zone, when there is a common one. */
export function windowsNameOf(zone: string): string | null {
	for (const [name, iana] of Object.entries(WINDOWS_ZONES)) if (iana === zone && name !== "Coordinated Universal Time") return name;
	return null;
}

/** The IANA zones the Windows names stand for, for matching a zone described only by its rules. */
export function commonZones(): string[] {
	return [...new Set(Object.values(WINDOWS_ZONES))];
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(zone: string): Intl.DateTimeFormat | null {
	const cached = formatters.get(zone);
	if (cached) return cached;
	try {
		const f = new Intl.DateTimeFormat("en-US", {
			timeZone: zone,
			hourCycle: "h23",
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
			second: "2-digit",
		});
		if (formatters.size > 200) formatters.clear();
		formatters.set(zone, f);
		return f;
	} catch {
		return null;
	}
}

/**
 * The IANA zone a TZID means, or null when it names nothing the runtime knows.
 *
 * Some writers prefix the id with a path (`/mozilla.org/20050126_1/Europe/London`)
 * or wrap it in quotes; both are stripped before looking it up.
 */
export function resolveZone(tzid: string | null | undefined): string | null {
	if (!tzid) return null;
	let id = tzid.trim().replace(/^"|"$/g, "");
	if (!id) return null;
	const windows = WINDOWS_ZONES[id];
	if (windows) return windows;
	if (formatterFor(id)) return id;
	// `/vendor/version/Area/City`: keep the last two or three segments.
	const parts = id.split("/").filter(Boolean);
	for (let take = Math.min(3, parts.length); take >= 2; take -= 1) {
		id = parts.slice(-take).join("/");
		if (formatterFor(id)) return id;
	}
	return null;
}

/** The wall-clock time `instant` shows in `zone`. */
export function wallTimeIn(instant: Date, zone: string): WallTime {
	const f = formatterFor(zone) ?? formatterFor("UTC")!;
	const parts: Record<string, number> = {};
	for (const p of f.formatToParts(instant)) {
		if (p.type !== "literal") parts[p.type] = Number(p.value);
	}
	return {
		year: parts.year!,
		month: parts.month!,
		day: parts.day!,
		hour: parts.hour === 24 ? 0 : parts.hour!,
		minute: parts.minute!,
		second: parts.second!,
	};
}

/** Minutes `zone` is ahead of UTC at `instant`. */
export function zoneOffsetMinutes(instant: Date, zone: string): number {
	const w = wallTimeIn(instant, zone);
	const asUtc = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
	return Math.round((asUtc - Math.floor(instant.getTime() / 1000) * 1000) / 60000);
}

/**
 * The instant a wall-clock time in `zone` names.
 *
 * The offsets a day before and a day after are the only two the time can
 * have. Each gives a candidate, kept if it reads back as the asked-for wall
 * time. A time repeated by a fall-back takes the first (earlier) reading, as
 * RFC 5545 §3.3.5 says; a time skipped by a spring-forward gap comes out an
 * hour later, read with the offset from before the gap, which is what Apple
 * and Google do with it.
 */
export function wallTimeToInstant(w: WallTime, zone: string): Date {
	const naive = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second);
	const DAY = 24 * 60 * 60 * 1000;
	const before = naive - zoneOffsetMinutes(new Date(naive - DAY), zone) * 60000;
	const after = naive - zoneOffsetMinutes(new Date(naive + DAY), zone) * 60000;
	const reads = (t: number) => {
		const b = wallTimeIn(new Date(t), zone);
		return b.year === w.year && b.month === w.month && b.day === w.day && b.hour === w.hour && b.minute === w.minute;
	};
	const valid = [before, after].filter(reads);
	return new Date(valid.length ? Math.min(...valid) : before);
}

/** An offset in minutes as iCalendar writes it: `+0100`, `-0530`. */
export function formatUtcOffset(minutes: number): string {
	const sign = minutes < 0 ? "-" : "+";
	const abs = Math.abs(minutes);
	return `${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}${String(abs % 60).padStart(2, "0")}`;
}

/** `+0100` / `-0530` / `+013000` as minutes, or null. */
export function parseUtcOffset(value: string): number | null {
	const m = /^([+-])(\d{2})(\d{2})(\d{2})?$/.exec(value.trim());
	if (!m) return null;
	const minutes = Number(m[2]) * 60 + Number(m[3]);
	return m[1] === "-" ? -minutes : minutes;
}

export interface ZoneTransition {
	/** The instant the offset changes. */
	at: number;
	from: number;
	to: number;
}

/**
 * Offset changes in `zone` between two instants, found by sampling every
 * twelve hours and bisecting each change to the minute. Real zones change at
 * most a few times a year, so a ten-year span is about 7,300 samples.
 */
export function zoneTransitions(zone: string, startMs: number, endMs: number): ZoneTransition[] {
	const out: ZoneTransition[] = [];
	const STEP = 12 * 60 * 60 * 1000;
	let prevAt = startMs;
	let prev = zoneOffsetMinutes(new Date(prevAt), zone);
	for (let t = startMs + STEP; t <= endMs + STEP; t += STEP) {
		const at = Math.min(t, endMs);
		const off = zoneOffsetMinutes(new Date(at), zone);
		if (off !== prev) {
			let lo = prevAt;
			let hi = at;
			while (hi - lo > 60000) {
				const mid = Math.floor((lo + hi) / 2 / 60000) * 60000;
				if (zoneOffsetMinutes(new Date(mid), zone) === prev) lo = mid;
				else hi = mid;
			}
			out.push({ at: hi, from: prev, to: off });
			prev = off;
		}
		prevAt = at;
		if (at >= endMs) break;
	}
	return out;
}

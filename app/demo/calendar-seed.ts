/**
 * What the demo's calendars and address books hold when the page opens.
 *
 * Every event is placed by weekday and local time in weeks around the visit,
 * so the week on screen is a working week whenever the demo is opened, in the
 * visitor's own time zone. The people and meetings are those of the seeded
 * mail (scripts/demo/demo-data.mjs), all fictional.
 */

import type { ContactInputBody, EventInputBody } from "../../shared/calendar-api";
import { buildCalendarObject } from "../../shared/calendar-events";
import { type ReplyStatus, withMethod } from "../../shared/itip";
import { wallTimeIn, wallTimeToInstant } from "../../shared/timezones";

export const INVITATION_FILE = "meridian-intro-call.ics";

type Person = { email: string; name: string };

export interface SeedEvent extends EventInputBody {
	calendar_id: string;
	organizer?: Person;
	/** Who has already answered, by address. */
	partstat?: Record<string, ReplyStatus>;
}

export interface CalendarSeed {
	boxes: Record<string, { calendars: { id: string; name: string; color: string }[]; events: SeedEvent[]; contacts: ContactInputBody[] }>;
	invitations: Map<string, string>;
}

const MAYA = { email: "maya@northwind.example", name: "Maya Okafor" };
const DANIEL = { email: "daniel@northwind.example", name: "Daniel Reyes" };
const LENA = { email: "lena@northwind.example", name: "Lena Fischer" };
const AIKO = { email: "aiko@northwind.example", name: "Aiko Tanaka" };
const NIA = { email: "nia@northwind.example", name: "Nia Brooks" };
const ELIF = { email: "elif@northwind.example", name: "Elif Demir" };
const TOMAS = { email: "tomas@northwindlabs.example", name: "Tomás Varga" };
const NADIA = { email: "nadia@northwindlabs.example", name: "Nadia Rahman" };
const SAM = { email: "sam@harborline.example", name: "Sam Whitfield" };
const PRIYA = { email: "priya@brightcup.example", name: "Priya Raman" };
const OSKAR = { email: "oskar@lumenhealth.example", name: "Oskar Lind" };
const RUTH = { email: "ruth.abara@meridianhotels.example", name: "Ruth Abara" };
const VICTOR = { email: "victor@langventures.example", name: "Victor Lang" };
const TESS = { email: "tess@fernhillcloud.example", name: "Tess Albright" };
const FINN = { email: "finn@copperleaf.example", name: "Finn O'Brien" };

const MON = 0, TUE = 1, WED = 2, THU = 3, FRI = 4, SAT = 5, SUN = 6;
const accepted = (...people: Person[]): Record<string, ReplyStatus> => Object.fromEntries(people.map((p) => [p.email, "ACCEPTED" as const]));

/** Builds dates in the visitor's zone: `at(week, weekday, "14:00")`, week 0 being this one. */
function clockIn(now: number, zone: string) {
	const today = wallTimeIn(new Date(now), zone);
	const noon = Date.UTC(today.year, today.month - 1, today.day, 12);
	const monday = noon - ((new Date(noon).getUTCDay() + 6) % 7) * 86_400_000;
	const day = (week: number, weekday: number) => new Date(monday + (week * 7 + weekday) * 86_400_000).toISOString().slice(0, 10);
	const at = (week: number, weekday: number, time: string) => {
		const [year, month, d] = day(week, weekday).split("-").map(Number);
		const [hour, minute] = time.split(":").map(Number);
		return wallTimeToInstant({ year, month, day: d, hour, minute, second: 0 }, zone).toISOString();
	};
	return { day, at };
}

export function seedCalendars(now: number, zone: string): CalendarSeed {
	const { day, at } = clockIn(now, zone);
	/** One meeting: week, weekday, start and end times, then the details. */
	const event = (calendar_id: string, week: number, weekday: number, from: string, to: string, summary: string, rest: Partial<SeedEvent> = {}): SeedEvent => ({
		calendar_id,
		summary,
		start: at(week, weekday, from),
		end: at(week, weekday, to),
		...rest,
	});
	const allDay = (calendar_id: string, week: number, weekday: number, days: number, summary: string, rest: Partial<SeedEvent> = {}): SeedEvent => ({
		calendar_id,
		summary,
		all_day: true,
		start: day(week, weekday),
		end: day(week, weekday + days),
		...rest,
	});
	const weekly = (interval = 1) => (interval === 1 ? "FREQ=WEEKLY" : `FREQ=WEEKLY;INTERVAL=${interval}`);

	const maya: SeedEvent[] = [
		// Every week
		event("work", -4, MON, "09:30", "09:45", "Leadership stand-up", { rrule: "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH", attendees: [MAYA, DANIEL, LENA, NIA], partstat: accepted(MAYA, DANIEL, LENA, NIA), location: "Video call" }),
		event("work", -4, MON, "10:30", "11:15", "Leadership sync", { rrule: weekly(), attendees: [MAYA, DANIEL, LENA, NIA], partstat: accepted(MAYA, LENA, NIA), location: "Harbour room", description: "Numbers, launches, hiring. Add topics to the shared notes by Sunday night." }),
		event("work", -4, WED, "14:00", "14:30", "1:1 Maya / Daniel", { rrule: weekly(), attendees: [MAYA, DANIEL], partstat: accepted(MAYA, DANIEL) }),
		event("work", -4, THU, "11:00", "11:30", "1:1 Maya / Lena", { rrule: weekly(), attendees: [MAYA, LENA], partstat: accepted(MAYA, LENA) }),
		event("work", -4, TUE, "11:00", "12:00", "Product review", { rrule: weekly(), attendees: [MAYA, TOMAS, NADIA, DANIEL], partstat: accepted(MAYA, TOMAS, NADIA), location: "Lighthouse room" }),
		event("team", -4, FRI, "16:00", "16:30", "Friday demos", { rrule: weekly(), location: "Video call", description: "Anyone can show anything. Five minutes each." }),
		event("team", -4, WED, "10:00", "10:30", "Incident review", { rrule: weekly(), location: "Video call" }),
		allDay("team", -4, MON, 7, "On-call: Tomás", { rrule: weekly(2) }),
		allDay("team", -3, MON, 7, "On-call: Nadia", { rrule: weekly(2) }),
		event("personal", -4, TUE, "07:00", "08:00", "Run club", { rrule: weekly(), location: "Canal path" }),
		event("personal", -4, SAT, "09:30", "11:00", "Farmers' market", { rrule: weekly() }),
		event("personal", -4, SUN, "18:00", "18:45", "Call Mum", { rrule: weekly() }),
		// Last week
		event("work", -1, MON, "14:00", "15:00", "Pricing review", { attendees: [MAYA, DANIEL, SAM], partstat: accepted(MAYA, DANIEL, SAM) }),
		event("work", -1, WED, "16:00", "17:00", "Board prep", { attendees: [MAYA, LENA], partstat: accepted(MAYA, LENA) }),
		event("work", -1, FRI, "10:00", "10:45", "Panel debrief: senior backend", { attendees: [MAYA, NIA, TOMAS], partstat: accepted(MAYA, NIA, TOMAS) }),
		// This week
		event("work", 0, MON, "13:00", "14:00", "Lunch with Victor", { attendees: [MAYA, VICTOR], partstat: accepted(MAYA, VICTOR), location: "Fig & Rye" }),
		event("work", 0, MON, "15:30", "16:15", "Incident Timeline: launch page", { attendees: [MAYA, DANIEL], partstat: accepted(DANIEL) }),
		event("work", 0, TUE, "15:30", "16:00", "Lumen Health: what we changed", { attendees: [MAYA, OSKAR, AIKO], partstat: accepted(MAYA, OSKAR, AIKO), location: "Video call", description: "Walk Oskar's team through the per-workspace webhook queues." }),
		event("work", 0, WED, "11:30", "12:15", "Board deck: product section", { description: "Uptime, the Incident Timeline launch, the roadmap. Two slides." }),
		event("work", 0, WED, "15:30", "16:30", "Brightcup: rollout plan", { attendees: [MAYA, PRIYA, DANIEL], partstat: accepted(MAYA, PRIYA), location: "Video call", description: "SSO first, then the six teams over three days." }),
		event("work", 0, THU, "13:30", "14:00", "Offer call: Jonas Weber", { attendees: [MAYA, NIA], partstat: accepted(MAYA, NIA) }),
		event("work", 0, THU, "15:00", "16:00", "Pricing page sign-off", { attendees: [MAYA, SAM, DANIEL], partstat: accepted(SAM) }),
		event("work", 0, FRI, "09:30", "11:30", "Focus: board deck"),
		event("work", 0, FRI, "13:00", "13:45", "Support weekly", { attendees: [MAYA, AIKO, ELIF], partstat: accepted(AIKO, ELIF) }),
		event("personal", 0, THU, "18:30", "20:30", "Dinner with Nia", { location: "Olive Yard" }),
		event("personal", 0, SAT, "14:00", "15:30", "Climbing"),
		event("personal", 0, SUN, "11:00", "12:30", "Brunch, Grace visiting", { location: "Home" }),
		// Next week
		allDay("work", 1, TUE, 1, "Incident Timeline goes live"),
		event("work", 1, MON, "14:00", "15:30", "Board meeting", { attendees: [MAYA, LENA, VICTOR], partstat: accepted(MAYA, LENA, VICTOR), location: "Harbour room" }),
		event("work", 1, WED, "13:00", "13:45", "Launch retro", { attendees: [MAYA, DANIEL, TOMAS], partstat: accepted(DANIEL) }),
		event("work", 1, THU, "10:00", "10:30", "Stratus Cloud: renewal terms", { attendees: [MAYA, LENA], partstat: accepted(LENA) }),
		// Later
		allDay("team", 2, TUE, 3, "Brightcup onboarding", { description: "All six teams. Elif and Aiko on site." }),
		event("work", 2, MON, "14:00", "15:00", "Roadmap workshop", { attendees: [MAYA, TOMAS, NADIA, DANIEL], partstat: {} }),
		allDay("team", 3, THU, 2, "Team offsite planning"),
	];

	const support: SeedEvent[] = [
		event("default", -4, MON, "09:00", "09:20", "Queue hand-over", { rrule: "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR" }),
		event("default", -4, FRI, "13:00", "13:45", "Support weekly", { rrule: weekly(), attendees: [AIKO, ELIF, MAYA], partstat: accepted(AIKO, ELIF) }),
		event("default", -4, TUE, "14:00", "15:00", "Help centre review", { rrule: weekly(2) }),
		event("default", 0, TUE, "15:30", "16:00", "Lumen Health: what we changed", { attendees: [OSKAR, AIKO], partstat: accepted(OSKAR, AIKO) }),
		event("default", 0, WED, "10:00", "11:00", "Elif: shadowing"),
		event("default", 0, THU, "16:00", "16:30", "Moretti Pay: webhook signatures"),
		allDay("default", 0, SAT, 2, "Weekend cover: Aiko"),
		allDay("default", 1, SAT, 2, "Weekend cover: Elif"),
	];
	const sales: SeedEvent[] = [
		event("default", -4, MON, "09:00", "09:30", "Pipeline review", { rrule: weekly() }),
		event("default", 0, TUE, "10:00", "10:45", "Copperleaf: product demo", { attendees: [DANIEL, FINN], partstat: accepted(DANIEL, FINN), location: "Video call" }),
		event("default", 0, WED, "15:30", "16:30", "Brightcup: rollout plan", { attendees: [PRIYA, DANIEL, MAYA], partstat: accepted(PRIYA) }),
		event("default", 0, THU, "11:00", "11:45", "Fernhill Cloud: product demo", { attendees: [DANIEL, TESS], partstat: accepted(TESS), location: "Video call" }),
		event("default", 0, FRI, "10:00", "10:30", "Quote review with Lena"),
		event("default", 1, TUE, "10:00", "10:30", "Copperleaf: follow-up", { attendees: [DANIEL, FINN] }),
	];
	const labs: SeedEvent[] = [
		event("default", -4, MON, "10:00", "10:15", "Labs stand-up", { rrule: "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR" }),
		event("default", 0, TUE, "13:00", "14:00", "API 4.12: release review", { attendees: [TOMAS, NADIA], partstat: accepted(TOMAS, NADIA) }),
		event("default", 0, THU, "10:30", "12:00", "Load test: run 12"),
		allDay("default", 0, FRI, 1, "Release window: API 4.12"),
	];
	const harbor: SeedEvent[] = [
		event("default", -4, TUE, "10:00", "10:30", "Harborline weekly", { rrule: weekly() }),
		event("default", 0, WED, "12:00", "12:30", "Ship: new pricing page"),
		event("default", 0, FRI, "15:00", "15:45", "Oak & Olive: Agency plan call", { location: "Video call" }),
	];

	const c = (fn: string, email: string, org: string, title: string, phone?: string, note?: string): ContactInputBody => {
		const [given_name, ...rest] = fn.split(" ");
		return {
			fn,
			given_name,
			family_name: rest.join(" "),
			org,
			title,
			emails: [{ value: email, types: ["work"] }],
			...(phone ? { phones: [{ value: phone, types: ["cell"] }] } : {}),
			...(note ? { note } : {}),
		};
	};
	const TEAM = [
		c("Daniel Reyes", DANIEL.email, "Northwind", "Head of Growth", "+1 (555) 014-2214"),
		c("Lena Fischer", LENA.email, "Northwind", "Head of Finance", "+1 (555) 014-2231"),
		c("Aiko Tanaka", AIKO.email, "Northwind", "Support Lead", "+1 (555) 014-2276"),
		c("Elif Demir", ELIF.email, "Northwind", "Support Engineer"),
		c("Nia Brooks", NIA.email, "Northwind", "People and Operations", "+1 (555) 014-2245"),
		c("Tomás Varga", TOMAS.email, "Northwind Labs", "Head of Engineering", "+1 (555) 014-2302"),
		c("Nadia Rahman", NADIA.email, "Northwind Labs", "Staff Engineer"),
		c("Sam Whitfield", SAM.email, "Harborline", "Product Lead", "+1 (555) 014-2410"),
	];
	const CUSTOMERS = [
		c("Priya Raman", PRIYA.email, "Brightcup", "Head of Platform", "+1 (555) 017-3380", "120 seats, Enterprise, annual. Rolling out to six teams."),
		c("Oskar Lind", OSKAR.email, "Lumen Health", "Engineering Manager", "+46 8 555 0142", "Patient-facing systems. Wants postmortems in writing."),
		c("Ruth Abara", RUTH.email, "Meridian Hotels", "Director of Platform Engineering", "+44 20 7946 0317", "Introduced by Grace Holt. Reviewing incident tooling for 22 teams."),
		c("Tess Albright", TESS.email, "Fernhill Cloud", "VP Engineering"),
		c("Finn O'Brien", FINN.email, "Copperleaf", "Head of Infrastructure", "+353 1 555 0188"),
		c("Bea Santos", "bea@morningowl.example", "Morning Owl Games", "Live Operations Lead"),
		c("Kwame Mensah", "kwame@tidewaterlogistics.example", "Tidewater Logistics", "IT Manager"),
		c("Elena Petrova", "elena@petrovalabs.example", "Petrova Labs", "CTO"),
		c("Luca Moretti", "luca@morettipay.example", "Moretti Pay", "Backend Lead", "+39 02 555 0163"),
		c("Noor Haddad", "noor@saltandcrumb.example", "Salt & Crumb", "Operations"),
		c("Isla Grant", "isla@grantandco.example", "Grant & Co", "Managing Director"),
		c("Arjun Mehta", "arjun@lanternstays.example", "Lantern Stays", "Site Reliability Engineer"),
	];
	const PARTNERS = [
		c("Grace Holt", "grace@holtadvisory.example", "Holt Advisory", "Advisor", "+1 (555) 018-9921"),
		c("Victor Lang", VICTOR.email, "Lang Ventures", "Partner", "+1 (555) 018-4410", "Board. Prefers a call to a long email."),
		c("Hana Kobayashi", "hana@kobayashi-telecom.example", "Kobayashi Telecom", "Account Director", "+81 3 5550 0121"),
		c("Marcus Bell", "marcus@stratuscloud.example", "Stratus Cloud", "Account Executive"),
		c("Zoe Chambers", "zoe@oakandolive.example", "Oak & Olive", "Founder"),
		c("Mei Lin", "mei@devjournal.example", "Dev Journal", "Editor"),
	];

	// Ruth's invitation, which her mail in the seed promises: next Tuesday at 2pm.
	const request = withMethod(
		buildCalendarObject(
			null,
			{
				summary: "Intro call: Northwind and Meridian Hotels",
				location: "Video call",
				description: "30 minutes. How incidents run across our 22 teams today, and where on-call hurts.",
				start: at(1, TUE, "14:00"),
				end: at(1, TUE, "14:30"),
				timezone: zone,
				organizer: RUTH,
				attendees: [{ ...RUTH, partstat: "ACCEPTED", rsvp: false }, MAYA, { email: "grace@holtadvisory.example", name: "Grace Holt", partstat: "ACCEPTED", rsvp: false }],
			},
			"meridian-intro-call@meridianhotels.example",
			new Date(now - 2 * 86_400_000),
		),
		"REQUEST",
		new Date(now - 2 * 86_400_000),
	);

	const one = (name: string, color: string) => [{ id: "default", name, color }];
	return {
		boxes: {
			[MAYA.email]: {
				calendars: [
					{ id: "work", name: "Work", color: "#0066FF" },
					{ id: "team", name: "Team", color: "#0E9F6E" },
					{ id: "personal", name: "Personal", color: "#D9468F" },
				],
				events: maya,
				contacts: [...TEAM, ...CUSTOMERS, ...PARTNERS],
			},
			"support@northwind.example": { calendars: one("Support", "#0E9F6E"), events: support, contacts: [...TEAM.slice(2, 4), ...CUSTOMERS] },
			"sales@northwind.example": { calendars: one("Sales", "#C2570C"), events: sales, contacts: [TEAM[0], ...CUSTOMERS.slice(0, 5)] },
			"team@northwindlabs.example": { calendars: one("Labs", "#7C3AED"), events: labs, contacts: TEAM.slice(5, 7) },
			"hello@harborline.example": { calendars: one("Harborline", "#0891B2"), events: harbor, contacts: [TEAM[7], PARTNERS[4], PARTNERS[5]] },
		},
		invitations: new Map(request ? [[INVITATION_FILE, request]] : []),
	};
}

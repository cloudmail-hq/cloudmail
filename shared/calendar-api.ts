/**
 * Shapes the calendar and contacts API returns, for the browser.
 * The server builds them in `workers/routes/calendar.ts`.
 */

import type { ParticipationStatus } from "./icalendar";

export interface CalendarInfo {
	id: string;
	name: string;
	description: string;
	color: string | null;
	timezone: string;
	isDefault: boolean;
	syncToken: number;
	count: number;
}

export interface OccurrenceView {
	event_id: string;
	calendar_id: string;
	start: string;
	end: string;
	all_day: boolean;
	summary: string;
	location: string;
	status: string | null;
	recurring: boolean;
	recurrence_id: string;
	modified: boolean;
}

export interface AttendeeView {
	email: string;
	name?: string;
	partstat: ParticipationStatus;
	role?: string;
	rsvp: boolean;
}

export interface EventView {
	id: string;
	calendar_id: string;
	uid: string;
	etag: string;
	summary: string;
	location: string;
	description: string;
	start: string | null;
	end: string | null;
	all_day: boolean;
	timezone: string | null;
	rrule: string | null;
	status: string | null;
	organizer: { email: string; name?: string } | null;
	attendees: AttendeeView[];
	sequence: number;
	updated_at: string | null;
	ics?: string;
}

export interface EventInputBody {
	calendar_id?: string;
	summary?: string;
	description?: string;
	location?: string;
	start?: string;
	end?: string;
	all_day?: boolean;
	timezone?: string | null;
	rrule?: string | null;
	attendees?: { email: string; name?: string }[];
}

export interface ContactField {
	value: string;
	types: string[];
	pref?: boolean;
}

export interface ContactView {
	id: string;
	book_id: string;
	uid: string;
	etag: string;
	fn: string;
	given_name: string;
	family_name: string;
	org: string;
	title: string;
	emails: ContactField[];
	phones: ContactField[];
	note: string;
	updated_at: string | null;
	vcard?: string;
}

export interface ContactInputBody {
	book_id?: string;
	fn?: string;
	given_name?: string;
	family_name?: string;
	org?: string;
	title?: string;
	emails?: { value: string; types?: string[] }[];
	phones?: { value: string; types?: string[] }[];
	note?: string;
}

export interface RecipientSuggestion {
	address: string;
	name: string;
	source: "contact" | "directory";
}

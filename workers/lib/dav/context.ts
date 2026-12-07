/**
 * What every DAV handler is given, and the small response helpers they share.
 */

import type {
	AddressBookView,
	CalendarInput,
	CalendarView,
	ChangesResult,
	CreateResult,
	DeleteResult,
	ItemMeta,
	Preconditions,
	PutResult,
	StoredItem,
} from "../../durableObject/calendar";
import type { EasIdentity } from "../eas/auth";
import type { Env } from "../../types";
import type { DirectoryEntry } from "../directory";
import { writeXml, type XmlOut } from "./xml";

export type ItemKind = "event" | "contact";

/** The MailboxDO methods DAV calls. The real stub and the test double both fit. */
export interface DavStub {
	calListCalendars(): Promise<CalendarView[]>;
	calGetCalendar(id: string): Promise<CalendarView | null>;
	calCreateCalendar(id: string, input: CalendarInput): Promise<CreateResult<CalendarView>>;
	calUpdateCalendar(id: string, input: CalendarInput): Promise<CalendarView | null>;
	calDeleteCalendar(id: string): Promise<"deleted" | "not_found" | "last">;
	calListBooks(): Promise<AddressBookView[]>;
	calGetBook(id: string): Promise<AddressBookView | null>;
	calCreateBook(id: string, input: { name?: string; description?: string }): Promise<CreateResult<AddressBookView>>;
	calUpdateBook(id: string, input: { name?: string; description?: string }): Promise<AddressBookView | null>;
	calDeleteBook(id: string): Promise<"deleted" | "not_found" | "last">;
	calListItems(kind: ItemKind, collectionId: string): Promise<ItemMeta[]>;
	calGetItems(kind: ItemKind, collectionId: string, names: string[]): Promise<StoredItem[]>;
	calPutEvent(calendarId: string, name: string, ics: string, pre: Preconditions): Promise<PutResult>;
	calPutContact(bookId: string, name: string, vcard: string, pre: Preconditions): Promise<PutResult>;
	calDeleteItem(kind: ItemKind, collectionId: string, name: string, pre: Preconditions): Promise<DeleteResult>;
	calMoveItem(
		kind: ItemKind,
		fromId: string,
		name: string,
		toId: string,
		toName: string,
		overwrite: boolean,
	): Promise<PutResult | { status: "exists" }>;
	calChanges(kind: ItemKind, collectionId: string, since: number, limit: number, initial?: boolean | number): Promise<ChangesResult>;
	calQueryEvents(calendarId: string, from: number | null, to: number | null, uid: string | null): Promise<ItemMeta[]>;
	calPatchDeadProps(kind: "calendar" | "book", id: string, changes: { name: string; value: unknown }[]): Promise<boolean>;
}

export interface DavContext {
	env: Env;
	request: Request;
	url: URL;
	identity: EasIdentity;
	mailboxId: string;
	stub: DavStub;
	/** May the credential change things (organise), or only read. */
	canWrite: boolean;
	directory: () => Promise<DirectoryEntry[]>;
	displayName: string;
}

const BASE_HEADERS: Record<string, string> = {
	"Cache-Control": "private, no-store",
	"X-Content-Type-Options": "nosniff",
};

export const DAV_HEADER = "1, 3, access-control, calendar-access, addressbook, extended-mkcol";
export const ALLOW = "OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, PROPPATCH, REPORT, MKCALENDAR, MKCOL, MOVE";

export function text(status: number, body = "", extra: Record<string, string> = {}): Response {
	return new Response(body || null, {
		status,
		headers: { ...BASE_HEADERS, ...(body ? { "Content-Type": "text/plain; charset=utf-8" } : {}), ...extra },
	});
}

export function xmlResponse(status: number, root: XmlOut, extra: Record<string, string> = {}): Response {
	return new Response(writeXml(root), {
		status,
		headers: { ...BASE_HEADERS, "Content-Type": 'application/xml; charset="utf-8"', ...extra },
	});
}

/** A DAV error body naming the precondition that failed (RFC 4918 §16). */
export function davError(status: number, condition: string, message?: string): Response {
	const children: XmlOut[] = [{ name: condition }];
	if (message) children.push({ name: "{http://sabre.io/ns}message", text: message });
	return xmlResponse(status, { name: "{DAV:}error", children });
}

/** Parse `If-Match` into etags, or null when absent. */
export function ifMatchOf(request: Request): string[] | null {
	const raw = request.headers.get("if-match");
	if (!raw) return null;
	return raw
		.split(",")
		.map((t) => t.trim().replace(/^W\//, ""))
		.filter(Boolean);
}

export function preconditionsOf(request: Request): Preconditions {
	const none = request.headers.get("if-none-match")?.trim();
	return { ifMatch: ifMatchOf(request), ifNoneMatchAny: none === "*" };
}

/** `Depth` as 0, 1 or infinity; RFC 4918 makes infinity the PROPFIND default, which this treats as 1. */
export function depthOf(request: Request, fallback: 0 | 1 = 1): 0 | 1 {
	const d = request.headers.get("depth")?.trim().toLowerCase();
	if (d === "0") return 0;
	if (d === "1" || d === "infinity") return 1;
	return fallback;
}

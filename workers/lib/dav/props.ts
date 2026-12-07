/**
 * Properties: what each resource answers to PROPFIND.
 *
 * A property is a function from the resource to its value, or `undefined` when
 * the resource has no such property (the client is told 404 for it). Values
 * are XML nodes (`XmlOut[]`) or text.
 */

import type { AddressBookView, CalendarView, ItemMeta } from "../../durableObject/calendar";
import type { DavContext } from "./context";
import { DIRECTORY_BOOK, hrefOf, type DavResource } from "./paths";
import { NS, x, type XmlElement, type XmlOut } from "./xml";

const D = (n: string) => `{${NS.DAV}}${n}`;
const C = (n: string) => `{${NS.CALDAV}}${n}`;
const R = (n: string) => `{${NS.CARDDAV}}${n}`;
const CS = (n: string) => `{${NS.CS}}${n}`;
const AI = (n: string) => `{${NS.APPLE}}${n}`;

export { D, C, R, CS, AI };

/** A resource as loaded for PROPFIND: its path plus what the store said about it. */
export type Loaded =
	| { r: DavResource & { type: "root" | "principals" | "principal" | "calendar-home" | "book-home" } }
	| { r: DavResource & { type: "calendar" }; calendar: CalendarView }
	| { r: DavResource & { type: "book" }; book: AddressBookView | null; directoryToken?: string; directoryCount?: number }
	| { r: DavResource & { type: "event" | "contact" }; item: ItemMeta; text?: string; size?: number };

export type PropValue = XmlOut[] | string;

const href = (path: string) => x(D("href"), path);

function principalHref(ctx: DavContext): string {
	return hrefOf({ type: "principal", mailbox: ctx.mailboxId });
}

/** Privileges a resource grants this credential (RFC 3744 §5.4). */
function privileges(ctx: DavContext, readOnly: boolean): XmlOut[] {
	const list = ["read", "read-current-user-privilege-set"];
	if (ctx.canWrite && !readOnly) list.push("write", "write-properties", "write-content", "bind", "unbind");
	return list.map((p) => x(D("privilege"), [x(D(p))]));
}

function isReadOnly(l: Loaded): boolean {
	if (l.r.type === "book" || l.r.type === "contact") return l.r.id === DIRECTORY_BOOK;
	return ["root", "principals", "principal"].includes(l.r.type);
}

function deadPropValue(v: unknown): PropValue | undefined {
	if (typeof v === "string") return v;
	if (v && typeof v === "object" && Array.isArray((v as { xml?: unknown }).xml)) return (v as { xml: XmlOut[] }).xml;
	return undefined;
}

/** Every property name this server computes, by resource type, for `allprop` and `propname`. */
const LIVE: Record<string, string[]> = {
	collection: [D("resourcetype"), D("displayname"), D("current-user-principal"), D("owner"), D("current-user-privilege-set"), D("sync-token"), CS("getctag")],
	item: [D("resourcetype"), D("getetag"), D("getcontenttype"), D("getcontentlength"), D("displayname")],
};

export function liveNames(l: Loaded): string[] {
	return l.r.type === "event" || l.r.type === "contact" ? LIVE.item! : LIVE.collection!;
}

/** The value of one property on a loaded resource, or undefined when it has none. */
export function propValue(ctx: DavContext, l: Loaded, name: string): PropValue | undefined {
	const r = l.r;
	const me = principalHref(ctx);
	switch (name) {
		case D("current-user-principal"):
			return [href(me)];
		case D("principal-URL"):
			return r.type === "principal" ? [href(me)] : undefined;
		case D("owner"):
			return r.type === "root" || r.type === "principals" ? undefined : [href(me)];
		case D("current-user-privilege-set"):
			return privileges(ctx, isReadOnly(l));
		case D("supported-report-set"):
			return supportedReports(r.type);
		case D("principal-collection-set"):
			return [href("/dav/principals/")];
		case C("calendar-home-set"):
			return r.type === "principal" ? [href(hrefOf({ type: "calendar-home", mailbox: ctx.mailboxId }))] : undefined;
		case R("addressbook-home-set"):
			return r.type === "principal" ? [href(hrefOf({ type: "book-home", mailbox: ctx.mailboxId }))] : undefined;
		case C("calendar-user-address-set"):
			return r.type === "principal" ? [href(`mailto:${ctx.mailboxId}`), href(me)] : undefined;
		case C("calendar-user-type"):
			return r.type === "principal" ? "INDIVIDUAL" : undefined;
		case C("schedule-outbox-URL"):
		case C("schedule-inbox-URL"):
			return undefined;
		case "{http://calendarserver.org/ns/}email-address-set":
			return r.type === "principal" ? [x(CS("email-address"), ctx.mailboxId)] : undefined;
		case R("principal-address"):
			return undefined;
		case D("resourcetype"):
			return resourceType(r.type);
		case D("displayname"):
			return displayName(ctx, l);
		case D("getetag"):
			return "item" in l ? l.item.etag : undefined;
		case D("getcontenttype"):
			if (r.type === "event") return "text/calendar; charset=utf-8; component=vevent";
			if (r.type === "contact") return "text/vcard; charset=utf-8";
			return undefined;
		case D("getcontentlength"):
			return "item" in l && l.size !== undefined ? String(l.size) : undefined;
		case D("sync-token"):
		case CS("getctag"): {
			const token = syncTokenOf(l);
			return token === null ? undefined : token;
		}
		case C("supported-calendar-component-set"):
			return r.type === "calendar" ? [x(C("comp"), null, { name: "VEVENT" })] : undefined;
		case C("supported-calendar-data"):
			return r.type === "calendar" ? [x(C("calendar-data"), null, { "content-type": "text/calendar", version: "2.0" })] : undefined;
		case R("supported-address-data"):
			return r.type === "book"
				? [x(R("address-data-type"), null, { "content-type": "text/vcard", version: "3.0" }), x(R("address-data-type"), null, { "content-type": "text/vcard", version: "4.0" })]
				: undefined;
		case C("calendar-description"):
			return "calendar" in l ? l.calendar.description : undefined;
		case R("addressbook-description"):
			return "book" in l ? (l.book?.description ?? "Everyone with a mailbox on this deployment") : undefined;
		case C("calendar-timezone"):
			return undefined;
		case "{urn:ietf:params:xml:ns:caldav}calendar-timezone-id":
			return "calendar" in l ? l.calendar.timezone : undefined;
		case AI("calendar-color"):
			if ("calendar" in l) return l.calendar.color ?? (deadPropValue(l.calendar.deadProps[name]) as string | undefined) ?? undefined;
			return undefined;
		case AI("calendar-order"):
			return "calendar" in l ? String(l.calendar.sortOrder) : undefined;
		case C("max-resource-size"):
			return r.type === "calendar" ? String(512 * 1024) : undefined;
		case R("max-resource-size"):
			return r.type === "book" ? String(256 * 1024) : undefined;
		default: {
			if ("calendar" in l) return deadPropValue(l.calendar.deadProps[name]);
			if ("book" in l && l.book) return deadPropValue(l.book.deadProps[name]);
			return undefined;
		}
	}
}

function resourceType(type: DavResource["type"]): XmlOut[] {
	switch (type) {
		case "root":
		case "principals":
		case "calendar-home":
		case "book-home":
			return [x(D("collection"))];
		case "principal":
			return [x(D("collection")), x(D("principal"))];
		case "calendar":
			return [x(D("collection")), x(C("calendar"))];
		case "book":
			return [x(D("collection")), x(R("addressbook"))];
		default:
			return [];
	}
}

function displayName(ctx: DavContext, l: Loaded): string | undefined {
	switch (l.r.type) {
		case "principal":
			return ctx.displayName || ctx.mailboxId;
		case "calendar-home":
			return "Calendars";
		case "book-home":
			return "Address books";
		default:
			if ("calendar" in l) return l.calendar.name;
			if ("book" in l) return l.book?.name ?? "Directory";
			return undefined;
	}
}

function syncTokenOf(l: Loaded): string | null {
	if ("calendar" in l) return `${SYNC_PREFIX}${l.calendar.syncToken}`;
	if ("book" in l) {
		if (l.book) return `${SYNC_PREFIX}${l.book.syncToken}`;
		return l.directoryToken ? `${SYNC_PREFIX}${l.directoryToken}` : null;
	}
	return null;
}

/** Sync tokens are URIs (RFC 6578 §3.2). */
export const SYNC_PREFIX = "https://cloudmail.invalid/sync/";

/**
 * The counter a client's sync token names, `0` for none, or null when it is
 * not one of ours. `i<n>-<s>` is a page of an initial sync still in progress
 * at position `n` that began at counter `s` (`{ initial: n, started: s }`),
 * `d…` a directory hash.
 */
export function parseSyncToken(token: string | undefined | null): number | string | { initial: number; started?: number } | null {
	const t = (token ?? "").trim();
	if (!t) return 0;
	if (!t.startsWith(SYNC_PREFIX)) return null;
	const rest = t.slice(SYNC_PREFIX.length);
	if (/^\d{1,15}$/.test(rest)) return Number(rest);
	const page = /^i(\d{1,15})(?:-(\d{1,15}))?$/.exec(rest);
	if (page) return page[2] === undefined ? { initial: Number(page[1]) } : { initial: Number(page[1]), started: Number(page[2]) };
	if (/^d[0-9a-f]+-\d+$/.test(rest)) return rest;
	return null;
}

function supportedReports(type: DavResource["type"]): XmlOut[] | undefined {
	const report = (name: string) => x(D("supported-report"), [x(D("report"), [x(name)])]);
	if (type === "calendar") return [report(C("calendar-query")), report(C("calendar-multiget")), report(D("sync-collection"))];
	if (type === "book") return [report(R("addressbook-query")), report(R("addressbook-multiget")), report(D("sync-collection"))];
	if (type === "principal" || type === "principals") return [report(D("principal-property-search")), report(D("principal-search-property-set"))];
	return [];
}

/** The property names a `<prop>` element asks for. */
export function requestedNames(prop: XmlElement | undefined): string[] {
	return prop ? prop.children.map((c) => c.name) : [];
}

/** Turn a client's element back into something storable (for dead properties). */
export function elementToStored(el: XmlElement): unknown {
	if (el.children.length === 0) return el.text.trim();
	const conv = (e: XmlElement): XmlOut =>
		e.children.length ? x(e.name, e.children.map(conv), e.attrs) : x(e.name, e.text.trim() || null, e.attrs);
	return { xml: el.children.map(conv) };
}

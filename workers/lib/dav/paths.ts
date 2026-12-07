/**
 * The DAV namespace this server answers, and how paths map to resources.
 *
 *   /dav/                                        root (discovery)
 *   /dav/principals/<mailbox>/                   the signed-in mailbox
 *   /dav/calendars/<mailbox>/                    calendar home
 *   /dav/calendars/<mailbox>/<calendar>/         a calendar
 *   /dav/calendars/<mailbox>/<calendar>/<name>   one event (iCalendar)
 *   /dav/addressbooks/<mailbox>/                 address book home
 *   /dav/addressbooks/<mailbox>/<book>/          an address book; `directory` is read-only
 *   /dav/addressbooks/<mailbox>/<book>/<name>    one contact (vCard)
 *
 * Item names are whatever the client chose (`4F3A….ics`); they are one path
 * segment, percent-decoded on the way in and encoded on the way out.
 */

export const DAV_ROOT = "/dav/";
export const DIRECTORY_BOOK = "directory";

export type DavResource =
	| { type: "root" }
	| { type: "principals" }
	| { type: "principal"; mailbox: string }
	| { type: "calendar-home"; mailbox: string }
	| { type: "calendar"; mailbox: string; id: string }
	| { type: "event"; mailbox: string; id: string; name: string }
	| { type: "book-home"; mailbox: string }
	| { type: "book"; mailbox: string; id: string }
	| { type: "contact"; mailbox: string; id: string; name: string };

function decode(segment: string): string | null {
	try {
		return decodeURIComponent(segment);
	} catch {
		return null;
	}
}

/** The resource a request path names, or null when it names nothing here. */
export function parseDavPath(pathname: string): DavResource | null {
	if (pathname === "/dav" || pathname === "/dav/") return { type: "root" };
	if (!pathname.startsWith("/dav/")) return null;
	const raw = pathname.slice(5).split("/");
	if (raw[raw.length - 1] === "") raw.pop();
	const segments: string[] = [];
	for (const r of raw) {
		const d = decode(r);
		if (d === null || d === "" || d === "." || d === ".." || d.includes("/")) return null;
		segments.push(d);
	}
	const [area, mailboxRaw, collection, name, ...rest] = segments;
	if (rest.length > 0) return null;
	const mailbox = mailboxRaw?.toLowerCase();
	switch (area) {
		case "principals":
			if (!mailbox) return { type: "principals" };
			return collection ? null : { type: "principal", mailbox };
		case "calendars":
			if (!mailbox) return null;
			if (!collection) return { type: "calendar-home", mailbox };
			if (!name) return { type: "calendar", mailbox, id: collection };
			return { type: "event", mailbox, id: collection, name };
		case "addressbooks":
			if (!mailbox) return null;
			if (!collection) return { type: "book-home", mailbox };
			if (!name) return { type: "book", mailbox, id: collection };
			return { type: "contact", mailbox, id: collection, name };
		default:
			return null;
	}
}

/** Percent-encode one segment, leaving `@` readable (RFC 3986 allows it in a path). */
export function seg(value: string): string {
	return encodeURIComponent(value).replace(/%40/g, "@");
}

export function hrefOf(r: DavResource): string {
	switch (r.type) {
		case "root":
			return DAV_ROOT;
		case "principals":
			return "/dav/principals/";
		case "principal":
			return `/dav/principals/${seg(r.mailbox)}/`;
		case "calendar-home":
			return `/dav/calendars/${seg(r.mailbox)}/`;
		case "calendar":
			return `/dav/calendars/${seg(r.mailbox)}/${seg(r.id)}/`;
		case "event":
			return `/dav/calendars/${seg(r.mailbox)}/${seg(r.id)}/${seg(r.name)}`;
		case "book-home":
			return `/dav/addressbooks/${seg(r.mailbox)}/`;
		case "book":
			return `/dav/addressbooks/${seg(r.mailbox)}/${seg(r.id)}/`;
		case "contact":
			return `/dav/addressbooks/${seg(r.mailbox)}/${seg(r.id)}/${seg(r.name)}`;
	}
}

/** A path from an href a client sent, which may be absolute or relative to the server. */
export function pathOfHref(href: string, origin: string): string | null {
	const h = href.trim();
	if (!h) return null;
	try {
		const u = new URL(h, origin);
		if (u.origin !== new URL(origin).origin) return null;
		return u.pathname;
	} catch {
		return null;
	}
}

/** The mailbox a resource belongs to, or null for the shared top levels. */
export function mailboxOf(r: DavResource): string | null {
	return "mailbox" in r ? r.mailbox : null;
}

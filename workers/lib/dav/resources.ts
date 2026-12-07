/**
 * Loading resources and writing multistatus answers: shared by PROPFIND and
 * REPORT.
 */

import type { ItemMeta } from "../../durableObject/calendar";
import { directoryCard, directoryToken } from "../directory";
import type { DavContext } from "./context";
import { DIRECTORY_BOOK, hrefOf, type DavResource } from "./paths";
import { D, liveNames, propValue, type Loaded, type PropValue } from "./props";
import { x, type XmlOut } from "./xml";

const bytes = (text: string) => new TextEncoder().encode(text).byteLength;

/** The directory's entries as items of a read-only book. */
export async function directoryItems(ctx: DavContext): Promise<{ meta: ItemMeta; vcard: string }[]> {
	return (await ctx.directory()).map((e) => {
		const card = directoryCard(e);
		return { meta: { id: e.uid, name: card.name, uid: e.uid, etag: card.etag, modseq: 0, deleted: false }, vcard: card.vcard };
	});
}

/** Load one resource, or null when it does not exist or is not this mailbox's. */
export async function loadResource(ctx: DavContext, r: DavResource): Promise<Loaded | null> {
	if ("mailbox" in r && r.mailbox !== ctx.mailboxId) return null;
	switch (r.type) {
		case "root":
		case "principals":
		case "principal":
		case "calendar-home":
		case "book-home":
			return { r };
		case "calendar": {
			const calendar = await ctx.stub.calGetCalendar(r.id);
			return calendar ? { r, calendar } : null;
		}
		case "book": {
			if (r.id === DIRECTORY_BOOK) {
				const entries = await ctx.directory();
				return { r, book: null, directoryToken: directoryToken(entries), directoryCount: entries.length };
			}
			const book = await ctx.stub.calGetBook(r.id);
			return book ? { r, book } : null;
		}
		case "event": {
			const [item] = await ctx.stub.calGetItems("event", r.id, [r.name]);
			return item ? { r, item, text: item.text, size: new TextEncoder().encode(item.text).byteLength } : null;
		}
		case "contact": {
			if (r.id === DIRECTORY_BOOK) {
				const found = (await directoryItems(ctx)).find((d) => d.meta.name === r.name);
				return found ? { r, item: found.meta, text: found.vcard, size: bytes(found.vcard) } : null;
			}
			const [item] = await ctx.stub.calGetItems("contact", r.id, [r.name]);
			return item ? { r, item, text: item.text, size: new TextEncoder().encode(item.text).byteLength } : null;
		}
	}
}

/** The members of a collection, for Depth: 1. */
export async function loadChildren(ctx: DavContext, l: Loaded): Promise<Loaded[]> {
	const r = l.r;
	const mailbox = ctx.mailboxId;
	switch (r.type) {
		case "root":
			return [
				{ r: { type: "principals" } },
				{ r: { type: "calendar-home", mailbox } },
				{ r: { type: "book-home", mailbox } },
			];
		case "principals":
			return [{ r: { type: "principal", mailbox } }];
		case "calendar-home":
			return (await ctx.stub.calListCalendars()).map((calendar) => ({ r: { type: "calendar", mailbox, id: calendar.id }, calendar }));
		case "book-home": {
			const books: Loaded[] = (await ctx.stub.calListBooks()).map((book) => ({ r: { type: "book", mailbox, id: book.id }, book }));
			const entries = await ctx.directory();
			books.push({ r: { type: "book", mailbox, id: DIRECTORY_BOOK }, book: null, directoryToken: directoryToken(entries), directoryCount: entries.length });
			return books;
		}
		case "calendar":
			return (await ctx.stub.calListItems("event", r.id)).map((item) => ({ r: { type: "event", mailbox, id: r.id, name: item.name }, item }));
		case "book":
			if (r.id === DIRECTORY_BOOK) {
				return (await directoryItems(ctx)).map((d) => ({ r: { type: "contact", mailbox, id: r.id, name: d.meta.name }, item: d.meta, text: d.vcard, size: bytes(d.vcard) }));
			}
			return (await ctx.stub.calListItems("contact", r.id)).map((item) => ({ r: { type: "contact", mailbox, id: r.id, name: item.name }, item }));
		default:
			return [];
	}
}

export type PropRequest = { kind: "names"; names: string[] } | { kind: "allprop" } | { kind: "propname" };

/** One `<response>` for a resource, properties split into found and not found. */
export function responseFor(
	ctx: DavContext,
	l: Loaded,
	request: PropRequest,
	extra: (name: string) => PropValue | undefined = () => undefined,
): XmlOut {
	const found: XmlOut[] = [];
	const missing: XmlOut[] = [];
	const names = request.kind === "names" ? request.names : liveNames(l);
	for (const name of names) {
		if (request.kind === "propname") {
			found.push(x(name));
			continue;
		}
		const value = extra(name) ?? propValue(ctx, l, name);
		if (value === undefined) missing.push(x(name));
		else found.push(typeof value === "string" ? x(name, value) : x(name, value));
	}
	const propstats: XmlOut[] = [];
	if (found.length) propstats.push(x(D("propstat"), [x(D("prop"), found), x(D("status"), "HTTP/1.1 200 OK")]));
	if (missing.length) propstats.push(x(D("propstat"), [x(D("prop"), missing), x(D("status"), "HTTP/1.1 404 Not Found")]));
	if (!propstats.length) propstats.push(x(D("propstat"), [x(D("prop"), []), x(D("status"), "HTTP/1.1 200 OK")]));
	return x(D("response"), [x(D("href"), hrefOf(l.r)), ...propstats]);
}

/** A `<response>` saying a resource is gone or was never there. */
export function statusResponse(path: string, status: string): XmlOut {
	return x(D("response"), [x(D("href"), path), x(D("status"), status)]);
}

export function multistatus(responses: XmlOut[], extra: XmlOut[] = []): XmlOut {
	return x(D("multistatus"), [...responses, ...extra]);
}

/**
 * REPORT: calendar-query, calendar-multiget, addressbook-query,
 * addressbook-multiget and sync-collection (RFC 4791 §7, RFC 6352 §8,
 * RFC 6578), plus the principal searches some clients send at setup.
 */

import { summarizeVCard, parseVCard } from "../../../shared/vcard";
import type { ItemMeta } from "../../durableObject/calendar";
import { directoryToken } from "../directory";
import { davError, xmlResponse, type DavContext, type ItemKind } from "./context";
import { DIRECTORY_BOOK, hrefOf, parseDavPath, pathOfHref, type DavResource } from "./paths";
import { C, D, R, parseSyncToken, requestedNames, SYNC_PREFIX, type Loaded } from "./props";
import { directoryItems, loadResource, multistatus, responseFor, statusResponse, type PropRequest } from "./resources";
import { childEl, childEls, x, type XmlElement, type XmlOut } from "./xml";

/** Items one sync-collection answer carries before it says "more". */
const SYNC_PAGE = 500;
/** Hrefs one multiget may name. */
const MAX_MULTIGET = 1000;

function propRequestOf(root: XmlElement): PropRequest {
	if (childEl(root, D("allprop"))) return { kind: "allprop" };
	if (childEl(root, D("propname"))) return { kind: "propname" };
	return { kind: "names", names: requestedNames(childEl(root, D("prop"))) };
}

/** `calendar-data` / `address-data` are the object text, asked for as a property. */
function withData(kind: ItemKind, text: string | undefined) {
	return (name: string) => {
		if (text === undefined) return undefined;
		if (kind === "event" && name === C("calendar-data")) return text;
		if (kind === "contact" && name === R("address-data")) return text;
		return undefined;
	};
}

async function itemsWithText(ctx: DavContext, kind: ItemKind, collectionId: string, metas: ItemMeta[], needText: boolean): Promise<Map<string, string>> {
	const out = new Map<string, string>();
	if (!needText || metas.length === 0) return out;
	if (kind === "contact" && collectionId === DIRECTORY_BOOK) {
		for (const d of await directoryItems(ctx)) out.set(d.meta.name, d.vcard);
		return out;
	}
	for (let i = 0; i < metas.length; i += 200) {
		for (const item of await ctx.stub.calGetItems(kind, collectionId, metas.slice(i, i + 200).map((m) => m.name))) out.set(item.name, item.text);
	}
	return out;
}

function needsText(request: PropRequest, kind: ItemKind): boolean {
	return request.kind === "names" && request.names.includes(kind === "event" ? C("calendar-data") : R("address-data"));
}

function itemResource(collection: DavResource & { type: "calendar" | "book" }, name: string): DavResource {
	return collection.type === "calendar"
		? { type: "event", mailbox: collection.mailbox, id: collection.id, name }
		: { type: "contact", mailbox: collection.mailbox, id: collection.id, name };
}

function itemResponses(
	ctx: DavContext,
	collection: DavResource & { type: "calendar" | "book" },
	metas: ItemMeta[],
	texts: Map<string, string>,
	request: PropRequest,
): XmlOut[] {
	const kind: ItemKind = collection.type === "calendar" ? "event" : "contact";
	return metas.map((m) => {
		const text = texts.get(m.name);
		const loaded: Loaded = {
			r: itemResource(collection, m.name) as Loaded["r"] & { type: "event" | "contact" },
			item: m,
			text,
			size: text === undefined ? undefined : new TextEncoder().encode(text).byteLength,
		} as Loaded;
		return responseFor(ctx, loaded, request, withData(kind, text));
	});
}

/** `20260101T000000Z` as an instant, or null. */
function utcInstant(value: string | undefined): number | null {
	// RFC 4791 §9.9: time-range bounds are UTC, so a time without `Z` is refused.
	const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})Z)?$/.exec((value ?? "").trim());
	if (!m) return null;
	return Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +(m[4] ?? 0), +(m[5] ?? 0), +(m[6] ?? 0));
}

interface EventFilter {
	from: number | null;
	to: number | null;
	uid: string | null;
	/** Something this server cannot evaluate: answer with every event instead. */
	unsupported: boolean;
	/** The query asks for VTODO or VJOURNAL, which this calendar never holds. */
	none: boolean;
}

/** Read a calendar-query filter (RFC 4791 §9.7). Only what clients send is understood. */
function parseEventFilter(filter: XmlElement | undefined): EventFilter {
	const out: EventFilter = { from: null, to: null, uid: null, unsupported: false, none: false };
	const vcal = childEl(filter, C("comp-filter"));
	if (!vcal) return out;
	const comps = childEls(vcal, C("comp-filter"));
	for (const comp of comps) {
		const name = (comp.attrs.name ?? "").toUpperCase();
		if (name !== "VEVENT") {
			if (comps.length === 1) out.none = true;
			continue;
		}
		const range = childEl(comp, C("time-range"));
		if (range) {
			out.from = utcInstant(range.attrs.start);
			out.to = utcInstant(range.attrs.end);
		}
		for (const pf of childEls(comp, C("prop-filter"))) {
			const match = childEl(pf, C("text-match"));
			if ((pf.attrs.name ?? "").toUpperCase() === "UID" && match && (match.attrs["negate-condition"] ?? "no").toLowerCase() !== "yes") out.uid = match.text.trim();
			else out.unsupported = true;
		}
	}
	return out;
}

async function calendarQuery(ctx: DavContext, collection: DavResource & { type: "calendar" }, root: XmlElement): Promise<Response> {
	const request = propRequestOf(root);
	const filter = parseEventFilter(childEl(root, C("filter")));
	const metas = filter.none ? [] : await ctx.stub.calQueryEvents(collection.id, filter.from, filter.to, filter.uid);
	const texts = await itemsWithText(ctx, "event", collection.id, metas, needsText(request, "event"));
	return xmlResponse(207, multistatus(itemResponses(ctx, collection, metas, texts, request)));
}

/** Does a card match an addressbook-query (RFC 6352 §10.5)? Text matches on the common properties only. */
function cardMatches(vcard: string, filter: XmlElement | undefined): boolean {
	if (!filter) return true;
	const tests = childEls(filter, R("prop-filter"));
	if (tests.length === 0) return true;
	const anyof = (filter.attrs.test ?? "anyof").toLowerCase() !== "allof";
	const card = parseVCard(vcard);
	if (!card) return false;
	const summary = summarizeVCard(card);
	const valuesOf = (name: string): string[] => {
		switch (name) {
			case "FN":
				return [summary.fn];
			case "EMAIL":
				return summary.emails.map((e) => e.value);
			case "TEL":
				return summary.phones.map((p) => p.value);
			case "UID":
				return summary.uid ? [summary.uid] : [];
			case "N":
				return [`${summary.familyName} ${summary.givenName}`];
			case "ORG":
				return [summary.org];
			default:
				return card.lines.filter((l) => l.name === name).map((l) => l.value);
		}
	};
	const results = tests.map((pf) => {
		const values = valuesOf((pf.attrs.name ?? "").toUpperCase());
		if (childEl(pf, R("is-not-defined"))) return values.length === 0;
		const matches = childEls(pf, R("text-match"));
		if (matches.length === 0) return values.length > 0;
		const inner = matches.map((m) => {
			const needle = m.text.trim().toLowerCase();
			const type = (m.attrs["match-type"] ?? "contains").toLowerCase();
			const hit = values.some((v) => {
				const hay = v.toLowerCase();
				if (type === "equals") return hay === needle;
				if (type === "starts-with") return hay.startsWith(needle);
				if (type === "ends-with") return hay.endsWith(needle);
				return hay.includes(needle);
			});
			return m.attrs["negate-condition"] === "yes" ? !hit : hit;
		});
		return (pf.attrs.test ?? "anyof").toLowerCase() === "allof" ? inner.every(Boolean) : inner.some(Boolean);
	});
	return anyof ? results.some(Boolean) : results.every(Boolean);
}

async function addressbookQuery(ctx: DavContext, collection: DavResource & { type: "book" }, root: XmlElement): Promise<Response> {
	const request = propRequestOf(root);
	const limitText = childEl(childEl(root, R("limit")), R("nresults"))?.text;
	const asked = Number.parseInt(limitText ?? "", 10);
	const limit = Number.isNaN(asked) ? 5000 : Math.max(0, Math.min(asked, 5000));
	const filter = childEl(root, R("filter"));
	const metas = collection.id === DIRECTORY_BOOK ? (await directoryItems(ctx)).map((d) => d.meta) : await ctx.stub.calListItems("contact", collection.id);
	const texts = await itemsWithText(ctx, "contact", collection.id, metas, true);
	const matched = metas.filter((m) => cardMatches(texts.get(m.name) ?? "", filter)).slice(0, limit);
	const shown = needsText(request, "contact") ? texts : new Map<string, string>();
	return xmlResponse(207, multistatus(itemResponses(ctx, collection, matched, shown, request)));
}

async function multiget(ctx: DavContext, collection: DavResource & { type: "calendar" | "book" }, root: XmlElement): Promise<Response> {
	const request = propRequestOf(root);
	const kind: ItemKind = collection.type === "calendar" ? "event" : "contact";
	const hrefs = childEls(root, D("href")).slice(0, MAX_MULTIGET);
	const names: string[] = [];
	const missing: XmlOut[] = [];
	for (const h of hrefs) {
		const path = pathOfHref(h.text, ctx.url.origin);
		const r = path ? parseDavPath(path) : null;
		if (r && (r.type === "event" || r.type === "contact") && r.mailbox === ctx.mailboxId && r.id === collection.id) names.push(r.name);
		else missing.push(statusResponse(h.text.trim(), "HTTP/1.1 404 Not Found"));
	}
	let found: { meta: ItemMeta; text: string }[];
	if (kind === "contact" && collection.id === DIRECTORY_BOOK) {
		const all = await directoryItems(ctx);
		found = all.filter((d) => names.includes(d.meta.name)).map((d) => ({ meta: d.meta, text: d.vcard }));
	} else {
		found = [];
		for (let i = 0; i < names.length; i += 200) {
			for (const item of await ctx.stub.calGetItems(kind, collection.id, names.slice(i, i + 200))) found.push({ meta: item, text: item.text });
		}
	}
	const byName = new Map(found.map((f) => [f.meta.name, f]));
	const texts = new Map(found.map((f) => [f.meta.name, f.text]));
	const responses = itemResponses(ctx, collection, found.map((f) => f.meta), texts, request);
	for (const n of names) if (!byName.has(n)) missing.push(statusResponse(hrefOf(itemResource(collection, n)), "HTTP/1.1 404 Not Found"));
	return xmlResponse(207, multistatus([...responses, ...missing]));
}

async function syncCollection(ctx: DavContext, collection: DavResource & { type: "calendar" | "book" }, root: XmlElement): Promise<Response> {
	const request = propRequestOf(root);
	const kind: ItemKind = collection.type === "calendar" ? "event" : "contact";
	const token = parseSyncToken(childEl(root, D("sync-token"))?.text);
	if (token === null) return davError(403, D("valid-sync-token"));
	const limitText = childEl(childEl(root, D("limit")), D("nresults"))?.text;
	const limit = Math.max(1, Math.min(Number.parseInt(limitText ?? "", 10) || SYNC_PAGE, SYNC_PAGE));

	if (kind === "contact" && collection.id === DIRECTORY_BOOK) {
		const items = await directoryItems(ctx);
		const current = directoryToken(await ctx.directory());
		if (typeof token === "object" || (token !== 0 && token !== current)) return davError(403, D("valid-sync-token"));
		const metas = token === current ? [] : items.map((d) => d.meta);
		const texts = new Map(items.map((d) => [d.meta.name, d.vcard]));
		const responses = itemResponses(ctx, collection, metas, needsText(request, kind) ? texts : new Map(), request);
		return xmlResponse(207, multistatus(responses, [x(D("sync-token"), `${SYNC_PREFIX}${current}`)]));
	}
	if (typeof token === "string") return davError(403, D("valid-sync-token"));
	const since = typeof token === "number" ? token : token.initial;
	const changes = await ctx.stub.calChanges(kind, collection.id, since, limit, typeof token === "number" ? false : (token.started ?? true));
	if (!changes.ok) return changes.reason === "not_found" ? new Response(null, { status: 404 }) : davError(403, D("valid-sync-token"));
	const live = changes.changed.filter((c) => !c.deleted);
	const gone = changes.changed.filter((c) => c.deleted);
	const texts = await itemsWithText(ctx, kind, collection.id, live, needsText(request, kind));
	const responses = [
		...itemResponses(ctx, collection, live, texts, request),
		...gone.map((g) => statusResponse(hrefOf(itemResource(collection, g.name)), "HTTP/1.1 404 Not Found")),
	];
	if (changes.truncated) {
		responses.push(statusResponse(hrefOf(collection), "HTTP/1.1 507 Insufficient Storage"));
	}
	const next = changes.initial ? `i${changes.token}-${changes.started ?? changes.token}` : String(changes.token);
	return xmlResponse(207, multistatus(responses, [x(D("sync-token"), `${SYNC_PREFIX}${next}`)]));
}

/** principal-property-search and friends: this server knows one principal, the caller. */
async function principalSearch(ctx: DavContext, root: XmlElement): Promise<Response> {
	if (root.name === D("principal-search-property-set")) {
		return xmlResponse(
			200,
			x(D("principal-search-property-set"), [
				x(D("principal-search-property"), [x(D("prop"), [x(D("displayname"))]), x(D("description"), "Display name")]),
			]),
		);
	}
	const request = propRequestOf(root);
	const loaded = await loadResource(ctx, { type: "principal", mailbox: ctx.mailboxId });
	return xmlResponse(207, multistatus(loaded ? [responseFor(ctx, loaded, request)] : []));
}

export async function handleReport(ctx: DavContext, r: DavResource, root: XmlElement): Promise<Response> {
	if (root.name === D("principal-property-search") || root.name === D("principal-search-property-set") || root.name === D("principal-match")) {
		return principalSearch(ctx, root);
	}
	if ("mailbox" in r && r.mailbox !== ctx.mailboxId) return new Response(null, { status: 404 });
	if (r.type === "calendar") {
		if (!(await ctx.stub.calGetCalendar(r.id))) return new Response(null, { status: 404 });
		if (root.name === C("calendar-query")) return calendarQuery(ctx, r, root);
		if (root.name === C("calendar-multiget")) return multiget(ctx, r, root);
		if (root.name === D("sync-collection")) return syncCollection(ctx, r, root);
	}
	if (r.type === "book") {
		if (r.id !== DIRECTORY_BOOK && !(await ctx.stub.calGetBook(r.id))) return new Response(null, { status: 404 });
		if (root.name === R("addressbook-query")) return addressbookQuery(ctx, r, root);
		if (root.name === R("addressbook-multiget")) return multiget(ctx, r, root);
		if (root.name === D("sync-collection")) return syncCollection(ctx, r, root);
	}
	return davError(403, D("supported-report"));
}

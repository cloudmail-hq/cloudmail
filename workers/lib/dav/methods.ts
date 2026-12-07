/**
 * The WebDAV methods other than REPORT.
 */

import { davError, depthOf, preconditionsOf, text, xmlResponse, type DavContext, type ItemKind } from "./context";
import { DIRECTORY_BOOK, hrefOf, parseDavPath, pathOfHref, type DavResource } from "./paths";
import { AI, C, D, R, elementToStored, requestedNames } from "./props";
import { loadChildren, loadResource, multistatus, responseFor, type PropRequest } from "./resources";
import { childEl, childEls, x, type XmlElement, type XmlOut } from "./xml";
import { MAX_DEAD_PROPS, MAX_DEAD_PROP_CHARS, type CalendarInput, type PutResult } from "../../durableObject/calendar";

const notFound = () => text(404, "Not found.");
const readOnly = () => davError(403, D("need-privileges"), "This app password can only read.");

export async function handlePropfind(ctx: DavContext, r: DavResource, body: XmlElement | null): Promise<Response> {
	let request: PropRequest = { kind: "allprop" };
	if (body) {
		if (body.name !== D("propfind")) return text(400, "Expected a propfind body.");
		if (childEl(body, D("propname"))) request = { kind: "propname" };
		else if (childEl(body, D("prop"))) request = { kind: "names", names: requestedNames(childEl(body, D("prop"))) };
	}
	const loaded = await loadResource(ctx, r);
	if (!loaded) return notFound();
	const responses: XmlOut[] = [responseFor(ctx, loaded, request)];
	if (depthOf(ctx.request) === 1) {
		for (const child of await loadChildren(ctx, loaded)) responses.push(responseFor(ctx, child, request));
	}
	return xmlResponse(207, multistatus(responses));
}

/** Properties a client may set on a collection, and how each maps to the store. */
function collectionPatch(set: XmlElement[], remove: XmlElement[]): { input: CalendarInput; dead: { name: string; value: unknown }[]; names: string[] } {
	const input: CalendarInput = {};
	const dead: { name: string; value: unknown }[] = [];
	const names: string[] = [];
	for (const p of set) {
		names.push(p.name);
		switch (p.name) {
			case D("displayname"):
				input.name = p.text.trim();
				break;
			case C("calendar-description"):
			case R("addressbook-description"):
				input.description = p.text.trim();
				break;
			case AI("calendar-color"):
				input.color = p.text.trim();
				break;
			case AI("calendar-order"):
				input.sortOrder = Number.parseInt(p.text.trim(), 10);
				break;
			case "{urn:ietf:params:xml:ns:caldav}calendar-timezone-id":
				input.timezone = p.text.trim();
				break;
			default:
				dead.push({ name: p.name, value: elementToStored(p) });
		}
	}
	for (const p of remove) {
		names.push(p.name);
		if (p.name === C("calendar-description") || p.name === R("addressbook-description")) input.description = "";
		else if (p.name === AI("calendar-color")) input.color = null;
		else dead.push({ name: p.name, value: null });
	}
	return { input, dead, names };
}

const PROTECTED = new Set([D("resourcetype"), D("getetag"), D("sync-token"), D("current-user-privilege-set"), C("supported-calendar-component-set")]);

export async function handleProppatch(ctx: DavContext, r: DavResource, body: XmlElement | null): Promise<Response> {
	if (!body || body.name !== D("propertyupdate")) return text(400, "Expected a propertyupdate body.");
	if (r.type !== "calendar" && r.type !== "book") return davError(403, D("cannot-modify-protected-property"));
	if (r.mailbox !== ctx.mailboxId) return notFound();
	if (r.type === "book" && r.id === DIRECTORY_BOOK) return readOnly();
	if (!ctx.canWrite) return readOnly();
	const set = childEls(body, D("set")).flatMap((s) => childEl(s, D("prop"))?.children ?? []);
	const remove = childEls(body, D("remove")).flatMap((s) => childEl(s, D("prop"))?.children ?? []);
	const { input, dead, names } = collectionPatch(set, remove);
	const refused = names.filter((n) => PROTECTED.has(n));
	const propstat = (list: string[], status: string) => x(D("propstat"), [x(D("prop"), list.map((n) => x(n))), x(D("status"), status)]);
	if (refused.length) {
		const others = names.filter((n) => !PROTECTED.has(n));
		return xmlResponse(207, multistatus([x(D("response"), [x(D("href"), hrefOf(r)), propstat(refused, "HTTP/1.1 403 Forbidden"), ...(others.length ? [propstat(others, "HTTP/1.1 424 Failed Dependency")] : [])])]));
	}
	const exists = r.type === "calendar" ? await ctx.stub.calGetCalendar(r.id) : await ctx.stub.calGetBook(r.id);
	if (!exists) return notFound();
	if (dead.length && !(await ctx.stub.calPatchDeadProps(r.type === "calendar" ? "calendar" : "book", r.id, dead))) {
		return xmlResponse(207, multistatus([x(D("response"), [x(D("href"), hrefOf(r)), propstat(names, "HTTP/1.1 507 Insufficient Storage")])]));
	}
	if (Object.keys(input).length) {
		if (r.type === "calendar") await ctx.stub.calUpdateCalendar(r.id, input);
		else await ctx.stub.calUpdateBook(r.id, { name: input.name, description: input.description });
	}
	return xmlResponse(207, multistatus([x(D("response"), [x(D("href"), hrefOf(r)), propstat(names, "HTTP/1.1 200 OK")])]));
}

export async function handleGet(ctx: DavContext, r: DavResource, head: boolean): Promise<Response> {
	if (r.type !== "event" && r.type !== "contact") {
		const loaded = await loadResource(ctx, r);
		if (!loaded) return notFound();
		return text(200, head ? "" : "This is a CalDAV and CardDAV server. Add it to a calendar or contacts app.\n");
	}
	const loaded = await loadResource(ctx, r);
	if (!loaded || !("item" in loaded) || loaded.text === undefined) return notFound();
	const type = r.type === "event" ? "text/calendar; charset=utf-8" : "text/vcard; charset=utf-8";
	const validators = ctx.request.headers.get("if-none-match")?.split(",").map((t) => t.trim().replace(/^W\//, "")) ?? [];
	if (validators.includes("*") || validators.includes(loaded.item.etag)) {
		return new Response(null, { status: 304, headers: { ETag: loaded.item.etag } });
	}
	return new Response(head ? null : loaded.text, {
		status: 200,
		headers: { "Content-Type": type, ETag: loaded.item.etag, "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" },
	});
}

function putAnswer(result: PutResult, kind: ItemKind): Response {
	switch (result.status) {
		case "created":
		case "updated":
			return new Response(null, { status: result.status === "created" ? 201 : 204, headers: { ETag: result.etag } });
		case "precondition_failed":
			return text(412, "The resource changed since you last read it.");
		case "not_found":
			return text(409, kind === "event" ? "No such calendar." : "No such address book.");
		case "uid_conflict":
			return davError(403, kind === "event" ? C("no-uid-conflict") : R("no-uid-conflict"), `Another resource (${result.existingName}) has this UID.`);
		case "limit":
			return davError(507, kind === "event" ? C("max-resource-size") : R("max-resource-size"), "This collection is full.");
		case "invalid":
			if (result.reason === "too_large") return davError(413, kind === "event" ? C("max-resource-size") : R("max-resource-size"));
			if (result.reason === "unsupported_component") return davError(403, C("supported-calendar-component"));
			return davError(400, kind === "event" ? C("valid-calendar-data") : R("valid-address-data"), `The body is not valid (${result.reason}).`);
	}
}

export async function handlePut(ctx: DavContext, r: DavResource, body: string): Promise<Response> {
	if (r.type !== "event" && r.type !== "contact") return text(405, "PUT a calendar object or a vCard into a collection.");
	if (r.mailbox !== ctx.mailboxId) return notFound();
	if (r.type === "contact" && r.id === DIRECTORY_BOOK) return readOnly();
	if (!ctx.canWrite) return readOnly();
	// The Content-Type is not checked: some clients send none (or text/plain),
	// and the body is parsed and validated as the object it claims to be anyway.
	const pre = preconditionsOf(ctx.request);
	const result = r.type === "event" ? await ctx.stub.calPutEvent(r.id, r.name, body, pre) : await ctx.stub.calPutContact(r.id, r.name, body, pre);
	return putAnswer(result, r.type);
}

export async function handleDelete(ctx: DavContext, r: DavResource): Promise<Response> {
	if ("mailbox" in r && r.mailbox !== ctx.mailboxId) return notFound();
	if (!ctx.canWrite) return readOnly();
	if (r.type === "event" || r.type === "contact") {
		if (r.type === "contact" && r.id === DIRECTORY_BOOK) return readOnly();
		const result = await ctx.stub.calDeleteItem(r.type, r.id, r.name, { ifMatch: preconditionsOf(ctx.request).ifMatch });
		if (result.status === "not_found") return notFound();
		if (result.status === "precondition_failed") return text(412, "The resource changed since you last read it.");
		return new Response(null, { status: 204 });
	}
	if (r.type === "calendar" || r.type === "book") {
		if (r.type === "book" && r.id === DIRECTORY_BOOK) return readOnly();
		const result = r.type === "calendar" ? await ctx.stub.calDeleteCalendar(r.id) : await ctx.stub.calDeleteBook(r.id);
		if (result === "not_found") return notFound();
		if (result === "last") return text(403, "This is the last one; it cannot be deleted.");
		return new Response(null, { status: 204 });
	}
	return text(403, "This resource cannot be deleted.");
}

/** MKCALENDAR (RFC 4791 §5.3.1) and extended MKCOL (RFC 5689). */
export async function handleMake(ctx: DavContext, r: DavResource, body: XmlElement | null, method: "MKCALENDAR" | "MKCOL"): Promise<Response> {
	if (!("mailbox" in r) || r.mailbox !== ctx.mailboxId) return text(403, "Collections are made in your own calendar or address book home.");
	if (!ctx.canWrite) return readOnly();
	const props = body ? childEls(body, D("set")).flatMap((s) => childEl(s, D("prop"))?.children ?? []) : [];
	const resourceType = props.find((p) => p.name === D("resourcetype"));
	const wantsBook = method === "MKCOL" && !!resourceType && !!childEl(resourceType, R("addressbook"));
	const wantsCalendar = method === "MKCALENDAR" || (!!resourceType && !!childEl(resourceType, C("calendar")));
	if (wantsCalendar && r.type !== "calendar") return text(403, "Make calendars inside /dav/calendars/<you>/.");
	if (wantsBook && r.type !== "book") return text(403, "Make address books inside /dav/addressbooks/<you>/.");
	if (!wantsCalendar && !wantsBook) return text(403, "Only calendars and address books can be made here.");
	const { input, dead } = collectionPatch(props.filter((p) => p.name !== D("resourcetype")), []);
	const id = (r as { id: string }).id;
	// RFC 5689: all the properties or nothing. Checked before the collection exists.
	if (dead.length > MAX_DEAD_PROPS || dead.some((d) => d.name.length > 300 || JSON.stringify(d.value).length > MAX_DEAD_PROP_CHARS)) {
		return davError(403, D("valid-resourcetype"), "A property is too large to store.");
	}
	const created = wantsCalendar ? await ctx.stub.calCreateCalendar(id, input) : await ctx.stub.calCreateBook(id, { name: input.name, description: input.description });
	if (!created.ok) {
		if (created.reason === "exists") return text(405, "That collection already exists.");
		if (created.reason === "limit") return text(507, "You have as many collections as one mailbox may have.");
		return text(403, "Collection names are letters, digits, dots, dashes and underscores.");
	}
	if (dead.length) await ctx.stub.calPatchDeadProps(wantsCalendar ? "calendar" : "book", id, dead);
	return new Response(null, { status: 201, headers: { "Cache-Control": "private, no-store" } });
}

/** MOVE of one event or contact to another collection of the same kind. */
export async function handleMove(ctx: DavContext, r: DavResource): Promise<Response> {
	if (r.type !== "event" && r.type !== "contact") return text(403, "Only single events and contacts can be moved.");
	if (r.mailbox !== ctx.mailboxId) return notFound();
	if (!ctx.canWrite || (r.type === "contact" && r.id === DIRECTORY_BOOK)) return readOnly();
	const destination = ctx.request.headers.get("destination");
	const path = destination ? pathOfHref(destination, ctx.url.origin) : null;
	const target = path ? parseDavPath(path) : null;
	if (!target || target.type !== r.type || target.mailbox !== ctx.mailboxId) return text(502, "The destination must be another collection of yours.");
	if (target.type === "contact" && target.id === DIRECTORY_BOOK) return readOnly();
	const overwrite = (ctx.request.headers.get("overwrite") ?? "T").toUpperCase() !== "F";
	const result = await ctx.stub.calMoveItem(r.type, r.id, r.name, target.id, target.name, overwrite);
	if (result.status === "exists") return text(412, "Something is already at the destination.");
	if (result.status === "created" || result.status === "updated") {
		return new Response(null, { status: result.status === "created" ? 201 : 204, headers: { ETag: result.etag } });
	}
	return putAnswer(result, r.type);
}

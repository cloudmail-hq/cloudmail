/**
 * CalDAV and CardDAV end to end: a client's requests through the real router
 * (`workers/routes/dav.ts`), the real app-password sign-in over the real
 * `AuthStore`, and the real store (`workers/durableObject/calendar.ts`) over a
 * mailbox in `node:sqlite`.
 *
 * The request shapes are the ones Apple Calendar, Apple Contacts and
 * Thunderbird send at setup and on every sync.
 */

import { DatabaseSync } from "node:sqlite";
import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";
import { formatAppPassword, generateAppPassword } from "../shared/app-passwords";
import { sha256Hex } from "../workers/auth/crypto";
import type { AuthDeps } from "../workers/auth/middleware";
import { AuthStore, type AuthSql } from "../workers/auth/store-core";
import * as cal from "../workers/durableObject/calendar";
import type { DavStub } from "../workers/lib/dav/context";
import { parseXml, childEls, childEl, type XmlElement } from "../workers/lib/dav/xml";
import { clearEasAuthBlocks } from "../workers/lib/eas/auth";
import type { MailboxContext } from "../workers/lib/mailbox";
import { createDavRoutes } from "../workers/routes/dav";
import type { Env } from "../workers/types";
import { mailboxSqlite } from "./helpers/mailbox-sqlite";

const ORIGIN = "https://mail.example.com";
const SUPPORT = "support@example.com";
const NOW = Date.UTC(2026, 11, 1, 12, 0, 0);

function sqliteStore(): AuthStore {
	const db = new DatabaseSync(":memory:");
	const sql: AuthSql = {
		exec(query: string, ...bindings: unknown[]) {
			const rows = db.prepare(query).all(...(bindings as never[])) as unknown[];
			return { toArray: () => rows };
		},
	};
	const tx = <T>(fn: () => T): T => {
		db.exec("SAVEPOINT tx");
		try {
			const out = fn();
			db.exec("RELEASE tx");
			return out;
		} catch (e) {
			db.exec("ROLLBACK TO tx");
			db.exec("RELEASE tx");
			throw e;
		}
	};
	return new AuthStore(sql, tx);
}

/** The MailboxDO's calendar RPCs, over the real module. */
function davStub(ctx: DurableObjectState): DavStub {
	let n = 0;
	const id = () => `id-${++n}`;
	const now = () => NOW;
	return {
		calListCalendars: async () => cal.listCalendars(ctx, now()),
		calGetCalendar: async (i) => cal.getCalendar(ctx, i, now()),
		calCreateCalendar: async (i, input) => cal.createCalendar(ctx, i, input, now()),
		calUpdateCalendar: async (i, input) => cal.updateCalendar(ctx, i, input, now()),
		calDeleteCalendar: async (i) => cal.deleteCalendar(ctx, i, now()),
		calListBooks: async () => cal.listAddressBooks(ctx, now()),
		calGetBook: async (i) => cal.getAddressBook(ctx, i, now()),
		calCreateBook: async (i, input) => cal.createAddressBook(ctx, i, input, now()),
		calUpdateBook: async (i, input) => cal.updateAddressBook(ctx, i, input, now()),
		calDeleteBook: async (i) => cal.deleteAddressBook(ctx, i, now()),
		calListItems: async (k, c) => cal.listItems(ctx, k, c),
		calGetItems: async (k, c, names) => cal.getItems(ctx, k, c, names),
		calPutEvent: async (c, name, ics, pre) => cal.putEvent(ctx, c, name, ics, pre, now(), id()),
		calPutContact: async (c, name, v, pre) => cal.putContact(ctx, c, name, v, pre, now(), id()),
		calDeleteItem: async (k, c, name, pre) => cal.deleteItem(ctx, k, c, name, pre, now()),
		calMoveItem: async (k, f, name, t, tn, o) => cal.moveItemSafe(ctx, k, f, name, t, tn, o, now(), id()),
		calChanges: async (k, c, since, limit, initial) => cal.changesSince(ctx, k, c, since, limit, NOW, initial),
		calQueryEvents: async (c, from, to, uid) => cal.queryEvents(ctx, c, from, to, uid),
		calPatchDeadProps: async (k, i, changes) => cal.patchDeadProps(ctx, k, i, changes, now()),
	};
}

interface Harness {
	req: (method: string, path: string, body?: string, headers?: Record<string, string>) => Promise<Response>;
	xml: (res: Response) => Promise<XmlElement>;
	box: ReturnType<typeof mailboxSqlite>;
	password: string;
}

async function build(): Promise<Harness> {
	const store = sqliteStore();
	const owner = await store.createOwner({ email: "owner@example.com", name: "Olivia Owner", passwordHash: "x", now: NOW });
	if (!owner.ok) throw new Error("setup failed");
	const made = generateAppPassword((b) => crypto.getRandomValues(b));
	await store.createAppPassword({ id: made.id, userId: owner.user.id, name: "Mac", mailbox: SUPPORT, secretHash: await sha256Hex(made.secret), now: NOW });
	const settings = new Map<string, unknown>([[`mailboxes/${SUPPORT}.json`, { fromName: "Support Team" }], ["mailboxes/sales@example.com.json", { fromName: "Sales" }]]);
	const bucket = {
		head: async (k: string) => (settings.has(k) ? { key: k } : null),
		get: async (k: string) => (settings.has(k) ? { json: async () => settings.get(k) } : null),
		list: async ({ prefix = "" }: { prefix?: string } = {}) => ({ objects: [...settings.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })), truncated: false }),
	};
	const box = mailboxSqlite();
	const stub = davStub(box.ctx);
	const env = {
		BUCKET: bucket,
		DOMAINS: "example.com",
		AUTH_SECRET: "test-secret",
		AUTH_STORE: { idFromName: (n: string) => n, get: () => ({ listGroups: async () => [{ address: "team@example.com", name: "Team" }] }) },
	} as unknown as Env;
	const deps: AuthDeps = { getStore: () => store, now: () => NOW };
	const app = new Hono<MailboxContext>();
	app.route("/", createDavRoutes(deps, { getStub: () => stub }));
	app.all("*", (c) => c.text("fallthrough", 404));
	const executionCtx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
	const password = formatAppPassword(made.raw);
	const req: Harness["req"] = (method, path, body, headers = {}) =>
		Promise.resolve(
			app.fetch(
				new Request(`${ORIGIN}${path}`, {
					method,
					body: body ?? null,
					headers: { Authorization: `Basic ${btoa(`${SUPPORT}:${password}`)}`, ...headers },
				}),
				env,
				executionCtx,
			),
		);
	return { req, xml: async (res) => parseXml(await res.text()), box, password };
}

const PROPFIND_DISCOVERY = `<?xml version="1.0"?>
<A:propfind xmlns:A="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:R="urn:ietf:params:xml:ns:carddav">
  <A:prop><A:current-user-principal/><C:calendar-home-set/><R:addressbook-home-set/><A:resourcetype/></A:prop>
</A:propfind>`;

const EVENT = (uid: string, start = "20261210T100000Z", summary = "Planning") =>
	["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "BEGIN:VEVENT", `UID:${uid}`, "DTSTAMP:20261201T000000Z", `DTSTART:${start}`, "DURATION:PT1H", `SUMMARY:${summary}`, "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");

const CARD = (uid: string, fn: string, email: string) => ["BEGIN:VCARD", "VERSION:3.0", `UID:${uid}`, `FN:${fn}`, `EMAIL;TYPE=INTERNET:${email}`, "END:VCARD", ""].join("\r\n");

function hrefs(ms: XmlElement): string[] {
	return childEls(ms, "{DAV:}response").map((r) => childEl(r, "{DAV:}href")!.text);
}

function propText(ms: XmlElement, href: string, name: string): string | undefined {
	const response = childEls(ms, "{DAV:}response").find((r) => childEl(r, "{DAV:}href")!.text === href);
	for (const ps of childEls(response, "{DAV:}propstat")) {
		if (!childEl(ps, "{DAV:}status")!.text.includes("200")) continue;
		const p = childEl(childEl(ps, "{DAV:}prop"), name);
		if (p) return p.children.length ? (childEl(p, "{DAV:}href")?.text ?? p.children.map((c) => c.name).join(",")) : p.text;
	}
	return undefined;
}

describe("DAV sign-in and discovery", () => {
	beforeEach(() => clearEasAuthBlocks());

	it("redirects the well-known paths and refuses a request without an app password", async () => {
		const h = await build();
		const wk = await h.req("PROPFIND", "/.well-known/caldav");
		expect(wk.status).toBe(301);
		expect(wk.headers.get("location")).toBe("/dav/");
		const anon = await h.req("PROPFIND", "/dav/", PROPFIND_DISCOVERY, { Authorization: "" });
		expect(anon.status).toBe(401);
		expect(anon.headers.get("www-authenticate")).toContain("Basic");
		expect(anon.headers.get("dav")).toContain("calendar-access");
	});

	it("walks root → principal → homes the way Apple and Thunderbird do", async () => {
		const h = await build();
		const root = await h.xml(await h.req("PROPFIND", "/dav/", PROPFIND_DISCOVERY, { Depth: "0" }));
		expect(propText(root, "/dav/", "{DAV:}current-user-principal")).toBe(`/dav/principals/${SUPPORT}/`);
		const principal = await h.xml(await h.req("PROPFIND", `/dav/principals/${SUPPORT}/`, PROPFIND_DISCOVERY, { Depth: "0" }));
		expect(propText(principal, `/dav/principals/${SUPPORT}/`, "{urn:ietf:params:xml:ns:caldav}calendar-home-set")).toBe(`/dav/calendars/${SUPPORT}/`);
		expect(propText(principal, `/dav/principals/${SUPPORT}/`, "{urn:ietf:params:xml:ns:carddav}addressbook-home-set")).toBe(`/dav/addressbooks/${SUPPORT}/`);

		const home = await h.xml(await h.req("PROPFIND", `/dav/calendars/${SUPPORT}/`, PROPFIND_DISCOVERY, { Depth: "1" }));
		expect(hrefs(home)).toEqual([`/dav/calendars/${SUPPORT}/`, `/dav/calendars/${SUPPORT}/default/`]);
		expect(propText(home, `/dav/calendars/${SUPPORT}/default/`, "{DAV:}resourcetype")).toBe("{DAV:}collection,{urn:ietf:params:xml:ns:caldav}calendar");

		const books = await h.xml(await h.req("PROPFIND", `/dav/addressbooks/${SUPPORT}/`, PROPFIND_DISCOVERY, { Depth: "1" }));
		expect(hrefs(books)).toEqual([`/dav/addressbooks/${SUPPORT}/`, `/dav/addressbooks/${SUPPORT}/contacts/`, `/dav/addressbooks/${SUPPORT}/directory/`]);
	});

	it("does not show another mailbox's collections", async () => {
		const h = await build();
		expect((await h.req("PROPFIND", "/dav/calendars/sales@example.com/", PROPFIND_DISCOVERY, { Depth: "1" })).status).toBe(404);
		expect((await h.req("PUT", "/dav/calendars/sales@example.com/default/x.ics", EVENT("x"), { "Content-Type": "text/calendar" })).status).toBe(404);
	});
});

describe("CalDAV", () => {
	beforeEach(() => clearEasAuthBlocks());
	const C = `/dav/calendars/${SUPPORT}/default/`;

	it("PUT, GET with ETag, If-Match on update, and DELETE", async () => {
		const h = await build();
		const put = await h.req("PUT", `${C}a.ics`, EVENT("uid-a"), { "Content-Type": "text/calendar", "If-None-Match": "*" });
		expect(put.status).toBe(201);
		const etag = put.headers.get("etag")!;
		const again = await h.req("PUT", `${C}a.ics`, EVENT("uid-a"), { "Content-Type": "text/calendar", "If-None-Match": "*" });
		expect(again.status).toBe(412);
		const get = await h.req("GET", `${C}a.ics`);
		expect(get.status).toBe(200);
		expect(get.headers.get("etag")).toBe(etag);
		expect(await get.text()).toContain("UID:uid-a");
		expect((await h.req("PUT", `${C}a.ics`, EVENT("uid-a", undefined, "Moved"), { "If-Match": '"stale"' })).status).toBe(412);
		const upd = await h.req("PUT", `${C}a.ics`, EVENT("uid-a", undefined, "Moved"), { "If-Match": etag });
		expect(upd.status).toBe(204);
		expect(upd.headers.get("etag")).not.toBe(etag);
		expect((await h.req("DELETE", `${C}a.ics`, undefined, { "If-Match": etag })).status).toBe(412);
		expect((await h.req("DELETE", `${C}a.ics`)).status).toBe(204);
		expect((await h.req("GET", `${C}a.ics`)).status).toBe(404);
	});

	it("answers 304 to a weak or wildcard If-None-Match, and finds a UID with negate-condition no", async () => {
		const h = await build();
		const put = await h.req("PUT", `${C}w.ics`, EVENT("uid-w"), { "Content-Type": "text/calendar" });
		const etag = put.headers.get("etag")!;
		expect((await h.req("GET", `${C}w.ics`, undefined, { "If-None-Match": `W/${etag}` })).status).toBe(304);
		expect((await h.req("GET", `${C}w.ics`, undefined, { "If-None-Match": "*" })).status).toBe(304);
		await h.req("PUT", `${C}other.ics`, EVENT("uid-other"), { "Content-Type": "text/calendar" });
		const query = `<?xml version="1.0"?>
<C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <D:prop><D:getetag/></D:prop>
  <C:filter><C:comp-filter name="VCALENDAR"><C:comp-filter name="VEVENT">
    <C:prop-filter name="UID"><C:text-match negate-condition="no">uid-w</C:text-match></C:prop-filter>
  </C:comp-filter></C:comp-filter></C:filter>
</C:calendar-query>`;
		const res = await h.req("REPORT", C, query, { Depth: "1" });
		const body = await res.text();
		expect(body).toContain("w.ics");
		expect(body).not.toContain("other.ics");
	});

	it("refuses a second resource with the same UID, and bad data", async () => {
		const h = await build();
		await h.req("PUT", `${C}a.ics`, EVENT("same"));
		const clash = await h.req("PUT", `${C}b.ics`, EVENT("same"));
		expect(clash.status).toBe(403);
		expect(await clash.text()).toContain("no-uid-conflict");
		expect((await h.req("PUT", `${C}c.ics`, "not a calendar", { "Content-Type": "text/calendar" })).status).toBe(400);
	});

	it("answers calendar-query by time range, including a recurring series", async () => {
		const h = await build();
		await h.req("PUT", `${C}one.ics`, EVENT("one", "20261210T100000Z"));
		await h.req("PUT", `${C}far.ics`, EVENT("far", "20270610T100000Z"));
		const weekly = EVENT("weekly", "20260105T090000Z").replace("DURATION:PT1H", "DURATION:PT1H\r\nRRULE:FREQ=WEEKLY");
		await h.req("PUT", `${C}weekly.ics`, weekly);
		const query = `<?xml version="1.0"?>
<C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <D:prop><D:getetag/><C:calendar-data/></D:prop>
  <C:filter><C:comp-filter name="VCALENDAR"><C:comp-filter name="VEVENT">
    <C:time-range start="20261201T000000Z" end="20270101T000000Z"/>
  </C:comp-filter></C:comp-filter></C:filter>
</C:calendar-query>`;
		const res = await h.req("REPORT", C, query, { Depth: "1" });
		expect(res.status).toBe(207);
		const ms = await h.xml(res);
		expect(hrefs(ms).sort()).toEqual([`${C}one.ics`, `${C}weekly.ics`]);
		expect(propText(ms, `${C}one.ics`, "{urn:ietf:params:xml:ns:caldav}calendar-data")).toContain("UID:one");
	});

	it("serves calendar-multiget and reports missing hrefs", async () => {
		const h = await build();
		await h.req("PUT", `${C}one.ics`, EVENT("one"));
		const body = `<C:calendar-multiget xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><D:prop><D:getetag/><C:calendar-data/></D:prop>
<D:href>${C}one.ics</D:href><D:href>${C}gone.ics</D:href></C:calendar-multiget>`;
		const ms = await h.xml(await h.req("REPORT", C, body));
		expect(hrefs(ms)).toEqual([`${C}one.ics`, `${C}gone.ics`]);
		const gone = childEls(ms, "{DAV:}response")[1]!;
		expect(childEl(gone, "{DAV:}status")!.text).toContain("404");
	});

	it("tells sync-collection what changed and what was deleted since a token", async () => {
		const h = await build();
		const sync = (token: string) =>
			`<D:sync-collection xmlns:D="DAV:"><D:sync-token>${token}</D:sync-token><D:sync-level>1</D:sync-level><D:prop><D:getetag/></D:prop></D:sync-collection>`;
		await h.req("PUT", `${C}a.ics`, EVENT("a"));
		await h.req("PUT", `${C}b.ics`, EVENT("b"));
		const first = await h.xml(await h.req("REPORT", C, sync("")));
		expect(hrefs(first).sort()).toEqual([`${C}a.ics`, `${C}b.ics`]);
		const token = childEl(first, "{DAV:}sync-token")!.text;
		await h.req("DELETE", `${C}a.ics`);
		await h.req("PUT", `${C}c.ics`, EVENT("c"));
		const next = await h.xml(await h.req("REPORT", C, sync(token)));
		const byHref = Object.fromEntries(childEls(next, "{DAV:}response").map((r) => [childEl(r, "{DAV:}href")!.text, r]));
		expect(Object.keys(byHref).sort()).toEqual([`${C}a.ics`, `${C}c.ics`]);
		expect(childEl(byHref[`${C}a.ics`], "{DAV:}status")!.text).toContain("404");
		const nothing = await h.xml(await h.req("REPORT", C, sync(childEl(next, "{DAV:}sync-token")!.text)));
		expect(hrefs(nothing)).toEqual([]);
		const bogus = await h.req("REPORT", C, sync("https://cloudmail.invalid/sync/99999"));
		expect(bogus.status).toBe(403);
		expect(await bogus.text()).toContain("valid-sync-token");
	});

	it("makes a calendar with MKCALENDAR, renames it with PROPPATCH and moves an event into it", async () => {
		const h = await build();
		const mk = await h.req(
			"MKCALENDAR",
			`/dav/calendars/${SUPPORT}/work/`,
			`<C:mkcalendar xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:I="http://apple.com/ns/ical/"><D:set><D:prop><D:displayname>Work</D:displayname><I:calendar-color>#FF2968FF</I:calendar-color></D:prop></D:set></C:mkcalendar>`,
		);
		expect(mk.status).toBe(201);
		const patch = await h.req(
			"PROPPATCH",
			`/dav/calendars/${SUPPORT}/work/`,
			`<D:propertyupdate xmlns:D="DAV:" xmlns:X="urn:example"><D:set><D:prop><D:displayname>Work stuff</D:displayname><X:custom>kept</X:custom></D:prop></D:set></D:propertyupdate>`,
		);
		expect(patch.status).toBe(207);
		const ms = await h.xml(
			await h.req("PROPFIND", `/dav/calendars/${SUPPORT}/work/`, `<D:propfind xmlns:D="DAV:" xmlns:X="urn:example" xmlns:I="http://apple.com/ns/ical/"><D:prop><D:displayname/><X:custom/><I:calendar-color/></D:prop></D:propfind>`, { Depth: "0" }),
		);
		expect(propText(ms, `/dav/calendars/${SUPPORT}/work/`, "{DAV:}displayname")).toBe("Work stuff");
		expect(propText(ms, `/dav/calendars/${SUPPORT}/work/`, "{urn:example}custom")).toBe("kept");
		expect(propText(ms, `/dav/calendars/${SUPPORT}/work/`, "{http://apple.com/ns/ical/}calendar-color")).toBe("#FF2968");

		await h.req("PUT", `${C}m.ics`, EVENT("m"));
		const move = await h.req("MOVE", `${C}m.ics`, undefined, { Destination: `${ORIGIN}/dav/calendars/${SUPPORT}/work/m.ics` });
		expect(move.status).toBe(201);
		expect((await h.req("GET", `${C}m.ics`)).status).toBe(404);
		expect((await h.req("GET", `/dav/calendars/${SUPPORT}/work/m.ics`)).status).toBe(200);
	});

	it("refuses a DOCTYPE in a request body", async () => {
		const h = await build();
		const res = await h.req("PROPFIND", "/dav/", `<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "b">]><D:propfind xmlns:D="DAV:"><D:allprop/></D:propfind>`);
		expect(res.status).toBe(400);
	});
});

describe("CardDAV", () => {
	beforeEach(() => clearEasAuthBlocks());
	const B = `/dav/addressbooks/${SUPPORT}/contacts/`;

	it("stores a card as sent and serves addressbook-multiget", async () => {
		const h = await build();
		const card = CARD("ada", "Ada Lovelace", "ada@example.org");
		expect((await h.req("PUT", `${B}ada.vcf`, card, { "Content-Type": "text/vcard" })).status).toBe(201);
		expect(await (await h.req("GET", `${B}ada.vcf`)).text()).toBe(card);
		const body = `<C:addressbook-multiget xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav"><D:prop><D:getetag/><C:address-data/></D:prop><D:href>${B}ada.vcf</D:href></C:addressbook-multiget>`;
		const ms = await h.xml(await h.req("REPORT", B, body));
		expect(propText(ms, `${B}ada.vcf`, "{urn:ietf:params:xml:ns:carddav}address-data")).toContain("FN:Ada Lovelace");
		const row = h.box.db.prepare(`SELECT fn, emails FROM contacts WHERE uid = 'ada'`).get() as { fn: string; emails: string };
		expect(row.fn).toBe("Ada Lovelace");
		expect(JSON.parse(row.emails)[0].value).toBe("ada@example.org");
	});

	it("answers addressbook-query with a text match", async () => {
		const h = await build();
		await h.req("PUT", `${B}ada.vcf`, CARD("ada", "Ada Lovelace", "ada@example.org"));
		await h.req("PUT", `${B}alan.vcf`, CARD("alan", "Alan Turing", "alan@example.org"));
		const body = `<C:addressbook-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav"><D:prop><D:getetag/></D:prop>
<C:filter><C:prop-filter name="FN"><C:text-match match-type="contains">turing</C:text-match></C:prop-filter></C:filter></C:addressbook-query>`;
		expect(hrefs(await h.xml(await h.req("REPORT", B, body)))).toEqual([`${B}alan.vcf`]);
	});

	it("lists the directory read-only, with mailboxes and groups", async () => {
		const h = await build();
		const D = `/dav/addressbooks/${SUPPORT}/directory/`;
		const ms = await h.xml(await h.req("PROPFIND", D, `<D:propfind xmlns:D="DAV:"><D:prop><D:getetag/><D:current-user-privilege-set/></D:prop></D:propfind>`, { Depth: "1" }));
		expect(hrefs(ms).sort()).toEqual([D, `${D}sales@example.com.vcf`, `${D}support@example.com.vcf`, `${D}team@example.com.vcf`].sort());
		const privileges = (href: string) => {
			const response = childEls(ms, "{DAV:}response").find((r) => childEl(r, "{DAV:}href")!.text === href)!;
			const set = childEls(response, "{DAV:}propstat").map((ps) => childEl(childEl(ps, "{DAV:}prop"), "{DAV:}current-user-privilege-set")).find(Boolean)!;
			return childEls(set, "{DAV:}privilege").map((p) => p.children[0]!.name);
		};
		expect(privileges(D)).toEqual(["{DAV:}read", "{DAV:}read-current-user-privilege-set"]);
		const own = await h.xml(await h.req("PROPFIND", `/dav/addressbooks/${SUPPORT}/contacts/`, `<D:propfind xmlns:D="DAV:"><D:prop><D:current-user-privilege-set/></D:prop></D:propfind>`, { Depth: "0" }));
		const ownSet = childEl(childEl(childEl(childEls(own, "{DAV:}response")[0], "{DAV:}propstat"), "{DAV:}prop"), "{DAV:}current-user-privilege-set")!;
		expect(childEls(ownSet, "{DAV:}privilege").map((p) => p.children[0]!.name)).toContain("{DAV:}write");
		const card = await (await h.req("GET", `${D}sales@example.com.vcf`)).text();
		expect(card).toContain("FN:Sales");
		expect((await h.req("PUT", `${D}x.vcf`, CARD("x", "X", "x@example.com"))).status).toBe(403);
		expect((await h.req("DELETE", `${D}sales@example.com.vcf`)).status).toBe(403);
	});
});

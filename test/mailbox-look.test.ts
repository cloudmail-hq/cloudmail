import { DatabaseSync } from "node:sqlite";
import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EMPTY_LOOK, firstGraphemes, mergeLook, sniffLookImage } from "../shared/mailbox-look";
import { extractIcons, googleFaviconUrl, sniffFavicon } from "../shared/favicon";
import { findFavicon } from "../workers/routes/domains";
import { AuthStore, type AuthSql } from "../workers/auth/store-core";
import { MailboxLookStore } from "../workers/lib/mailbox-look-store";
import { forgetLook } from "../workers/lib/mailbox-looks";
import { purgeMailbox } from "../workers/lib/mailbox-purge";
import { DomainStore } from "../workers/lib/domain-store";
import { placePicture } from "~/lib/mailbox-image";
import { filterGroups, groupMailboxes, mailboxName } from "~/lib/mailbox-groups";

vi.mock("cloudflare:workers", () => ({
	DurableObject: class {},
	WorkerEntrypoint: class {},
	RpcTarget: class {},
	env: {},
	exports: {},
}));
vi.mock("cloudflare:email", () => ({ EmailMessage: class {} }));

const { app } = await import("../workers/index");

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

function stores() {
	const db = new DatabaseSync(":memory:");
	const sql: AuthSql = {
		exec: (query: string, ...bindings: unknown[]) => {
			const statement = db.prepare(query);
			const rows = /^\s*(SELECT|WITH|PRAGMA)|RETURNING/i.test(query)
				? statement.all(...(bindings as never[]))
				: (statement.run(...(bindings as never[])), []);
			return { toArray: () => rows };
		},
	} as never;
	const tx = <T,>(fn: () => T) => fn();
	const auth = new AuthStore(sql, tx as never);
	const domains = new DomainStore(sql, tx as never);
	const looks = new MailboxLookStore(sql);
	const rpc = new Proxy({}, {
		get: (_t, name: string) => async (...args: unknown[]) => {
			const target = name in looks ? looks : name in domains ? domains : auth;
			return (target as any)[name](...args);
		},
	});
	return { db, looks, AUTH_STORE: { idFromName: () => "global", get: () => rpc } };
}

describe("mergeLook", () => {
	const merge = (patch: object, from = EMPTY_LOOK) => mergeLook(from, patch as never);

	it("keeps what a patch leaves out, and clears with null", () => {
		const first = merge({ name: " Billing ", color: "#112233" });
		expect(first).toMatchObject({ ok: true, look: { name: "Billing", color: "#112233", kind: "auto" } });
		if (first.ok) expect(merge({ name: null }, first.look)).toMatchObject({ look: { name: null, color: "#112233" } });
	});

	it("needs an icon or text for a look that shows one", () => {
		expect(merge({ kind: "icon" }).ok).toBe(false);
		expect(merge({ kind: "text", text: "  " }).ok).toBe(false);
		expect(merge({ kind: "icon", icon: "rocket" }).ok).toBe(true);
	});

	it("counts an emoji as one character and refuses a pile of marks", () => {
		expect(merge({ kind: "text", text: "👩‍💻" })).toMatchObject({ ok: true, look: { text: "👩‍💻" } });
		expect(merge({ kind: "text", text: "ABC" }).ok).toBe(false);
		expect(merge({ kind: "text", text: `a${"\u0301".repeat(60)}` }).ok).toBe(false);
		expect(firstGraphemes("👩‍💻🚀x", 2)).toBe("👩‍💻🚀");
	});

	it("drops characters that hide or reorder text, and refuses a colour that is not one", () => {
		expect(merge({ name: "Pay\u202erolls\u0007" })).toMatchObject({ look: { name: "Payrolls" } });
		expect(merge({ color: "red;background:url(x)" }).ok).toBe(false);
	});
});

describe("pictures", () => {
	it("trusts the bytes, not a name", () => {
		expect(sniffLookImage(PNG)).toBe("image/png");
		expect(sniffLookImage(new TextEncoder().encode("<svg onload=alert(1)>"))).toBeNull();
		expect(sniffLookImage(new Uint8Array())).toBeNull();
	});

	it("fills the square or fits inside it, centred", () => {
		expect(placePicture(400, 200, 100, "fill")).toEqual({ x: -50, y: 0, w: 200, h: 100 });
		expect(placePicture(400, 200, 100, "fit")).toEqual({ x: 0, y: 25, w: 100, h: 50 });
	});
});

describe("names in lists", () => {
	it("shows and finds the internal name", () => {
		const boxes = [
			{ id: "a@x.example", email: "a@x.example", look: { name: "Refund desk" } },
			{ id: "b@x.example", email: "b@x.example", look: null },
		];
		expect(boxes.map(mailboxName)).toEqual(["Refund desk", "b"]);
		expect(filterGroups(groupMailboxes(boxes), "refund")[0].mailboxes).toEqual([boxes[0]]);
	});
});

describe("MailboxLookStore", () => {
	it("keeps no row for a mailbox with nothing chosen", () => {
		const { db, looks } = stores();
		looks.updateLook("A@x.example", { kind: "icon", icon: "star" }, 1);
		expect(Object.keys(looks.listLooks())).toEqual(["a@x.example"]);
		looks.updateLook("a@x.example", { kind: "auto" }, 2);
		expect((db.prepare("SELECT COUNT(*) AS n FROM mailbox_looks").get() as any).n).toBe(0);
	});

	it("keeps a domain's look apart from its mailboxes'", () => {
		const { looks } = stores();
		looks.updateLook("domain:acme.example", { kind: "icon", icon: "globe" }, 1);
		looks.updateLook("support@acme.example", { kind: "text", text: "S" }, 2);
		expect(Object.keys(looks.listDomainLooks())).toEqual(["domain:acme.example"]);
		expect(Object.keys(looks.listLooks())).toEqual(["support@acme.example"]);
		// Deleting the mailbox leaves the domain's look alone, and vice versa.
		looks.deleteLook("support@acme.example");
		expect(Object.keys(looks.listDomainLooks())).toEqual(["domain:acme.example"]);
	});

	it("reads what it can of a damaged row or one from a newer version", () => {
		const { db, looks } = stores();
		const put = (look: string) => db.prepare("INSERT OR REPLACE INTO mailbox_looks VALUES ('a@x.example', ?, 1)").run(look);
		put("not json");
		expect(looks.getLook("a@x.example")).toMatchObject({ kind: "auto", name: null });
		put(JSON.stringify({ name: "Desk", kind: "icon", icon: "hologram", color: 7 }));
		expect(looks.getLook("a@x.example")).toMatchObject({ kind: "auto", name: "Desk", icon: null, color: null });
	});
});

describe("/api/v1/mailboxes/:id/look", () => {
	const ADMIN = "owner@example.com";
	const VIEWER = "viewer@example.com";
	const BOX = "support@acme.com";
	let s: ReturnType<typeof stores>;
	let objects: Map<string, string | Uint8Array>;
	let waits: Promise<unknown>[];

	const env = () =>
		({
			AUTH_MODE: "access",
			ADMIN_EMAILS: ADMIN,
			DOMAINS: "acme.com",
			EMAIL_ADDRESSES: [],
			AUTH_STORE: s.AUTH_STORE,
			BUCKET: {
				head: async (k: string) => (objects.has(k) ? { key: k } : null),
				get: async (k: string) => {
					const v = objects.get(k);
					return v === undefined ? null : { body: v, json: async () => JSON.parse(String(v)), text: async () => String(v) };
				},
				put: async (k: string, v: string | Uint8Array) => void objects.set(k, v),
				delete: async (k: string | string[]) => void [k].flat().forEach((x) => objects.delete(x)),
				list: async (o: { prefix?: string }) => ({
					objects: [...objects.keys()].filter((k) => k.startsWith(o?.prefix ?? "")).map((key) => ({ key })),
					truncated: false,
				}),
			},
			MAILBOX: { idFromName: (n: string) => n, get: () => ({}) },
		}) as never;

	const call = async (who: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
		const outer = new Hono();
		outer.use("*", async (c, next) => {
			(c as any).set("accessIdentity", { kind: "user", id: who, subject: "s" });
			return next();
		});
		outer.route("/", app as never);
		const res = await outer.fetch(
			new Request(`https://mail.example.com${path}`, {
				method,
				headers: { "Sec-Fetch-Site": "same-origin", "Content-Type": "application/json", ...headers },
				body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
			}),
			env(),
			{ waitUntil: (p: Promise<unknown>) => void waits.push(p), passThroughOnException: () => undefined, props: {} } as never,
		);
		await Promise.all(waits);
		return res;
	};
	const look = `/api/v1/mailboxes/${encodeURIComponent(BOX)}/look`;
	const pictures = () => [...objects.keys()].filter((k) => k.startsWith("mailbox-looks/"));
	const listed = async (who: string) => ((await (await call(who, "GET", "/api/v1/mailboxes")).json()) as any[]).find((m) => m.id === BOX);

	beforeEach(() => {
		s = stores();
		waits = [];
		objects = new Map<string, string | Uint8Array>([
			[`mailboxes/${BOX}.json`, "{}"],
			["mailboxes/sales@acme.com.json", "{}"],
			[`access/users/${VIEWER}.json`, JSON.stringify({ id: VIEWER, role: "member", mailboxes: [{ id: BOX, role: "viewer" }] })],
		]);
	});

	it("changes the look, and everyone with the mailbox sees it in the list", async () => {
		expect((await listed(VIEWER)).look).toBeNull();
		const res = await call(ADMIN, "PUT", look, { name: "Front desk", kind: "icon", icon: "rocket", color: "#0F766E" });
		expect(res.status).toBe(200);
		expect((await listed(VIEWER)).look).toEqual({
			name: "Front desk", kind: "icon", icon: "rocket", text: null, color: "#0F766E", imageUrl: null,
		});
	});

	it("refuses someone who can only read, someone without the mailbox, and bad input", async () => {
		expect((await call(VIEWER, "PUT", look, { name: "x" })).status).toBe(403);
		expect((await call(VIEWER, "PUT", `${look}/image`, { content: b64(PNG) })).status).toBe(403);
		const other = look.replace("support", "sales");
		expect((await call(VIEWER, "GET", `${other}/image`)).status).toBe(403);
		expect((await call(ADMIN, "PUT", look, { kind: "image" })).status).toBe(400);
		expect((await call(ADMIN, "PUT", look, { imageUrl: "https://evil.example/x" })).status).toBe(400);
		expect((await call(ADMIN, "PUT", `${look}/image`, { content: b64(new TextEncoder().encode("<svg/>")) })).status).toBe(400);
		expect(pictures()).toEqual([]);
	});

	it("stores a picture, serves it to people with the mailbox, and deletes it when it is replaced", async () => {
		const first = (await (await call(ADMIN, "PUT", `${look}/image`, { content: b64(PNG) })).json()) as any;
		const res = await call(VIEWER, "GET", first.look.imageUrl);
		expect(res.status).toBe(200);
		expect(res.headers.get("Content-Type")).toBe("image/png");
		expect(res.headers.get("Cache-Control")).toBe("private, no-cache");
		const again = await call(VIEWER, "GET", first.look.imageUrl, undefined, { "If-None-Match": res.headers.get("ETag")! });
		expect(again.status).toBe(304);
		// The browser asks again each time, so losing access takes effect at once.
		objects.delete(`access/users/${VIEWER}.json`);
		expect((await call(VIEWER, "GET", first.look.imageUrl, undefined, { "If-None-Match": res.headers.get("ETag")! })).status).toBe(403);

		const second = (await (await call(ADMIN, "PUT", `${look}/image`, { content: b64(PNG) })).json()) as any;
		expect(second.look.imageUrl).not.toBe(first.look.imageUrl);
		expect(pictures()).toHaveLength(1);

		await call(ADMIN, "PUT", look, { name: "Still here" });
		expect(pictures()).toHaveLength(1);
		await call(ADMIN, "PUT", look, { kind: "auto" });
		expect(pictures()).toEqual([]);
		expect((await call(ADMIN, "GET", second.look.imageUrl)).status).toBe(404);
	});

	it("keeps the picture in use when two uploads run at once", async () => {
		await Promise.all([1, 2, 3].map(() => call(ADMIN, "PUT", `${look}/image`, { content: b64(PNG) })));
		const { look: now } = await listed(ADMIN);
		expect((await call(ADMIN, "GET", now.imageUrl)).status).toBe(200);
		expect(pictures()).toHaveLength(1);
	});

	it("answers 400 to a body that is not JSON", async () => {
		expect((await call(ADMIN, "PUT", look, "{oops")).status).toBe(400);
		expect((await call(ADMIN, "PUT", `${look}/image`, "{oops")).status).toBe(400);
	});

	it("leaves no picture behind when saving the look fails", async () => {
		vi.spyOn(s.looks, "setLookImage").mockImplementation(() => {
			throw new Error("storage down");
		});
		expect((await call(ADMIN, "PUT", `${look}/image`, { content: b64(PNG) })).status).toBe(500);
		expect(pictures()).toEqual([]);
	});

	it("stops a mailbox delete before any mail is gone when the look can't be removed", async () => {
		vi.spyOn(s.looks, "deleteLook").mockImplementation(() => {
			throw new Error("storage down");
		});
		const purge = vi.fn(async () => []);
		const broken = { ...(env() as object), MAILBOX: { idFromName: (n: string) => n, get: () => ({ purge }) } } as never;
		await expect(purgeMailbox(broken, BOX)).rejects.toThrow("storage down");
		expect(purge).not.toHaveBeenCalled();
		expect(objects.has(`mailboxes/${BOX}.json`)).toBe(true);
	});

	it("forgets a deleted mailbox's look", async () => {
		await call(ADMIN, "PUT", `${look}/image`, { content: b64(PNG) });
		await forgetLook(env(), BOX);
		expect(pictures()).toEqual([]);
		expect(s.looks.listLooks()).toEqual({});
	});
});

describe("favicons", () => {
	const fetcher = (map: Record<string, { status: number; type?: string; body: string | Uint8Array }>) =>
		(async (url: string | URL | Request) => {
			const hit = map[String(url)];
			if (!hit) return new Response("nope", { status: 404 });
			return new Response(typeof hit.body === "string" ? hit.body : hit.body.slice(), {
				status: hit.status,
				headers: hit.type ? { "content-type": hit.type } : {},
			});
		}) as typeof fetch;

	it("reads the icons a page declares, biggest first, raster before svg", () => {
		const html = `<html><head>
			<link rel="icon" type="image/svg+xml" href="/icon.svg">
			<link rel="icon" sizes="32x32" href="/favicon-32.png">
			<link rel="apple-touch-icon" sizes="180x180" href="/apple.png">
			<link rel="mask-icon" href="/mask.svg">
			<link rel="stylesheet" href="/style.css">
		</head></html>`;
		const icons = extractIcons(html, "https://acme.example/app/");
		expect(icons[0].href).toBe("https://acme.example/apple.png");
		expect(icons.map((i) => i.href)).toContain("https://acme.example/favicon-32.png");
		// The stylesheet and anything scriptable are not icons.
		expect(icons.some((i) => i.href.includes("style.css"))).toBe(false);
	});

	it("prefers the site's own declared picture over Google's copy", async () => {
		const html = `<link rel="icon" sizes="32x32" href="/favicon-32.png">`;
		const f = fetcher({
			"https://acme.example/": { status: 200, type: "text/html", body: html },
			"https://acme.example/favicon-32.png": { status: 200, type: "image/png", body: PNG },
		});
		const found = await findFavicon("acme.example", f);
		expect(found?.type).toBe("image/png");
	});

	it("never fetches an icon a page points at another host", async () => {
		const seen: string[] = [];
		const f = (async (url: string | URL | Request) => {
			seen.push(String(url));
			if (String(url) === "https://acme.example/") {
				return new Response(`<link rel="icon" href="https://evil.example/track.png">`, {
					status: 200,
					headers: { "content-type": "text/html" },
				});
			}
			return new Response("nope", { status: 404 });
		}) as typeof fetch;
		expect(await findFavicon("acme.example", f)).toBeNull();
		expect(seen).not.toContain("https://evil.example/track.png");
	});

	it("asks Google when the site doesn't answer, and keeps a real picture", async () => {
		const f = fetcher({
			[googleFaviconUrl("acme.example")]: { status: 200, type: "image/png", body: PNG },
		});
		const found = await findFavicon("acme.example", f);
		expect(found?.type).toBe("image/png");
	});

	it("follows Google's redirect to its image host, and no other host", async () => {
		const seen: string[] = [];
		const f = (async (url: string | URL | Request) => {
			seen.push(String(url));
			const u = String(url);
			if (u === googleFaviconUrl("acme.example")) {
				return new Response(null, { status: 301, headers: { location: "https://t3.gstatic.com/faviconV2?url=http://acme.example&size=128" } });
			}
			if (u.startsWith("https://t3.gstatic.com/")) return new Response(PNG, { status: 200, headers: { "content-type": "image/png" } });
			return new Response("nope", { status: 404 });
		}) as typeof fetch;
		const found = await findFavicon("acme.example", f);
		expect(found?.type).toBe("image/png");
		// A redirect to anywhere else is not followed.
		const withLocation = (async (url: string | URL | Request) => {
			if (String(url) === googleFaviconUrl("acme.example")) {
				return new Response(null, { status: 301, headers: { location: "https://evil.example/track.png" } });
			}
			return new Response("nope", { status: 404 });
		}) as typeof fetch;
		expect(await findFavicon("acme.example", withLocation)).toBeNull();
		const hostOf = (u: string) => new URL(u).hostname;
		expect(seen.every((u) => ["www.google.com", "t3.gstatic.com", "acme.example"].includes(hostOf(u)))).toBe(true);
	});

	it("never looks a private name up, outside or in", async () => {
		const seen: string[] = [];
		const f = (async (url: string | URL | Request) => {
			seen.push(String(url));
			return new Response("nope", { status: 404 });
		}) as typeof fetch;
		expect(await findFavicon("mail.internal", f)).toBeNull();
		expect(await findFavicon("192.168.1.1", f)).toBeNull();
		expect(seen).toEqual([]);
	});

	it("keeps a GIF as a GIF, and sniffs one from bytes", () => {
		const gif = Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0]);
		expect(sniffFavicon(gif)).toBe("image/gif");
		expect(sniffLookImage(gif)).toBe("image/gif");
	});
});


describe("a domain's look on the mailbox list", () => {
	it("rides on every mailbox of the domain, for anyone who can see them", async () => {
		const s = stores();
		s.looks.updateLook("domain:acme.com", { kind: "icon", icon: "globe", color: "#0369A1" }, 1);
		s.looks.updateLook("support@acme.com", { kind: "text", text: "S" }, 2);
		const rpc = new Proxy({}, { get: (_t, name: string) => async (...args: unknown[]) => (s.looks as any)[name](...args) });
		const env = {
			AUTH_MODE: "access",
			DOMAINS: "acme.com",
			EMAIL_ADDRESSES: [],
			AUTH_STORE: { idFromName: () => "global", get: () => rpc },
			BUCKET: {
				head: async () => ({ key: "x" }),
				get: async () => null,
				list: async (o: { prefix?: string }) => ({
					objects: ["mailboxes/support@acme.com.json", "mailboxes/sales@acme.com.json"]
						.filter((k) => k.startsWith(o?.prefix ?? ""))
						.map((key) => ({ key })),
					truncated: false,
				}),
			},
			MAILBOX: { idFromName: (n: string) => n, get: () => ({}) },
		} as never;
		const res = await app.request("/api/v1/mailboxes", {}, env);
		const rows = (await res.json()) as { id: string; look: unknown; domainLook: unknown }[];
		const domain = { name: null, kind: "icon", icon: "globe", text: null, color: "#0369A1", imageUrl: null };
		expect(rows.find((m) => m.id === "support@acme.com")).toMatchObject({ domainLook: domain });
		expect(rows.find((m) => m.id === "sales@acme.com")).toMatchObject({ look: null, domainLook: domain });
	});
});

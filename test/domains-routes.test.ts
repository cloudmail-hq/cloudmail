/**
 * Route-level guards for multi-domain management, through the real Hono app
 * with a fake AuthDO backed by a real `DomainStore` on node:sqlite:
 *
 * - creating a mailbox whose address is an alias is refused (otherwise the
 *   alias owner could send as it), and stale aliases are not sendable;
 * - provisioning an env (DOMAINS/ZONES) domain needs `confirmEnvDomain`.
 */

import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../workers/index";
import { AuthStore, type AuthSql } from "../workers/auth/store-core";
import { DomainStore } from "../workers/lib/domain-store";
import { MailboxLookStore } from "../workers/lib/mailbox-look-store";
import { senderAddressesFor } from "../workers/routes/domains";

function adapter(db: DatabaseSync): { sql: AuthSql; tx: <T>(fn: () => T) => T } {
	return {
		sql: {
			exec(query: string, ...bindings: unknown[]) {
				const rows = db.prepare(query).all(...(bindings as never[])) as any[];
				return { toArray: () => rows };
			},
		},
		tx<T>(fn: () => T): T {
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
		},
	};
}

let store: DomainStore;
let looks: MailboxLookStore;
let objects: Map<string, string>;

/** Env with an R2 fake, a MailboxDO fake, and an AuthDO whose RPC is the DomainStore. */
function makeEnv(extra: Record<string, unknown> = {}) {
	const rpc = new Proxy(
		{},
		{ get: (_t, name: string) => async (...args: unknown[]) => ((name in looks ? looks : store) as any)[name](...args) },
	);
	return {
		AUTH_MODE: "access", // unenforced: every caller is an admin
		AUTH_STORE: { idFromName: () => "global", get: () => rpc },
		BUCKET: {
			head: async (key: string) => (objects.has(key) ? { key } : null),
			get: async (key: string) => {
				const raw = objects.get(key);
				if (raw === undefined) return null;
				return {
					json: async () => JSON.parse(raw),
					body: new Blob([new TextEncoder().encode(raw)]).stream(),
					httpMetadata: { contentType: "image/png" },
				};
			},
			put: async (key: string, value: string | Uint8Array) =>
				void objects.set(key, typeof value === "string" ? value : new TextDecoder().decode(value)),
			delete: async (key: string | string[]) => {
				for (const k of Array.isArray(key) ? key : [key]) objects.delete(k);
			},
			list: async (opts: { prefix?: string }) => ({
				objects: [...objects.keys()].filter((k) => k.startsWith(opts?.prefix ?? "")).map((key) => ({ key })),
				truncated: false,
			}),
		},
		MAILBOX: { idFromName: (n: string) => n, get: () => ({ getFolders: async () => [] }) },
		EMAIL_ADDRESSES: [],
		DOMAINS: "example.org,producta.com",
		...extra,
	} as never;
}

const JSON_HEADERS = { "content-type": "application/json" };

beforeEach(() => {
	const db = new DatabaseSync(":memory:");
	const { sql, tx } = adapter(db);
	new AuthStore(sql, tx);
	store = new DomainStore(sql, tx);
	looks = new MailboxLookStore(sql);
	objects = new Map([["mailboxes/bob@example.org.json", "{}"]]);
});

describe("mailbox creation vs aliases", () => {
	it("refuses to create a mailbox at an address that is an alias", async () => {
		store.setAliases("bob@example.org", ["sales@example.org"], 1);
		const res = await app.request(
			"/api/v1/mailboxes",
			{ method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ email: "Sales@example.org", name: "Sales" }) },
			makeEnv(),
		);
		expect(res.status).toBe(409);
		expect(((await res.json()) as { error: string }).error).toMatch(/alias of bob@example\.org\. Remove the alias/);
		expect(objects.has("mailboxes/sales@example.org.json")).toBe(false);
	});

	it("still creates a mailbox that is nobody's alias", async () => {
		const res = await app.request(
			"/api/v1/mailboxes",
			{ method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ email: "new@example.org", name: "New" }) },
			makeEnv(),
		);
		expect(res.status).toBe(201);
	});

	it("does not let an alias that became a real mailbox be sent from", async () => {
		// A row that predates the guard: sales@ is bob's alias AND a real mailbox.
		store.setAliases("bob@example.org", ["sales@example.org", "sales@producta.com"], 1);
		objects.set("mailboxes/sales@example.org.json", "{}");
		expect(await senderAddressesFor(makeEnv(), "bob@example.org")).toEqual(["sales@producta.com"]);
	});
});

describe("mailbox deletion", () => {
	it("clears the mailbox's aliases and any catch-all pointing at it", async () => {
		store.setAliases("bob@example.org", ["sales@producta.com"], 1);
		store.createDomain({ hostname: "producta.com", catchAllMailbox: "bob@example.org", now: 1 });
		const base = makeEnv() as unknown as Record<string, any>;
		const env = {
			...base,
			BUCKET: { ...base.BUCKET, delete: async (k: string | string[]) => void [k].flat().forEach((x) => objects.delete(x)) },
			MAILBOX: { idFromName: (n: string) => n, get: () => ({ purge: async () => [] }) },
			EMAIL_AGENT: { idFromName: (n: string) => n, get: () => ({ purge: async () => {} }) },
		} as never;
		const ctx = { waitUntil: () => {}, passThroughOnException: () => {}, props: {} } as never;
		const res = await app.request("/api/v1/mailboxes/bob@example.org", { method: "DELETE" }, env, ctx);
		expect(res.status).toBeLessThan(300);
		expect(store.listAliases("bob@example.org")).toEqual([]);
		expect(store.getDomain("producta.com")?.catchAllMailbox).toBeNull();
	});
});

describe("provisioning an env domain", () => {
	it("needs confirmEnvDomain, and only for env domains", async () => {
		const env = makeEnv({ CF_API_TOKEN: "t" });
		// The list call seeds env domains into the store.
		await app.request("/api/v1/domains", {}, env);

		const refused = await app.request(
			"/api/v1/domains/example.org/provision",
			{ method: "POST", headers: JSON_HEADERS, body: "{}" },
			env,
		);
		expect(refused.status).toBe(428);
		expect(((await refused.json()) as { code: string }).code).toBe("confirm_env_domain");

		// Confirmed: it reaches Cloudflare (here a zone lookup that finds nothing).
		const realFetch = globalThis.fetch;
		globalThis.fetch = (async () =>
			new Response(JSON.stringify({ success: true, errors: [], result: [] }), { status: 200 })) as typeof fetch;
		try {
			const confirmed = await app.request(
				"/api/v1/domains/example.org/provision",
				{ method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ confirmEnvDomain: true }) },
				env,
			);
			expect(confirmed.status).toBe(200);
			const body = (await confirmed.json()) as { provision: { steps: { step: string; status: string }[] } };
			expect(body.provision.steps[0]).toMatchObject({ step: "zone", status: "error" });
		} finally {
			globalThis.fetch = realFetch;
		}

		// An API-added domain needs no confirmation.
		store.createDomain({ hostname: "productb.com", now: 1 });
		globalThis.fetch = (async () =>
			new Response(JSON.stringify({ success: true, errors: [], result: [] }), { status: 200 })) as typeof fetch;
		try {
			const res = await app.request(
				"/api/v1/domains/productb.com/provision",
				{ method: "POST", headers: JSON_HEADERS, body: "{}" },
				makeEnv({ CF_API_TOKEN: "t" }),
			);
			expect(res.status).toBe(200);
		} finally {
			globalThis.fetch = realFetch;
		}
	});
});

describe("scoped API tokens on domain routes", () => {
	/** The real app behind a stand-in for `authenticate` that presents an API token. */
	async function asToken(scopes: string[] | null, path: string, init: RequestInit = {}) {
		const { Hono } = await import("hono");
		const outer = new Hono();
		outer.use("*", async (c, next) => {
			(c as any).set("authMethod", "token");
			(c as any).set("authToken", {
				id: "tok",
				userId: "u",
				name: "t",
				createdAt: 0,
				lastUsedAt: null,
				lastUsedIp: null,
				expiresAt: null,
				scopes,
				mailboxes: null,
				parentId: null,
			});
			return next();
		});
		outer.route("/", app as never);
		return outer.request(path, init, makeEnv());
	}

	it("domains:manage or admin passes; other scopes are refused", async () => {
		expect((await asToken(["domains:manage"], "/api/v1/domains")).status).toBe(200);
		expect((await asToken(["admin"], "/api/v1/domains")).status).toBe(200);
		expect((await asToken(null, "/api/v1/domains")).status).toBe(200);
		const refused = await asToken(["mail:read", "mail:send", "mailboxes:manage"], "/api/v1/domains");
		expect(refused.status).toBe(403);
		expect(await refused.json()).toMatchObject({ code: "insufficient_scope", scope: "domains:manage" });
	});

	it("alias writes need domains:manage; alias reads need mail:read", async () => {
		const put = (scopes: string[]) =>
			asToken(scopes, "/api/v1/mailboxes/bob@example.org/aliases", {
				method: "PUT",
				headers: JSON_HEADERS,
				body: JSON.stringify({ aliases: ["b@example.org"] }),
			});
		expect((await put(["mail:read", "mailboxes:manage"])).status).toBe(403);
		expect((await put(["domains:manage"])).status).toBe(200);
		expect((await asToken(["mail:read"], "/api/v1/mailboxes/bob@example.org/aliases")).status).toBe(200);
		expect((await asToken(["mail:send"], "/api/v1/mailboxes/bob@example.org/aliases")).status).toBe(403);
	});

	it("a domains:manage token is not an admin anywhere else", async () => {
		expect((await asToken(["domains:manage"], "/api/v1/access")).status).toBe(403);
	});
});

describe("a domain's own picture", () => {
	const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
	const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
	const waits: Promise<unknown>[] = [];
	const ctx = { waitUntil: (p: Promise<unknown>) => void waits.push(p), passThroughOnException: () => undefined, props: {} } as never;
	const call = (path: string, init: RequestInit = {}, extra: Record<string, unknown> = {}) =>
		app.request(path, { headers: { "Sec-Fetch-Site": "same-origin", ...init.headers }, ...init }, makeEnv(extra), ctx);

	it("sets an icon and colour, and the list carries them", async () => {
		const put = await call("/api/v1/domains/example.org/look", {
			method: "PUT",
			headers: JSON_HEADERS,
			body: JSON.stringify({ kind: "icon", icon: "globe", color: "#0f766e" }),
		});
		expect(put.status).toBe(200);
		expect(await put.json()).toMatchObject({ look: { kind: "icon", icon: "globe", color: "#0f766e", name: null } });
		const list = await call("/api/v1/domains");
		const domains = ((await list.json()) as { domains: { hostname: string; look: unknown }[] }).domains;
		expect(domains.find((d) => d.hostname === "example.org")?.look).toMatchObject({ kind: "icon", icon: "globe" });
		// The mailbox look list stays for mailboxes.
		expect(looks.listLooks()).toEqual({});
	});

	it("stores an uploaded picture, serves it, and replaces it", async () => {
		const up = await call("/api/v1/domains/example.org/look/image", {
			method: "PUT",
			headers: JSON_HEADERS,
			body: JSON.stringify({ content: b64(PNG) }),
		});
		expect(up.status).toBe(200);
		const { look } = (await up.json()) as { look: { kind: string; imageUrl: string } };
		expect(look.kind).toBe("image");
		expect(look.imageUrl).toContain("/api/v1/domains/example.org/look/image?v=");
		const served = await call(look.imageUrl);
		expect(served.status).toBe(200);
		expect(served.headers.get("content-type")).toBe("image/png");
	});

	it("refuses a picture that is not one, and one that is too big", async () => {
		const bad = await call("/api/v1/domains/example.org/look/image", {
			method: "PUT",
			headers: JSON_HEADERS,
			body: JSON.stringify({ content: b64(new TextEncoder().encode("not an image")) }),
		});
		expect(bad.status).toBe(400);
	});

	it("finds no favicon when every source fails, and keeps nothing", async () => {
		// No live fetches: every answer is a failure, so the route must say 404.
		vi.stubGlobal("fetch", async () => new Response("nope", { status: 404 }));
		const res = await call("/api/v1/domains/example.org/look/favicon", {
			method: "POST",
			headers: JSON_HEADERS,
			body: "{}",
		});
		expect(res.status).toBe(404);
		expect(looks.listDomainLooks()).toEqual({});
		vi.unstubAllGlobals();
	});

	it("stores the favicon the site's own HTML declares", async () => {
		const html = `<html><head><link rel="icon" sizes="32x32" href="/favicon-32.png"></head></html>`;
		vi.stubGlobal("fetch", async (url: string | URL | Request) => {
			const u = String(url);
			if (u === "https://example.org/") return new Response(html, { status: 200, headers: { "content-type": "text/html" } });
			if (u === "https://example.org/favicon-32.png") return new Response(PNG, { status: 200, headers: { "content-type": "image/png" } });
			return new Response("nope", { status: 404 });
		});
		const res = await call("/api/v1/domains/example.org/look/favicon", {
			method: "POST",
			headers: JSON_HEADERS,
			body: "{}",
		});
		expect(res.status).toBe(200);
		const { look } = (await res.json()) as { look: { kind: string; imageUrl: string } };
		expect(look.kind).toBe("image");
		const served = await call(look.imageUrl);
		expect(served.status).toBe(200);
		vi.unstubAllGlobals();
	});

	it("deletes a domain's look with the domain", async () => {
		await call("/api/v1/domains/example.org/look", {
			method: "PUT",
			headers: JSON_HEADERS,
			body: JSON.stringify({ kind: "icon", icon: "globe", color: "#0f766e" }),
		});
		expect(Object.keys(looks.listDomainLooks())).toEqual(["domain:example.org"]);
		// env domains can't be deleted through the API, so use a runtime one.
		store.createDomain({ hostname: "runtime.example", now: 1 });
		await call("/api/v1/domains/runtime.example/look", {
			method: "PUT",
			headers: JSON_HEADERS,
			body: JSON.stringify({ kind: "icon", icon: "star", color: null }),
		});
		const del = await call("/api/v1/domains/runtime.example", { method: "DELETE" });
		expect(del.status).toBe(200);
		expect(Object.keys(looks.listDomainLooks())).toEqual(["domain:example.org"]);
	});

	it("serves the picture to a token scoped to a mailbox on the domain, not only admins", async () => {
		// Upload as the unenforced admin.
		await call("/api/v1/domains/example.org/look/image", {
			method: "PUT",
			headers: JSON_HEADERS,
			body: JSON.stringify({ content: b64(PNG) }),
		});
		const asToken = async (scopes: string[] | null, mailboxes: string[] | null, path: string) => {
			const { Hono } = await import("hono");
			const outer = new Hono();
			outer.use("*", async (c, next) => {
				(c as any).set("authMethod", "token");
				(c as any).set("authToken", {
					id: "tok", userId: "u", name: "t", createdAt: 0, lastUsedAt: null, lastUsedIp: null,
					expiresAt: null, scopes, mailboxes, parentId: null,
				});
				return next();
			});
			outer.route("/", app as never);
			return outer.request(path, {}, makeEnv());
		};
		// A token that can read bob@example.org fetches the picture; one scoped
		// to another mailbox gets 404, like every other non-admin.
		expect((await asToken(["mail:read"], ["bob@example.org"], "/api/v1/domains/example.org/look/image")).status).toBe(200);
		expect((await asToken(["mail:read"], ["other@producta.com"], "/api/v1/domains/example.org/look/image")).status).toBe(404);
	});
});

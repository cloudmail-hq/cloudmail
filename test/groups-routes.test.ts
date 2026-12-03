/** Group address API: admin-only, address and member validation, audit. */

import { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";
import { app } from "../workers/index";
import { groupDeps } from "../workers/routes/groups";
import type { MailGroup } from "../workers/lib/domain-store";
import type { Env } from "../workers/types";

const ADMIN = "boss@example.org";
const MEMBER = "alice@example.org";

function fakeBucket(initial: Record<string, unknown>) {
	const store = new Map<string, string>(Object.entries(initial).map(([k, v]) => [k, JSON.stringify(v)]));
	return {
		async head(key: string) {
			return store.has(key) ? { key } : null;
		},
		async get(key: string) {
			const raw = store.get(key);
			return raw === undefined ? null : { json: async () => JSON.parse(raw), text: async () => raw };
		},
		async put(key: string, value: string) {
			store.set(key, value);
		},
		async delete(key: string | string[]) {
			for (const k of Array.isArray(key) ? key : [key]) store.delete(k);
		},
		async list({ prefix = "" }: { prefix?: string } = {}) {
			return { objects: [...store.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })), truncated: false as const };
		},
		store,
	};
}

const original = groupDeps.store;
afterEach(() => {
	groupDeps.store = original;
});

function build(identity: string) {
	const groups = new Map<string, MailGroup>();
	groupDeps.store = () => ({
		listGroups: async () => [...groups.values()],
		getGroup: async (a) => groups.get(a) ?? null,
		putGroup: async (input, now) => {
			const g = { address: input.address, name: input.name, members: input.members, createdAt: groups.get(input.address)?.createdAt ?? now, updatedAt: now };
			groups.set(input.address, g);
			return g;
		},
		deleteGroup: async (a) => groups.delete(a),
		allAliases: async () => ({ "hello@example.org": "alice@example.org" }),
	});
	const bucket = fakeBucket({
		"mailboxes/alice@example.org.json": {},
		"mailboxes/bob@example.org.json": {},
		[`access/users/${MEMBER}.json`]: { id: MEMBER, role: "member", mailboxes: ["alice@example.org"] },
	});
	const env = {
		AUTH_MODE: "access",
		ADMIN_EMAILS: ADMIN,
		DOMAINS: "example.org",
		BUCKET: bucket,
		MAILBOX: { idFromName: (n: string) => ({ n }), get: () => ({}) },
	} as unknown as Env;
	const outer = new Hono();
	outer.use("*", async (c, next) => {
		c.set("accessIdentity" as never, { kind: "user", id: identity, subject: "s" } as never);
		return next();
	});
	outer.route("/", app);
	const request = (path: string, init: RequestInit = {}) =>
		outer.fetch(
			new Request(`https://mailer.example.org${path}`, {
				...init,
				headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin" },
			}),
			env,
			{ waitUntil: () => undefined, passThroughOnException: () => undefined } as unknown as ExecutionContext,
		);
	return { request, groups };
}

const put = (members: string[], name = "") => ({ method: "PUT", body: JSON.stringify({ name, members }) });
const path = (a: string) => `/api/v1/groups/${encodeURIComponent(a)}`;

describe("group addresses API", () => {
	it("an administrator creates, updates, lists and deletes a group", async () => {
		const { request, groups } = build(ADMIN);
		const created = await request(path("Team@Example.org"), put(["alice@example.org", "BOB@example.org"], "Team"));
		expect(created.status).toBe(201);
		expect(groups.get("team@example.org")?.members).toEqual(["alice@example.org", "bob@example.org"]);
		expect((await request(path("team@example.org"), put(["bob@example.org"]))).status).toBe(200);
		const list = (await (await request("/api/v1/groups")).json()) as { groups: MailGroup[] };
		expect(list.groups.map((g) => g.address)).toEqual(["team@example.org"]);
		expect((await request(path("team@example.org"), { method: "DELETE" })).status).toBe(204);
		expect((await request(path("team@example.org"), { method: "DELETE" })).status).toBe(404);
	});

	it("refuses a member", async () => {
		const { request } = build(MEMBER);
		expect((await request("/api/v1/groups")).status).toBe(403);
		expect((await request(path("team@example.org"), put(["alice@example.org"]))).status).toBe(403);
	});

	it("refuses an address that is a mailbox, an alias, or off this deployment's domains", async () => {
		const { request } = build(ADMIN);
		expect((await request(path("alice@example.org"), put(["bob@example.org"]))).status).toBe(409);
		expect((await request(path("hello@example.org"), put(["bob@example.org"]))).status).toBe(409);
		expect((await request(path("team@elsewhere.com"), put(["bob@example.org"]))).status).toBe(400);
		expect((await request(path("not-an-address"), put(["bob@example.org"]))).status).toBe(400);
	});

	it("refuses members that are not mailboxes here, and an empty list", async () => {
		const { request } = build(ADMIN);
		const res = await request(path("team@example.org"), put(["alice@example.org", "stranger@gmail.com"]));
		expect(res.status).toBe(400);
		expect(((await res.json()) as { error: string }).error).toContain("stranger@gmail.com");
		expect((await request(path("team@example.org"), put([]))).status).toBe(400);
	});
});

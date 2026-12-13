/**
 * `page`/`limit` query parameters reach SQLite LIMIT/OFFSET, which rejects a
 * non-integer with "datatype mismatch". `?limit=10.5` used to be passed through
 * as a float and the list or search request failed with a 500.
 */
import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import { app } from "../workers/index";
import type { Env } from "../workers/types";

const ADMIN = "owner@example.org";
const SUPPORT = "support@example.org";

function build() {
	const seen: Record<string, unknown>[] = [];
	const stub = {
		getEmails: async (o: Record<string, unknown>) => { seen.push(o); return []; },
		countEmails: async () => 0,
		searchEmails: async (o: Record<string, unknown>) => { seen.push(o); return []; },
		countSearchResults: async () => 0,
	};
	const bindings = {
		ADMIN_EMAILS: ADMIN,
		DOMAINS: "example.org",
		BUCKET: { head: async () => ({}), get: async () => null, put: async () => {}, list: async () => ({ objects: [], truncated: false }) },
		MAILBOX: { idFromName: (name: string) => ({ name }), get: () => stub },
	} as unknown as Env;
	const outer = new Hono();
	outer.use("*", async (c, next) => {
		c.set("accessIdentity", { kind: "user", id: ADMIN, subject: "uuid-1" });
		return next();
	});
	outer.route("/", app);
	const ctx = { waitUntil: () => undefined, passThroughOnException: () => undefined } as unknown as ExecutionContext;
	const get = (path: string) =>
		Promise.resolve(outer.fetch(new Request(`https://mailer.example.org/api/v1/mailboxes/${SUPPORT}${path}`, { headers: { "Sec-Fetch-Site": "same-origin" } }), bindings, ctx));
	return { get, seen };
}

describe("integer list parameters", () => {
	it("passes integers to the mailbox for the message list", async () => {
		const { get, seen } = build();
		const res = await get("/emails?folder=inbox&page=2.7&limit=10.5");
		expect(res.status).toBe(200);
		expect(seen[0]).toMatchObject({ page: 2, limit: 10 });
	});

	it("passes integers to the mailbox for search", async () => {
		const { get, seen } = build();
		const res = await get("/search?query=x&page=1.5&limit=Infinity");
		expect(res.status).toBe(200);
		expect(seen[0]).toMatchObject({ page: 1, limit: undefined });
	});
});

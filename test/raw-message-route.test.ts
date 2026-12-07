/**
 * GET /api/v1/mailboxes/:id/emails/:emailId/original through the real app:
 * the stored bytes as `message/rfc822`, 404 when none is stored, and 403 when
 * the message has a blocked part (its original would carry the executable the
 * attachment route refuses).
 */

import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { app } from "../workers/index";
import type { Env } from "../workers/types";

const ADMIN = "owner@example.org";
const MB = "support@example.org";
const RAW = new TextEncoder().encode("From: a@b.example\r\nSubject: hi\r\n\r\nbody\r\n");

function build(stub: { rawSize: number | null; blocked: boolean }) {
	const objects = new Map<string, unknown>([
		[`mailboxes/${MB}.json`, JSON.stringify({ fromName: "Support" })],
		["raw/e1.eml", RAW],
	]);
	const bucket = {
		async head(key: string) {
			return objects.has(key) ? { key } : null;
		},
		async get(key: string) {
			const v = objects.get(key);
			if (v === undefined) return null;
			if (v instanceof Uint8Array) return { body: new Blob([v]).stream(), size: v.byteLength };
			return { json: async () => JSON.parse(v as string) };
		},
		async list() {
			return { objects: [], truncated: false as const };
		},
	};
	const env = {
		ADMIN_EMAILS: ADMIN,
		DOMAINS: "example.org",
		BUCKET: bucket,
		MAILBOX: {
			idFromName: (name: string) => ({ name }),
			get: () => ({
				originalInfo: async () => ({ size: stub.rawSize, subject: "Q3 budget: final" }),
				hasBlockedAttachment: async () => stub.blocked,
			}),
		},
	} as unknown as Env;
	const outer = new Hono();
	outer.use("*", async (c, next) => {
		c.set("accessIdentity", { kind: "user", id: ADMIN, subject: "uuid-1" });
		return next();
	});
	outer.route("/", app);
	const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
	return () =>
		outer.fetch(new Request(`https://mailer.example.org/api/v1/mailboxes/${MB}/emails/e1/original`), env, ctx);
}

describe("GET …/emails/:id/original", () => {
	it("serves the stored bytes as a download", async () => {
		const res = await build({ rawSize: RAW.byteLength, blocked: false })();
		expect(res.status).toBe(200);
		expect(res.headers.get("Content-Type")).toBe("message/rfc822");
		expect(res.headers.get("Content-Disposition")).toBe('attachment; filename="Q3_budget_final.eml"');
		expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
		expect(new Uint8Array(await res.arrayBuffer())).toEqual(RAW);
	});

	it("answers 404 when no original is stored", async () => {
		const res = await build({ rawSize: null, blocked: false })();
		expect(res.status).toBe(404);
		expect(await res.json()).toMatchObject({ stored_original: false });
	});

	it("refuses a message with a blocked part", async () => {
		const res = await build({ rawSize: RAW.byteLength, blocked: true })();
		expect(res.status).toBe(403);
		expect(await res.json()).toMatchObject({ blocked: true });
	});
});

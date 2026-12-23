/**
 * Queueing a message twice with one Idempotency-Key, through the real route.
 *
 * The key replays an answer that was kept. When the first request was cut off
 * after it had queued the message, no answer was kept, and the repeat used to
 * queue a second copy.
 */
import { DatabaseSync } from "node:sqlite";
import { beforeEach, expect, it, vi } from "vitest";
import {
	IDEMPOTENCY_INDEX_SQL,
	IDEMPOTENCY_TABLE_SQL,
	beginIdempotent,
	completeIdempotent,
	releaseIdempotent,
} from "../workers/lib/idempotency-store";
import { sendRejectionFor } from "../workers/lib/email-helpers";
import { ADMIN, SUPPORT, as, json, makeHarness } from "./fixtures/ai-gateway/harness";

vi.mock("../workers/lib/email-helpers", async (original) => {
	const real = await original<typeof import("../workers/lib/email-helpers")>();
	return { ...real, sendRejectionFor: vi.fn(real.sendRejectionFor) };
});

const URL = `/api/v1/mailboxes/${encodeURIComponent(SUPPORT)}/scheduled-sends`;
const HOUR = 3_600_000;

let h: ReturnType<typeof makeHarness>;
let rows: Map<string, { sendAt: string; queuedAt: number; stopped?: boolean }>;
let failing: Set<string>;
let destroyed: string[];

beforeEach(() => {
	vi.spyOn(console, "error").mockImplementation(() => {});
	h = makeHarness();
	h.bucket.store.set(`mailboxes/${SUPPORT}.json`, { body: "{}", etag: "s" });
	rows = new Map();
	failing = new Set();
	destroyed = [];
	const db = new DatabaseSync(":memory:");
	db.exec(IDEMPOTENCY_TABLE_SQL);
	db.exec(IDEMPOTENCY_INDEX_SQL);
	const sql = { exec: (q: string, ...b: unknown[]) => ({ toArray: () => db.prepare(q).all(...(b as never[])) as never[] }) };
	const methods: Record<string, (...args: never[]) => unknown> = {
		idempotencyBegin: (i: never) => beginIdempotent(sql, { ...(i as object), now: Date.now() } as never),
		idempotencyComplete: (i: never) => completeIdempotent(sql, { ...(i as object), now: Date.now() } as never),
		idempotencyRelease: (i: never) => releaseIdempotent(sql, i),
		queuedSend: (id: string) => rows.get(id) ?? null,
		createScheduledEmail: (email: { id: string }, _files: unknown, sendAt: string) => {
			if (rows.has(email.id)) throw new Error("UNIQUE constraint failed: emails.id");
			rows.set(email.id, { sendAt, queuedAt: Date.now() });
		},
		getEmailByRef: () => ({ id: "mail-1", folder_id: "inbox", message_id: "m1@shop.example.com", thread_id: "t1" }),
		markThreadRead: () => undefined,
		destroySupersededDraft: (id: string) => {
			destroyed.push(id);
			return { deleted: 1, attachmentKeys: [] };
		},
	};
	const stub = new Proxy({}, {
		get: (_t, name: string) =>
			name === "then"
				? undefined
				: async (...args: never[]) => {
						if (failing.delete(name)) throw new Error(`${name} was cut off`);
						return methods[name]?.(...args);
					},
	});
	h.env.MAILBOX = { idFromName: (n: string) => n, get: () => stub };
});

const queue = (key: string | null, body: object = {}) =>
	as(ADMIN, h.env, { kind: "session" })(URL, {
		method: "POST",
		body: { to: "jo@shop.example.com", from: SUPPORT, subject: "Hi", html: "<p>Hi</p>", delay_seconds: 30, supersedes_draft_id: "d1", ...body },
		headers: key ? { "Idempotency-Key": key } : {},
	});

it("queues one message for one key, also when the first request was cut off before its answer was kept", async () => {
	failing.add("idempotencyComplete");
	const first = await queue("k1");
	expect(first.status).toBe(201);
	const { id, send_at } = (await json(first)) as { id: string; send_at: string };
	expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

	// The reservation of the lost request runs out after two minutes.
	vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 3 * 60_000 });
	const again = await queue("k1");
	vi.useRealTimers();
	expect(again.status).toBe(201);
	expect(again.headers.get("Idempotent-Replayed")).toBe("true");
	expect(await json(again)).toMatchObject({ id, send_at, status: "scheduled", superseded_draft: true });
	expect(rows.size).toBe(1);
	expect(destroyed).toEqual(["d1", "d1"]);
});

/** Queue once, with the answer lost; then `change` something, and repeat it three minutes later. */
async function repeatAfter(change: (id: string) => void) {
	failing.add("idempotencyComplete");
	const { id } = (await json(await queue("k1"))) as { id: string };
	change(id);
	vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 3 * 60_000 });
	const again = await queue("k1");
	vi.useRealTimers();
	return { id, again };
}

it("a message that was stopped meanwhile is not sent after all by a repeat of its request", async () => {
	const { again } = await repeatAfter((id) => rows.set(id, { sendAt: "", queuedAt: Date.now(), stopped: true }));
	expect(again.status).toBe(409);
	expect(await json(again)).toMatchObject({ code: "send_cancelled" });
	expect(rows.size).toBe(1);
});

it("a repeat finds its message before the checks of a new one, which may have changed", async () => {
	const refuse = { status: 400, body: { error: "This domain can't send now." } } as never;
	const { id, again } = await repeatAfter(() => vi.mocked(sendRejectionFor).mockResolvedValueOnce(refuse));
	expect(again.status).toBe(201);
	expect(await json(again)).toMatchObject({ id });
	// A new message does meet them.
	expect((await queue("k2")).status).toBe(400);
});

it("queues again for another key, another message, no key, or the same key a day later", async () => {
	const ids = new Set<string>();
	for (const [key, body] of [["k1", {}], ["k2", {}], ["k3", { subject: "Other" }], [null, {}], [null, {}]] as const) {
		ids.add(((await json(await queue(key, body))) as { id: string }).id);
	}
	expect(ids.size).toBe(5);
	vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 25 * HOUR });
	const later = await queue("k1");
	vi.useRealTimers();
	expect(later.status).toBe(201);
	expect(rows.size).toBe(6);
});

it("a message that is queued is answered as queued, although its conversation could not be marked read", async () => {
	failing.add("markThreadRead");
	failing.add("destroySupersededDraft");
	const res = await queue("k1", { reply_to_email_id: "mail-1" });
	expect(res.status).toBe(201);
	expect(await json(res)).toMatchObject({ superseded_draft: false });
	expect(failing.size).toBe(0);
	expect(rows.size).toBe(1);
});

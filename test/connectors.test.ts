/**
 * Phase 2a integrations: the Discord adapter, the connection registry, and a
 * real ConnectorDO on node:sqlite with its seams (registry, fetch, owner check)
 * faked. Covers dedup, rate limits, a refused credential pausing the
 * connection, held jobs parking instead of re-arming the alarm, resume, the
 * host and mailbox checks at send time, and a deleted connection.
 */

import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
	DurableObject: class {
		constructor(
			protected ctx: unknown,
			protected env: unknown,
		) {}
	},
}));

import { ADAPTERS, checkAdapterSecret, isConnectionId, secretHint, type Connection, type NotifyEvent } from "../shared/adapters";
import { discordAdapter } from "../workers/lib/adapters/discord";
import { retryAfterMs } from "../workers/lib/adapters";
import { ConnectionStore } from "../workers/lib/connections-store";
import { WebhookStore } from "../workers/lib/webhooks-store";
import { ConnectorDO, ERROR_RETRY_MS, LOCKED_RETRY_MS, PAIR_FIRST_REASON, PARK_RECHECK_MS, UNREADABLE_SECRET_REASON, type ConnectionRegistry } from "../workers/lib/connector-do";
import { adapterHostAllowed, cleanConnectionOptions, connectionSecretHint } from "../shared/adapters";
import { slackAdapter, slackEscape } from "../workers/lib/adapters/slack";
import { chatsFromUpdates, telegramAdapter } from "../workers/lib/adapters/telegram";
import { teamsAdapter } from "../workers/lib/adapters/teams";
import { ntfyAdapter, ntfyTarget } from "../workers/lib/adapters/ntfy";
import { openConnectionSecret, sealConnectionSecret } from "../workers/lib/connection-secrets";
import { Hono } from "hono";
import { connectionRoutes } from "../workers/routes/connections";

afterEach(() => {
	vi.restoreAllMocks();
});

function durableSql(db: DatabaseSync) {
	const exec = (query: string, ...bindings: unknown[]) => {
		const trimmed = query.trim();
		const stmt = db.prepare(trimmed);
		// StatementSync.columns() is Node 22.16+; older Node classifies by keyword
		// (this file sends no INSERT ... RETURNING).
		const returnsRows =
			typeof (stmt as { columns?: () => unknown[] }).columns === "function"
				? stmt.columns().length > 0
				: /^(select|pragma|with)\b/i.test(trimmed);
		let rows: Record<string, unknown>[] = [];
		let written = 0;
		if (returnsRows) rows = stmt.all(...(bindings as never[])) as Record<string, unknown>[];
		else if (bindings.length === 0 && /;\s*\S/.test(trimmed)) db.exec(trimmed);
		else written = Number(stmt.run(...(bindings as never[])).changes);
		return {
			toArray: () => rows,
			one: () => rows[0],
			rowsRead: rows.length,
			rowsWritten: written,
			[Symbol.iterator]: () => rows[Symbol.iterator](),
		};
	};
	return { exec, databaseSize: 0 };
}

const HOOK = "https://discord.com/api/webhooks/123456789/abc-DEF_123";
const CON = `con_${"a".repeat(24)}`;

const EVENT: NotifyEvent = {
	mailbox: "support@acme.com",
	emailId: "e1",
	rule: "Urgent",
	subject: "Order 7 @everyone",
	from: "jo@shop.example.com",
	fromName: "Jo",
	snippet: "Hello   there",
	receivedAt: "2026-12-19T10:00:00.000Z",
	link: "https://mail.acme.com/mail/support%40acme.com?m=e1",
};

// ── Adapter and catalogue ──────────────────────────────────────────

describe("Discord adapter", () => {
	it("accepts a channel webhook URL and nothing else", () => {
		expect(checkAdapterSecret("discord", ` ${HOOK} `)).toEqual({ ok: true, secret: HOOK });
		expect(checkAdapterSecret("discord", "https://discordapp.com/api/v10/webhooks/1/x").ok).toBe(true);
		for (const bad of [
			"",
			"not a url",
			"http://discord.com/api/webhooks/1/x",
			"https://evil.example/api/webhooks/1/x",
			"https://discord.com.evil.example/api/webhooks/1/x",
			"https://discord.com/api/users/@me",
			"https://discord.com/api/webhooks/abc/x",
		]) {
			expect(checkAdapterSecret("discord", bad).ok, bad).toBe(false);
		}
		expect(ADAPTERS.discord.label).toBe("Discord");
		expect(secretHint(HOOK)).toBe("…_123");
		expect(isConnectionId(CON)).toBe(true);
		expect(isConnectionId("con_xyz")).toBe(false);
	});

	it("renders one embed with no pings, waiting for Discord's answer", async () => {
		const request = discordAdapter.render(EVENT, HOOK);
		expect(request.method).toBe("POST");
		expect(new URL(request.url).searchParams.get("wait")).toBe("true");
		const body = (await request.json()) as {
			content: string;
			allowed_mentions: { parse: string[] };
			embeds: { title: string; url: string; description: string; fields: { name: string; value: string }[] }[];
		};
		expect(body.content).toBe("");
		expect(body.allowed_mentions).toEqual({ parse: [] });
		expect(body.embeds[0]!.title).toBe("Order 7 @everyone");
		expect(body.embeds[0]!.url).toBe(EVENT.link);
		expect(body.embeds[0]!.description).toBe("Hello there");
		expect(body.embeds[0]!.fields.map((f) => f.name)).toEqual(["From", "Mailbox", "Rule"]);
		expect(body.embeds[0]!.fields[0]!.value).toBe("Jo <jo@shop.example.com>");
	});

	it("never sends empty embed text, which Discord refuses", async () => {
		const request = discordAdapter.render({ ...EVENT, snippet: "  ", from: "", fromName: null }, HOOK);
		const body = (await request.json()) as { embeds: { description: string; fields: { value: string }[] }[] };
		expect(body.embeds[0]!.description).toBe("(no text)");
		expect(body.embeds[0]!.fields[0]!.value).toBe("(unknown sender)");
	});

	it("clips long text to Discord's limits", async () => {
		const request = discordAdapter.render({ ...EVENT, subject: "x".repeat(400), snippet: "y".repeat(2000) }, HOOK);
		const body = (await request.json()) as { embeds: { title: string; description: string }[] };
		expect(body.embeds[0]!.title.length).toBe(256);
		expect(body.embeds[0]!.description.length).toBe(600);
	});

	it("classifies Discord's answers", () => {
		const h = new Headers();
		expect(discordAdapter.classify(200, h, '{"id":"m1"}')).toEqual({ kind: "ok", remoteId: "m1" });
		expect(discordAdapter.classify(204, h, "")).toEqual({ kind: "ok", remoteId: null });
		expect(discordAdapter.classify(429, h, '{"retry_after":2.5}')).toMatchObject({ kind: "retry", retryAfterMs: 2500 });
		expect(discordAdapter.classify(429, new Headers({ "retry-after": "3" }), "slow down")).toMatchObject({ kind: "retry", retryAfterMs: 3000 });
		for (const s of [401, 403, 404]) expect(discordAdapter.classify(s, h, "").kind).toBe("auth");
		for (const s of [400, 413]) expect(discordAdapter.classify(s, h, "bad").kind).toBe("reject");
		expect(discordAdapter.classify(502, h, "")).toMatchObject({ kind: "retry", retryAfterMs: null });
		expect(retryAfterMs("abc")).toBeNull();
	});
});

// ── Registry ───────────────────────────────────────────────────────

function registry(installed = true) {
	const db = new DatabaseSync(":memory:");
	const sql = durableSql(db);
	const tx = <T>(fn: () => T) => fn();
	new WebhookStore(sql as never, tx);
	const store = new ConnectionStore(sql as never, tx);
	if (installed) store.install("discord", "admin", 0);
	return store;
}

const input = (id: string, mailboxes: string[] | null = ["support@acme.com"]) => ({
	id,
	adapter: "discord" as const,
	name: "#support",
	mailboxes,
	secretCt: "sealed",
	secretHint: "…_123",
	createdBy: "u1",
	createdByKind: "user" as const,
	now: 1000,
});

describe("ConnectionStore", () => {
	it("installs, creates, pauses, resumes on a new credential, and uninstalls with its connections", () => {
		const store = registry(false);
		expect(store.installedAdapters()).toEqual([]);
		store.install("discord", "admin", 1);
		store.install("discord", "admin", 2);
		expect(store.installedAdapters()).toEqual(["discord"]);

		const c = store.create(input(CON));
		expect(c).toMatchObject({ id: CON, adapter: "discord", mailboxes: ["support@acme.com"], status: "active", secretHint: "…_123" });
		expect(JSON.stringify(c)).not.toContain("sealed");
		expect(store.forDelivery(CON)).toMatchObject({ secretCt: "sealed", owner: { id: "u1", kind: "user" }, installed: true });

		expect(store.pause(CON, "Discord answered 401", 5)).toBe(true);
		expect(store.pause(CON, "again", 6)).toBe(false);
		expect(store.update(CON, { name: "#ops", now: 7 })).toMatchObject({ name: "#ops", status: "paused" });
		expect(store.update(CON, { secretCt: "new", secretHint: "…_999", now: 8 })).toMatchObject({ status: "active", pausedReason: null, secretHint: "…_999" });
		expect(store.update(CON, { mailboxes: null, now: 9 })!.mailboxes).toBeNull();

		expect(store.uninstall("discord")).toEqual([CON]);
		expect(store.list()).toEqual([]);
		expect(store.installedAdapters()).toEqual([]);
	});

	it("refuses a connection for an adapter removed meanwhile, and an update to a changed connection", () => {
		const store = registry(false);
		expect(() => store.create(input(CON))).toThrow(/not installed/);
		store.install("discord", "admin", 1);
		const c = store.create(input(CON));
		store.update(CON, { name: "#ops", now: 9000 });
		expect(() => store.update(CON, { secretCt: "x", now: 9500, ifUpdatedAt: c.updatedAt })).toThrow(/changed meanwhile/);
		// Two writes in the same millisecond still move the revision.
		const r1 = store.update(CON, { name: "#a", now: 20_000 })!;
		const r2 = store.update(CON, { name: "#b", now: 20_000 })!;
		expect(r2.updatedAt > r1.updatedAt).toBe(true);
		expect(() => store.update(CON, { name: "#c", now: 20_000, ifUpdatedAt: r1.updatedAt })).toThrow(/changed meanwhile/);
		expect(() => store.adopt(CON, { id: "admin", kind: "user" }, 21_000, r1.updatedAt)).toThrow(/changed meanwhile/);
		expect(() => store.delete(CON, r1.updatedAt)).toThrow(/changed meanwhile/);
		expect(store.delete(CON, r2.updatedAt)).toBe(true);
	});

	it("caps a deployment at 50 connections", () => {
		const store = registry();
		for (let i = 0; i < 50; i++) store.create(input(`con_${i.toString(16).padStart(24, "0")}`));
		expect(() => store.create(input(`con_${"f".repeat(24)}`))).toThrow(/at most 50/);
	});

	it("does not pause a connection that was fixed after the sender read it", () => {
		const store = registry();
		const before = store.create(input(CON));
		const fixed = store.update(CON, { secretCt: "new", secretHint: "…_999", now: 5000 })!;
		expect(store.pause(CON, "Discord answered 404", 6000, before.updatedAt)).toBe(false);
		expect(store.get(CON)!.status).toBe("active");
		expect(store.pause(CON, "Discord answered 404", 7000, fixed.updatedAt)).toBe(true);
	});

	it("lets an administrator adopt a paused connection", () => {
		const store = registry();
		store.create(input(CON));
		store.pause(CON, "owner lost access", 2);
		expect(store.adopt(CON, { id: "admin", kind: "user" }, 3)).toMatchObject({ status: "active", createdBy: "admin" });
	});
});

describe("connection secrets", () => {
	it("seal to the connection id: another id cannot open them", async () => {
		const ct = await sealConnectionSecret(HOOK, "key-material-0123456789", CON);
		expect(ct).not.toContain("discord.com");
		expect(await openConnectionSecret(ct, "key-material-0123456789", CON)).toBe(HOOK);
		await expect(openConnectionSecret(ct, "key-material-0123456789", `con_${"b".repeat(24)}`)).rejects.toThrow();
	});
});

// ── ConnectorDO ────────────────────────────────────────────────────

function connection(over: Partial<Connection> = {}): Connection {
	return {
		id: CON,
		adapter: "discord",
		name: "#support",
		mailboxes: ["support@acme.com"],
		status: "active",
		pausedReason: null,
		secretHint: "…_123",
		options: {},
		createdBy: "u1",
		createdAt: "2026-12-19T00:00:00.000Z",
		updatedAt: "2026-12-19T00:00:00.000Z",
		...over,
	};
}

async function makeConnector(
	opts: { secret?: string; conn?: Connection | null; installed?: boolean; locked?: boolean; owner?: "ok" | "lost" | "unknown"; keyNow?: string; registryThrows?: boolean } = {},
) {
	const db = new DatabaseSync(":memory:");
	let alarm: number | null = null;
	let wiped = false;
	const kv = new Map<string, unknown>();
	const storage = {
		sql: durableSql(db),
		get: async (k: string) => kv.get(k),
		put: async (k: string, v: unknown) => void kv.set(k, v),
		getAlarm: async () => alarm,
		setAlarm: async (at: number) => void (alarm = at),
		deleteAlarm: async () => void (alarm = null),
		deleteAll: async () => {
			wiped = true;
			db.exec("DROP TABLE IF EXISTS notify_jobs; DROP TABLE IF EXISTS notify_seen");
		},
	};
	const ctx = { id: { name: CON, toString: () => CON }, storage, waitUntil: () => {} };
	const key = "key-material-0123456789";
	const secretCt = await sealConnectionSecret(opts.secret ?? HOOK, key, CON);
	const state = { conn: opts.conn === undefined ? connection() : opts.conn, installed: opts.installed ?? true };
	const pauses: string[] = [];
	const reg: ConnectionRegistry = {
		getConnectionForDelivery: async () => {
			if (opts.registryThrows) throw new Error("registry down");
			return state.conn ? { connection: state.conn, secretCt, owner: { id: "u1", kind: "user" }, installed: state.installed } : null;
		},
		pauseConnection: async (_id, reason, ifUpdatedAt) => {
			if (state.conn && ifUpdatedAt !== undefined && ifUpdatedAt !== state.conn.updatedAt) return false;
			pauses.push(reason);
			if (state.conn) state.conn = { ...state.conn, status: "paused", pausedReason: reason };
			return true;
		},
	};
	const answers: Response[] = [];
	const sent: Request[] = [];
	const object = new ConnectorDO(ctx as never, {} as never);
	object.deps = {
		registry: () => reg,
		keyMaterial: async () => opts.keyNow ?? key,
		locked: async () => opts.locked ?? false,
		ownerVerdict: async () => opts.owner ?? "ok",
		fetch: (async (req: Request) => {
			sent.push(req);
			return answers.shift() ?? new Response('{"id":"m"}', { status: 200 });
		}) as typeof fetch,
	};
	const jobs = () => db.prepare("SELECT id, status, attempts, next_at, last_status, last_error FROM notify_jobs ORDER BY id").all() as {
		id: string;
		status: string;
		attempts: number;
		next_at: number;
		last_status: number | null;
		last_error: string | null;
	}[];
	return { object, db, storage, state, pauses, answers, sent, jobs, alarm: () => alarm, wiped: () => wiped };
}

describe("ConnectorDO", () => {
	it("queues a message once, however often it is handed over, and sends it", async () => {
		const c = await makeConnector();
		expect(await c.object.enqueue([{ id: "msg:<o7@shop>", event: EVENT }])).toEqual({ queued: 1 });
		expect(await c.object.enqueue([{ id: "msg:<o7@shop>", event: EVENT }])).toEqual({ queued: 0 });
		expect(c.alarm()).not.toBeNull();
		await c.object.alarm();
		expect(c.sent).toHaveLength(1);
		expect(c.sent[0]!.url).toBe(`${HOOK}?wait=true`);
		expect(c.jobs()).toEqual([expect.objectContaining({ id: "msg:<o7@shop>", status: "sent", attempts: 1, last_status: 200 })]);
		expect(c.alarm()).toBeNull();
		expect(await c.object.listDeliveries()).toEqual([expect.objectContaining({ id: "msg:<o7@shop>", status: "sent" })]);
	});

	it("waits as long as a rate limit asks and stops the batch", async () => {
		const c = await makeConnector();
		await c.object.enqueue([
			{ id: "msg:1", event: EVENT },
			{ id: "msg:2", event: EVENT },
		]);
		c.answers.push(new Response('{"retry_after":30}', { status: 429 }));
		const before = Date.now();
		await c.object.alarm();
		expect(c.sent).toHaveLength(1);
		const [first, second] = c.jobs();
		expect(first).toMatchObject({ status: "pending", attempts: 0, last_status: 429 });
		expect(first!.next_at).toBeGreaterThanOrEqual(before + 30_000);
		expect(second).toMatchObject({ status: "pending", attempts: 0 });
		// Everything due waits for the rate limit, so the alarm is not re-fired at once.
		expect(second!.next_at).toBeGreaterThanOrEqual(before + 30_000);
		expect(c.alarm()).toBeGreaterThanOrEqual(before + 30_000);
	});

	it("does not count a rate limit as an attempt", async () => {
		const c = await makeConnector();
		await c.object.enqueue([{ id: "msg:1", event: EVENT }]);
		c.answers.push(new Response('{"retry_after":1}', { status: 429 }));
		await c.object.alarm();
		expect(c.jobs()[0]).toMatchObject({ status: "pending", attempts: 0, last_status: 429 });
	});

	it("backs off when the registry fails, instead of re-firing at once", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const c = await makeConnector({ registryThrows: true });
		await c.object.enqueue([{ id: "msg:1", event: EVENT }]);
		const before = Date.now();
		await c.object.alarm();
		expect(c.sent).toHaveLength(0);
		expect(c.jobs()[0]!.next_at).toBeGreaterThanOrEqual(before + ERROR_RETRY_MS);
		expect(c.alarm()).toBeGreaterThanOrEqual(before + ERROR_RETRY_MS);
	});

	it("pauses and holds when the saved credential cannot be opened (the key changed)", async () => {
		const c = await makeConnector({ keyNow: "another-key-material-987654" });
		await c.object.enqueue([{ id: "msg:1", event: EVENT }]);
		await c.object.alarm();
		expect(c.sent).toHaveLength(0);
		expect(c.pauses).toEqual([UNREADABLE_SECRET_REASON]);
		expect(c.jobs()[0]!.next_at).toBeGreaterThanOrEqual(Date.now() + PARK_RECHECK_MS - 5000);
		expect(c.alarm()).toBeGreaterThanOrEqual(Date.now() + PARK_RECHECK_MS - 5000);
	});

	it("pauses the connection on a refused credential and holds its jobs for hours, not a loop", async () => {
		const c = await makeConnector();
		await c.object.enqueue([
			{ id: "msg:1", event: EVENT },
			{ id: "msg:2", event: EVENT },
		]);
		c.answers.push(new Response("Unknown Webhook", { status: 404 }));
		await c.object.alarm();
		expect(c.pauses).toHaveLength(1);
		expect(c.sent).toHaveLength(1);
		const later = Date.now() + PARK_RECHECK_MS - 5000;
		expect(c.jobs().every((j) => j.status === "pending" && j.next_at >= later)).toBe(true);
		expect(c.alarm()).toBeGreaterThanOrEqual(later);

		// A new message for a paused connection is held too: one look, no loop.
		await c.object.enqueue([{ id: "msg:3", event: EVENT }]);
		await c.object.alarm();
		expect(c.sent).toHaveLength(1);
		expect(c.alarm()).toBeGreaterThanOrEqual(later);

		// Fixed (a new credential): what was held is sent.
		c.state.conn = connection();
		expect(await c.object.resume()).toEqual({ resumed: 3 });
		expect(c.alarm()).not.toBeNull();
		await c.object.alarm();
		expect(c.jobs().map((j) => j.status)).toEqual(["sent", "sent", "sent"]);
	});

	it("holds while uninstalled, and pauses when the owner lost access", async () => {
		const uninstalled = await makeConnector({ installed: false });
		await uninstalled.object.enqueue([{ id: "msg:1", event: EVENT }]);
		await uninstalled.object.alarm();
		expect(uninstalled.sent).toHaveLength(0);
		expect(uninstalled.alarm()).toBeGreaterThanOrEqual(Date.now() + PARK_RECHECK_MS - 5000);

		const lost = await makeConnector({ owner: "lost" });
		await lost.object.enqueue([{ id: "msg:1", event: EVENT }]);
		await lost.object.alarm();
		expect(lost.sent).toHaveLength(0);
		expect(lost.pauses).toEqual([expect.stringMatching(/administrator must adopt/)]);
		expect(lost.alarm()).toBeGreaterThanOrEqual(Date.now() + PARK_RECHECK_MS - 5000);
	});

	it("holds nothing when a fix landed while it was sending (the pause is refused)", async () => {
		const c = await makeConnector();
		await c.object.enqueue([
			{ id: "msg:1", event: EVENT },
			{ id: "msg:2", event: EVENT },
		]);
		// The credential is replaced while the first send is in flight.
		c.answers.push(new Response("Unknown Webhook", { status: 404 }));
		const fixed = connection({ updatedAt: "2026-12-19T12:00:00.000Z" });
		const realFetch = c.object.deps.fetch!;
		c.object.deps.fetch = (async (req: Request) => {
			c.state.conn = fixed;
			return realFetch(req);
		}) as typeof fetch;
		await c.object.alarm();
		expect(c.pauses).toEqual([]);
		// Looked at again within seconds, with the new credential.
		expect(c.alarm()).toBeLessThan(Date.now() + 5000);
	});

	it("waits out a rate limit for new mail too", async () => {
		const c = await makeConnector();
		await c.object.enqueue([{ id: "msg:1", event: EVENT }]);
		c.answers.push(new Response('{"retry_after":60}', { status: 429 }));
		await c.object.alarm();
		await c.object.enqueue([{ id: "msg:2", event: EVENT }]);
		await c.object.alarm();
		expect(c.sent).toHaveLength(1);
		expect(c.jobs().every((j) => j.next_at >= Date.now() + 55_000)).toBe(true);
		expect(await c.object.sendTest(EVENT)).toMatchObject({ ok: false, status: 429 });
		expect(c.sent).toHaveLength(1);
	});

	it("stops a batch when the connection changes during a send, however fast", async () => {
		const c = await makeConnector();
		await c.object.enqueue(Array.from({ length: 6 }, (_, i) => ({ id: `msg:${i}`, event: EVENT })));
		let n = 0;
		const realFetch = c.object.deps.fetch!;
		c.object.deps.fetch = (async (req: Request) => {
			// The connection is narrowed while the first request is in flight.
			if (++n === 1) c.state.conn = connection({ mailboxes: ["sales@acme.com"], updatedAt: "2026-12-19T12:00:00.000Z" });
			return realFetch(req);
		}) as typeof fetch;
		await c.object.alarm();
		expect(c.sent).toHaveLength(1);
		// The rest go with the new state: this connection no longer covers support@.
		await c.object.alarm();
		expect(c.sent).toHaveLength(1);
		expect(c.jobs().filter((j) => j.status === "failed")).toHaveLength(5);
	});

	it("sends nothing when coverage changes while the owner check is pending", async () => {
		const c = await makeConnector();
		await c.object.enqueue([{ id: "msg:1", event: EVENT }]);
		c.object.deps.ownerVerdict = async () => {
			c.state.conn = connection({ mailboxes: ["sales@acme.com"], updatedAt: "2026-12-19T12:00:00.000Z" });
			return "ok";
		};
		await c.object.alarm();
		expect(c.sent).toHaveLength(0);
		await c.object.alarm();
		expect(c.sent).toHaveLength(0);
		expect(c.jobs()[0]).toMatchObject({ status: "failed", last_error: "This connection no longer covers support@acme.com." });
	});

	it("sends nothing when coverage changes while the claim's alarm is being set", async () => {
		const c = await makeConnector();
		await c.object.enqueue([{ id: "msg:1", event: EVENT }]);
		const real = c.storage.getAlarm;
		let armed = 0;
		c.storage.getAlarm = async () => {
			// The claim's armAt is the first look at the alarm in this drain.
			if (++armed === 1) c.state.conn = connection({ mailboxes: ["sales@acme.com"], updatedAt: "2026-12-19T12:00:00.000Z" });
			return real();
		};
		await c.object.alarm();
		expect(c.sent).toHaveLength(0);
		// The claim was given back: the next drain fails it as not covered, at once.
		await c.object.alarm();
		expect(c.sent).toHaveLength(0);
		expect(c.jobs()[0]).toMatchObject({ status: "failed", last_error: "This connection no longer covers support@acme.com." });
	});

	it("remembers a notified message beyond the delivery history", async () => {
		const c = await makeConnector();
		await c.object.enqueue([{ id: "msg:<old@x>", event: EVENT }]);
		await c.object.alarm();
		// The history row goes (pruned past 200); a late group copy still dedups.
		c.db.exec(`DELETE FROM notify_jobs`);
		expect(await c.object.enqueue([{ id: "msg:<old@x>", event: EVENT }])).toEqual({ queued: 0 });
	});

	it("never lets the alarm send a sample, even one waiting after a 503", async () => {
		const c = await makeConnector();
		c.answers.push(new Response("busy", { status: 503 }));
		await c.object.sendTest(EVENT);
		// As if the object stopped before sendTest marked it failed.
		c.db.exec(`UPDATE notify_jobs SET status = 'pending', next_at = 0 WHERE id LIKE 'test:%'`);
		await c.object.alarm();
		expect(c.sent).toHaveLength(1);
	});



	it("re-arms for a hand-off that is already queued", async () => {
		const c = await makeConnector();
		await c.object.enqueue([{ id: "msg:1", event: EVENT }]);
		await c.object.forget().catch(() => {});
		await c.object.enqueue([{ id: "msg:1", event: EVENT }]);
		// The alarm was lost (deleted) but the row exists: enqueue arms again.
		const again = await c.object.enqueue([{ id: "msg:1", event: EVENT }]);
		expect(again).toEqual({ queued: 0 });
		expect(c.alarm()).not.toBeNull();
	});

	it("looks again in an hour while the deployment is locked", async () => {
		const c = await makeConnector({ locked: true });
		await c.object.enqueue([{ id: "msg:1", event: EVENT }]);
		const before = Date.now();
		await c.object.alarm();
		expect(c.sent).toHaveLength(0);
		expect(c.jobs()[0]!.next_at).toBeGreaterThanOrEqual(before + LOCKED_RETRY_MS);
		expect(c.alarm()).toBeGreaterThanOrEqual(before + LOCKED_RETRY_MS);
	});

	it("sends nothing for a mailbox the connection no longer covers", async () => {
		const c = await makeConnector({ conn: connection({ mailboxes: ["sales@acme.com"] }) });
		await c.object.enqueue([{ id: "msg:1", event: EVENT }]);
		await c.object.alarm();
		expect(c.sent).toHaveLength(0);
		expect(c.jobs()[0]).toMatchObject({ status: "failed", last_error: "This connection no longer covers support@acme.com." });
	});

	it("never calls a host other than the adapter's own", async () => {
		const c = await makeConnector({ secret: "https://evil.example/api/webhooks/1/x" });
		await c.object.enqueue([{ id: "msg:1", event: EVENT }]);
		await c.object.alarm();
		expect(c.sent).toHaveLength(0);
		expect(c.jobs()[0]).toMatchObject({ status: "failed", last_error: "The adapter tried to call a host it may not." });
	});

	it("empties itself when its connection was deleted", async () => {
		const c = await makeConnector({ conn: null });
		await c.object.enqueue([{ id: "msg:1", event: EVENT }]);
		await c.object.alarm();
		expect(c.wiped()).toBe(true);
		expect(c.jobs()).toEqual([]);
		expect(c.alarm()).toBeNull();
		// Still warm after deleteAll(): a late hand-off must not throw.
		expect(await c.object.enqueue([{ id: "msg:2", event: EVENT }])).toEqual({ queued: 1 });
	});

	it("sends a sample now, and never later when it could not be sent", async () => {
		const ok = await makeConnector();
		expect(await ok.object.sendTest(EVENT)).toEqual({ ok: true, status: 200, error: null });

		const refused = await makeConnector();
		refused.answers.push(new Response("401: Unauthorized", { status: 401 }));
		expect(await refused.object.sendTest(EVENT)).toMatchObject({ ok: false, status: 401 });
		refused.state.conn = connection();
		expect(await refused.object.resume()).toEqual({ resumed: 0 });
		expect(refused.jobs().map((j) => j.status)).toEqual(["failed"]);
	});

	it("retries one delivery on request", async () => {
		const c = await makeConnector();
		await c.object.enqueue([{ id: "msg:1", event: EVENT }]);
		c.answers.push(new Response("bad", { status: 400 }));
		await c.object.alarm();
		expect(c.jobs()[0]).toMatchObject({ status: "failed", last_status: 400 });
		expect(await c.object.retry("msg:1")).toMatchObject({ status: "sent" });
		expect(c.sent).toHaveLength(2);
		// A sent one is never sent twice.
		expect(await c.object.retry("msg:1")).toMatchObject({ status: "sent" });
		expect(c.sent).toHaveLength(2);
		expect(await c.object.retry("msg:nope")).toBeNull();
		// Not for a mailbox the connection no longer covers.
		expect(await c.object.retry("msg:1", ["sales@acme.com"])).toBeNull();
		expect(await c.object.retry("msg:1", ["support@acme.com"])).toMatchObject({ status: "sent" });

		// A sample is never resent.
		c.answers.push(new Response("bad", { status: 400 }));
		await c.object.sendTest(EVENT);
		const sample = c.jobs().find((j) => j.id.startsWith("test:"))!;
		expect(await c.object.retry(sample.id)).toMatchObject({ status: "failed" });
		expect(c.sent).toHaveLength(3);
	});
});

describe("connection routes", () => {
	it("gate only their own paths, though mounted at /api/v1", async () => {
		const app = new Hono();
		// Someone who cannot manage webhooks (a plain user with no mailbox settings).
		app.use("*", async (c, next) => {
			c.set("principal" as never, { role: "member", identity: { id: "u2", kind: "user" }, mailboxes: [], access: [], enforced: true, developmentBypass: false, token: null } as never);
			return next();
		});
		app.route("/api/v1", connectionRoutes as never);
		app.get("/api/v1/events", (c) => c.text("stream"));
		expect((await app.request("/api/v1/events")).status).toBe(200);
		expect((await app.request("/api/v1/connections")).status).toBe(403);
		expect((await app.request("/api/v1/adapters/discord/install", { method: "POST" })).status).toBe(403);
	});
});

// ── Phase 2b: Slack, Telegram, Teams, ntfy ─────────────────────────

const SLACK = "https://hooks.slack.com/services/T0123ABC/B0456DEF/abcdefGHIJKL1234";
const BOT = "123456789:AAH-abcdefghijklmnopqrstuvwxyz_0123";
const TEAMS = "https://prod-12.westeurope.logic.azure.com:443/workflows/abc/triggers/manual/paths/invoke?api-version=2016-06-01&sig=SIGNATURE";
const TEAMS_NOPORT = TEAMS.replace(":443", "");
const NTFY = "https://ntfy.sh/cloudmail-alerts-9f2k";

describe("new adapters: credentials and hosts", () => {
	it("accepts each service's own credential and refuses look-alikes", () => {
		expect(checkAdapterSecret("slack", SLACK)).toEqual({ ok: true, secret: SLACK });
		expect(checkAdapterSecret("slack", "https://hooks.slack.com.evil.example/services/T/B/x").ok).toBe(false);
		expect(checkAdapterSecret("slack", "https://hooks.slack.com/workflows/abc").ok).toBe(false);
		expect(checkAdapterSecret("telegram", ` ${BOT} `)).toEqual({ ok: true, secret: BOT });
		expect(checkAdapterSecret("telegram", "not-a-token").ok).toBe(false);
		expect(checkAdapterSecret("teams", TEAMS_NOPORT)).toMatchObject({ ok: true });
		expect(checkAdapterSecret("teams", "https://evil.example/workflows/x").ok).toBe(false);
		expect(checkAdapterSecret("teams", "https://logic.azure.com.evil.example/x").ok).toBe(false);
		expect(checkAdapterSecret("ntfy", NTFY)).toEqual({ ok: true, secret: NTFY });
		expect(checkAdapterSecret("ntfy", "https://ntfy.example.org/topic?auth=QmVhcmVy&x=1")).toEqual({ ok: true, secret: "https://ntfy.example.org/topic?auth=QmVhcmVy" });
		for (const bad of ["http://ntfy.sh/t", "https://127.0.0.1/t", "https://localhost/t", "https://10.0.0.5/t", "https://ntfy.sh/a/b", "https://ntfy.sh/"]) {
			expect(checkAdapterSecret("ntfy", bad).ok, bad).toBe(false);
		}
	});

	it("allows only each adapter's hosts; ntfy only its own topic's", () => {
		expect(adapterHostAllowed("slack", "hooks.slack.com", SLACK)).toBe(true);
		expect(adapterHostAllowed("slack", "evil.example", SLACK)).toBe(false);
		expect(adapterHostAllowed("telegram", "api.telegram.org", BOT)).toBe(true);
		expect(adapterHostAllowed("teams", "prod-12.westeurope.logic.azure.com", TEAMS)).toBe(true);
		expect(adapterHostAllowed("teams", "x.environment.api.powerplatform.com", TEAMS)).toBe(true);
		expect(adapterHostAllowed("teams", "azure.com", TEAMS)).toBe(false);
		expect(adapterHostAllowed("ntfy", "ntfy.sh", NTFY)).toBe(true);
		expect(adapterHostAllowed("ntfy", "ntfy.example.org", NTFY)).toBe(false);
		expect(connectionSecretHint("ntfy", NTFY)).toBe("ntfy.sh/…9f2k");
	});

	it("keeps only the options an adapter uses", () => {
		expect(cleanConnectionOptions("telegram", { chatId: "-100123", chatName: "Ops", other: 1 })).toEqual({ ok: true, options: { chatId: "-100123", chatName: "Ops" } });
		expect(cleanConnectionOptions("telegram", { chatId: "@my_channel" })).toMatchObject({ ok: true });
		expect(cleanConnectionOptions("telegram", { chatId: "1; drop" }).ok).toBe(false);
		expect(cleanConnectionOptions("slack", { chatId: "1" })).toEqual({ ok: true, options: {} });
	});
});

describe("new adapters: rendering and answers", () => {
	it("Slack escapes what the sender wrote, so <!channel> cannot ping", async () => {
		const req = slackAdapter.render({ ...EVENT, subject: "<!channel> pay now", snippet: "<https://evil|click> & more" }, SLACK, {});
		expect(req.url).toBe(SLACK);
		const body = (await req.json()) as { text: string; blocks: { text?: { text: string } }[] };
		expect(JSON.stringify(body)).not.toContain("<!channel>");
		expect(body.blocks[0]!.text!.text).toContain("&lt;!channel&gt; pay now");
		expect(body.blocks[0]!.text!.text).toContain("&lt;https://evil|click&gt; &amp; more");
		expect(slackEscape("a<b>&")).toBe("a&lt;b&gt;&amp;");
		expect(slackAdapter.classify(410, new Headers(), "channel_is_archived").kind).toBe("auth");
		expect(slackAdapter.classify(429, new Headers({ "retry-after": "2" }), "")).toMatchObject({ kind: "retry", retryAfterMs: 2000 });
	});

	it("Slack keeps plain @here and #channel as text, and stays under 3,000 characters after escaping", async () => {
		const req = slackAdapter.render({ ...EVENT, snippet: "&".repeat(600) + " @here" }, SLACK, {});
		const body = (await req.json()) as { blocks: { text?: { text: string; verbatim?: boolean }; elements?: { verbatim?: boolean }[] }[] };
		expect(body.blocks[0]!.text!.verbatim).toBe(true);
		expect(body.blocks[1]!.elements![0]!.verbatim).toBe(true);
		expect(body.blocks[0]!.text!.text.length).toBeLessThanOrEqual(3000);
	});

	it("Telegram sends plain text to the paired chat, and refuses to render unpaired", async () => {
		expect(() => telegramAdapter.render(EVENT, BOT, {})).toThrow(/paired/);
		const req = telegramAdapter.render({ ...EVENT, trigger: "bounced", to: "ann@example.com" }, BOT, { chatId: "-1001" });
		expect(new URL(req.url).pathname).toBe(`/bot${BOT}/sendMessage`);
		const body = (await req.json()) as { chat_id: string; text: string; parse_mode?: string };
		expect(body.chat_id).toBe("-1001");
		expect(body.parse_mode).toBeUndefined();
		expect(body.text.split("\n")[0]).toBe("Bounced: Order 7 @\u2060everyone");
		expect(body.text).toContain("To: ann@\u2060example.com");
		// "@name" in email text cannot mention anyone; the subject's @everyone is broken too.
		expect(body.text).not.toMatch(/@everyone/);
		expect(telegramAdapter.classify(400, new Headers(), '{"ok":false,"description":"Bad Request: chat not found"}').kind).toBe("auth");
		expect(telegramAdapter.classify(400, new Headers(), '{"ok":false,"description":"Bad Request: message is too long"}').kind).toBe("reject");
		expect(telegramAdapter.classify(429, new Headers(), '{"ok":false,"parameters":{"retry_after":7}}')).toMatchObject({ kind: "retry", retryAfterMs: 7000 });
		expect(telegramAdapter.classify(403, new Headers(), '{"description":"Forbidden: bot was blocked by the user"}').kind).toBe("auth");
	});

	it("Telegram pairing reads distinct chats, newest first", () => {
		const updates = JSON.stringify({
			ok: true,
			result: [
				{ message: { chat: { id: 42, type: "private", first_name: "Ann", last_name: "Lee" } } },
				{ message: { chat: { id: -100, type: "supergroup", title: "Ops" } } },
				{ message: { chat: { id: 42, type: "private", first_name: "Ann" } } },
			],
		});
		expect(chatsFromUpdates(updates)).toEqual([
			{ id: "42", name: "Ann", type: "private" },
			{ id: "-100", name: "Ops", type: "supergroup" },
		]);
		// Not an answer at all: never read as "no chats".
		expect(chatsFromUpdates("nope")).toBeNull();
		expect(chatsFromUpdates("{}")).toBeNull();
		expect(chatsFromUpdates(JSON.stringify({ ok: false, description: "Unauthorized" }))).toBeNull();
		expect(chatsFromUpdates(JSON.stringify({ ok: true, result: [] }))).toEqual([]);
	});

	it("Teams posts an Adaptive Card with the sender's markdown escaped", async () => {
		const req = teamsAdapter.render({ ...EVENT, subject: "**Urgent** [click](https://evil)" }, TEAMS, {});
		const body = (await req.json()) as { attachments: { contentType: string; content: { body: { text?: string }[]; actions?: unknown[] } }[] };
		expect(body.attachments[0]!.contentType).toBe("application/vnd.microsoft.card.adaptive");
		expect(body.attachments[0]!.content.body[0]!.text).toBe("\\*\\*Urgent\\*\\* \\[click\\]\\(https://evil\\)");
		expect(body.attachments[0]!.content.actions).toHaveLength(1);
		expect(teamsAdapter.classify(202, new Headers(), "").kind).toBe("ok");
	});

	it("ntfy publishes JSON to the server root, keeping the login", async () => {
		expect(ntfyTarget("https://ntfy.example.org/alerts?auth=QmVhcmVy")).toEqual({ url: "https://ntfy.example.org/?auth=QmVhcmVy", topic: "alerts" });
		const req = ntfyAdapter.render(EVENT, NTFY, {});
		expect(req.url).toBe("https://ntfy.sh/");
		const body = (await req.json()) as { topic: string; title: string; click?: string };
		expect(body).toMatchObject({ topic: "cloudmail-alerts-9f2k", title: "Order 7 @everyone", click: EVENT.link });
		expect(ntfyAdapter.classify(404, new Headers(), "").kind).toBe("retry");
		expect(ntfyAdapter.classify(403, new Headers(), "").kind).toBe("auth");
	});
});

describe("ConnectorDO with the new adapters", () => {
	it("holds an unpaired Telegram connection instead of retrying", async () => {
		const c = await makeConnector({ secret: BOT, conn: connection({ adapter: "telegram" }) });
		await c.object.enqueue([{ id: "msg:1", event: EVENT }]);
		await c.object.alarm();
		expect(c.sent).toHaveLength(0);
		expect(c.pauses).toEqual([PAIR_FIRST_REASON]);
		expect(c.jobs()[0]).toMatchObject({ status: "pending", attempts: 0 });
	});

	it("sends to a paired Telegram chat and never stores the token in an error", async () => {
		const c = await makeConnector({ secret: BOT, conn: connection({ adapter: "telegram", options: { chatId: "42" } }) });
		await c.object.enqueue([{ id: "msg:1", event: EVENT }]);
		c.object.deps.fetch = (async () => {
			throw new Error(`fetch failed for https://api.telegram.org/bot${BOT}/sendMessage`);
		}) as typeof fetch;
		await c.object.alarm();
		const row = c.jobs()[0]!;
		expect(row.status).toBe("pending");
		expect(row.last_error).not.toContain(BOT);
		expect(row.last_error).toContain("bot…/sendMessage");
	});

	it("lists Telegram chats for pairing, and explains a bot with a webhook", async () => {
		const c = await makeConnector({ secret: BOT, conn: connection({ adapter: "telegram" }) });
		c.answers.push(new Response(JSON.stringify({ ok: true, result: [{ message: { chat: { id: 7, type: "private", username: "ann" } } }] }), { status: 200 }));
		expect(await c.object.pairChats()).toEqual({ ok: true, chats: [{ id: "7", name: "@ann", type: "private" }] });
		expect(c.sent[0]!.url).toContain("/getUpdates");
		c.answers.push(new Response("{}", { status: 409 }));
		expect(await c.object.pairChats()).toMatchObject({ ok: false, status: 409, error: expect.stringMatching(/webhook/) });
		const discord = await makeConnector();
		expect(await discord.object.pairChats()).toMatchObject({ ok: false });
	});

	it("reports a Telegram answer that breaks off as a failure, not as no chats", async () => {
		const c = await makeConnector({ secret: BOT, conn: connection({ adapter: "telegram" }) });
		const broken = new Response("{}", { status: 200 });
		Object.defineProperty(broken, "text", { value: () => Promise.reject(new Error(`body read failed for /bot${BOT}/getUpdates`)) });
		c.answers.push(broken);
		const result = await c.object.pairChats();
		expect(result).toMatchObject({ ok: false });
		expect(JSON.stringify(result)).not.toContain(BOT);
	});

	it("ntfy may call only its own topic's host", async () => {
		const c = await makeConnector({ secret: NTFY, conn: connection({ adapter: "ntfy" }) });
		await c.object.enqueue([{ id: "msg:1", event: EVENT }]);
		await c.object.alarm();
		expect(c.sent).toHaveLength(1);
		expect(new URL(c.sent[0]!.url).hostname).toBe("ntfy.sh");
	});
});

describe("ConnectionStore options (migration 0004)", () => {
	it("stores Telegram's paired chat, and pairing lifts a pause", () => {
		const store = registry();
		store.install("telegram", "admin", 1);
		const created = store.create({ ...input(CON), adapter: "telegram" });
		expect(created.options).toEqual({});
		store.pause(CON, PAIR_FIRST_REASON, 2000);
		const paired = store.update(CON, { options: { chatId: "42", chatName: "Ann" }, now: 3000 })!;
		expect(paired).toMatchObject({ status: "active", options: { chatId: "42", chatName: "Ann" } });
		expect(store.update(CON, { name: "#x", now: 4000 })!.options).toEqual({ chatId: "42", chatName: "Ann" });
	});
});


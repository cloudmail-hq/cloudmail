/**
 * A real MailboxDO on node:sqlite: a forward a rule decided on is recorded
 * with the message, runs after the insert only to a confirmed address, and is
 * retried when sending fails. The rule's history records the match.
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
vi.mock("cloudflare:sockets", () => ({ connect: () => { throw new Error("no sockets in tests"); } }));
vi.mock("cloudflare:email", () => ({ EmailMessage: class {} }));

const forwarded: { target: string; to: readonly string[] }[] = [];
const notified: { connection: string; jobs: { id: string; event: Record<string, unknown> }[] }[] = [];
let forwardFails = false;
vi.mock("../workers/lib/forwarding", () => ({
	forwardInboundMessage: async (opts: { target: string; to: readonly string[] }) => {
		if (forwardFails) throw new Error("provider down");
		forwarded.push({ target: opts.target, to: opts.to });
	},
}));
vi.mock("../workers/lib/licence", async (orig) => ({
	...(await orig<typeof import("../workers/lib/licence")>()),
	backgroundLocked: async () => false,
}));

import { MailboxDO } from "../workers/durableObject";
import { FORWARDED_HEADER } from "../shared/forwarding";

afterEach(() => {
	forwarded.length = 0;
	notified.length = 0;
	forwardFails = false;
	vi.restoreAllMocks();
});

function durableSql(db: DatabaseSync) {
	const exec = (query: string, ...bindings: unknown[]) => {
		const trimmed = query.trim();
		const stmt = db.prepare(trimmed);
		const returnsRows = stmt.columns().length > 0;
		let rows: Record<string, unknown>[] = [];
		let written = 0;
		if (returnsRows) {
			rows = stmt.all(...(bindings as never[])) as Record<string, unknown>[];
		} else if (bindings.length === 0 && /;\s*\S/.test(trimmed)) {
			db.exec(trimmed);
		} else {
			written = Number(stmt.run(...(bindings as never[])).changes);
		}
		const columns = returnsRows ? stmt.columns().map((c) => c.name) : [];
		return {
			toArray: () => rows,
			one: () => rows[0],
			raw: () => {
				const values = rows.map((r) => columns.map((c) => r[c]));
				return Object.assign(values[Symbol.iterator](), { toArray: () => values });
			},
			columnNames: columns,
			rowsRead: rows.length,
			rowsWritten: written,
			[Symbol.iterator]: () => rows[Symbol.iterator](),
		};
	};
	return { exec, databaseSize: 0 };
}

const RAW = (extra = "") =>
	`From: Jo <jo@shop.example.com>\r\nTo: support@acme.com\r\nSubject: Order 7\r\nMessage-ID: <o7@shop.example.com>\r\n${extra}\r\nHello\r\n`;

function makeMailbox(raw = RAW()) {
	const db = new DatabaseSync(":memory:");
	const kv = new Map<string, unknown>();
	let alarm: number | null = null;
	const pending: Promise<unknown>[] = [];
	const storage = {
		sql: durableSql(db),
		get: async (k: string) => kv.get(k),
		put: async (k: string | Record<string, unknown>, v?: unknown) => {
			if (typeof k === "string") kv.set(k, v);
			else for (const [a, b] of Object.entries(k)) kv.set(a, b);
		},
		delete: async (k: string) => kv.delete(k),
		transactionSync: <T>(fn: () => T) => fn(),
		transaction: async <T>(fn: () => Promise<T>) => fn(),
		getAlarm: async () => alarm,
		setAlarm: async (at: number) => void (alarm = at),
		deleteAlarm: async () => void (alarm = null),
	};
	const env = {
		APP_URL: "https://mail.acme.com",
		CONNECTORS: {
			idFromName: (name: string) => name,
			get: (name: string) => ({
				enqueue: async (jobs: { id: string; event: Record<string, unknown> }[]) => {
					notified.push({ connection: name, jobs });
					return { queued: jobs.length };
				},
			}),
		},
		BUCKET: {
			get: async (key: string) => {
				if (key.startsWith("raw/") || key.includes("/raw")) return { arrayBuffer: async () => new TextEncoder().encode(raw).buffer };
				if (key === "mailboxes/support@acme.com.json") return { json: async () => ({ fromName: "Support" }) };
				return null;
			},
		},
	};
	const ctx = {
		id: { name: "support@acme.com", toString: () => "support" },
		storage,
		blockConcurrencyWhile: async (fn: () => Promise<unknown>) => fn(),
		waitUntil: (p: Promise<unknown>) => void pending.push(p),
	};
	const mailbox = new MailboxDO(ctx as never, env as never);
	const settle = async () => {
		for (let i = 0; i < 20 && pending.length; i++) await pending.shift();
	};
	return { mailbox, db, settle };
}

const email = (id: string) => ({
	id,
	subject: "Order 7",
	sender: "jo@shop.example.com",
	recipient: "support@acme.com",
	date: new Date().toISOString(),
	body: "Hello",
	thread_id: id,
});

const INBOUND = { eventId: `evt_recv_${"7".repeat(32)}`, mailbox: "support@acme.com", deliveredTo: "support@acme.com", via: "direct" };

async function confirm(mailbox: MailboxDO, address: string) {
	const asked = await mailbox.requestForwardAddress(address, null);
	await mailbox.confirmForwardAddress(asked.token!);
}

describe("rule forwards on a real mailbox", () => {
	it("records the forward with the message and sends it to a confirmed address", async () => {
		const box = makeMailbox();
		await confirm(box.mailbox, "me@gmail.com");
		await box.mailbox.createEmail("inbox", email("e1") as never, [], INBOUND, {
			jobs: [{ kind: "forward", target: "me@gmail.com", ruleId: "r1" }],
			runs: [{ ruleId: "r1", actions: ["forward:me@gmail.com"] }],
		});
		await box.settle();
		expect(forwarded).toEqual([{ target: "me@gmail.com", to: ["support@acme.com"] }]);
		expect(box.db.prepare("SELECT status, attempts FROM automation_jobs").all()).toEqual([{ status: "done", attempts: 1 }]);
		expect(await box.mailbox.listRuleRuns("r1")).toBeNull();
		expect(box.db.prepare("SELECT rule_id, email_id FROM rule_runs").all()).toEqual([{ rule_id: "r1", email_id: "e1" }]);
	});

	it("skips an address that is no longer confirmed, and never forwards twice", async () => {
		const box = makeMailbox();
		await box.mailbox.createEmail("inbox", email("e2") as never, [], INBOUND, {
			jobs: [{ kind: "forward", target: "gone@gmail.com", ruleId: "r1" }],
			runs: [],
		});
		await box.settle();
		expect(forwarded).toEqual([]);
		expect(box.db.prepare("SELECT status, last_error FROM automation_jobs").all()).toEqual([
			{ status: "skipped", last_error: "forward address not confirmed" },
		]);
	});

	it("refuses a message that was forwarded once already", async () => {
		const box = makeMailbox(RAW(`${FORWARDED_HEADER}: other@acme.com\r\n`));
		await confirm(box.mailbox, "me@gmail.com");
		await box.mailbox.createEmail("inbox", email("e3") as never, [], INBOUND, { jobs: [{ kind: "forward", target: "me@gmail.com", ruleId: null }], runs: [] });
		await box.settle();
		expect(forwarded).toEqual([]);
		expect(box.db.prepare("SELECT status FROM automation_jobs").get()).toEqual({ status: "skipped" });
	});

	it("retries a forward the provider refused", async () => {
		vi.spyOn(console, "log").mockImplementation(() => {});
		forwardFails = true;
		const box = makeMailbox();
		await confirm(box.mailbox, "me@gmail.com");
		await box.mailbox.createEmail("inbox", email("e4") as never, [], INBOUND, { jobs: [{ kind: "forward", target: "me@gmail.com", ruleId: null }], runs: [] });
		await box.settle();
		expect(box.db.prepare("SELECT status, attempts, last_error FROM automation_jobs").get()).toEqual({
			status: "pending",
			attempts: 1,
			last_error: "provider down",
		});
	});

	it("ignores rule work that is malformed, or that came with a sent message", async () => {
		const box = makeMailbox();
		await box.mailbox.createEmail("inbox", email("e5") as never, [], INBOUND, { jobs: [{ kind: "explode", target: 5 }], runs: "x" });
		await box.mailbox.createEmail("sent", { ...email("e6"), sender: "support@acme.com" } as never, [], undefined, {
			jobs: [{ kind: "forward", target: "me@gmail.com", ruleId: null }],
			runs: [],
		});
		await box.settle();
		expect(box.db.prepare("SELECT COUNT(*) AS n FROM automation_jobs").get()).toEqual({ n: 0 });
	});
});

describe("rule notifications on a real mailbox", () => {
	const CON = `con_${"a".repeat(24)}`;

	it("hands the message to the connection, keyed by its Message-ID", async () => {
		const box = makeMailbox();
		await box.mailbox.createEmail("inbox", { ...email("n1"), message_id: "<o7@shop.example.com>", snippet: "Hello" } as never, [], INBOUND, {
			jobs: [{ kind: "notify", target: CON, ruleId: null }],
			runs: [],
		});
		await box.settle();
		expect(notified).toHaveLength(1);
		expect(notified[0]!.connection).toBe(CON);
		expect(notified[0]!.jobs[0]!.id).toBe("msg:<o7@shop.example.com>");
		expect(notified[0]!.jobs[0]!.event).toMatchObject({
			mailbox: "support@acme.com",
			emailId: "n1",
			subject: "Order 7",
			from: "jo@shop.example.com",
			link: "https://mail.acme.com/mail/support%40acme.com/inbox?m=n1",
		});
		expect(box.db.prepare("SELECT kind, status FROM automation_jobs").all()).toEqual([{ kind: "notify", status: "done" }]);
	});

	it("does not notify for mail filed as spam", async () => {
		const box = makeMailbox();
		await box.mailbox.createEmail("spam", email("n2") as never, [], INBOUND, {
			jobs: [{ kind: "notify", target: CON, ruleId: null }],
			runs: [],
		});
		await box.settle();
		expect(notified).toEqual([]);
	});
});

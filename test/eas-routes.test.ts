/**
 * Exchange ActiveSync over HTTP, end to end: a mail app's requests through the
 * real router (`workers/routes/eas.ts`), the real app-password sign-in over the
 * real `AuthStore`, and the real ActiveSync engine over a mailbox in
 * `node:sqlite`. Only the provider call is captured instead of sent.
 */

import { DatabaseSync } from "node:sqlite";
import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";

const sent = vi.hoisted(() => ({ messages: [] as Record<string, unknown>[] }));
vi.mock("../workers/email-sender", () => ({
	sendEmail: async (_via: unknown, params: Record<string, unknown>) => {
		sent.messages.push(params);
		return { messageId: `provider-${sent.messages.length}@example.com` };
	},
}));

import { generateAppPassword, formatAppPassword } from "../shared/app-passwords";
import { decodeWbxml, el, encodeWbxml, child, childText, childrenOf, type EasNode } from "../shared/eas/wbxml";
import { sha256Hex } from "../workers/auth/crypto";
import type { AuthDeps } from "../workers/auth/middleware";
import { AuthStore, type AuthSql } from "../workers/auth/store-core";
import * as eas from "../workers/durableObject/eas";
import * as easCommands from "../workers/durableObject/eas-commands";
import * as easPim from "../workers/durableObject/eas-pim";
import * as cal from "../workers/durableObject/calendar";
import type { EasCaps, EasCollectionRequest } from "../workers/durableObject/eas-sync";
import { clearEasAuthBlocks } from "../workers/lib/eas/auth";
import type { EasStub } from "../workers/lib/eas/context";
import type { MailboxContext } from "../workers/lib/mailbox";
import { autodiscoverAddress, createEasRoutes } from "../workers/routes/eas";
import type { Env } from "../workers/types";
import { mailboxSqlite } from "./helpers/mailbox-sqlite";

const ORIGIN = "https://mail.example.com";
const SUPPORT = "support@example.com";
const NOW = Date.UTC(2026, 11, 1, 12, 0, 0);

// ── harness ────────────────────────────────────────────────────────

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

/** R2 with bytes and JSON, enough for mailbox settings and attachments. */
function bucket(initial: Record<string, unknown>) {
	const store = new Map<string, Uint8Array>();
	const enc = new TextEncoder();
	for (const [k, v] of Object.entries(initial)) store.set(k, enc.encode(JSON.stringify(v)));
	const object = (key: string, bytes: Uint8Array) => ({
		key,
		size: bytes.byteLength,
		json: async () => JSON.parse(new TextDecoder().decode(bytes)),
		text: async () => new TextDecoder().decode(bytes),
		arrayBuffer: async () => bytes.slice().buffer,
	});
	return {
		store,
		async head(key: string) {
			const b = store.get(key);
			return b ? object(key, b) : null;
		},
		async get(key: string, opts?: { range?: { offset: number; length: number } }) {
			const b = store.get(key);
			if (!b) return null;
			const slice = opts?.range ? b.subarray(opts.range.offset, opts.range.offset + opts.range.length) : b;
			return object(key, slice);
		},
		async put(key: string, value: string | Uint8Array | ArrayBuffer) {
			store.set(key, typeof value === "string" ? enc.encode(value) : new Uint8Array(value as ArrayBuffer));
		},
		async delete(key: string | string[]) {
			for (const k of Array.isArray(key) ? key : [key]) store.delete(k);
		},
		async list({ prefix = "" }: { prefix?: string } = {}) {
			return { objects: [...store.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })), truncated: false };
		},
	};
}

/** The MailboxDO methods the router uses, over the real ActiveSync modules. */
function mailboxStub(box: ReturnType<typeof mailboxSqlite>): EasStub & { created: Record<string, unknown>[] } {
	const ctx = box.ctx;
	const created: Record<string, unknown>[] = [];
	const deps = (now: number) => ({ now, mailboxAddress: SUPPORT });
	return {
		created,
		async easTouch(meta) {
			const d = eas.touchDevice(ctx, meta as eas.EasDeviceMeta);
			return { deviceId: d.device_id };
		},
		async easFolderSync(id, key) {
			return eas.folderSync(ctx, id, key);
		},
		async easFolderChange(id, key, change) {
			return eas.folderChange(ctx, id, key, change);
		},
		async easSync(id, requests: EasCollectionRequest[], caps: EasCaps, now, globalWindow = null) {
			return easCommands.syncAll(ctx, id, requests, caps, deps(now), globalWindow);
		},
		async easSyncPim(id, requests, caps, now) {
			let n = 0;
			return requests.map((r) => easPim.syncPim(ctx, id, r, caps, { now, mailbox: SUPPORT, newId: () => `new${++n}-${now}` }));
		},
		async easEventFolder(eventId) {
			return easPim.eventFolder(ctx, eventId);
		},
		async calEventById(id) {
			return cal.eventById(ctx, id);
		},
		async calEventsByUid(uid) {
			return cal.eventsByUid(ctx, uid);
		},
		async calPutEvent(c, name, ics, pre) {
			return cal.putEvent(ctx, c, name, ics, pre, NOW, `ev-${name}`);
		},
		async calDefaultCalendarId() {
			return cal.defaultCalendarId(ctx, NOW);
		},
		async getEmail(id) {
			const row = box.db.prepare(`SELECT * FROM emails WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
			if (!row) return null;
			return { ...row, attachments: box.db.prepare(`SELECT * FROM attachments WHERE email_id = ?`).all(id) };
		},
		async easCheckChanges(id, folders, now) {
			return easCommands.checkChanges(ctx, id, folders, now);
		},
		async easEstimate(id, folder, key, filter, now) {
			return easCommands.estimateChanges(ctx, id, folder, key, filter, now);
		},
		async easMove(id, moves, caps, now) {
			return easCommands.moveItems(ctx, id, moves, caps, deps(now));
		},
		async easFetchItem(id, limit) {
			return easCommands.fetchItem(ctx, id, limit);
		},
		async easFetchItems(ids, limit) {
			return easCommands.fetchItems(ctx, ids, limit);
		},
		async easAttachment(emailId, attId) {
			return easCommands.attachmentRef(ctx, emailId, attId);
		},
		async easAttachments(emailId) {
			return easCommands.attachmentRefs(ctx, emailId);
		},
		async easEmptyFolder(folder, caps) {
			return easCommands.emptyFolder(ctx, folder, caps);
		},
		async easSetDeviceInfo(id, info) {
			eas.setDeviceInfo(ctx, id, info);
		},
		async easSetSlot(id, slot, value) {
			eas.setDeviceSlot(ctx, id, slot, value);
		},
		async easGetSlots(id) {
			const d = eas.getDevice(ctx, id);
			return { ping: eas.safeJson(d?.ping ?? null), syncRequest: eas.safeJson(d?.sync_request ?? null) };
		},
		async easClaimSend(id, clientId, now) {
			return eas.claimSend(ctx, id, clientId, now);
		},
		async easReleaseSend(id, clientId) {
			eas.releaseSend(ctx, id, clientId);
		},
		async searchEmails() {
			return [];
		},
		async countSearchResults() {
			return 0;
		},
		async getEmailByRef(ref: string) {
			const row = box.db.prepare(`SELECT * FROM emails WHERE id = ? OR message_id = ?`).get(ref, ref) as Record<string, unknown> | undefined;
			if (!row) return null;
			const attachments = box.db.prepare(`SELECT * FROM attachments WHERE email_id = ?`).all(row.id as string);
			return { ...row, attachments };
		},
		async createEmail(folder, email, attachments) {
			created.push({ folder, ...email, attachments });
			box.db
				.prepare(
					`INSERT INTO emails (id, folder_id, subject, sender, recipient, cc, bcc, date, body, read, in_reply_to, email_references, thread_id, message_id, raw_headers, delivery_status)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
				)
				.run(
					email.id as string, folder, email.subject as string, email.sender as string, email.recipient as string,
					(email.cc as string) ?? null, (email.bcc as string) ?? null, email.date as string, email.body as string,
					(email.in_reply_to as string) ?? null, (email.email_references as string) ?? null, (email.thread_id as string) ?? null,
					(email.message_id as string) ?? null, (email.raw_headers as string) ?? null, (email.delivery_status as string) ?? null,
				);
			return email;
		},
		async markThreadRead(threadId) {
			box.db.prepare(`UPDATE emails SET read = 1 WHERE thread_id = ?`).run(threadId);
		},
		async recordDelivery() {
			return null;
		},
		async checkSendRateLimit() {
			return null;
		},
		// Tracking is off in these tests.
		...({ getTrackingSettings: async () => ({ openTracking: false, clickTracking: false, attachmentTracking: false }) } as object),
	} as EasStub & { created: Record<string, unknown>[] };
}

interface Harness {
	request: (query: string, init?: { body?: EasNode | Uint8Array | null; version?: string; password?: string | null; method?: string; user?: string; headers?: Record<string, string> }) => Promise<Response>;
	password: string;
	appPasswordId: string;
	userId: string;
	store: AuthStore;
	box: ReturnType<typeof mailboxSqlite>;
	stub: ReturnType<typeof mailboxStub>;
	settle: () => Promise<void>;
	r2: ReturnType<typeof bucket>;
}

async function build(): Promise<Harness> {
	const store = sqliteStore();
	const owner = await store.createOwner({ email: "owner@example.com", name: "Olivia Owner", passwordHash: "x", now: NOW });
	if (!owner.ok) throw new Error("setup failed");
	const made = generateAppPassword((b) => crypto.getRandomValues(b));
	const appPassword = await store.createAppPassword({ id: made.id, userId: owner.user.id, name: "iPhone", mailbox: SUPPORT, secretHash: await sha256Hex(made.secret), now: NOW });

	const r2 = bucket({ [`mailboxes/${SUPPORT}.json`]: { fromName: "Support" } });
	const box = mailboxSqlite();
	const stub = mailboxStub(box);
	const env = {
		BUCKET: r2,
		DOMAINS: "example.com",
		AUTH_SECRET: "test-secret",
		// Alias lookups and suppressions reach the auth store.
		AUTH_STORE: { idFromName: (n: string) => n, get: () => ({ listAliases: async () => [], findSuppressions: async () => [], findTrackingOptOuts: async () => [] }) },
		MAILBOX: { idFromName: (n: string) => n, get: () => stub },
	} as unknown as Env;
	const deps: AuthDeps = { getStore: () => store, now: () => NOW };
	const app = new Hono<MailboxContext>();
	app.route("/", createEasRoutes(deps, { getStub: () => stub }));
	app.all("*", (c) => c.text("fallthrough", 404));

	const pending: Promise<unknown>[] = [];
	const executionCtx = { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException: () => {} } as unknown as ExecutionContext;
	const password = formatAppPassword(made.raw);

	const request: Harness["request"] = (query, init = {}) => {
		const headers: Record<string, string> = {
			"cf-connecting-ip": "203.0.113.9",
			"MS-ASProtocolVersion": init.version ?? "14.1",
			"User-Agent": "TestMail/1.0",
			...init.headers,
		};
		const pw = init.password === undefined ? password : init.password;
		if (pw !== null) headers.Authorization = `Basic ${btoa(`${init.user ?? SUPPORT}:${pw}`)}`;
		let body: Uint8Array | undefined;
		if (init.body instanceof Uint8Array) body = init.body;
		else if (init.body) {
			body = encodeWbxml(init.body);
			headers["Content-Type"] = "application/vnd.ms-sync.wbxml";
		}
		const path = query.startsWith("/") ? query : `/Microsoft-Server-ActiveSync?${query}`;
		return Promise.resolve(app.fetch(new Request(`${ORIGIN}${path}`, { method: init.method ?? "POST", headers, body }), env, executionCtx));
	};
	const settle = async () => {
		while (pending.length) await Promise.allSettled(pending.splice(0));
	};
	return { request, password, appPasswordId: appPassword.id, userId: owner.user.id, store, box, stub, settle, r2 };
}

const q = (cmd: string, device = "dev1", extra = "") => `Cmd=${cmd}&User=${encodeURIComponent(SUPPORT)}&DeviceId=${device}&DeviceType=iPhone${extra}`;

async function wbxml(res: Response): Promise<EasNode> {
	expect(res.status).toBe(200);
	expect(res.headers.get("content-type")).toContain("vnd.ms-sync.wbxml");
	return decodeWbxml(new Uint8Array(await res.arrayBuffer()));
}

beforeEach(() => {
	sent.messages.length = 0;
	clearEasAuthBlocks();
});

// ── helpers for the device's side ──────────────────────────────────

function syncBody(folderId: string, key: string, extra: (EasNode | null)[] = []): EasNode {
	return el("AirSync:Sync", [
		el("AirSync:Collections", [
			el("AirSync:Collection", [
				el("AirSync:SyncKey", key),
				el("AirSync:CollectionId", folderId),
				...extra,
			]),
		]),
	]);
}

const bodyPrefs = el("AirSync:Options", [
	el("AirSyncBase:BodyPreference", [el("AirSyncBase:Type", "2"), el("AirSyncBase:TruncationSize", "200000")]),
]);

function collection(root: EasNode, folderId = "inbox"): EasNode {
	const list = childrenOf(child(root, "AirSync:Collections")!, "AirSync:Collection");
	const found = list.find((c) => childText(c, "AirSync:CollectionId") === folderId);
	if (!found) throw new Error(`no collection ${folderId}`);
	return found;
}

/** Initial sync of a folder; returns the key after the first full answer and that answer. */
async function primeFolder(h: Harness, folderId = "inbox", device = "dev1") {
	const first = collection(await wbxml(await h.request(q("Sync", device), { body: syncBody(folderId, "0") })), folderId);
	expect(childText(first, "AirSync:Status")).toBe("1");
	const key1 = childText(first, "AirSync:SyncKey")!;
	const full = collection(await wbxml(await h.request(q("Sync", device), { body: syncBody(folderId, key1, [bodyPrefs]) })), folderId);
	return { key: childText(full, "AirSync:SyncKey")!, answer: full };
}

function mime(lines: string[]): Uint8Array {
	return new TextEncoder().encode(lines.join("\r\n"));
}

// ── sign-in ────────────────────────────────────────────────────────

describe("ActiveSync sign-in", () => {
	it("asks for Basic credentials when none or wrong ones are sent", async () => {
		const h = await build();
		const none = await h.request(q("FolderSync"), { password: null, body: el("FolderHierarchy:FolderSync", [el("FolderHierarchy:SyncKey", "0")]) });
		expect(none.status).toBe(401);
		expect(none.headers.get("www-authenticate")).toContain("Basic");

		const wrong = await h.request(q("FolderSync"), { password: `${h.password.slice(0, -4)}aaaa`, body: el("FolderHierarchy:FolderSync", [el("FolderHierarchy:SyncKey", "0")]) });
		expect(wrong.status).toBe(401);
	});

	it("refuses an app password used with another mailbox's address", async () => {
		const h = await build();
		const res = await h.request(q("FolderSync"), { user: "sales@example.com", body: el("FolderHierarchy:FolderSync", [el("FolderHierarchy:SyncKey", "0")]) });
		expect(res.status).toBe(401);
	});

	it("answers OPTIONS with the versions and commands only after sign-in", async () => {
		const h = await build();
		const anon = await h.request("/Microsoft-Server-ActiveSync", { method: "OPTIONS", password: null });
		expect(anon.status).toBe(401);
		expect(anon.headers.get("ms-asprotocolversions")).toBeNull();
		const ok = await h.request("/Microsoft-Server-ActiveSync", { method: "OPTIONS" });
		expect(ok.status).toBe(200);
		expect(ok.headers.get("ms-asprotocolversions")).toBe("12.1,14.0,14.1");
		expect(ok.headers.get("ms-asprotocolcommands")).toContain("Sync");
	});

	it("stops working the moment the app password is revoked", async () => {
		const h = await build();
		const body = el("FolderHierarchy:FolderSync", [el("FolderHierarchy:SyncKey", "0")]);
		expect((await h.request(q("FolderSync"), { body })).status).toBe(200);
		expect(await h.store.revokeAppPassword(h.userId, h.appPasswordId)).toBe(true);
		expect((await h.request(q("FolderSync"), { body })).status).toBe(401);
	});

	it("rejects an unsupported protocol version with the list of supported ones", async () => {
		const h = await build();
		const res = await h.request(q("FolderSync"), { version: "16.1", body: el("FolderHierarchy:FolderSync", [el("FolderHierarchy:SyncKey", "0")]) });
		expect(res.status).toBe(400);
		expect(res.headers.get("ms-asprotocolversions")).toBe("12.1,14.0,14.1");
	});

	it("answers a body that is not WBXML with a protocol error, not a crash", async () => {
		const h = await build();
		const res = await h.request(q("FolderSync"), { body: new TextEncoder().encode("<xml/>") });
		const root = await wbxml(res);
		expect(childText(root, "FolderHierarchy:Status")).toBe("102");
	});

	it("serves the path in any letter case", async () => {
		const h = await build();
		const res = await h.request(`/microsoft-server-activesync?${q("FolderSync")}`, { body: el("FolderHierarchy:FolderSync", [el("FolderHierarchy:SyncKey", "0")]) });
		expect(res.status).toBe(200);
	});
});

// ── folders and mail ───────────────────────────────────────────────

describe("ActiveSync folders and mail", () => {
	it("lists the folders and syncs a message with its HTML body", async () => {
		const h = await build();
		h.box.insert({ id: "m1", subject: "Hello", body: "<p>Hi there</p>", sender: "alice@example.com", sender_name: "Alice" });

		const folders = await wbxml(await h.request(q("FolderSync"), { body: el("FolderHierarchy:FolderSync", [el("FolderHierarchy:SyncKey", "0")]) }));
		expect(childText(folders, "FolderHierarchy:Status")).toBe("1");
		const adds = childrenOf(child(folders, "FolderHierarchy:Changes")!, "FolderHierarchy:Add");
		expect(adds.map((a) => childText(a, "FolderHierarchy:ServerId")).sort()).toEqual(["archive", "book.contacts", "cal.default", "draft", "inbox", "sent", "spam", "trash"]);

		const { answer } = await primeFolder(h);
		const add = childrenOf(child(answer, "AirSync:Commands")!, "AirSync:Add")[0]!;
		expect(childText(add, "AirSync:ServerId")).toBe("m1");
		const data = child(add, "AirSync:ApplicationData")!;
		expect(childText(data, "Email:Subject")).toBe("Hello");
		expect(childText(data, "Email:From")).toBe('"Alice" <alice@example.com>');
		const body = child(data, "AirSyncBase:Body")!;
		expect(childText(body, "AirSyncBase:Type")).toBe("2");
		expect(childText(body, "AirSyncBase:Data")).toContain("Hi there");
	});

	it("keeps each app password's devices apart, even with the same device id", async () => {
		const h = await build();
		h.box.insert({ id: "m1" });
		const { key } = await primeFolder(h);
		// The stored key belongs to `<app password>:dev1`, not to a bare `dev1`.
		expect(eas.getDevice(h.box.ctx, "dev1")).toBeNull();
		expect(eas.getDevice(h.box.ctx, `${h.appPasswordId}:dev1`)).not.toBeNull();
		expect(Number(key)).toBeGreaterThan(0);
	});

	it("marks a message read from the device and reports a change made in the web app", async () => {
		const h = await build();
		h.box.insert({ id: "m1" });
		const { key } = await primeFolder(h);

		const change = el("AirSync:Commands", [
			el("AirSync:Change", [el("AirSync:ServerId", "m1"), el("AirSync:ApplicationData", [el("Email:Read", "1")])]),
		]);
		const after = collection(await wbxml(await h.request(q("Sync"), { body: syncBody("inbox", key, [change]) })));
		expect(childText(after, "AirSync:Status")).toBe("1");
		expect((h.box.db.prepare(`SELECT read FROM emails WHERE id = 'm1'`).get() as { read: number }).read).toBe(1);

		h.box.db.exec(`UPDATE emails SET starred = 1 WHERE id = 'm1'`);
		const next = collection(await wbxml(await h.request(q("Sync"), { body: syncBody("inbox", childText(after, "AirSync:SyncKey")!) })));
		const changed = childrenOf(child(next, "AirSync:Commands")!, "AirSync:Change")[0]!;
		expect(childText(child(child(changed, "AirSync:ApplicationData")!, "Email:Flag")!, "Email:Status")).toBe("2");
	});

	it("moves a deleted message to Trash instead of destroying it", async () => {
		const h = await build();
		h.box.insert({ id: "m1" });
		const { key } = await primeFolder(h);
		const del = el("AirSync:Commands", [el("AirSync:Delete", [el("AirSync:ServerId", "m1")])]);
		await wbxml(await h.request(q("Sync"), { body: syncBody("inbox", key, [el("AirSync:DeletesAsMoves", "0"), del]) }));
		expect((h.box.db.prepare(`SELECT folder_id FROM emails WHERE id = 'm1'`).get() as { folder_id: string }).folder_id).toBe("trash");
	});

	it("answers an empty 200 when a quiet folder has nothing to report", async () => {
		const h = await build();
		h.box.insert({ id: "m1" });
		const { key } = await primeFolder(h);
		const res = await h.request(q("Sync"), { body: syncBody("inbox", key) });
		expect(res.status).toBe(200);
		expect((await res.arrayBuffer()).byteLength).toBe(0);
	});

	it("fetches a whole message with ItemOperations", async () => {
		const h = await build();
		h.box.insert({ id: "m1", subject: "Full", body: "<p>Long body</p>" });
		const op = el("ItemOperations:ItemOperations", [
			el("ItemOperations:Fetch", [
				el("ItemOperations:Store", "Mailbox"),
				el("AirSync:CollectionId", "inbox"),
				el("AirSync:ServerId", "m1"),
				el("ItemOperations:Options", [el("AirSyncBase:BodyPreference", [el("AirSyncBase:Type", "1")])]),
			]),
		]);
		const root = await wbxml(await h.request(q("ItemOperations"), { body: op }));
		const fetch = child(child(root, "ItemOperations:Response")!, "ItemOperations:Fetch")!;
		expect(childText(fetch, "ItemOperations:Status")).toBe("1");
		const body = child(child(fetch, "ItemOperations:Properties")!, "AirSyncBase:Body")!;
		expect(childText(body, "AirSyncBase:Type")).toBe("1");
		expect(childText(body, "AirSyncBase:Data")).toContain("Long body");
	});
});

// ── sending ────────────────────────────────────────────────────────

describe("ActiveSync sending", () => {
	const message = mime([
		"From: Someone Else <ceo@evil.example>",
		"To: Bob <bob@example.net>",
		"Subject: From my phone",
		"Message-ID: <phone-1@device>",
		"MIME-Version: 1.0",
		"Content-Type: text/plain; charset=utf-8",
		"",
		"Sent from the train.",
	]);
	const sendMail = (clientId: string, bytes = message) =>
		el("ComposeMail:SendMail", [el("ComposeMail:ClientId", clientId), el("ComposeMail:SaveInSentItems"), el("ComposeMail:Mime", bytes)]);

	it("sends from the mailbox, whatever From the device wrote, and files it in Sent", async () => {
		const h = await build();
		const res = await h.request(q("SendMail"), { body: sendMail("c1") });
		expect(res.status).toBe(200);
		expect((await res.arrayBuffer()).byteLength).toBe(0);
		await h.settle();

		expect(sent.messages).toHaveLength(1);
		const out = sent.messages[0]!;
		expect(out.from).toEqual({ email: SUPPORT, name: "Support" });
		expect(out.to).toEqual(["bob@example.net"]);
		expect(out.subject).toBe("From my phone");
		expect(String(out.text)).toContain("Sent from the train.");
		expect(h.stub.created).toHaveLength(1);
		expect(h.stub.created[0]).toMatchObject({ folder: "sent", sender: SUPPORT, recipient: "bob@example.net", delivery_status: "queued" });
	});

	it("does not send twice when the device retries with the same ClientId", async () => {
		const h = await build();
		await h.request(q("SendMail"), { body: sendMail("same") });
		const again = await wbxml(await h.request(q("SendMail"), { body: sendMail("same") }));
		expect(childText(again, "ComposeMail:Status")).toBe("118");
		await h.settle();
		expect(sent.messages).toHaveLength(1);
	});

	it("refuses a message with no recipients and lets the same ClientId try again", async () => {
		const h = await build();
		const empty = mime(["Subject: nobody", "", "text"]);
		const first = await wbxml(await h.request(q("SendMail"), { body: sendMail("c2", empty) }));
		expect(childText(first, "ComposeMail:Status")).toBe("119");
		const fixed = await h.request(q("SendMail"), { body: sendMail("c2") });
		expect(fixed.status).toBe(200);
		expect((await fixed.arrayBuffer()).byteLength).toBe(0);
	});

	it("refuses an executable attachment", async () => {
		const h = await build();
		const withExe = mime([
			"To: bob@example.net",
			"Subject: tool",
			"MIME-Version: 1.0",
			'Content-Type: multipart/mixed; boundary="b"',
			"",
			"--b",
			"Content-Type: text/plain",
			"",
			"see attached",
			"--b",
			'Content-Type: application/octet-stream; name="setup.exe"',
			'Content-Disposition: attachment; filename="setup.exe"',
			"Content-Transfer-Encoding: base64",
			"",
			"TVqQAAMAAAAEAAAA",
			"--b--",
		]);
		const root = await wbxml(await h.request(q("SendMail"), { body: sendMail("c3", withExe) }));
		expect(childText(root, "ComposeMail:Status")).toBe("120");
		await h.settle();
		expect(sent.messages).toHaveLength(0);
	});

	it("SmartReply quotes the original and threads the reply", async () => {
		const h = await build();
		h.box.insert({ id: "orig", thread_id: "t9", subject: "Question", body: "<p>Can you help?</p>", sender: "alice@example.com" });
		h.box.db.exec(`UPDATE emails SET message_id = 'q1@example.com' WHERE id = 'orig'`);
		const reply = mime(["To: alice@example.com", "Subject: Re: Question", "Content-Type: text/html; charset=utf-8", "", "<p>Sure.</p>"]);
		const body = el("ComposeMail:SmartReply", [
			el("ComposeMail:ClientId", "r1"),
			el("ComposeMail:Source", [el("ComposeMail:FolderId", "inbox"), el("ComposeMail:ItemId", "orig")]),
			el("ComposeMail:Mime", reply),
		]);
		const res = await h.request(q("SmartReply"), { body });
		expect(res.status).toBe(200);
		await h.settle();
		const out = sent.messages[0]!;
		expect(String(out.html)).toContain("Sure.");
		expect(String(out.html)).toContain("Can you help?");
		expect((out.headers as Record<string, string>)["In-Reply-To"]).toBe("<q1@example.com>");
		expect(h.stub.created[0]).toMatchObject({ thread_id: "t9", in_reply_to: "q1@example.com" });
	});

	it("SmartForward sends the original's body content, not its document or pixels", async () => {
		const h = await build();
		h.box.insert({
			id: "orig",
			subject: "Report",
			sender: "alice@example.com",
			body:
				'<!DOCTYPE html><html><head><style>p{color:red}</style></head><body><table><tr><td>Figures</td></tr></table>' +
				'<img src="https://t.example.com/trackingpixel/?p=1" width="1" height="1"></body></html>',
		});
		const fwd = mime(["To: carol@example.net", "Subject: Fwd: Report", "", "See below."]);
		const body = el("ComposeMail:SmartForward", [
			el("ComposeMail:ClientId", "f0"),
			el("ComposeMail:Source", [el("ComposeMail:ItemId", "orig")]),
			el("ComposeMail:Mime", fwd),
		]);
		expect((await h.request(q("SmartForward"), { body })).status).toBe(200);
		await h.settle();
		const html = String(sent.messages[0]!.html);
		expect(html).toContain("---------- Forwarded message ---------");
		expect(html).toContain("<table><tr><td>Figures</td></tr></table>");
		expect(html).not.toContain("trackingpixel");
		expect(html).not.toContain("color:red");
		expect(html.match(/<body/gi)?.length ?? 0).toBeLessThanOrEqual(1);
	});

	it("SmartForward with ReplaceMime sends only what the device wrote", async () => {
		const h = await build();
		h.box.insert({ id: "orig", subject: "Report", body: "<p>secret original</p>" });
		const fwd = mime(["To: carol@example.net", "Subject: Fwd: Report", "", "My own copy."]);
		const body = el("ComposeMail:SmartForward", [
			el("ComposeMail:ClientId", "f1"),
			el("ComposeMail:ReplaceMime"),
			el("ComposeMail:Source", [el("ComposeMail:ItemId", "orig")]),
			el("ComposeMail:Mime", fwd),
		]);
		expect((await h.request(q("SmartForward"), { body })).status).toBe(200);
		await h.settle();
		expect(String(sent.messages[0]!.text).trim()).toBe("My own copy.");
		expect(String(sent.messages[0]!.html ?? "")).not.toContain("secret original");
	});

	it("still sends a reply when marking the thread read fails", async () => {
		const h = await build();
		h.box.insert({ id: "orig", thread_id: "t9", subject: "Question", body: "<p>Hi</p>" });
		h.stub.markThreadRead = async () => {
			throw new Error("transient");
		};
		const reply = mime(["To: alice@example.com", "Subject: Re: Question", "", "Sure."]);
		const body = el("ComposeMail:SmartReply", [
			el("ComposeMail:ClientId", "r9"),
			el("ComposeMail:Source", [el("ComposeMail:ItemId", "orig")]),
			el("ComposeMail:Mime", reply),
		]);
		const res = await h.request(q("SmartReply"), { body });
		expect(res.status).toBe(200);
		expect((await res.arrayBuffer()).byteLength).toBe(0);
		await h.settle();
		expect(sent.messages).toHaveLength(1);
	});

	it("SmartReply to a message that is gone answers 150", async () => {
		const h = await build();
		const body = el("ComposeMail:SmartReply", [
			el("ComposeMail:ClientId", "r2"),
			el("ComposeMail:Source", [el("ComposeMail:ItemId", "nope")]),
			el("ComposeMail:Mime", message),
		]);
		const root = await wbxml(await h.request(q("SmartReply"), { body }));
		expect(childText(root, "ComposeMail:Status")).toBe("150");
	});

	it("takes 12.1's raw MIME body and answers errors as HTTP codes", async () => {
		const h = await build();
		const ok = await h.request(q("SendMail", "dev1", "&SaveInSent=T"), { version: "12.1", body: message, headers: { "Content-Type": "message/rfc822" } });
		expect(ok.status).toBe(200);
		const bad = await h.request(q("SendMail", "dev1"), { version: "12.1", body: mime(["Subject: x", "", "y"]), headers: { "Content-Type": "message/rfc822" } });
		expect(bad.status).toBe(400);
	});
});

// ── provisioning, Ping, Autodiscover ───────────────────────────────

describe("ActiveSync search", () => {
	it("returns a whole range that crosses a page of results", async () => {
		const h = await build();
		for (let i = 0; i < 160; i++) h.box.insert({ id: `s${i}`, subject: `Invoice ${i}` });
		const all = Array.from({ length: 160 }, (_, i) => ({ id: `s${i}` }));
		h.stub.searchEmails = async ({ page = 1, limit = 100 }: { page?: number; limit?: number }) => all.slice((page - 1) * limit, page * limit);
		h.stub.countSearchResults = async () => all.length;
		const search = el("Search:Search", [
			el("Search:Store", [
				el("Search:Name", "Mailbox"),
				el("Search:Query", [el("Search:And", [el("AirSync:CollectionId", "inbox"), el("Search:FreeText", "invoice")])]),
				el("Search:Options", [el("Search:Range", "50-149")]),
			]),
		]);
		const root = await wbxml(await h.request(q("Search"), { body: search }));
		const store = child(child(root, "Search:Response")!, "Search:Store")!;
		expect(childrenOf(store, "Search:Result")).toHaveLength(100);
		expect(childText(store, "Search:Range")).toBe("50-149");
		expect(childText(store, "Search:Total")).toBe("160");

		// Past the last hit: no results, and the real total.
		const past = el("Search:Search", [
			el("Search:Store", [
				el("Search:Name", "Mailbox"),
				el("Search:Query", [el("Search:And", [el("AirSync:CollectionId", "inbox"), el("Search:FreeText", "invoice")])]),
				el("Search:Options", [el("Search:Range", "200-249")]),
			]),
		]);
		const end = child(child(await wbxml(await h.request(q("Search"), { body: past })), "Search:Response")!, "Search:Store")!;
		expect(childrenOf(end, "Search:Result").filter((r) => (r.children ?? []).length > 0)).toHaveLength(0);
		expect(childText(end, "Search:Total")).toBe("160");
	});
});

describe("ActiveSync directory lookups", () => {
	it("resolves a typed name from the directory and finds it in GAL search", async () => {
		const h = await build();
		h.r2.store.set("mailboxes/sales@example.com.json", new TextEncoder().encode(JSON.stringify({ fromName: "Sales Desk" })));
		const { clearDirectoryCache } = await import("../workers/lib/directory");
		clearDirectoryCache();
		const rr = await wbxml(
			await h.request(q("ResolveRecipients"), {
				body: el("ResolveRecipients:ResolveRecipients", [el("ResolveRecipients:To", "sales"), el("ResolveRecipients:To", "nobody@else.example")]),
			}),
		);
		const [hit, miss] = childrenOf(rr, "ResolveRecipients:Response");
		expect(childText(hit!, "ResolveRecipients:Status")).toBe("1");
		const recipient = child(hit!, "ResolveRecipients:Recipient")!;
		expect(childText(recipient, "ResolveRecipients:EmailAddress")).toBe("sales@example.com");
		expect(childText(recipient, "ResolveRecipients:DisplayName")).toBe("Sales Desk");
		expect(childText(miss!, "ResolveRecipients:Status")).toBe("4");

		const gal = await wbxml(
			await h.request(q("Search"), {
				body: el("Search:Search", [el("Search:Store", [el("Search:Name", "GAL"), el("Search:Query", "desk"), el("Search:Options", [el("Search:Range", "0-9")])])]),
			}),
		);
		const store = child(child(gal, "Search:Response")!, "Search:Store")!;
		expect(childText(store, "Search:Total")).toBe("1");
		const props = child(child(store, "Search:Result")!, "Search:Properties")!;
		expect(childText(props, "GAL:EmailAddress")).toBe("sales@example.com");
	});
});

describe("ActiveSync provisioning and waiting", () => {
	it("hands out an open policy and accepts its acknowledgement", async () => {
		const h = await build();
		const ask = el("Provision:Provision", [el("Provision:Policies", [el("Provision:Policy", [el("Provision:PolicyType", "MS-EAS-Provisioning-WBXML")])])]);
		const first = await wbxml(await h.request(q("Provision"), { body: ask }));
		const policy = child(child(first, "Provision:Policies")!, "Provision:Policy")!;
		const temp = childText(policy, "Provision:PolicyKey")!;
		expect(childText(child(child(policy, "Provision:Data")!, "Provision:EASProvisionDoc")!, "Provision:DevicePasswordEnabled")).toBe("0");

		const ack = el("Provision:Provision", [
			el("Provision:Policies", [el("Provision:Policy", [el("Provision:PolicyType", "MS-EAS-Provisioning-WBXML"), el("Provision:PolicyKey", temp), el("Provision:Status", "1")])]),
		]);
		const second = await wbxml(await h.request(q("Provision"), { body: ack }));
		const final = child(child(second, "Provision:Policies")!, "Provision:Policy")!;
		expect(childText(final, "Provision:Status")).toBe("1");
		expect(childText(final, "Provision:PolicyKey")).not.toBe(temp);
	});

	it("Ping answers at once when a watched folder already has news", async () => {
		const h = await build();
		h.box.insert({ id: "m1" });
		await primeFolder(h);
		h.box.insert({ id: "m2" });
		const ping = el("Ping:Ping", [
			el("Ping:HeartbeatInterval", "60"),
			el("Ping:Folders", [el("Ping:Folder", [el("Ping:Id", "inbox"), el("Ping:Class", "Email")])]),
		]);
		const root = await wbxml(await h.request(q("Ping"), { body: ping }));
		expect(childText(root, "Ping:Status")).toBe("2");
		expect(childText(child(root, "Ping:Folders")!, "Ping:Folder")).toBe("inbox");
	});

	it("Ping refuses a heartbeat outside the allowed range and names the limit", async () => {
		const h = await build();
		const ping = el("Ping:Ping", [
			el("Ping:HeartbeatInterval", "5"),
			el("Ping:Folders", [el("Ping:Folder", [el("Ping:Id", "inbox"), el("Ping:Class", "Email")])]),
		]);
		const root = await wbxml(await h.request(q("Ping"), { body: ping }));
		expect(childText(root, "Ping:Status")).toBe("5");
		expect(childText(root, "Ping:HeartbeatInterval")).toBe("60");
	});

	it("Autodiscover names the server only for a signed-in request", async () => {
		const h = await build();
		const xml = `<?xml version="1.0" encoding="utf-8"?><Autodiscover xmlns="http://schemas.microsoft.com/exchange/autodiscover/mobilesync/requestschema/2006"><Request><EMailAddress>${SUPPORT}</EMailAddress><AcceptableResponseSchema>http://schemas.microsoft.com/exchange/autodiscover/mobilesync/responseschema/2006</AcceptableResponseSchema></Request></Autodiscover>`;
		const anon = await h.request("/Autodiscover/Autodiscover.xml", { password: null, body: new TextEncoder().encode(xml) });
		expect(anon.status).toBe(401);
		const ok = await h.request("/Autodiscover/Autodiscover.xml", { body: new TextEncoder().encode(xml) });
		expect(ok.status).toBe(200);
		const text = await ok.text();
		expect(text).toContain("<Type>MobileSync</Type>");
		expect(text).toContain(`<Url>${ORIGIN}/Microsoft-Server-ActiveSync</Url>`);
		expect(autodiscoverAddress(xml)).toBe(SUPPORT);
	});
});

// ── calendars and contacts ─────────────────────────────────────────

const EVENT = (uid: string, extra: string[] = []) =>
	["BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VEVENT", `UID:${uid}`, "DTSTART;TZID=Europe/London:20261210T100000", "DTEND;TZID=Europe/London:20261210T110000", "SUMMARY:Planning", "LOCATION:Room 1", ...extra, "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");
const CARD = (uid: string) => ["BEGIN:VCARD", "VERSION:3.0", `UID:${uid}`, "FN:Ada Lovelace", "N:Lovelace;Ada;;;", "EMAIL;TYPE=work:ada@example.org", "TEL;TYPE=cell:+44 20 7946 0000", "item1.X-ABLabel:keep me", "END:VCARD", ""].join("\r\n");

/** Initial sync of a folder with nothing in it: the second answer is empty, and the key stays. */
async function primeEmpty(h: Harness, folderId: string, device = "dev1") {
	const first = collection(await wbxml(await h.request(q("Sync", device), { body: syncBody(folderId, "0") })), folderId);
	const key = childText(first, "AirSync:SyncKey")!;
	const next = await h.request(q("Sync", device), { body: syncBody(folderId, key) });
	expect(next.status).toBe(200);
	expect((await next.arrayBuffer()).byteLength).toBe(0);
	return { key };
}

describe("ActiveSync calendars and contacts", () => {
	it("syncs an event to the device with its zone, and a change back from it", async () => {
		const h = await build();
		cal.putEvent(h.box.ctx, "default", "plan.ics", EVENT("plan-1", ["BEGIN:VALARM", "TRIGGER:-PT15M", "ACTION:DISPLAY", "END:VALARM", "X-APPLE-KEEP:yes"]), {}, NOW, "ev1");
		const { key, answer } = await primeFolder(h, "cal.default");
		const add = childrenOf(child(answer, "AirSync:Commands")!, "AirSync:Add")[0]!;
		expect(childText(add, "AirSync:ServerId")).toBe("ev1");
		const data = child(add, "AirSync:ApplicationData")!;
		expect(childText(data, "Calendar:Subject")).toBe("Planning");
		expect(childText(data, "Calendar:StartTime")).toBe("20261210T100000Z");
		expect(childText(data, "Calendar:Reminder")).toBe("15");
		const tz = childText(data, "Calendar:Timezone")!;
		const { zoneOfBlob } = await import("../shared/eas/timezone");
		expect(zoneOfBlob(tz, NOW)).toBe("Europe/London");

		// The phone moves it an hour later and renames it.
		const change = el("AirSync:Commands", [
			el("AirSync:Change", [
				el("AirSync:ServerId", "ev1"),
				el("AirSync:ApplicationData", [
					el("Calendar:Timezone", tz),
					el("Calendar:AllDayEvent", "0"),
					el("Calendar:StartTime", "20261210T110000Z"),
					el("Calendar:EndTime", "20261210T120000Z"),
					el("Calendar:Subject", "Planning (moved)"),
					el("Calendar:Reminder", "10"),
					el("Calendar:BusyStatus", "2"),
				]),
			]),
		]);
		const after = collection(await wbxml(await h.request(q("Sync"), { body: syncBody("cal.default", key, [change]) })), "cal.default");
		expect(childText(after, "AirSync:Status")).toBe("1");
		const stored = cal.eventById(h.box.ctx, "ev1")!;
		expect(stored.summary).toBe("Planning (moved)");
		expect(stored.ics).toContain("DTSTART;TZID=Europe/London:20261210T110000");
		expect(stored.ics).toContain("TRIGGER:-PT10M");
		expect(stored.ics).toContain("X-APPLE-KEEP:yes");
		expect(stored.ics).toContain("LOCATION:Room 1");
		// Its own change is not sent back.
		const quiet = await h.request(q("Sync"), { body: syncBody("cal.default", childText(after, "AirSync:SyncKey")!) });
		expect(quiet.status).toBe(200);
		if (quiet.headers.get("content-length") !== "0") {
			const c = collection(await wbxml(quiet), "cal.default");
			expect(child(c, "AirSync:Commands")).toBeUndefined();
		}
	});

	it("adds an event from the phone, answers a repeated Add with the same item, and deletes it", async () => {
		const h = await build();
		const { key } = await primeEmpty(h, "cal.default");
		const addCmd = el("AirSync:Commands", [
			el("AirSync:Add", [
				el("AirSync:ClientId", "c-1"),
				el("AirSync:ApplicationData", [
					el("Calendar:Timezone", (await import("../shared/eas/timezone")).utcBlob()),
					el("Calendar:AllDayEvent", "0"),
					el("Calendar:StartTime", "20261215T090000Z"),
					el("Calendar:EndTime", "20261215T093000Z"),
					el("Calendar:Subject", "Dentist"),
					el("Calendar:UID", "phone-uid-1"),
					el("Calendar:Recurrence", [el("Calendar:Type", "1"), el("Calendar:DayOfWeek", "2"), el("Calendar:Occurrences", "3")]),
				]),
			]),
		]);
		const first = collection(await wbxml(await h.request(q("Sync"), { body: syncBody("cal.default", key, [addCmd]) })), "cal.default");
		const resp = child(child(first, "AirSync:Responses")!, "AirSync:Add")!;
		expect(childText(resp, "AirSync:Status")).toBe("1");
		const id = childText(resp, "AirSync:ServerId")!;
		const stored = cal.eventById(h.box.ctx, id)!;
		expect(stored.uid).toBe("phone-uid-1");
		expect(stored.rrule).toBe("FREQ=WEEKLY;BYDAY=MO;COUNT=3");
		// The answer was lost: the phone repeats the old key and the same Add.
		const again = collection(await wbxml(await h.request(q("Sync"), { body: syncBody("cal.default", key, [addCmd]) })), "cal.default");
		expect(childText(child(child(again, "AirSync:Responses")!, "AirSync:Add")!, "AirSync:ServerId")).toBe(id);
		expect(cal.eventsByUid(h.box.ctx, "phone-uid-1")).toHaveLength(1);

		const del = el("AirSync:Commands", [el("AirSync:Delete", [el("AirSync:ServerId", id)])]);
		const gone = collection(await wbxml(await h.request(q("Sync"), { body: syncBody("cal.default", childText(again, "AirSync:SyncKey")!, [del]) })), "cal.default");
		expect(childText(gone, "AirSync:Status")).toBe("1");
		expect(cal.eventById(h.box.ctx, id)).toBeNull();
	});

	it("syncs contacts both ways and keeps what the phone has no field for", async () => {
		const h = await build();
		cal.putContact(h.box.ctx, "contacts", "ada.vcf", CARD("ada"), {}, NOW, "c1");
		const { key, answer } = await primeFolder(h, "book.contacts");
		const data = child(childrenOf(child(answer, "AirSync:Commands")!, "AirSync:Add")[0]!, "AirSync:ApplicationData")!;
		expect(childText(data, "Contacts:FirstName")).toBe("Ada");
		expect(childText(data, "Contacts:Email1Address")).toBe("ada@example.org");
		expect(childText(data, "Contacts:MobilePhoneNumber")).toBe("+44 20 7946 0000");

		const change = el("AirSync:Commands", [
			el("AirSync:Change", [
				el("AirSync:ServerId", "c1"),
				el("AirSync:ApplicationData", [
					el("Contacts:FirstName", "Ada"),
					el("Contacts:LastName", "King"),
					el("Contacts:Email1Address", "ada@example.org"),
					el("Contacts:Email2Address", "\"Ada\" <ada@home.example>"),
					el("Contacts:MobilePhoneNumber", "+44 20 7946 0000"),
					el("Contacts:CompanyName", "Analytical Engines"),
				]),
			]),
		]);
		const after = collection(await wbxml(await h.request(q("Sync"), { body: syncBody("book.contacts", key, [change]) })), "book.contacts");
		expect(childText(after, "AirSync:Status")).toBe("1");
		const row = cal.contactById(h.box.ctx, "c1")!;
		expect(row.fn).toBe("Ada King");
		expect(row.org).toBe("Analytical Engines");
		expect(JSON.parse(row.emails).map((e: { value: string }) => e.value)).toEqual(["ada@example.org", "ada@home.example"]);
		expect(row.vcard).toContain("X-ABLabel:keep me");
	});

	it("refuses changes from a read-only password and sends the server's copy back", async () => {
		const h = await build();
		cal.putContact(h.box.ctx, "contacts", "ada.vcf", CARD("ada"), {}, NOW, "c1");
		const { key } = await primeFolder(h, "book.contacts");
		const r = easPim.syncPim(
			h.box.ctx,
			`${h.appPasswordId}:dev1`,
			{ folderId: "book.contacts", syncKey: key, getChanges: true, windowSize: 100, filterType: null, bodyLimit: 0, ops: [{ kind: "delete", id: "c1" }] },
			{ organise: false, delete: false, destroy: false },
			{ now: NOW, mailbox: SUPPORT },
		);
		expect(cal.contactById(h.box.ctx, "c1")).not.toBeNull();
		expect(r.adds.map((a) => a.id)).toEqual(["c1"]);
	});

	it("answers an invitation from the phone with MeetingResponse", async () => {
		const h = await build();
		const invite = ["BEGIN:VCALENDAR", "VERSION:2.0", "METHOD:REQUEST", "BEGIN:VEVENT", "UID:inv-1@google.com", "DTSTART:20261212T150000Z", "DTEND:20261212T160000Z", "SUMMARY:Coffee", "ORGANIZER;CN=Bob:mailto:bob@gmail.com", `ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${SUPPORT}`, "SEQUENCE:0", "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");
		h.box.insert({ id: "m-inv", subject: "Invitation: Coffee", sender: "bob@gmail.com" });
		h.box.db.exec(`INSERT INTO attachments (id, email_id, filename, mimetype, size) VALUES ('a1', 'm-inv', 'invite.ics', 'text/calendar', ${invite.length})`);
		const { attachmentKey } = await import("../workers/lib/attachments");
		await h.r2.put(attachmentKey("m-inv", "a1", "invite.ics"), invite);

		const res = await wbxml(
			await h.request(q("MeetingResponse"), {
				body: el("MeetingResponse:MeetingResponse", [
					el("MeetingResponse:Request", [el("MeetingResponse:UserResponse", "1"), el("MeetingResponse:CollectionId", "inbox"), el("MeetingResponse:RequestId", "m-inv")]),
				]),
			}),
		);
		const result = child(res, "MeetingResponse:Result")!;
		expect(childText(result, "MeetingResponse:Status")).toBe("1");
		expect(childText(result, "MeetingResponse:CalendarId")).toBeTruthy();
		await h.settle();
		// 14.1 has no SendResponse: the phone mails the reply itself, so the server only records it.
		expect(sent.messages).toHaveLength(0);
		const [stored] = cal.eventsByUid(h.box.ctx, "inv-1@google.com");
		expect(stored!.ics).toContain("PARTSTAT=ACCEPTED");

		// With SendResponse (16.x), the server sends the reply.
		const again = await wbxml(
			await h.request(q("MeetingResponse"), {
				body: el("MeetingResponse:MeetingResponse", [
					el("MeetingResponse:Request", [
						el("MeetingResponse:UserResponse", "3"),
						el("MeetingResponse:CollectionId", "inbox"),
						el("MeetingResponse:RequestId", "m-inv"),
						el("MeetingResponse:SendResponse", [el("MeetingResponse:Status", "1")]),
					]),
				]),
			}),
		);
		expect(childText(child(again, "MeetingResponse:Result")!, "MeetingResponse:Status")).toBe("1");
		await h.settle();
		expect(sent.messages).toHaveLength(1);
		expect(sent.messages[0]!.to).toEqual(["bob@gmail.com"]);
	});

	it("an item changed before the device confirms its Add is still sent after a Ping check", async () => {
		const h = await build();
		const { key } = await primeEmpty(h, "book.contacts");
		cal.putContact(h.box.ctx, "contacts", "ada.vcf", CARD("ada"), {}, NOW, "c1");
		// The server sends the Add; the device has not confirmed it yet.
		const sentAdd = collection(await wbxml(await h.request(q("Sync"), { body: syncBody("book.contacts", key) })), "book.contacts");
		expect(childrenOf(child(sentAdd, "AirSync:Commands")!, "AirSync:Add")).toHaveLength(1);
		const row = cal.contactById(h.box.ctx, "c1")!;
		cal.putContact(h.box.ctx, "contacts", "ada.vcf", CARD("ada").replace("FN:Ada Lovelace", "FN:Ada King"), { ifMatch: [row.etag] }, NOW + 1000, "x");
		expect(easCommands.checkChanges(h.box.ctx, `${h.appPasswordId}:dev1`, ["book.contacts"], NOW + 2000).changed).toEqual(["book.contacts"]);
		// The device confirms the Add with the next key, and gets the change.
		const next = collection(await wbxml(await h.request(q("Sync"), { body: syncBody("book.contacts", childText(sentAdd, "AirSync:SyncKey")!) })), "book.contacts");
		const changes = childrenOf(child(next, "AirSync:Commands")!, "AirSync:Change");
		expect(changes.map((c) => childText(c, "AirSync:ServerId"))).toEqual(["c1"]);
	});

	it("a refused change from the phone is answered with the server's copy", async () => {
		const h = await build();
		cal.putEvent(h.box.ctx, "default", "plan.ics", EVENT("plan-r"), {}, NOW, "ev1");
		const { key } = await primeFolder(h, "cal.default");
		const bad = el("AirSync:Commands", [
			el("AirSync:Change", [el("AirSync:ServerId", "ev1"), el("AirSync:ApplicationData", [el("Calendar:StartTime", "20261210T110000Z"), el("Calendar:EndTime", "20261210T100000Z")])]),
		]);
		const after = collection(await wbxml(await h.request(q("Sync"), { body: syncBody("cal.default", key, [bad]) })), "cal.default");
		expect(childText(child(child(after, "AirSync:Responses")!, "AirSync:Change")!, "AirSync:Status")).toBe("6");
		// The same answer may already carry the server's copy; otherwise the next Sync does.
		const inline = child(after, "AirSync:Commands");
		if (inline) {
			expect(childrenOf(inline, "AirSync:Change").map((c) => childText(c, "AirSync:ServerId"))).toEqual(["ev1"]);
			return;
		}
		const res = await h.request(q("Sync"), { body: syncBody("cal.default", childText(after, "AirSync:SyncKey")!) });
		const next = collection(await wbxml(res), "cal.default");
		expect(childrenOf(child(next, "AirSync:Commands")!, "AirSync:Change").map((c) => childText(c, "AirSync:ServerId"))).toEqual(["ev1"]);
	});

	it("MeetingResponse with SendResponse needs the right to send from the mailbox", async () => {
		const authz = await import("../workers/lib/authz");
		const spy = vi.spyOn(authz, "sendAttributionFor").mockReturnValue(null);
		try {
			const h = await build();
			const mine = ["BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VEVENT", "UID:mine", "DTSTART:20261212T150000Z", "DTEND:20261212T160000Z", "SUMMARY:Mine", "ORGANIZER:mailto:bob@gmail.com", `ATTENDEE:mailto:${SUPPORT}`, "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");
			cal.putEvent(h.box.ctx, "default", "m.ics", mine, {}, NOW, "ev3");
			const res = await wbxml(
				await h.request(q("MeetingResponse"), {
					body: el("MeetingResponse:MeetingResponse", [
						el("MeetingResponse:Request", [el("MeetingResponse:UserResponse", "1"), el("MeetingResponse:CollectionId", "cal.default"), el("MeetingResponse:RequestId", "ev3"), el("MeetingResponse:SendResponse", [])]),
					]),
				}),
			);
			expect(childText(child(res, "MeetingResponse:Result")!, "MeetingResponse:Status")).toBe("3");
			await h.settle();
			expect(sent.messages).toHaveLength(0);
		} finally {
			spy.mockRestore();
		}
	});

	it("keeps the body limit when a later Sync sends only a calendar window", async () => {
		const h = await build();
		const dev = `${h.appPasswordId}:dev1`;
		// The device exists once it has made a request.
		await primeEmpty(h, "cal.default");
		const base = { folderId: "cal.default", getChanges: true, windowSize: 100, ops: [] as never[] };
		const all = { organise: true, delete: true, destroy: true };
		const first = easPim.syncPim(h.box.ctx, dev, { ...base, syncKey: "0", filterType: 0, bodyLimit: 1000 }, all, { now: NOW, mailbox: SUPPORT });
		expect(first.status).toBe(1);
		easPim.syncPim(h.box.ctx, dev, { ...base, syncKey: first.syncKey, filterType: 4, bodyLimit: -1 }, all, { now: NOW, mailbox: SUPPORT });
		const row = h.box.db.prepare(`SELECT options FROM eas_collections WHERE device_id = ? AND folder_id = 'cal.default'`).get(dev) as { options: string };
		expect(JSON.parse(row.options)).toEqual({ filterType: 4, bodyLimit: 1000 });
	});

	it("a MeetingResponse from the inbox merges the updated invitation and answers only its occurrence", async () => {
		const h = await build();
		const series = ["BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VEVENT", "UID:wk@google.com", "DTSTAMP:20261201T000000Z", "DTSTART:20261210T150000Z", "DTEND:20261210T160000Z", "RRULE:FREQ=WEEKLY", "SUMMARY:Weekly", "ORGANIZER:mailto:bob@gmail.com", `ATTENDEE;PARTSTAT=ACCEPTED:mailto:${SUPPORT}`, "SEQUENCE:0", "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");
		cal.putEvent(h.box.ctx, "default", "wk.ics", series, {}, NOW, "ev-wk");
		// The organiser moves the 17 December occurrence an hour later and asks again.
		const moved = ["BEGIN:VCALENDAR", "VERSION:2.0", "METHOD:REQUEST", "BEGIN:VEVENT", "UID:wk@google.com", "DTSTAMP:20261201T000000Z", "RECURRENCE-ID:20261217T150000Z", "DTSTART:20261217T160000Z", "DTEND:20261217T170000Z", "SUMMARY:Weekly", "ORGANIZER:mailto:bob@gmail.com", `ATTENDEE;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${SUPPORT}`, "SEQUENCE:1", "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");
		h.box.insert({ id: "m-wk", subject: "Updated: Weekly", sender: "bob@gmail.com" });
		h.box.db.exec(`INSERT INTO attachments (id, email_id, filename, mimetype, size) VALUES ('a-wk', 'm-wk', 'invite.ics', 'text/calendar', ${moved.length})`);
		const { attachmentKey } = await import("../workers/lib/attachments");
		await h.r2.put(attachmentKey("m-wk", "a-wk", "invite.ics"), moved);
		const res = await wbxml(
			await h.request(q("MeetingResponse"), {
				body: el("MeetingResponse:MeetingResponse", [el("MeetingResponse:Request", [el("MeetingResponse:UserResponse", "3"), el("MeetingResponse:CollectionId", "inbox"), el("MeetingResponse:RequestId", "m-wk")])]),
			}),
		);
		expect(childText(child(res, "MeetingResponse:Result")!, "MeetingResponse:Status")).toBe("1");
		const stored = cal.eventById(h.box.ctx, "ev-wk")!.ics;
		expect(stored).toContain("DTSTART:20261217T160000Z");
		const { eventsOf, parseICalendar, prop, props } = await import("../shared/icalendar");
		const events = eventsOf(parseICalendar(stored)!);
		const mine = (e: (typeof events)[number]) => props(e, "ATTENDEE").find((a) => a.value.toLowerCase().endsWith(SUPPORT))!.params.PARTSTAT;
		expect(mine(events.find((e) => !prop(e, "RECURRENCE-ID"))!)).toBe("ACCEPTED");
		expect(mine(events.find((e) => prop(e, "RECURRENCE-ID"))!)).toBe("DECLINED");
	});

	it("calendar collections share the Sync-level WindowSize with mail", async () => {
		const h = await build();
		for (let i = 0; i < 5; i += 1) cal.putEvent(h.box.ctx, "default", `w${i}.ics`, EVENT(`w-${i}`), {}, NOW, `evw${i}`);
		const first = collection(await wbxml(await h.request(q("Sync"), { body: syncBody("cal.default", "0") })), "cal.default");
		const body = el("AirSync:Sync", [
			el("AirSync:Collections", [el("AirSync:Collection", [el("AirSync:SyncKey", childText(first, "AirSync:SyncKey")!), el("AirSync:CollectionId", "cal.default"), el("AirSync:WindowSize", "100")])]),
			el("AirSync:WindowSize", "2"),
		]);
		const answer = collection(await wbxml(await h.request(q("Sync"), { body })), "cal.default");
		expect(childrenOf(child(answer, "AirSync:Commands")!, "AirSync:Add")).toHaveLength(2);
		expect(child(answer, "AirSync:MoreAvailable")).toBeDefined();
	});

	it("MeetingResponse refuses an event the mailbox is not on", async () => {
		const h = await build();
		const other = ["BEGIN:VCALENDAR", "VERSION:2.0", "BEGIN:VEVENT", "UID:not-me", "DTSTART:20261212T150000Z", "DTEND:20261212T160000Z", "SUMMARY:Theirs", "ORGANIZER:mailto:bob@gmail.com", "ATTENDEE:mailto:someone@else.example", "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");
		cal.putEvent(h.box.ctx, "default", "n.ics", other, {}, NOW, "ev2");
		const res = await wbxml(
			await h.request(q("MeetingResponse"), {
				body: el("MeetingResponse:MeetingResponse", [el("MeetingResponse:Request", [el("MeetingResponse:UserResponse", "1"), el("MeetingResponse:CollectionId", "cal.default"), el("MeetingResponse:RequestId", "ev2")])]),
			}),
		);
		expect(childText(child(res, "MeetingResponse:Result")!, "MeetingResponse:Status")).toBe("2");
	});

	it("tells a waiting phone when a calendar changes, and refuses the wrong class", async () => {
		const h = await build();
		const { key } = await primeEmpty(h, "cal.default");
		expect(easCommands.checkChanges(h.box.ctx, `${h.appPasswordId}:dev1`, ["cal.default"], NOW).changed).toEqual([]);
		cal.putEvent(h.box.ctx, "default", "x.ics", EVENT("x"), {}, NOW, "ev9");
		expect(easCommands.checkChanges(h.box.ctx, `${h.appPasswordId}:dev1`, ["cal.default"], NOW).changed).toEqual(["cal.default"]);
		const wrong = collection(
			await wbxml(await h.request(q("Sync"), { version: "12.1", body: syncBody("cal.default", key, [el("AirSync:Class", "Email")]) })),
			"cal.default",
		);
		expect(childText(wrong, "AirSync:Status")).toBe("12");
	});
});

/**
 * The IMAP bridge's API end to end: requests through the real router
 * (`workers/routes/imap-bridge.ts`), the real app-password sign-in over the
 * real `AuthStore`, and the real IMAP state over a mailbox in `node:sqlite`.
 */

import { DatabaseSync } from "node:sqlite";
import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";
import { formatAppPassword, generateAppPassword } from "../shared/app-passwords";
import { canMoveInto } from "../shared/folders";
import { sha256Hex } from "../workers/auth/crypto";
import type { AuthDeps } from "../workers/auth/middleware";
import { AuthStore, type AuthSql } from "../workers/auth/store-core";
import * as bulk from "../workers/durableObject/bulk";
import { loadItems } from "../workers/durableObject/eas-sync";
import * as imap from "../workers/durableObject/imap";
import * as trash from "../workers/durableObject/trash";
import { rawMessageKey } from "../workers/lib/attachments";
import { clearEasAuthBlocks } from "../workers/lib/eas/auth";
import { clearImapBridgeConfigCache, IMAP_BRIDGE_CONFIG_KEY } from "../workers/lib/imap-bridge-config";
import type { MailboxContext } from "../workers/lib/mailbox";
import { createImapBridgeRoutes, type ImapBridgeStub } from "../workers/routes/imap-bridge";
import type { Env } from "../workers/types";
import { mailboxSqlite } from "./helpers/mailbox-sqlite";

const ORIGIN = "https://mail.example.com";
const SUPPORT = "support@example.com";
const NOW = Date.UTC(2026, 11, 8, 12, 0, 0);
const KEY = `cmb_${"a".repeat(40)}`;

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

function bucket(initial: Record<string, unknown>) {
	const store = new Map<string, Uint8Array>();
	const enc = new TextEncoder();
	for (const [k, v] of Object.entries(initial)) store.set(k, enc.encode(JSON.stringify(v)));
	const object = (key: string, bytes: Uint8Array) => ({
		key,
		size: bytes.byteLength,
		body: new Blob([bytes as Uint8Array<ArrayBuffer>]).stream(),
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
		async get(key: string) {
			const b = store.get(key);
			return b ? object(key, b) : null;
		},
		async put(key: string, value: string | Uint8Array | ArrayBuffer) {
			store.set(key, typeof value === "string" ? enc.encode(value) : new Uint8Array(value as ArrayBuffer));
		},
		async delete(key: string | string[]) {
			for (const k of Array.isArray(key) ? key : [key]) store.delete(k);
		},
	};
}

/** The MailboxDO's IMAP methods over the real modules. */
function stubFor(box: ReturnType<typeof mailboxSqlite>, r2: ReturnType<typeof bucket>): ImapBridgeStub {
	const ctx = box.ctx;
	const trashDeps = { trashOnly: trash.trashOnly, deleteOrTrash: trash.deleteOrTrash, TERMINAL: trash.TERMINAL_FOLDERS };
	// The folder guards live in the module functions, so these call them as the
	// Durable Object does, with no checks of their own.
	return {
		imapTouch: async () => {
			imap.activateImap(ctx);
		},
		imapFolders: async () => imap.listImapFolders(ctx),
		imapMessages: async (f, from, limit) => imap.listImapMessages(ctx, f, from, limit),
		imapMessagesByUid: async (f, uids) => imap.imapMessagesByUid(ctx, f, uids),
		imapChanges: async (f, since) => imap.imapChangesSince(ctx, f, since),
		imapStoreFlags: async (f, changes) => imap.storeImapFlags(ctx, f, changes),
		imapMove: async (from, uids, to, caps, mailbox) =>
			imap.moveImapMessages(ctx, from, uids, to, caps, { now: NOW, mailboxAddress: mailbox }, trashDeps, (c, ids, folder, address) => bulk.bulkMove(c, ids, folder, address), canMoveInto),
		imapExpunge: async (f, only, caps) => imap.expungeImapMessages(ctx, f, only, caps, { now: NOW }, trashDeps),
		// The Durable Object's own rule, not a copy of it.
		imapAppend: async (folderId, raw, flags, caps, mailbox, copy) => {
			if (!imap.appendAllowed(folderId, caps, raw, mailbox)) return { ok: false, reason: "forbidden" };
			if (copy) {
				const mid = imap.headerMessageId(raw);
				const uid = mid ? imap.copyAlreadyIn(ctx, folderId, mid) : null;
				if (uid !== null) return { ok: true, duplicate: true, uid };
			}
			const { ingestRawMessage } = await import("../workers/lib/mail-import");
			const r = await ingestRawMessage(raw, {
				ctx,
				bucket: r2 as never,
				mailbox,
				defaultFolder: "inbox",
				appendTo: { folder: folderId, read: flags.includes("\\Seen"), starred: false, skipDuplicate: folderId === "sent" },
			});
			const where = r.emailId ? imap.imapUidOf(ctx, r.emailId) : null;
			return { ok: r.outcome === "imported" || r.outcome === "duplicate", duplicate: r.outcome === "duplicate", uid: where?.uid ?? null };
		},
		imapSearchText: async (f, q) => imap.searchImapText(ctx, f, q),
		imapItem: async (id) => loadItems(ctx, [id], 1_000_000).get(id) ?? null,
		imapAttachments: async () => [],
		imapNoteSize: async (id, uid, size) => imap.noteImapSize(ctx, id, uid, size),
		imapCreateFolder: async (name) => {
			const id = imap.imapFolderSlug(name);
			if (imap.isReservedImapName(name)) return null;
			box.db.prepare(`INSERT INTO folders (id, name, is_deletable) VALUES (?, ?, 1)`).run(id, name);
			return { id, name };
		},
		imapRenameFolder: async (id, name) => {
			box.db.prepare(`UPDATE folders SET name = ? WHERE id = ?`).run(name, id);
			return { id, name };
		},
		imapDeleteFolder: async () => ({ deleted: true }),
		hasBlockedAttachment: async () => false,
	};
}

interface Harness {
	request: (path: string, init?: { method?: string; body?: unknown; raw?: Uint8Array; key?: string | null; password?: string; headers?: Record<string, string> }) => Promise<Response>;
	box: ReturnType<typeof mailboxSqlite>;
	r2: ReturnType<typeof bucket>;
	enable: (on?: boolean) => Promise<void>;
}

async function build(): Promise<Harness> {
	clearImapBridgeConfigCache();
	const store = sqliteStore();
	const owner = await store.createOwner({ email: "owner@example.com", name: "Olivia Owner", passwordHash: "x", now: NOW });
	if (!owner.ok) throw new Error("setup failed");
	const made = generateAppPassword((b) => crypto.getRandomValues(b));
	await store.createAppPassword({ id: made.id, userId: owner.user.id, name: "Mac", mailbox: SUPPORT, secretHash: await sha256Hex(made.secret), now: NOW });
	const r2 = bucket({ [`mailboxes/${SUPPORT}.json`]: { fromName: "Support" } });
	const box = mailboxSqlite();
	const stub = stubFor(box, r2);
	const env = {
		BUCKET: r2,
		DOMAINS: "example.com",
		AUTH_SECRET: "test-secret",
		MAILBOX: { idFromName: (n: string) => n, get: () => stub },
	} as unknown as Env;
	const deps: AuthDeps = { getStore: () => store, now: () => NOW };
	const app = new Hono<MailboxContext>();
	app.route("/", createImapBridgeRoutes(deps, { getStub: () => stub, changeSignal: false, sleep: async () => {} }));
	app.all("*", (c) => c.text("fallthrough", 404));
	const executionCtx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
	const password = formatAppPassword(made.raw);
	const request: Harness["request"] = (path, init = {}) => {
		const headers: Record<string, string> = {
			"cf-connecting-ip": "203.0.113.5",
			Authorization: `Basic ${btoa(`${SUPPORT}:${init.password ?? password}`)}`,
			...init.headers,
		};
		const key = init.key === undefined ? KEY : init.key;
		if (key) headers["X-Cloudmail-Bridge-Key"] = key;
		// What the bridge sends with every UID request: the folder's current
		// UIDVALIDITY, unless the test sets its own.
		const uidRoute = /^\/folders\/([^/]+)\/(flags|move|expunge|search|messages\/\d+\/raw)$/.exec(path);
		if (uidRoute && headers["X-Imap-Uidvalidity"] === undefined && init.headers?.["X-Imap-Uidvalidity"] !== "omit") {
			// The bridge has always listed and selected the folder before it names
			// UIDs, which turned IMAP state on.
			imap.activateImap(box.ctx);
			const folder = imap.listImapFolders(box.ctx).find((f) => f.id === decodeURIComponent(uidRoute[1]!));
			headers["X-Imap-Uidvalidity"] = folder ? String(folder.uidvalidity) : "0";
		}
		if (headers["X-Imap-Uidvalidity"] === "omit") delete headers["X-Imap-Uidvalidity"];
		let body: BodyInit | undefined;
		if (init.raw) body = init.raw as Uint8Array<ArrayBuffer>;
		else if (init.body !== undefined) {
			body = JSON.stringify(init.body);
			headers["Content-Type"] = "application/json";
		}
		return Promise.resolve(app.fetch(new Request(`${ORIGIN}/imap-bridge/v1${path}`, { method: init.method ?? "GET", headers, body }), env, executionCtx));
	};
	const enable = async (on = true) => {
		await r2.put(IMAP_BRIDGE_CONFIG_KEY, JSON.stringify({ enabled: on, keyHash: await sha256Hex(KEY), host: "imap.example.com", port: 993 }));
		clearImapBridgeConfigCache();
	};
	return { request, box, r2, enable };
}

beforeEach(() => clearEasAuthBlocks());

describe("IMAP bridge API", () => {
	it("turns IMAP state on for a mailbox only when IMAP is used", async () => {
		const h = await build();
		expect(imap.isImapActive(h.box.ctx)).toBe(false);
		await h.request("/folders");
		expect(imap.isImapActive(h.box.ctx)).toBe(false);
		await h.enable();
		await h.request("/folders", { key: null });
		expect(imap.isImapActive(h.box.ctx)).toBe(false);
		await h.request("/folders");
		expect(imap.isImapActive(h.box.ctx)).toBe(true);
	});

	it("is not there until an administrator turns IMAP on", async () => {
		const h = await build();
		expect((await h.request("/folders")).status).toBe(404);
		await h.enable(false);
		expect((await h.request("/folders")).status).toBe(404);
		await h.enable(true);
		expect((await h.request("/folders")).status).toBe(200);
	});

	it("needs the bridge key as well as the app password", async () => {
		const h = await build();
		await h.enable();
		expect((await h.request("/folders", { key: null })).status).toBe(404);
		expect((await h.request("/folders", { key: `cmb_${"b".repeat(40)}` })).status).toBe(404);
		const wrong = await h.request("/folders", { password: "k7mq-2xdn-p4wv-8hcr-t6yb-3fjz" });
		expect(wrong.status).toBe(401);
		const session = await (await h.request("/session")).json();
		expect(session).toMatchObject({ mailbox: SUPPORT, caps: { organise: true, delete: true, destroy: true } });
	});

	it("lists folders and messages with UIDs and flags", async () => {
		const h = await build();
		await h.enable();
		h.box.insert({ id: "a", read: true });
		h.box.insert({ id: "b" });
		const folders = (await (await h.request("/folders")).json()) as { folders: { id: string; name: string; messages: number; unseen: number }[] };
		expect(folders.folders.find((f) => f.id === "inbox")).toMatchObject({ name: "INBOX", messages: 2, unseen: 1 });
		const list = (await (await h.request("/folders/inbox/messages")).json()) as { messages: { uid: number; flags: string[] }[] };
		expect(list.messages.map((m) => [m.uid, m.flags])).toEqual([
			[1, ["\\Seen"]],
			[2, []],
		]);
	});

	it("serves the stored original byte for byte, and rebuilds the same bytes every time", async () => {
		const h = await build();
		await h.enable();
		h.box.insert({ id: "orig" });
		h.box.insert({ id: "rebuilt", subject: "No original", body: "<p>Hello <b>there</b></p>" });
		const original = new TextEncoder().encode("From: a@example.com\r\nSubject: Hi\r\n\r\nBody\r\n");
		await h.r2.put(rawMessageKey("orig"), original);
		// The first IMAP request turns IMAP state on and numbers the mail.
		await h.request("/session");
		// Storing an original changes what IMAP serves, so the message gets a new UID.
		h.box.db.prepare(`UPDATE emails SET raw_size = ? WHERE id = 'orig'`).run(original.byteLength);
		const origUid = imap.imapUidOf(h.box.ctx, "orig")!.uid;
		expect(origUid).toBe(3);

		const one = await h.request(`/folders/inbox/messages/${origUid}/raw`);
		expect(one.headers.get("x-imap-source")).toBe("original");
		expect(new Uint8Array(await one.arrayBuffer())).toEqual(original);

		const a = await h.request("/folders/inbox/messages/2/raw");
		const b = await h.request("/folders/inbox/messages/2/raw");
		expect(a.headers.get("x-imap-source")).toBe("rebuilt");
		const bytesA = new Uint8Array(await a.arrayBuffer());
		expect(bytesA).toEqual(new Uint8Array(await b.arrayBuffer()));
		expect(new TextDecoder().decode(bytesA)).toContain("Subject: No original");
		expect((await h.request("/folders/inbox/messages/9/raw")).status).toBe(404);
	});

	it("stores flags and reports them as changes", async () => {
		const h = await build();
		await h.enable();
		h.box.insert({ id: "a" });
		const before = ((await (await h.request("/folders")).json()) as { folders: { id: string; highestmodseq: number }[] }).folders.find((f) => f.id === "inbox")!.highestmodseq;
		const res = await h.request("/folders/inbox/flags", { method: "POST", body: { changes: [{ uid: 1, add: ["\\Seen", "\\Answered"] }] } });
		expect(res.status).toBe(200);
		const changes = (await (await h.request(`/folders/inbox/changes?since=${before}`)).json()) as { changed: { uid: number; flags: string[] }[] };
		expect(changes.changed[0]!.flags.sort()).toEqual(["\\Answered", "\\Seen"]);
		expect((await h.request("/folders/inbox/flags", { method: "POST", body: { changes: [{ uid: "x" }] } })).status).toBe(400);
	});

	it("moves to Archive and through the bin to Trash, and expunges", async () => {
		const h = await build();
		await h.enable();
		h.box.insert({ id: "a" });
		h.box.insert({ id: "b" });
		const moved = (await (await h.request("/folders/inbox/move", { method: "POST", body: { uids: [1], to: "archive" } })).json()) as { moved: { from: number; to: number }[] };
		expect(moved.moved).toEqual([{ from: 1, to: 1 }]);
		// Draft is not a place mail can be filed.
		const refused = (await (await h.request("/folders/inbox/move", { method: "POST", body: { uids: [2], to: "draft" } })).json()) as { refused: number[] };
		expect(refused.refused).toEqual([2]);

		await h.request("/folders/inbox/flags", { method: "POST", body: { changes: [{ uid: 2, add: ["\\Deleted"] }] } });
		const gone = (await (await h.request("/folders/inbox/expunge", { method: "POST", body: {} })).json()) as { expunged: number[] };
		expect(gone.expunged).toEqual([2]);
		const row = h.box.db.prepare(`SELECT folder_id, trashed_from FROM emails WHERE id = 'b'`).get() as { folder_id: string; trashed_from: string };
		expect(row).toEqual({ folder_id: "trash", trashed_from: "inbox" });

		// In Trash, expunge destroys.
		await h.request("/folders/trash/flags", { method: "POST", body: { changes: [{ uid: 1, add: ["\\Deleted"] }] } });
		expect(((await (await h.request("/folders/trash/expunge", { method: "POST", body: { uids: [1] } })).json()) as { expunged: number[] }).expunged).toEqual([1]);
		expect(h.box.db.prepare(`SELECT 1 FROM emails WHERE id = 'b'`).get()).toBeUndefined();
	});

	it("appends a message with its original, into Drafts too", async () => {
		const h = await build();
		await h.enable();
		const raw = new TextEncoder().encode("From: support@example.com\r\nTo: x@example.org\r\nSubject: Draft one\r\nMessage-ID: <d1@example.com>\r\n\r\nHi\r\n");
		const res = await h.request("/folders/draft/messages", { method: "POST", raw, headers: { "X-Imap-Flags": "\\Seen \\Draft" } });
		expect(res.status).toBe(201);
		expect(await res.json()).toMatchObject({ ok: true, uid: 1 });
		const back = await h.request("/folders/draft/messages/1/raw");
		expect(new Uint8Array(await back.arrayBuffer())).toEqual(raw);
		// A mail app saving the same draft again keeps its Message-ID: a second copy, which it then deletes.
		const again = await h.request("/folders/draft/messages", { method: "POST", raw, headers: { "X-Imap-Flags": "\\Draft" } });
		expect(await again.json()).toMatchObject({ ok: true, uid: 2 });
		// Into Sent, a message already there by Message-ID is not stored twice.
		await h.request("/folders/sent/messages", { method: "POST", raw });
		const dup = await (await h.request("/folders/sent/messages", { method: "POST", raw })).json();
		expect(dup).toMatchObject({ ok: true, duplicate: true });
	});

	it("counts failed sign-ins per address when the bridge sends no public client address", async () => {
		const { bridgeClientKey, isPrivateAddress } = await import("../workers/routes/imap-bridge");
		const req = (ip: string | null, user = SUPPORT) => ({
			req: {
				header: (n: string) =>
					n === "x-cloudmail-client-ip" ? (ip ?? undefined) : n === "authorization" ? `Basic ${btoa(`${user}:x`)}` : undefined,
			},
		}) as never;
		expect(bridgeClientKey(req("203.0.113.9"))).toBe("imap:203.0.113.9");
		expect(bridgeClientKey(req("10.0.0.1"))).toBe(`imap-user:${SUPPORT}`);
		expect(bridgeClientKey(req(null))).toBe(`imap-user:${SUPPORT}`);
		for (const ip of ["127.0.0.1", "172.20.1.1", "192.168.1.1", "100.64.0.1", "fd00::1", "::1", "::ffff:10.1.2.3"]) expect(isPrivateAddress(ip), ip).toBe(true);
		for (const ip of ["8.8.8.8", "172.32.0.1", "2001:db8::1"]) expect(isPrivateAddress(ip), ip).toBe(false);
	});

	it("refuses reads and writes on the folders IMAP does not show", async () => {
		const h = await build();
		await h.enable();
		h.box.insert({ id: "q", folder: "scheduled" });
		expect(imap.isImapFolder(h.box.ctx, "scheduled")).toBe(false);
		expect(imap.isImapFolder(h.box.ctx, "inbox")).toBe(true);
		expect(imap.isImapFolder(h.box.ctx, "nope")).toBe(false);
		expect((await h.request("/folders/scheduled/messages")).status).toBe(200);
		expect(((await (await h.request("/folders/scheduled/messages")).json()) as { messages: unknown[] }).messages).toEqual([]);
		expect((await h.request("/folders/scheduled/move", { method: "POST", body: { uids: [1], to: "inbox" } })).status).toBe(404);
		expect((h.box.db.prepare(`SELECT folder_id FROM emails WHERE id = 'q'`).get() as { folder_id: string }).folder_id).toBe("scheduled");
	});

	it("keeps APPEND to what the credential may do", async () => {
		const h = await build();
		await h.enable();
		const own = new TextEncoder().encode(`From: ${SUPPORT}\r\nSubject: s\r\n\r\nx\r\n`);
		const forged = new TextEncoder().encode("From: ceo@example.org\r\nSubject: s\r\n\r\nx\r\n");
		// The owner may import; mail into Sent must be the mailbox's own.
		expect((await h.request("/folders/sent/messages", { method: "POST", raw: forged })).status).toBe(403);
		expect((await h.request("/folders/sent/messages", { method: "POST", raw: own })).status).toBe(201);
	});

	it("does not store a COPY twice when the client retries", async () => {
		const h = await build();
		await h.enable();
		const raw = new TextEncoder().encode("From: a@customer.example\r\nMessage-ID: <c1@customer.example>\r\nSubject: c\r\n\r\nx\r\n");
		const first = await (await h.request("/folders/archive/messages", { method: "POST", raw, headers: { "X-Imap-Copy": "1" } })).json();
		const again = await (await h.request("/folders/archive/messages", { method: "POST", raw, headers: { "X-Imap-Copy": "1" } })).json();
		expect(first).toMatchObject({ ok: true, uid: 1 });
		expect(again).toMatchObject({ ok: true, duplicate: true, uid: 1 });
	});

	it("expunges more than 500 messages at once", async () => {
		const h = await build();
		await h.enable();
		for (let i = 0; i < 520; i++) h.box.insert({ id: `x${i}` });
		const uids = Array.from({ length: 520 }, (_, i) => i + 1);
		await h.request("/folders/inbox/flags", { method: "POST", body: { changes: uids.map((uid) => ({ uid, add: ["\\Deleted"] })) } });
		const res = (await (await h.request("/folders/inbox/expunge", { method: "POST", body: {} })).json()) as { expunged: number[] };
		expect(res.expunged.length).toBe(520);
		expect((h.box.db.prepare(`SELECT COUNT(*) AS n FROM emails WHERE folder_id = 'trash'`).get() as { n: number }).n).toBe(520);
	});

	it("ends an IDLE wait when IMAP is turned off", async () => {
		const h = await build();
		await h.enable();
		h.box.insert({ id: "a" });
		const state = ((await (await h.request("/folders")).json()) as { folders: { id: string; highestmodseq: number }[] }).folders.find((f) => f.id === "inbox")!;
		const waiting = h.request(`/folders/inbox/wait?since=${state.highestmodseq}&seconds=5`);
		await h.enable(false);
		expect((await waiting).status).toBe(404);
	});

	it("searches text in one folder", async () => {
		const h = await build();
		await h.enable();
		h.box.insert({ id: "a", subject: "Quarterly invoice" });
		h.box.insert({ id: "b", subject: "Lunch" });
		const res = await h.request("/folders/inbox/search", { method: "POST", body: { text: [{ field: "subject", value: "invoice" }] } });
		expect(await res.json()).toEqual({ uids: [1] });
	});

	it("answers a wait at once when something already changed", async () => {
		const h = await build();
		await h.enable();
		await h.request("/session");
		h.box.insert({ id: "a" });
		const res = await (await h.request("/folders/inbox/wait?since=1&seconds=5")).json();
		expect(res).toMatchObject({ changed: true });
	});

	it("refuses UID requests made against an older numbering of the folder", async () => {
		const h = await build();
		await h.enable();
		h.box.insert({ id: "a" });
		const held = ((await (await h.request("/folders")).json()) as { folders: { id: string; uidvalidity: number }[] }).folders.find((f) => f.id === "inbox")!.uidvalidity;
		const ok = await h.request("/folders/inbox/flags", { method: "POST", body: { changes: [{ uid: 1, add: ["\\Seen"] }] }, headers: { "X-Imap-Uidvalidity": String(held) } });
		expect(ok.status).toBe(200);
		// IMAP state off and on again: the folder is numbered afresh.
		const off = imap.deactivateImap(h.box.ctx);
		imap.activateImap(h.box.ctx, off.uidvalidity);
		const stale = await h.request("/folders/inbox/flags", { method: "POST", body: { changes: [{ uid: 1, add: ["\\Flagged"] }] }, headers: { "X-Imap-Uidvalidity": String(held) } });
		expect(stale.status).toBe(409);
		expect(await stale.json()).toMatchObject({ code: "uidvalidity_changed" });
		const raw = await h.request("/folders/inbox/messages/1/raw", { headers: { "X-Imap-Uidvalidity": String(held) } });
		expect(raw.status).toBe(409);
		const search = await h.request("/folders/inbox/search", { method: "POST", body: { text: [{ field: "text", value: "x" }] }, headers: { "X-Imap-Uidvalidity": String(held) } });
		expect(search.status).toBe(409);
		expect((h.box.db.prepare(`SELECT starred FROM emails WHERE id = 'a'`).get() as { starred: number }).starred).toBe(0);
	});

	it("refuses UID requests from a bridge that sends no UIDVALIDITY", async () => {
		const h = await build();
		await h.enable();
		h.box.insert({ id: "a" });
		await h.request("/session");
		const res = await h.request("/folders/inbox/flags", { method: "POST", body: { changes: [{ uid: 1, add: ["\\Seen"] }] }, headers: { "X-Imap-Uidvalidity": "omit" } });
		expect(res.status).toBe(400);
		expect(await res.json()).toMatchObject({ code: "bridge_outdated" });
	});

	it("creates and renames folders but not reserved names", async () => {
		const h = await build();
		await h.enable();
		expect((await h.request("/folders", { method: "POST", body: { name: "Projects" } })).status).toBe(201);
		expect((await h.request("/folders", { method: "POST", body: { name: "Sent" } })).status).toBe(409);
		expect((await h.request("/folders/projects", { method: "PATCH", body: { name: "Clients" } })).status).toBe(200);
	});
});

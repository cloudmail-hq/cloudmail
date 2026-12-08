import { describe, expect, it } from "vitest";
import { mailboxSqlite } from "./helpers/mailbox-sqlite";
import * as eas from "../workers/durableObject/eas";
import {
	checkChanges,
	emptyFolder,
	estimateChanges,
	fetchItem,
	moveItems,
	syncAll,
	syncCollection,
} from "../workers/durableObject/eas-commands";
import type { EasCaps, EasClientOp, EasCollectionRequest } from "../workers/durableObject/eas-sync";

const NOW = Date.UTC(2026, 11, 1, 12, 0, 0);
const ALL: EasCaps = { organise: true, delete: true, destroy: true };
const READ_ONLY: EasCaps = { organise: false, delete: false, destroy: false };

function setup() {
	const box = mailboxSqlite();
	eas.touchDevice(box.ctx, { deviceId: "dev1", deviceType: "iPhone", version: "14.1", now: NOW });
	return box;
}

function req(folderId: string, syncKey: string, extra: Partial<EasCollectionRequest> = {}): EasCollectionRequest {
	return { folderId, syncKey, getChanges: syncKey !== "0", windowSize: 100, deletesAsMoves: true, ops: [], ...extra };
}

function sync(box: ReturnType<typeof setup>, r: EasCollectionRequest, caps: EasCaps = ALL, now = NOW, device = "dev1") {
	return syncCollection(box.ctx, device, r, caps, { now, mailboxAddress: "support@example.com" });
}

/** Key 0, then one full sync; returns the key the device ends up holding. */
function prime(box: ReturnType<typeof setup>, folderId = "inbox", extra: Partial<EasCollectionRequest> = {}) {
	const first = sync(box, req(folderId, "0", extra));
	const second = sync(box, req(folderId, first.syncKey));
	return { first, second, key: second.syncKey };
}

const folderOf = (box: ReturnType<typeof setup>, id: string) =>
	(box.db.prepare(`SELECT folder_id FROM emails WHERE id = ?`).get(id) as { folder_id: string } | undefined)?.folder_id ?? null;

describe("ActiveSync folder list", () => {
	it("gives every visible folder on key 0 and hides the mechanism folders", () => {
		const box = setup();
		const r = eas.folderSync(box.ctx, "dev1", "0");
		expect(r.status).toBe(1);
		const ids = r.adds.map((f) => f.id).sort();
		expect(ids).toEqual(["archive", "book.contacts", "cal.default", "draft", "inbox", "sent", "spam", "trash"]);
		expect(Object.fromEntries(r.adds.map((f) => [f.id, f.type]))).toMatchObject({ inbox: 2, draft: 3, trash: 4, sent: 5, archive: 12, spam: 12, "cal.default": 8, "book.contacts": 9 });
		expect(r.adds.every((f) => f.parent === "0")).toBe(true);
		expect(Number(r.key)).toBeGreaterThan(0);
	});

	it("tells the phone when another calendar becomes the default", async () => {
		const box = setup();
		const cal = await import("../workers/durableObject/calendar");
		cal.createCalendar(box.ctx, "work", { name: "Work" }, NOW);
		const first = eas.folderSync(box.ctx, "dev1", "0");
		expect(first.adds.find((f) => f.id === "cal.work")!.type).toBe(13);
		expect(cal.deleteCalendar(box.ctx, "default", NOW)).toBe("deleted");
		const next = eas.folderSync(box.ctx, "dev1", first.key);
		expect(next.deletes.sort()).toEqual(["cal.default", "cal.work"]);
		expect(next.adds).toEqual([expect.objectContaining({ id: "cal.work", type: 8 })]);
	});

	it("answers with the same key when nothing changed, and with changes when something did", () => {
		const box = setup();
		const first = eas.folderSync(box.ctx, "dev1", "0");
		const same = eas.folderSync(box.ctx, "dev1", first.key);
		expect(same).toMatchObject({ status: 1, key: first.key, adds: [], updates: [], deletes: [] });

		box.db.exec(`INSERT INTO folders (id, name, is_deletable) VALUES ('receipts', 'Receipts', 1)`);
		const added = eas.folderSync(box.ctx, "dev1", first.key);
		expect(added.adds.map((f) => f.id)).toEqual(["receipts"]);
		expect(added.key).not.toBe(first.key);

		box.db.exec(`UPDATE folders SET name = 'Bills' WHERE id = 'receipts'`);
		const renamed = eas.folderSync(box.ctx, "dev1", added.key);
		expect(renamed.updates).toEqual([{ id: "receipts", name: "Bills", type: 12, parent: "0" }]);

		box.db.exec(`DELETE FROM folders WHERE id = 'receipts'`);
		const removed = eas.folderSync(box.ctx, "dev1", renamed.key);
		expect(removed.deletes).toEqual(["receipts"]);
	});

	it("sends the same changes again when the previous key is repeated", () => {
		const box = setup();
		const first = eas.folderSync(box.ctx, "dev1", "0");
		box.db.exec(`INSERT INTO folders (id, name, is_deletable) VALUES ('receipts', 'Receipts', 1)`);
		const lost = eas.folderSync(box.ctx, "dev1", first.key);
		const again = eas.folderSync(box.ctx, "dev1", first.key);
		expect(again.adds.map((f) => f.id)).toEqual(["receipts"]);
		expect(again.key).toBe(lost.key);
		// Confirming it ends the resend window.
		expect(eas.folderSync(box.ctx, "dev1", lost.key).adds).toEqual([]);
		expect(eas.folderSync(box.ctx, "dev1", first.key).status).toBe(9);
	});

	it("refuses keys it never issued", () => {
		const box = setup();
		const first = eas.folderSync(box.ctx, "dev1", "0");
		expect(eas.folderSync(box.ctx, "dev1", String(Number(first.key) + 5)).status).toBe(9);
		expect(eas.folderSync(box.ctx, "dev1", "abc").status).toBe(9);
		expect(eas.folderSync(box.ctx, "nobody", "0").status).toBe(9);
		// A full resync is always allowed and issues a key from a new base.
		const reset = eas.folderSync(box.ctx, "dev1", "0");
		expect(reset.status).toBe(1);
		// Six mail folders, the default calendar and the default address book.
		expect(reset.adds.length).toBe(8);
	});

	it("creates, renames and deletes folders, and keeps built-in ones", () => {
		const box = setup();
		const first = eas.folderSync(box.ctx, "dev1", "0");
		const made = eas.folderChange(box.ctx, "dev1", first.key, { kind: "create", name: "Travel Plans", parent: "0" });
		expect(made).toMatchObject({ status: 1, serverId: "travel-plans" });
		// The device already knows about it: no echo on the next FolderSync.
		expect(eas.folderSync(box.ctx, "dev1", made.key).adds).toEqual([]);

		expect(eas.folderChange(box.ctx, "dev1", made.key, { kind: "create", name: "Travel Plans", parent: "0" }).status).toBe(2);
		expect(eas.folderChange(box.ctx, "dev1", made.key, { kind: "create", name: "!!!", parent: "0" }).status).toBe(10);
		expect(eas.folderChange(box.ctx, "dev1", made.key, { kind: "update", id: "inbox", name: "In", parent: "0" }).status).toBe(3);
		expect(eas.folderChange(box.ctx, "dev1", made.key, { kind: "delete", id: "inbox" }).status).toBe(3);
		expect(eas.folderChange(box.ctx, "dev1", made.key, { kind: "delete", id: "nope" }).status).toBe(4);
		expect(eas.folderChange(box.ctx, "dev1", "12", { kind: "delete", id: "travel-plans" }).status).toBe(9);

		const renamed = eas.folderChange(box.ctx, "dev1", made.key, { kind: "update", id: "travel-plans", name: "Trips", parent: "0" });
		expect(renamed.status).toBe(1);

		const id = box.insert({ folder: "travel-plans" });
		const gone = eas.folderChange(box.ctx, "dev1", renamed.key, { kind: "delete", id: "travel-plans" });
		expect(gone).toMatchObject({ status: 1, moved: 1 });
		expect(folderOf(box, id)).toBe("inbox");
	});

	it("moves a folder created under another folder back to the root on the next sync", () => {
		const box = setup();
		const first = eas.folderSync(box.ctx, "dev1", "0");
		const made = eas.folderChange(box.ctx, "dev1", first.key, { kind: "create", name: "Nested", parent: "inbox" });
		const next = eas.folderSync(box.ctx, "dev1", made.key);
		expect(next.updates).toEqual([{ id: "nested", name: "Nested", type: 12, parent: "0" }]);
	});
});

describe("ActiveSync item sync", () => {
	it("hands out a key first, then the mail, newest first", () => {
		const box = setup();
		const a = box.insert({ subject: "older" });
		const b = box.insert({ subject: "newer" });
		const first = sync(box, req("inbox", "0"));
		expect(first).toMatchObject({ status: 1, adds: [], changes: [] });
		const second = sync(box, req("inbox", first.syncKey));
		expect(second.adds.map((i) => i.id)).toEqual([b, a]);
		expect(second.syncKey).not.toBe(first.syncKey);
		expect(second.adds[0]).toMatchObject({ subject: "newer", read: false, starred: false, folder_id: "inbox" });
		// Nothing more to say: the key stays.
		const third = sync(box, req("inbox", second.syncKey));
		expect(third).toMatchObject({ status: 1, syncKey: second.syncKey, adds: [], changes: [], deletes: [] });
	});

	it("pages with the window size and reports MoreAvailable", () => {
		const box = setup();
		for (let i = 0; i < 5; i++) box.insert({});
		const first = sync(box, req("inbox", "0"));
		const p1 = sync(box, req("inbox", first.syncKey, { windowSize: 2 }));
		expect(p1.adds.length).toBe(2);
		expect(p1.moreAvailable).toBe(true);
		const p2 = sync(box, req("inbox", p1.syncKey, { windowSize: 2 }));
		expect(p2.adds.length).toBe(2);
		expect(p2.moreAvailable).toBe(true);
		const p3 = sync(box, req("inbox", p2.syncKey, { windowSize: 2 }));
		expect(p3.adds.length).toBe(1);
		expect(p3.moreAvailable).toBe(false);
		const seen = new Set([...p1.adds, ...p2.adds, ...p3.adds].map((i) => i.id));
		expect(seen.size).toBe(5);
	});

	it("sends the same answer again when the device repeats the previous key", () => {
		const box = setup();
		const a = box.insert({});
		const first = sync(box, req("inbox", "0"));
		const lost = sync(box, req("inbox", first.syncKey));
		expect(lost.adds.map((i) => i.id)).toEqual([a]);
		const again = sync(box, req("inbox", first.syncKey));
		expect(again.adds.map((i) => i.id)).toEqual([a]);
		expect(again.syncKey).toBe(lost.syncKey);
		// Once confirmed, the old key is no longer accepted.
		expect(sync(box, req("inbox", again.syncKey)).adds).toEqual([]);
		expect(sync(box, req("inbox", first.syncKey)).status).toBe(3);
	});

	it("includes mail that arrived between a lost answer and the retry", () => {
		const box = setup();
		const a = box.insert({});
		const first = sync(box, req("inbox", "0"));
		sync(box, req("inbox", first.syncKey));
		const b = box.insert({});
		const again = sync(box, req("inbox", first.syncKey));
		expect(again.adds.map((i) => i.id).sort()).toEqual([a, b].sort());
	});

	it("rejects unknown keys and unknown or hidden folders", () => {
		const box = setup();
		box.insert({});
		expect(sync(box, req("inbox", "999")).status).toBe(3);
		const { key } = prime(box);
		expect(sync(box, req("inbox", String(Number(key) + 7))).status).toBe(3);
		expect(sync(box, req("inbox", "nonsense")).status).toBe(3);
		expect(sync(box, req("nope", "0")).status).toBe(12);
		expect(sync(box, req("snoozed", "0")).status).toBe(12);
		expect(sync(box, req("scheduled", "0")).status).toBe(12);
		expect(sync(box, req("inbox", "0"), ALL, NOW, "ghost").status).toBe(12);
	});

	it("reports server-side flag changes, deletes and moves", () => {
		const box = setup();
		const a = box.insert({});
		const b = box.insert({});
		const c = box.insert({});
		const { key } = prime(box);
		box.db.exec(`UPDATE emails SET read = 1 WHERE id = '${a}'`);
		box.db.exec(`UPDATE emails SET folder_id = 'archive' WHERE id = '${b}'`);
		box.db.exec(`DELETE FROM emails WHERE id = '${c}'`);
		const r = sync(box, req("inbox", key));
		expect(r.changes).toHaveLength(1);
		expect(r.changes[0]).toMatchObject({ id: a, full: false, readChanged: true, flagChanged: false });
		expect(r.deletes.sort()).toEqual([b, c].sort());
		expect(r.adds).toEqual([]);
		// The archive folder now has the moved message, under the same id.
		const archive = prime(box, "archive");
		expect(archive.second.adds.map((i) => i.id)).toEqual([b]);
	});

	it("applies the device's read, flag and delete commands", () => {
		const box = setup();
		const a = box.insert({});
		const b = box.insert({});
		const { key } = prime(box);
		const ops: EasClientOp[] = [
			{ kind: "change", id: a, read: true, flagged: true },
			{ kind: "delete", id: b },
		];
		const r = sync(box, req("inbox", key, { ops }));
		expect(r.responses).toEqual([]);
		expect(r.applied).toBe(2);
		// Its own changes are not echoed back, and the key moves on.
		expect(r).toMatchObject({ adds: [], changes: [], deletes: [] });
		expect(r.syncKey).toBe(String(Number(key) + 1));
		// A lost answer: the same commands with the old key are applied again without harm.
		const again = sync(box, req("inbox", key, { ops }));
		expect(again).toMatchObject({ status: 1, syncKey: r.syncKey, adds: [], changes: [], deletes: [] });
		expect(sync(box, req("inbox", r.syncKey)).status).toBe(1);
		const row = box.db.prepare(`SELECT read, starred FROM emails WHERE id = ?`).get(a) as { read: number; starred: number };
		expect(row).toMatchObject({ read: 1, starred: 1 });
		expect(folderOf(box, b)).toBe("trash");
	});

	it("accepts the current key for an empty request, once the folder is synced", () => {
		const box = setup();
		box.insert({});
		expect(sync(box, req("inbox", "current")).status).toBe(3);
		const first = sync(box, req("inbox", "0"));
		const viaCurrent = sync(box, req("inbox", "current", { getChanges: true }));
		expect(viaCurrent.adds).toHaveLength(1);
		expect(Number(viaCurrent.syncKey)).toBe(Number(first.syncKey) + 1);
		expect(sync(box, req("inbox", "current", { getChanges: true }))).toMatchObject({ status: 1, adds: [], syncKey: viaCurrent.syncKey });
	});

	it("destroys only what is already in Trash, and only with the capability", () => {
		const box = setup();
		const a = box.insert({ folder: "trash" });
		const b = box.insert({ folder: "trash" });
		const { key } = prime(box, "trash");
		const noDestroy = sync(box, req("trash", key, { ops: [{ kind: "delete", id: a }] }), { organise: true, delete: true, destroy: false });
		expect(folderOf(box, a)).toBe("trash");
		// The device removed it locally, so the server sends it back.
		expect(noDestroy.adds.map((i) => i.id)).toEqual([a]);
		const ok = sync(box, req("trash", noDestroy.syncKey, { ops: [{ kind: "delete", id: b }] }));
		expect(folderOf(box, b)).toBeNull();
		expect(ok.applied).toBe(1);
	});

	it("never destroys mail outside Trash, even with DeletesAsMoves off", () => {
		const box = setup();
		const a = box.insert({});
		const { key } = prime(box);
		sync(box, req("inbox", key, { deletesAsMoves: false, ops: [{ kind: "delete", id: a }] }));
		expect(folderOf(box, a)).toBe("trash");
	});

	it("puts the server's state back when a read-only device changes or deletes", () => {
		const box = setup();
		const a = box.insert({});
		const b = box.insert({});
		const { key } = prime(box);
		const ops: EasClientOp[] = [
			{ kind: "change", id: a, read: true },
			{ kind: "delete", id: b },
		];
		const r = sync(box, req("inbox", key, { ops }), READ_ONLY);
		expect(r.applied).toBe(0);
		expect(folderOf(box, b)).toBe("inbox");
		expect((box.db.prepare(`SELECT read FROM emails WHERE id = ?`).get(a) as { read: number }).read).toBe(0);
		expect(r.changes.map((c) => c.id)).toEqual([a]);
		expect(r.changes[0]).toMatchObject({ readChanged: true, flagChanged: true, full: false });
		expect(r.adds.map((i) => i.id)).toEqual([b]);
	});

	it("answers a change or fetch for a missing message with status 8, and treats a missing delete as done", () => {
		const box = setup();
		const a = box.insert({});
		const { key } = prime(box);
		const r = sync(
			box,
			req("inbox", key, {
				ops: [
					{ kind: "change", id: "ghost", read: true },
					{ kind: "delete", id: "ghost" },
					{ kind: "fetch", id: "ghost" },
					{ kind: "fetch", id: a },
				],
			}),
		);
		expect(r.responses.map((x) => [x.kind, x.id, x.status])).toEqual([
			["change", "ghost", 8],
			["fetch", "ghost", 8],
			["fetch", a, 1],
		]);
		expect(r.responses[2]!.item?.id).toBe(a);
	});

	it("does not let a device touch a message through the wrong folder", () => {
		const box = setup();
		const a = box.insert({ folder: "archive" });
		box.insert({});
		const { key } = prime(box);
		const r = sync(box, req("inbox", key, { ops: [{ kind: "delete", id: a }, { kind: "change", id: a, read: true }] }));
		expect(folderOf(box, a)).toBe("archive");
		expect(r.responses).toEqual([{ kind: "change", id: a, status: 8 }]);
	});

	it("keeps an unsent server change when the device changes the other flag", () => {
		const box = setup();
		const a = box.insert({});
		const { key } = prime(box);
		box.db.exec(`UPDATE emails SET starred = 1 WHERE id = '${a}'`);
		const r = sync(box, req("inbox", key, { ops: [{ kind: "change", id: a, read: true }] }));
		expect(r.changes).toHaveLength(1);
		expect(r.changes[0]).toMatchObject({ id: a, readChanged: false, flagChanged: true });
	});

	it("applies the time window and soft-deletes mail that ages out", () => {
		const box = setup();
		const old = box.insert({ date: new Date(NOW - 10 * 86_400_000).toISOString() });
		const recent = box.insert({ date: new Date(NOW - 2 * 86_400_000).toISOString() });
		const options = { filterType: 3 };
		const first = sync(box, req("inbox", "0", { options }));
		const second = sync(box, req("inbox", first.syncKey));
		expect(second.adds.map((i) => i.id)).toEqual([recent]);
		expect(second.options).toEqual(options);
		// Six days later the recent one is outside the one-week window.
		const later = sync(box, req("inbox", second.syncKey), ALL, NOW + 6 * 86_400_000);
		expect(later.softDeletes).toEqual([recent]);
		expect(later.deletes).toEqual([]);
		// Widening the window brings both back.
		const wide = sync(box, req("inbox", later.syncKey, { options: { filterType: 0 } }), ALL, NOW + 6 * 86_400_000);
		expect(wide.adds.map((i) => i.id).sort()).toEqual([old, recent].sort());
	});

	it("cuts bodies to the requested size and reports the full size", () => {
		const box = setup();
		const a = box.insert({ body: "x".repeat(5000) });
		const first = sync(box, req("inbox", "0", { options: { filterType: 0, loadChars: 100 } }));
		const second = sync(box, req("inbox", first.syncKey));
		expect(second.adds[0]!.body.length).toBe(100);
		expect(second.adds[0]!.body_size).toBe(5000);
		expect(fetchItem(box.ctx, a)!.body.length).toBe(5000);
	});

	it("pages large bodies instead of loading a whole folder at once", () => {
		const box = setup();
		for (let i = 0; i < 6; i++) box.insert({ body: "y".repeat(400_000) });
		const first = sync(box, req("inbox", "0", { options: { filterType: 0, loadChars: 400_000 } }));
		const budget = { chars: 1_000_000 };
		const page = syncCollection(box.ctx, "dev1", req("inbox", first.syncKey), ALL, { now: NOW, budget });
		expect(page.adds.length).toBeGreaterThan(0);
		expect(page.adds.length).toBeLessThan(6);
		expect(page.moreAvailable).toBe(true);
		const rest = sync(box, req("inbox", page.syncKey));
		expect(page.adds.length + rest.adds.length).toBe(6);
	});

	it("resends a draft in full when it is edited", () => {
		const box = setup();
		const d = box.insert({ folder: "draft", body: "first" });
		const { key } = prime(box, "draft");
		box.db.exec(`UPDATE emails SET body = 'second version' WHERE id = '${d}'`);
		const r = sync(box, req("draft", key));
		expect(r.changes).toHaveLength(1);
		expect(r.changes[0]).toMatchObject({ id: d, full: true });
	});

	it("resends a draft whose edit keeps every length, or touches only Cc or attachments", () => {
		const box = setup();
		const d = box.insert({ folder: "draft", body: "first", date: "2026-11-30T10:00:00.000Z" });
		let { key } = prime(box, "draft");
		// Same length body; the web autosave also writes a new date.
		box.db.exec(`UPDATE emails SET body = 'other', date = '2026-11-30T10:01:00.000Z' WHERE id = '${d}'`);
		let r = sync(box, req("draft", key));
		expect(r.changes).toMatchObject([{ id: d, full: true }]);
		key = sync(box, req("draft", r.syncKey)).syncKey;

		box.db.exec(`UPDATE emails SET cc = 'carol@example.com' WHERE id = '${d}'`);
		r = sync(box, req("draft", key));
		expect(r.changes).toMatchObject([{ id: d, full: true }]);
		key = sync(box, req("draft", r.syncKey)).syncKey;

		// A web save that adds a file also writes the draft row (its date stays the
		// same here, so only the attachment count tells the edit apart).
		box.db.exec(`INSERT INTO attachments (id, email_id, filename, mimetype, size) VALUES ('att1', '${d}', 'a.pdf', 'application/pdf', 10)`);
		box.db.exec(`UPDATE emails SET subject = subject WHERE id = '${d}'`);
		r = sync(box, req("draft", key));
		expect(r.changes).toMatchObject([{ id: d, full: true }]);
	});

	it("keeps each device's state apart", () => {
		const box = setup();
		eas.touchDevice(box.ctx, { deviceId: "dev2", now: NOW });
		const a = box.insert({});
		const one = prime(box);
		const f = sync(box, req("inbox", "0"), ALL, NOW, "dev2");
		const two = sync(box, req("inbox", f.syncKey), ALL, NOW, "dev2");
		expect(two.adds.map((i) => i.id)).toEqual([a]);
		sync(box, req("inbox", one.key, { ops: [{ kind: "change", id: a, read: true }] }));
		const seen = sync(box, req("inbox", two.syncKey), ALL, NOW, "dev2");
		expect(seen.changes.map((c) => c.id)).toEqual([a]);
	});

	it("leaves out blocked attachments and lists the rest", () => {
		const box = setup();
		const a = box.insert({});
		box.db.exec(
			`INSERT INTO attachments (id, email_id, filename, mimetype, size, disposition, blocked) VALUES ('at1', '${a}', 'a.pdf', 'application/pdf', 10, 'attachment', 0), ('at2', '${a}', 'b.exe', 'application/octet-stream', 10, 'attachment', 1)`,
		);
		const { second } = prime(box);
		expect(second.adds[0]!.attachments.map((x) => x.id)).toEqual(["at1"]);
	});
});

describe("ActiveSync multi-folder sync", () => {
	it("shares one window across folders and still applies the device's commands", () => {
		const box = setup();
		for (let i = 0; i < 3; i++) box.insert({});
		const a = box.insert({ folder: "archive" });
		box.insert({ folder: "archive" });
		const inboxKey = sync(box, req("inbox", "0")).syncKey;
		const archive = prime(box, "archive");
		const results = syncAll(
			box.ctx,
			"dev1",
			[req("inbox", inboxKey), req("archive", archive.key, { ops: [{ kind: "change", id: a, read: true }] })],
			ALL,
			{ now: NOW },
			2,
		);
		expect(results[0]!.adds).toHaveLength(2);
		expect(results[0]!.moreAvailable).toBe(true);
		// The window is spent: no server changes for the second folder, but its command ran.
		expect(results[1]).toMatchObject({ status: 1, adds: [], applied: 1 });
		expect((box.db.prepare(`SELECT read FROM emails WHERE id = ?`).get(a) as { read: number }).read).toBe(1);
	});

	it("counts what was binned and what was destroyed", () => {
		const box = setup();
		const a = box.insert({});
		const b = box.insert({ folder: "trash" });
		const inbox = prime(box);
		const bin = prime(box, "trash");
		const [r1, r2] = syncAll(
			box.ctx,
			"dev1",
			[req("inbox", inbox.key, { ops: [{ kind: "delete", id: a }] }), req("trash", bin.key, { ops: [{ kind: "delete", id: b }] })],
			ALL,
			{ now: NOW },
		);
		expect(r1).toMatchObject({ trashed: 1, destroyed: 0 });
		expect(r2).toMatchObject({ trashed: 0, destroyed: 1 });
	});
});

describe("ActiveSync change checks", () => {
	it("is quiet until something changes, then names the folder", () => {
		const box = setup();
		box.insert({});
		const { key } = prime(box);
		// The answer has not been confirmed yet, and still counts as held.
		expect(checkChanges(box.ctx, "dev1", ["inbox"], NOW)).toMatchObject({ changed: [], missing: [] });
		sync(box, req("inbox", key));
		expect(checkChanges(box.ctx, "dev1", ["inbox"], NOW).changed).toEqual([]);
		box.insert({});
		expect(checkChanges(box.ctx, "dev1", ["inbox"], NOW).changed).toEqual(["inbox"]);
	});

	it("ignores changes in other folders and reports missing ones", () => {
		const box = setup();
		box.insert({});
		prime(box);
		box.insert({ folder: "archive" });
		const r = checkChanges(box.ctx, "dev1", ["inbox", "gone"], NOW);
		expect(r.changed).toEqual([]);
		expect(r.missing).toEqual(["gone"]);
	});

	it("reports a folder that was never synced, and one with more pages waiting", () => {
		const box = setup();
		for (let i = 0; i < 3; i++) box.insert({});
		expect(checkChanges(box.ctx, "dev1", ["inbox"], NOW).changed).toEqual(["inbox"]);
		const first = sync(box, req("inbox", "0"));
		sync(box, req("inbox", first.syncKey, { windowSize: 1 }));
		expect(checkChanges(box.ctx, "dev1", ["inbox"], NOW).changed).toEqual(["inbox"]);
	});

	it("estimates what a sync would return", () => {
		const box = setup();
		box.insert({});
		box.insert({});
		expect(estimateChanges(box.ctx, "dev1", "inbox", "0", null, NOW).status).toBe(3);
		expect(estimateChanges(box.ctx, "dev1", "nope", "1", null, NOW).status).toBe(2);
		const first = sync(box, req("inbox", "0"));
		expect(estimateChanges(box.ctx, "dev1", "inbox", first.syncKey, null, NOW)).toEqual({ status: 1, estimate: 2 });
		expect(estimateChanges(box.ctx, "dev1", "inbox", "5", null, NOW).status).toBe(4);
		const second = sync(box, req("inbox", first.syncKey));
		expect(estimateChanges(box.ctx, "dev1", "inbox", second.syncKey, null, NOW).estimate).toBe(0);
		// The key before the unconfirmed answer still sees both.
		expect(estimateChanges(box.ctx, "dev1", "inbox", first.syncKey, null, NOW).estimate).toBe(2);
	});
});

describe("ActiveSync moves and lookups", () => {
	it("moves mail and reports each outcome", () => {
		const box = setup();
		const a = box.insert({});
		const b = box.insert({});
		const c = box.insert({});
		prime(box);
		const r = moveItems(
			box.ctx,
			"dev1",
			[
				{ id: a, from: "inbox", to: "archive" },
				{ id: b, from: "inbox", to: "trash" },
				{ id: c, from: "inbox", to: "inbox" },
				{ id: c, from: "inbox", to: "nope" },
				{ id: c, from: "inbox", to: "draft" },
				{ id: "ghost", from: "inbox", to: "archive" },
				{ id: c, from: "archive", to: "inbox" },
				{ id: c, from: "inbox", to: "sent" },
			],
			ALL,
			{ now: NOW, mailboxAddress: "support@example.com" },
		);
		expect(r.map((x) => x.status)).toEqual([3, 3, 4, 2, 5, 1, 1, 5]);
		expect(r[0]).toMatchObject({ newId: a });
		expect(folderOf(box, a)).toBe("archive");
		expect(folderOf(box, b)).toBe("trash");
		expect((box.db.prepare(`SELECT trashed_from FROM emails WHERE id = ?`).get(b) as { trashed_from: string }).trashed_from).toBe("inbox");
		expect(folderOf(box, c)).toBe("inbox");
	});

	it("runs the move hook only for a move that is allowed and made", () => {
		const box = setup();
		const a = box.insert({ folder: "archive" });
		const seen: string[] = [];
		const beforeMove = (m: { id: string; to: string }) => seen.push(`${m.id}>${m.to}`);
		// Read-only device, a wrong source folder, and a hidden folder: no hook.
		moveItems(box.ctx, "dev1", [{ id: a, from: "archive", to: "inbox" }], READ_ONLY, { now: NOW, beforeMove });
		moveItems(box.ctx, "dev1", [{ id: a, from: "spam", to: "inbox" }], ALL, { now: NOW, beforeMove });
		expect(seen).toEqual([]);
		moveItems(box.ctx, "dev1", [{ id: a, from: "archive", to: "inbox" }], ALL, { now: NOW, beforeMove });
		expect(seen).toEqual([`${a}>inbox`]);
		expect(folderOf(box, a)).toBe("inbox");
	});

	it("refuses moves the device has no right to make", () => {
		const box = setup();
		const a = box.insert({});
		const r = moveItems(box.ctx, "dev1", [{ id: a, from: "inbox", to: "archive" }, { id: a, from: "inbox", to: "trash" }], READ_ONLY, { now: NOW });
		expect(r.map((x) => x.status)).toEqual([5, 5]);
		expect(folderOf(box, a)).toBe("inbox");
	});

	it("does not hand out mail from hidden folders", () => {
		const box = setup();
		const a = box.insert({ folder: "screener" });
		expect(fetchItem(box.ctx, a)).toBeNull();
		expect(fetchItem(box.ctx, "ghost")).toBeNull();
	});

	it("empties Trash only, and only with the capability", () => {
		const box = setup();
		box.insert({ folder: "trash" });
		const keep = box.insert({});
		expect(emptyFolder(box.ctx, "inbox", ALL)).toMatchObject({ ok: false, reason: "not_trash" });
		expect(emptyFolder(box.ctx, "trash", READ_ONLY)).toMatchObject({ ok: false, reason: "forbidden" });
		expect(emptyFolder(box.ctx, "nope", ALL)).toMatchObject({ ok: false, reason: "not_found" });
		expect(emptyFolder(box.ctx, "trash", ALL)).toMatchObject({ ok: true, deleted: 1 });
		expect(folderOf(box, keep)).toBe("inbox");
	});
});

describe("ActiveSync devices", () => {
	it("forgets a device and everything it held", () => {
		const box = setup();
		box.insert({});
		prime(box);
		eas.forgetDevice(box.ctx, "dev1");
		expect(eas.getDevice(box.ctx, "dev1")).toBeNull();
		for (const t of ["eas_items", "eas_pending", "eas_collections"]) {
			expect((box.db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n).toBe(0);
		}
	});

	it("forgets the devices of a revoked app password, and caps how many it keeps", () => {
		const box = setup();
		eas.touchDevice(box.ctx, { deviceId: "a", appPasswordId: "pw1", now: NOW });
		eas.touchDevice(box.ctx, { deviceId: "b", appPasswordId: "pw2", now: NOW });
		expect(eas.forgetDevicesOf(box.ctx, "pw1")).toBe(1);
		expect(eas.listDevices(box.ctx).map((d) => d.deviceId).sort()).toEqual(["b", "dev1"]);
		for (let i = 0; i < eas.EAS_MAX_DEVICES + 5; i++) eas.touchDevice(box.ctx, { deviceId: `x${i}`, now: NOW + i + 1 });
		expect(eas.listDevices(box.ctx).length).toBe(eas.EAS_MAX_DEVICES);
		expect(eas.getDevice(box.ctx, `x${eas.EAS_MAX_DEVICES + 4}`)).not.toBeNull();
	});

	it("claims a send id once", () => {
		const box = setup();
		expect(eas.claimSend(box.ctx, "dev1", "c1", NOW)).toBe(true);
		expect(eas.claimSend(box.ctx, "dev1", "c1", NOW)).toBe(false);
		eas.releaseSend(box.ctx, "dev1", "c1");
		expect(eas.claimSend(box.ctx, "dev1", "c1", NOW)).toBe(true);
		// Old claims expire.
		expect(eas.claimSend(box.ctx, "dev1", "c1", NOW + 8 * 86_400_000)).toBe(true);
	});

	it("bounds what a device can store about itself", () => {
		const box = setup();
		eas.setDeviceInfo(box.ctx, "dev1", { Model: "m".repeat(500), OS: "iOS" });
		const info = eas.listDevices(box.ctx)[0]!.info;
		expect(info.Model!.length).toBe(200);
		eas.setDeviceSlot(box.ctx, "dev1", "ping", { big: "x".repeat(100_000) });
		expect(eas.getDevice(box.ctx, "dev1")!.ping).toBeNull();
	});
});

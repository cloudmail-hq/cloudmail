/**
 * Inline `cid:` images in a forward or reply draft that is reopened.
 *
 * Two gaps left by release 1.4.0, which made forwards carry the original's HTML:
 *
 *   - A forward cancelled with Undo Send comes back as a draft that stores the
 *     quote's inline images as its own rows. The composer lists only files, so
 *     adding or removing one made autosave replace the set with the files alone
 *     and the images were gone from the sent message.
 *   - The preview of a reopened draft read images and sender from the draft row.
 *     A draft saved from the composer holds none of the original's parts, and
 *     its sender is the mailbox, so images showed broken and the remote-image
 *     trust check asked about the wrong address.
 */

import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { app } from "../workers/index";
import { inlinePartsKept } from "../shared/compose-quote";
import { quotePreviewSource } from "../app/lib/quote-source";
import { prepareEmailHtml } from "../app/lib/email-html";
import { createDemo } from "../app/demo/runtime";
import type { DemoSnapshot, Row } from "../app/demo/store";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Env } from "../workers/types";

const QUOTE =
	'<div data-cm-quote="forward"><p>---------- Forwarded message ---------</p><img src="cid:logo@acme.example"></div>';
const BODY = `<p>FYI</p><br>${QUOTE}`;

const LOGO = {
	id: "att-logo",
	email_id: "draft-1",
	filename: "logo.png",
	mimetype: "image/png",
	size: 2048,
	content_id: "<logo@acme.example>",
	disposition: "inline",
};
const PDF = {
	id: "att-pdf",
	email_id: "draft-1",
	filename: "terms.pdf",
	mimetype: "application/pdf",
	size: 4096,
	content_id: null,
	disposition: "attachment",
};

describe("inlinePartsKept", () => {
	it("keeps an inline part the body still shows", () => {
		expect(inlinePartsKept([LOGO, PDF], BODY)).toEqual([LOGO]);
	});

	it("drops it once the quote is removed", () => {
		expect(inlinePartsKept([LOGO, PDF], "<p>FYI</p>")).toEqual([]);
	});

	it("drops it when the new set brings its own copy", () => {
		expect(
			inlinePartsKept([LOGO], BODY, [{ contentId: "logo@acme.example", disposition: "inline" }]),
		).toEqual([]);
	});

	it("never keeps a file, even one with a Content-ID", () => {
		const related = { ...PDF, content_id: "<logo@acme.example>" };
		expect(inlinePartsKept([related], BODY)).toEqual([]);
	});

	it("matches Content-IDs without brackets or case", () => {
		const upper = { ...LOGO, content_id: "LOGO@ACME.EXAMPLE" };
		expect(inlinePartsKept([upper], BODY)).toEqual([upper]);
	});
});

// ── The draft route ────────────────────────────────────────────────

const MAILBOX = "support@example.org";
const ADMIN = "owner@example.org";

function buildApp(stored: { folder_id: string; attachments: unknown[] } | null) {
	const puts: string[] = [];
	const deletes: string[] = [];
	const bucket = {
		async head(key: string) {
			return key === `mailboxes/${MAILBOX}.json` ? { key } : null;
		},
		async get(key: string) {
			return key === `mailboxes/${MAILBOX}.json`
				? { json: async () => ({ fromName: "Support" }) }
				: null;
		},
		async put(key: string) {
			puts.push(key);
		},
		async delete(key: string) {
			deletes.push(key);
		},
		async list() {
			return { objects: [], truncated: false as const };
		},
	};
	const calls = {
		getEmail: vi.fn(async () => (stored ? { id: "draft-1", ...stored } : null)),
		updateDraft: vi.fn(async () => stored?.folder_id === "draft"),
		createEmail: vi.fn(async () => ({})),
		replaceAttachments: vi.fn(
			async (_id: string, _rows: unknown[], keep: string[] = []) =>
				((stored?.attachments ?? []) as typeof LOGO[])
					.filter((a) => !keep.includes(a.id))
					.map((a) => `attachments/draft-1/${a.id}/${a.filename}`),
		),
	};
	const env = {
		ADMIN_EMAILS: ADMIN,
		DOMAINS: "example.org",
		BUCKET: bucket,
		MAILBOX: {
			idFromName: (name: string) => ({ name }),
			get: () => ({ async getFolders() { return []; }, ...calls }),
		},
	} as unknown as Env;

	const outer = new Hono();
	outer.use("*", async (c, next) => {
		c.set("accessIdentity", { kind: "user", id: ADMIN, subject: "uuid-1" });
		return next();
	});
	outer.route("/", app);

	const deferred: Promise<unknown>[] = [];
	const ctx = {
		waitUntil: (p: Promise<unknown>) => deferred.push(p),
		passThroughOnException: () => undefined,
	} as unknown as ExecutionContext;

	const save = async (body: Record<string, unknown>) => {
		const res = await outer.fetch(
			new Request(`https://mailer.example.org/api/v1/mailboxes/${MAILBOX}/drafts`, {
				method: "POST",
				headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin" },
				body: JSON.stringify({ to: "them@example.com", subject: "Fwd: Terms", ...body }),
			}),
			env,
			ctx,
		);
		await Promise.all(deferred.splice(0));
		return res;
	};
	return { save, calls, deletes };
}

describe("POST /drafts keeps the quote's inline images on replace", () => {
	const file = { content: btoa("new file"), filename: "notes.txt", type: "text/plain", disposition: "attachment" };

	it("keeps an Undo Send draft's inline image when the file list changes", async () => {
		const { save, calls, deletes } = buildApp({ folder_id: "draft", attachments: [LOGO, PDF] });
		// The user removed terms.pdf and added notes.txt; the composer sends only files.
		const res = await save({ draft_id: "draft-1", body: BODY, replace_attachments: true, attachments: [file] });

		expect(res.status).toBe(200);
		const [, rows, keep] = calls.replaceAttachments.mock.calls[0]!;
		expect(keep).toEqual(["att-logo"]);
		expect((rows as { filename: string }[]).map((r) => r.filename)).toEqual(["notes.txt"]);
		// The removed file's blob goes; the image's stays.
		expect(deletes).toEqual(["attachments/draft-1/att-pdf/terms.pdf"]);
	});

	it("lets the images go once the quote is removed", async () => {
		const { save, calls } = buildApp({ folder_id: "draft", attachments: [LOGO] });
		await save({ draft_id: "draft-1", body: "<p>FYI</p>", replace_attachments: true, attachments: [] });

		expect(calls.getEmail).not.toHaveBeenCalled();
		expect(calls.replaceAttachments.mock.calls[0]![2]).toEqual([]);
	});

	it("keeps nothing from a row that is no longer a draft", async () => {
		const { save, calls } = buildApp({ folder_id: "sent", attachments: [LOGO] });
		const res = await save({ draft_id: "draft-1", body: BODY, replace_attachments: true, attachments: [file] });

		// The save fell through to a new row, which owns none of those parts.
		expect(res.status).toBe(201);
		expect(calls.replaceAttachments.mock.calls[0]![2]).toEqual([]);
	});

	it("counts the kept images toward the size limit", async () => {
		const huge = { ...LOGO, size: 26 * 1024 * 1024 };
		const { save, calls } = buildApp({ folder_id: "draft", attachments: [huge] });
		const res = await save({ draft_id: "draft-1", body: BODY, replace_attachments: true, attachments: [file] });

		expect(res.status).toBe(413);
		expect(calls.replaceAttachments).not.toHaveBeenCalled();
	});

	it("does not read the draft when the attachments are left alone", async () => {
		const { save, calls } = buildApp({ folder_id: "draft", attachments: [LOGO] });
		await save({ draft_id: "draft-1", body: BODY });

		expect(calls.getEmail).not.toHaveBeenCalled();
		expect(calls.replaceAttachments).not.toHaveBeenCalled();
	});
});

// ── The demo backend does the same ─────────────────────────────────

describe("demo drafts keep the quote's inline images", () => {
	const text = readFileSync(fileURLToPath(new URL("../app/demo/data/snapshot.json", import.meta.url)), "utf8");
	const snapshot = JSON.parse(text) as DemoSnapshot;
	const MAYA = "maya@northwind.example";
	const mb = `/api/v1/mailboxes/${encodeURIComponent(MAYA)}`;

	it("keeps the image when the file list is replaced, and drops it with the quote", () => {
		const rt = createDemo(snapshot, { clock: () => Date.UTC(2026, 10, 26, 9), timeZone: "UTC" });
		const call = (method: string, path: string, body?: unknown) =>
			rt.backend.handle(method, new URL(path, "https://demo.example"), body);
		const image = { content: btoa("png"), filename: "logo.png", type: "image/png", disposition: "inline", contentId: "logo@acme.example" };
		const created = call("POST", `${mb}/drafts`, { to: "a@b.example", body: BODY, replace_attachments: true, attachments: [image] });
		const id = (created.body as Row).id;

		const note = { content: btoa("hi"), filename: "note.txt", type: "text/plain", disposition: "attachment" };
		call("POST", `${mb}/drafts`, { draft_id: id, to: "a@b.example", body: BODY, replace_attachments: true, attachments: [note] });
		const kept = (call("GET", `${mb}/emails/${id}`).body as Row).attachments as Row[];
		expect(kept.map((a) => a.filename).sort()).toEqual(["logo.png", "note.txt"]);

		call("POST", `${mb}/drafts`, { draft_id: id, to: "a@b.example", body: "<p>FYI</p>", replace_attachments: true, attachments: [note] });
		const after = (call("GET", `${mb}/emails/${id}`).body as Row).attachments as Row[];
		expect(after.map((a) => a.filename)).toEqual(["note.txt"]);
	});

	it("reads a message by its Message-ID", () => {
		const rt = createDemo(snapshot, { clock: () => Date.UTC(2026, 10, 26, 9), timeZone: "UTC" });
		const call = (method: string, path: string) => rt.backend.handle(method, new URL(path, "https://demo.example"));
		const row = [...rt.store.box(MAYA).emails.values()].find((e) => e.message_id)!;
		const res = call("GET", `${mb}/emails/${encodeURIComponent(String(row.message_id))}`);
		expect((res.body as Row).id).toBe(row.id);
	});
});

// ── The preview of a reopened draft ────────────────────────────────

const ORIGINAL = {
	id: "orig-1",
	sender: "Ana <ana@acme.example>",
	attachments: [{ ...LOGO, id: "orig-logo", email_id: undefined }],
	image_proxy: { "https://acme.example/banner.png": "/img/orig" },
};
const DRAFT = {
	id: "draft-1",
	sender: MAILBOX,
	attachments: [] as never[],
	image_proxy: { "https://acme.example/banner.png": "/img/draft" },
};

describe("quotePreviewSource", () => {
	it("takes images and sender from the parent of a draft saved in the composer", () => {
		const source = quotePreviewSource({ draft: DRAFT, parent: ORIGINAL })!;

		expect(source.sender).toBe("Ana <ana@acme.example>");
		const { html } = prepareEmailHtml(QUOTE, {
			mailboxId: MAILBOX,
			emailId: source.id,
			attachments: source.attachments,
			allowRemoteImages: false,
		});
		expect(html).toContain(`/emails/orig-1/attachments/orig-logo?disposition=inline`);
		expect(html).not.toContain("cid:");
	});

	it("serves an Undo Send draft's own copy from the draft", () => {
		const undone = { ...DRAFT, attachments: [LOGO] };
		const source = quotePreviewSource({ draft: undone, parent: ORIGINAL })!;
		const { html } = prepareEmailHtml(QUOTE, {
			mailboxId: MAILBOX,
			emailId: source.id,
			attachments: source.attachments,
			allowRemoteImages: false,
		});
		expect(html).toContain(`/emails/draft-1/attachments/att-logo?disposition=inline`);
	});

	it("never uses the draft's own sender for the trust check", () => {
		expect(quotePreviewSource({ draft: DRAFT })!.sender).toBeNull();
	});

	it("prefers the original when the composer was opened on it", () => {
		const source = quotePreviewSource({ original: ORIGINAL, draft: DRAFT })!;
		expect(source.id).toBe("orig-1");
		expect(source.sender).toBe("Ana <ana@acme.example>");
		expect(source.image_proxy["https://acme.example/banner.png"]).toBe("/img/orig");
	});

	it("is null with nothing to read", () => {
		expect(quotePreviewSource({})).toBeNull();
	});
});

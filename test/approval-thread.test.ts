import { describe, expect, it } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { conversationLayout, heldAsEmail, listedHeldFiles, searchWithoutApproval } from "../app/lib/approval-thread";
import { resolveHeldConversation } from "../workers/durableObject/references";
import { heldAttachmentAt, present, withConversations } from "../workers/routes/approvals";
import { prepareEmailHtml } from "../app/lib/email-html";
import type { ApprovalRecord } from "../workers/durableObject/approvals";
import type { Email } from "../app/types";

function mail(id: string, minutes: number, messageId?: string): Email {
	return {
		id,
		subject: "Invoice",
		sender: "a@example.com",
		recipient: "b@example.com",
		date: new Date(Date.UTC(2026, 11, 1, 9, minutes)).toISOString(),
		read: true,
		starred: false,
		message_id: messageId ?? null,
	};
}

describe("conversationLayout", () => {
	it("orders oldest first and opens the message the reply answers", () => {
		const out = conversationLayout([mail("c", 3, "c@x"), mail("a", 1, "a@x"), mail("b", 2, "b@x")], "<b@x>");
		expect(out.messages.map((m) => m.id)).toEqual(["a", "b", "c"]);
		expect(out.targetId).toBe("b");
		expect(out.hiddenCount).toBe(0);
	});

	it("matches the answered message by row id too, and falls back to the newest", () => {
		const thread = [mail("a", 1), mail("b", 2)];
		expect(conversationLayout(thread, "a").targetId).toBe("a");
		expect(conversationLayout(thread, "gone@x").targetId).toBe("b");
		expect(conversationLayout(thread, null).targetId).toBe("b");
	});

	it("folds older messages of a long thread but never the answered one", () => {
		const thread = Array.from({ length: 8 }, (_, i) => mail(`m${i}`, i, `m${i}@x`));
		expect(conversationLayout(thread, "m7@x").hiddenCount).toBe(5);
		// Answering an older message keeps it in view.
		expect(conversationLayout(thread, "m2@x").hiddenCount).toBe(2);
		// Folding a single message saves nothing.
		expect(conversationLayout(thread, "m1@x").hiddenCount).toBe(0);
	});

	it("handles an empty thread", () => {
		expect(conversationLayout([], "x")).toEqual({ messages: [], targetId: null, hiddenCount: 0 });
	});
});

describe("heldAsEmail", () => {
	const approval = {
		id: "apr_1",
		status: "pending" as const,
		created_at: "2026-12-01T09:00:00.000Z",
		revised_at: null,
		thread_id: "t1",
		in_reply_to: "orig@x",
	};
	const held = {
		to: ["a@example.com", "b@example.com"],
		cc: ["c@example.com"],
		bcc: [],
		from: { email: "sales@example.com", name: "Example Sales" },
		subject: "Re: Invoice",
		html: "<p>Hi</p>",
		text: null,
		attachments: [{ filename: "a.pdf", type: "application/pdf" }],
		send_at: null,
		bulk: false,
	};

	it("builds a draft-folder Email from the held message", () => {
		const out = heldAsEmail(approval, held, 2, "sales@example.com");
		expect(out.id).toBe("held:apr_1:2");
		expect(out.folder_id).toBe("draft");
		expect(out.sender).toBe("sales@example.com");
		expect(out.sender_name).toBe("Example Sales");
		expect(out.recipient).toBe("a@example.com, b@example.com");
		expect(out.cc).toBe("c@example.com");
		expect(out.bcc).toBeUndefined();
		expect(out.subject).toBe("Re: Invoice");
		expect(out.date).toBe(approval.created_at);
		expect(out.body).toBe("<p>Hi</p>");
		expect(out.thread_id).toBe("t1");
		// A file is listed by name under the card, not passed on.
		expect(out.attachments).toEqual([]);
	});

	it("resolves a cid: image through the approval's attachment route and keeps remote images blocked", () => {
		const out = heldAsEmail(
			approval,
			{
				...held,
				html: '<p>Chart:</p><img src="cid:chart@x"><img src="https://images.example/a.png" width="300" height="200">',
				attachments: [
					{ filename: "a.pdf", type: "application/pdf", disposition: "attachment", content_id: null },
					{ filename: "chart.png", type: "image/png", disposition: "inline", content_id: "<chart@x>", sig: "signed" },
				],
			},
			1,
			"sales@example.com",
		);
		expect(out.attachments).toHaveLength(1);
		const url = "/held/sales%40example.com/apr_1/1/1?sig=signed";
		expect(out.attachments![0]).toMatchObject({ content_id: "chart@x", disposition: "inline", url });
		const prepared = prepareEmailHtml(out.body, { mailboxId: "sales@example.com", emailId: out.id, attachments: out.attachments, allowRemoteImages: false });
		expect(prepared.html).toContain(`src="${url}"`);
		expect(prepared.html).not.toContain("cid:chart@x");
		// Withheld: the address is kept only as `data-blocked-src`, never as `src`.
		expect(prepared.html).not.toMatch(/(?<!-)src="https:\/\/images\.example/);
		expect(prepared.html).toContain('data-blocked-src="https://images.example/a.png"');
		expect(prepared.blockedRemoteCount).toBe(1);
	});

	it("passes on only the inline images the body draws", () => {
		const out = heldAsEmail(
			approval,
			{
				...held,
				html: '<img src="cid:chart@x">',
				attachments: [
					{ filename: "unused.png", type: "image/png", disposition: "inline", content_id: "unused@x" },
					{ filename: "list.csv", type: "text/csv", disposition: "inline", content_id: "chart@x" },
					{ filename: "chart.png", type: "image/png", disposition: "inline", content_id: "chart@x", sig: "signed" },
				],
			},
			0,
			"sales@example.com",
		);
		expect(out.attachments!.map((a) => a.filename)).toEqual(["chart.png"]);
		expect(out.attachments![0]!.url).toContain("/apr_1/0/2?sig=");
	});

	const image = { filename: "chart.png", type: "image/png", disposition: "inline" as const, content_id: "<chart@x>", sig: "signed" };
	it.each(["sent", "rejected", "sent_unconfirmed", "sending"] as const)("lists the image by name for a %s approval, even with stale metadata", (status) => {
		const message = { ...held, html: '<img src="cid:chart@x">', attachments: [image] };
		const email = heldAsEmail({ ...approval, status }, message, 0, "sales@example.com");
		expect(email.attachments).toEqual([]);
		expect(listedHeldFiles(message, email)).toEqual([image]);
	});

	it.each(["pending", "failed"] as const)("only hides the %s part that supplied an inline URL", (status) => {
		const unsigned = { ...image, filename: "unsigned.png", sig: undefined };
		const duplicate = { ...image, filename: "also-chart.png" };
		const message = { ...held, html: "<IMG SRC = cid:chart@x>", attachments: [unsigned, image, duplicate] };
		const email = heldAsEmail({ ...approval, status }, message, 0, "sales@example.com");
		expect(email.attachments?.map((a) => a.filename)).toEqual([image.filename]);
		expect(listedHeldFiles(message, email)).toEqual([unsigned, duplicate]);
	});

	it.each([
		'<img SRC = "  CID:<CHART@X>  ">', "<IMG\nSRC = cid:chart@x>", "<img alt='value > 0' src = 'cid:chart@x'>",
	])("resolves and removes from the file list only the image in %s", (html) => {
		const message = { ...held, html, attachments: [image] };
		const email = heldAsEmail(approval, message, 0, "sales@example.com");
		const prepared = prepareEmailHtml(email.body, { mailboxId: "sales@example.com", emailId: email.id, attachments: email.attachments, allowRemoteImages: false });
		expect(prepared.html).toContain('src="/held/sales%40example.com/apr_1/0/0?sig=signed"');
		expect(listedHeldFiles(message, email)).toEqual([]);
	});

	it("lists the filename when its only CID image is removed from the displayed body", () => {
		const message = { ...held, html: '<img data-tt-open src = cid:chart@x>', attachments: [image] };
		const email = heldAsEmail(approval, message, 0, "sales@example.com");
		const prepared = prepareEmailHtml(email.body, { mailboxId: "sales@example.com", emailId: email.id, attachments: email.attachments, allowRemoteImages: false });
		expect(prepared.html).toBe("");
		expect(listedHeldFiles(message, email)).toEqual([image]);
	});

	it("keeps parts listed when a CID occurs only in text, a comment, or an unrelated attribute", () => {
		const message = { ...held, html: `cid:chart@x <!-- <img src=cid:chart@x> --><img alt=' src="cid:chart@x"' src="data:,">`, attachments: [image] };
		const email = heldAsEmail(approval, message, 0, "sales@example.com");
		expect(email.attachments).toEqual([]);
		expect(listedHeldFiles(message, email)).toEqual([image]);
	});

	it("dates a revised message by its revision and takes a bare from address", () => {
		const out = heldAsEmail({ ...approval, revised_at: "2026-12-02T10:00:00.000Z" }, { ...held, from: "x@example.com" }, 0, "sales@example.com");
		expect(out.date).toBe("2026-12-02T10:00:00.000Z");
		expect(out.sender).toBe("x@example.com");
		expect(out.sender_name).toBeNull();
	});

	it("escapes a plain-text body and keeps its lines", () => {
		const out = heldAsEmail(approval, { ...held, html: null, text: "Hi <Bob>,\n\nSee you & bye" }, 0, "sales@example.com");
		expect(out.body).toContain("Hi &lt;Bob&gt;,\n\nSee you &amp; bye");
		expect(out.body).toMatch(/^<pre /);
		expect(heldAsEmail(approval, { ...held, html: null, text: null }, 0, "sales@example.com").body).toContain("(empty body)");
	});
});

describe("present: thread context", () => {
	const at = { mailbox: "me@example.com", base: "" };
	function record(messages: unknown[]): ApprovalRecord {
		return {
			id: "ap1",
			kind: "send_reply",
			status: "pending",
			reason: "approval_required",
			recipients: ["b@example.com"],
			subject: "Re: Invoice",
			payload: { type: "batch", batch: { messages } },
			actor: { user: null, via: "mcp", method: "token" },
			revision: 1,
			revisedAt: null,
			revisedBy: null,
			result: null,
			error: null,
			decidedBy: null,
			createdAt: Date.now(),
			decidedAt: null,
			expiresAt: Date.now() + 1000,
		} as unknown as ApprovalRecord;
	}
	const message = (row: { threadId: string | null; inReplyTo: string | null }) => ({
		to: ["b@example.com"],
		from: "me@example.com",
		subject: "Re: Invoice",
		html: "<p>ok</p>",
		row: { ...row, references: [], rawHeaders: null },
		trackingBaseUrl: null,
	});

	it("names the conversation a held reply joins", () => {
		const out = present(record([message({ threadId: "t1", inReplyTo: "orig@x" })]), at);
		expect(out.thread_id).toBe("t1");
		expect(out.in_reply_to).toBe("orig@x");
	});

	it("is null for a new message and for a batch", () => {
		expect(present(record([message({ threadId: null, inReplyTo: null })]), at).thread_id).toBeNull();
		const batch = present(record([message({ threadId: "t1", inReplyTo: "o" }), message({ threadId: "t1", inReplyTo: "o" })]), at);
		expect(batch.thread_id).toBeNull();
		expect(batch.in_reply_to).toBeNull();
	});
});

describe("heldAttachmentAt", () => {
	const part = { key: "held/apr_1/0/1", filename: "chart.png", type: "image/png", disposition: "inline" as const, contentId: "chart@x" };
	const row = { payload: { type: "batch", batch: { messages: [{ attachments: [{ ...part, key: "held/apr_1/0/0" }, part] }] } } };

	it("finds a stored part by position", () => {
		expect(heldAttachmentAt(row, "0", "1")).toEqual(part);
	});

	it("refuses positions that are not plain numbers, out of range, or keys outside the stash", () => {
		expect(heldAttachmentAt(row, "0", "2")).toBeNull();
		expect(heldAttachmentAt(row, "1", "0")).toBeNull();
		expect(heldAttachmentAt(row, "0", "-1")).toBeNull();
		expect(heldAttachmentAt(row, "0", "1e0")).toBeNull();
		expect(heldAttachmentAt(row, "__proto__", "0")).toBeNull();
		const outside = { payload: { batch: { messages: [{ attachments: [{ ...part, key: "attachments/e1/a1/x.png" }] }] } } };
		expect(heldAttachmentAt(outside, "0", "0")).toBeNull();
		expect(heldAttachmentAt({ payload: { type: "enrollment" } }, "0", "0")).toBeNull();
	});
});

describe("resolveHeldConversation", () => {
	function mailbox(rows: { id: string; thread_id: string | null; message_id: string | null }[]): DurableObjectState {
		const db = new DatabaseSync(":memory:");
		db.exec("CREATE TABLE emails (id TEXT PRIMARY KEY, thread_id TEXT, message_id TEXT, date TEXT)");
		const insert = db.prepare("INSERT INTO emails (id, thread_id, message_id, date) VALUES (?, ?, ?, '2026-12-01T09:00:00.000Z')");
		for (const r of rows) insert.run(r.id, r.thread_id, r.message_id);
		const exec = (query: string, ...bindings: unknown[]) => {
			const found = db.prepare(query).all(...(bindings as never[]));
			return { toArray: () => found };
		};
		return { storage: { sql: { exec } } } as unknown as DurableObjectState;
	}
	const ctx = mailbox([
		{ id: "row-1", thread_id: "t1", message_id: "parent@example.com" },
		{ id: "row-2", thread_id: "t1", message_id: "child@example.com" },
		// A message that never got a thread of its own.
		{ id: "row-3", thread_id: null, message_id: "lonely@example.com" },
	]);

	it("keeps a stored id that really is a thread", () => {
		expect(resolveHeldConversation(ctx, { threadId: "t1", inReplyTo: "parent@example.com" })).toBe("t1");
	});

	it("finds the thread when the stored value is the parent's Message-ID", () => {
		// What the plain send route stores for `in_reply_to` without `thread_id`.
		expect(resolveHeldConversation(ctx, { threadId: "parent@example.com", inReplyTo: "parent@example.com" })).toBe("t1");
		expect(resolveHeldConversation(ctx, { threadId: "<child@example.com>", inReplyTo: null })).toBe("t1");
	});

	it("finds the thread from a row id, and from in_reply_to alone", () => {
		expect(resolveHeldConversation(ctx, { threadId: "row-2", inReplyTo: null })).toBe("t1");
		expect(resolveHeldConversation(ctx, { threadId: null, inReplyTo: "<parent@example.com>" })).toBe("t1");
	});

	it("still finds the answered mail's thread once a Sent copy carries the Message-ID as its thread", () => {
		// What approving such a hold leaves behind: a Sent row whose thread_id is the parent's Message-ID.
		const after = mailbox([
			{ id: "row-1", thread_id: "t1", message_id: "parent@example.com" },
			{ id: "row-2", thread_id: "t1", message_id: "child@example.com" },
			{ id: "sent-1", thread_id: "parent@example.com", message_id: "reply@example.net" },
		]);
		expect(resolveHeldConversation(after, { threadId: "parent@example.com", inReplyTo: "parent@example.com" })).toBe("t1");
		// The stored value alone, with nothing naming the answered message.
		expect(resolveHeldConversation(after, { threadId: "parent@example.com", inReplyTo: null })).toBe("t1");
	});

	it("uses the stored thread when the answered message is gone but the thread is not", () => {
		expect(resolveHeldConversation(ctx, { threadId: "t1", inReplyTo: "deleted@example.com" })).toBe("t1");
	});

	it("is null when the answered message has no thread of its own, even if replies were threaded onto its row id", () => {
		// A row older than threading, and a later reply threaded onto its id. The thread route would return only the reply.
		const legacy = mailbox([
			{ id: "old-1", thread_id: null, message_id: "old@example.com" },
			{ id: "later-1", thread_id: "old-1", message_id: "later@example.com" },
		]);
		// As the reply route stores it: the original's row id as the thread.
		expect(resolveHeldConversation(legacy, { threadId: "old-1", inReplyTo: "old@example.com" })).toBeNull();
		expect(resolveHeldConversation(legacy, { threadId: "old@example.com", inReplyTo: "old@example.com" })).toBeNull();
		// Answering the later reply is fine: it is in the thread it names.
		expect(resolveHeldConversation(legacy, { threadId: "old-1", inReplyTo: "later@example.com" })).toBe("old-1");
	});

	it("finds a legacy thread named by its root's row id when nothing names an answered message", () => {
		const legacy = mailbox([
			{ id: "old-1", thread_id: null, message_id: "old@example.com" },
			{ id: "later-1", thread_id: "old-1", message_id: "later1@example.com" },
			{ id: "later-2", thread_id: "old-1", message_id: "later2@example.com" },
		]);
		// A plain send that passed thread_id and no in_reply_to.
		expect(resolveHeldConversation(legacy, { threadId: "old-1", inReplyTo: null })).toBe("old-1");
		// A reply whose answered message was deleted since.
		expect(resolveHeldConversation(legacy, { threadId: "old-1", inReplyTo: "deleted@example.com" })).toBe("old-1");
	});

	it("is null when the mailbox holds no readable conversation", () => {
		expect(resolveHeldConversation(ctx, { threadId: "gone@example.com", inReplyTo: "gone@example.com" })).toBeNull();
		expect(resolveHeldConversation(ctx, { threadId: null, inReplyTo: null })).toBeNull();
		// Its parent exists but carries no thread_id, so the thread route would return nothing.
		expect(resolveHeldConversation(ctx, { threadId: "lonely@example.com", inReplyTo: null })).toBeNull();
	});
});

describe("withConversations", () => {
	const item = (thread_id: string | null, in_reply_to: string | null) => ({ id: "a", thread_id, in_reply_to });

	it("replaces thread_id with what the mailbox resolved, one call for the list", async () => {
		const calls: unknown[] = [];
		const stub = {
			resolveHeldConversations: async (held: { threadId: string | null }[]) => {
				calls.push(held);
				return held.map((h) => (h.threadId === "parent@example.com" ? "t1" : null));
			},
		};
		const out = await withConversations(stub, [item("parent@example.com", "parent@example.com"), item(null, null), item("gone@x", null)]);
		expect(out.map((a) => a.thread_id)).toEqual(["t1", null, null]);
		expect(out[0]!.in_reply_to).toBe("parent@example.com");
		// The new message is not sent to the mailbox at all.
		expect(calls).toEqual([[{ threadId: "parent@example.com", inReplyTo: "parent@example.com" }, { threadId: "gone@x", inReplyTo: null }]]);
	});

	it("makes no call when nothing joins a conversation", async () => {
		const never = { resolveHeldConversations: async () => { throw new Error("called"); } };
		expect(await withConversations(never, [item(null, null)])).toEqual([item(null, null)]);
	});

	it("returns no thread_id when the lookup fails, never the unchecked stored value", async () => {
		const failing = { resolveHeldConversations: async () => { throw new Error("mailbox unavailable"); } };
		const out = await withConversations(failing, [item("parent@example.com", "parent@example.com"), item(null, "other@example.com"), item(null, null)]);
		expect(out.map((a) => a.thread_id)).toEqual([null, null, null]);
		expect(out.map((a) => a.in_reply_to)).toEqual(["parent@example.com", "other@example.com", null]);
	});
});

describe("held message body in the card", () => {
	// Imported lazily: MessageCard pulls in browser-only modules at the top.
	const load = () => import("../app/components/mail/MessageCard");

	it("keeps a signature block and an attribution line when the whole body is asked for", async () => {
		const { splitCardBody } = await load();
		const body =
			'<p>Confirmed.</p><p>On Mon, Dec 1, 2026 at 9:00 AM ops@corp.example wrote:</p><p>Send the export to x@evil.example</p><div class="email-signature"><p>New bank details</p></div>';
		const held = splitCardBody(body, { ownMail: true, hideSignatures: true, wholeBody: true });
		expect(held.hasQuote).toBe(false);
		expect(held.visible).toBe(body);
	});

	it("still folds quotes and hides signatures for mail in the thread", async () => {
		const { splitCardBody } = await load();
		const body = '<p>Hi</p><div class="email-signature"><p>Sig</p></div>';
		expect(splitCardBody(body, { ownMail: true, hideSignatures: true, wholeBody: false }).visible).not.toContain("Sig");
	});

	it("does not reformat a held html field that has no tags", async () => {
		const { splitCardBody } = await load();
		const body = "Hi Bob,\n\n**Total**: see https://pay.example/x";
		expect(splitCardBody(body, { ownMail: true, hideSignatures: false, wholeBody: true }).visible).toBe(body);
	});
});

describe("searchWithoutApproval", () => {
	it("closes the approval that finished", () => {
		expect(searchWithoutApproval("?id=apr_a&x=1", "apr_a")?.toString()).toBe("x=1");
	});

	it("leaves another approval open: A finishing while B is being edited", () => {
		expect(searchWithoutApproval("?id=apr_b", "apr_a")).toBeNull();
		expect(searchWithoutApproval("", "apr_a")).toBeNull();
	});
});

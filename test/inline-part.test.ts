import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { prepareEmailHtml } from "../app/lib/email-html";
import { signHeldAttachment } from "../shared/held-attachment";
import { signedInlinePartPath, verifyInlinePart, type InlinePart } from "../shared/inline-part";
import { isCurrentPartSignature } from "../shared/part-signature";
import { attachmentKey } from "../workers/lib/attachments";
import { withMessageSecurity } from "../workers/lib/message-security";
import { ATTACHMENT_CSP } from "../workers/lib/security-headers";
import { handleInlinePart } from "../workers/routes/inline-part";

const SECRET = "inline-part-test-secret";
const MB = "support@example.com";
const DAY = 24 * 3600 * 1000;
const PNG = new Uint8Array([137, 80, 78, 71, 1, 2, 3]);

const part = (over: Record<string, unknown> = {}) => ({
	id: "att-1", email_id: "m1", filename: "logo.png", mimetype: "image/png", size: PNG.length, content_id: "<Logo@X>", disposition: "inline", blocked: 0, ...over,
});

/** A deployment holding `parts`, all backed by the same bytes. Counts mailbox reads. */
function deployment(parts: ReturnType<typeof part>[]) {
	const blobs = new Set(parts.map((p) => attachmentKey(p.email_id, p.id, p.filename)));
	const reads: string[] = [];
	const env = {
		IMAGE_PROXY_SECRET: SECRET,
		BUCKET: { get: async (key: string) => (blobs.has(key) ? { body: new Response(PNG).body, size: PNG.length, httpEtag: '"e"' } : null) },
		MAILBOX: {
			idFromName: (n: string) => n,
			get: (n: string) => ({
				getAttachment: async (id: string) => {
					reads.push(n);
					return n === MB ? (parts.find((p) => p.id === id) ?? null) : null;
				},
			}),
		},
	};
	const app = new Hono();
	app.get("/img/part/:mailbox/:email/:attachment", (c) => handleInlinePart(c as never));
	return { env: env as never, reads, get: (path: string) => app.fetch(new Request(`https://mail.example.com${path}`), env) };
}

const urlOf = async (env: never, parts: ReturnType<typeof part>[], body: string) =>
	((await withMessageSecurity(env, [{ id: "m1", body, attachments: parts }], MB))[0]!.attachments as { url?: string }[]).map((a) => a.url);

describe("inline images of a stored message", () => {
	it("load in the cookieless frame from the URL the read signed", async () => {
		const parts = [part()];
		const d = deployment(parts);
		const body = '<p>Hi</p><img src="cid:logo@x">';
		const [read] = await withMessageSecurity(d.env, [{ id: "m1", body, attachments: parts }], "Support@Example.com");
		const html = prepareEmailHtml(read!.body, { mailboxId: MB, emailId: "m1", attachments: read!.attachments as never }).html;
		const src = /src="([^"]+)"/.exec(html)![1]!.replaceAll("&amp;", "&");
		expect(src).toMatch(/^\/img\/part\/support%40example\.com\/m1\/att-1\?sig=\d+\./);

		const res = await d.get(src);
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("image/png");
		expect(res.headers.get("content-disposition")).toBe("inline");
		expect(res.headers.get("cache-control")).toBe("private, no-cache");
		expect(res.headers.get("content-security-policy")).toBe(ATTACHMENT_CSP);
		expect(new Uint8Array(await res.arrayBuffer())).toEqual(PNG);
	});

	it("are signed only when the body draws them and they are safe to draw", async () => {
		const parts = [
			part(),
			part({ id: "unused", content_id: "other@x" }),
			part({ id: "file", content_id: null }),
			part({ id: "svg", mimetype: "image/svg+xml", content_id: "svg@x" }),
			part({ id: "pdf", mimetype: "application/pdf", content_id: "pdf@x" }),
			part({ id: "blocked", content_id: "blocked@x", blocked: 1 }),
		];
		const { env } = deployment(parts);
		const drawsAll = ["logo@x", "svg@x", "pdf@x", "blocked@x"].map((c) => `<img src="cid:${c}">`).join("");
		expect((await urlOf(env, parts, drawsAll)).map((u) => !!u)).toEqual([true, false, false, false, false, false]);
		expect(await urlOf(env, parts, "<p>No pictures</p>")).toEqual(parts.map(() => undefined));
	});

	it("answer 404 without a good signature, before any mailbox read", async () => {
		const d = deployment([part(), part({ id: "att-2" })]);
		const good = await signedInlinePartPath(SECRET, { mailbox: MB, emailId: "m1", attachmentId: "att-1" });
		const sig = new URL(good, "https://x").searchParams.get("sig")!;
		const held = await signHeldAttachment(SECRET, { mailbox: MB, approvalId: "m1", messageIndex: 0, attachmentIndex: 0 });
		for (const path of [
			good.split("?")[0]!,
			good.replace("att-1", "att-2"),
			good.replace("/m1/", "/m2/"),
			good.replace("support%40", "ceo%40"),
			`${good.split("?")[0]}?sig=${encodeURIComponent(held)}`,
			`${good.split("?")[0]}?sig=${encodeURIComponent(`${sig.slice(0, -2)}AA`)}`,
		]) expect((await d.get(path)).status, path).toBe(404);
		expect(d.reads).toEqual([]);
	});

	it("never serve anything but an image, or a part that is gone", async () => {
		const sign = (attachmentId: string) => signedInlinePartPath(SECRET, { mailbox: MB, emailId: "m1", attachmentId });
		const d = deployment([part({ id: "pdf", mimetype: "application/pdf" }), part({ id: "bad", blocked: 1 }), part({ id: "moved", email_id: "m9" })]);
		for (const id of ["pdf", "bad", "moved", "gone"]) expect((await d.get(await sign(id))).status, id).toBe(404);
	});

	it("are never served as anything but the image type that was checked", async () => {
		const sign = (attachmentId: string) => signedInlinePartPath(SECRET, { mailbox: MB, emailId: "m1", attachmentId });
		const d = deployment([part({ id: "odd", mimetype: "image/png;,text/html" }), part({ id: "list", mimetype: "image/png,text/html" })]);
		const odd = await sign("odd");
		for (const path of [odd, odd.replace("/img/", "/%69mg/"), odd.replace("/part/", "/p%61rt/")]) {
			const res = await d.get(path);
			expect(res.status, path).toBe(200);
			expect(res.headers.get("content-type"), path).toBe("image/png");
			expect(res.headers.get("content-security-policy"), path).toBe(ATTACHMENT_CSP);
		}
		expect((await d.get(await sign("list"))).status).toBe(404);
	});

	it("do not look up the key for a signature that could never be good", async () => {
		const d = deployment([part()]);
		let lookups = 0;
		const env = { ...(d.env as object), IMAGE_PROXY_SECRET: undefined, get AUTH_STORE() { lookups++; throw new Error("no key lookup expected"); } };
		const app = new Hono();
		app.get("/img/part/:mailbox/:email/:attachment", (c) => handleInlinePart(c as never));
		const soon = Math.floor(Date.now() / 1000) + 3600;
		for (const sig of ["junk", ".", `${soon}.short`, `1.${"A".repeat(43)}`, `0x${soon.toString(16)}.${"A".repeat(43)}`, ` ${soon}.${"A".repeat(43)}`, `99999999999.${"A".repeat(43)}`]) {
			expect(isCurrentPartSignature(sig), sig).toBe(false);
			const res = await app.fetch(new Request(`https://mail.example.com/img/part/${MB}/m1/att-1?sig=${encodeURIComponent(sig)}`), env as never);
			expect(res.status, sig).toBe(404);
		}
		expect(lookups).toBe(0);
	});

	it("stop working after two days", async () => {
		const p: InlinePart = { mailbox: MB, emailId: "m1", attachmentId: "att-1" };
		const now = Date.UTC(2026, 11, 22, 9);
		const sig = new URL(await signedInlinePartPath(SECRET, p, now), "https://x").searchParams.get("sig")!;
		expect(await verifyInlinePart(SECRET, p, sig, now + DAY)).toBe(true);
		expect(await verifyInlinePart(SECRET, p, sig, now + 2 * DAY)).toBe(false);
	});
});

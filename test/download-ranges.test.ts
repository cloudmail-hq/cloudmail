/**
 * Range, If-Range and If-None-Match on the attachment and original download
 * routes, through the real Hono app with a fake R2 bucket that behaves as the
 * R2 Workers API documents: a header-form `range` reads one byte range (a
 * malformed or multi-range header reads the whole object), `onlyIf` that
 * fails returns an object with no body, and an unsatisfiable range throws
 * with code 10039.
 */

import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { app } from "../workers/index";
import { isSingleByteRange } from "../workers/lib/r2-download";
import { attachmentKey, rawMessageKey } from "../workers/lib/attachments";
import type { Env } from "../workers/types";

const ADMIN = "owner@example.org";
const MAILBOX = "support@example.org";
const BYTES = "0123456789"; // 10 bytes
const ETAG = "abc123";

type Attachment = { id: string; filename: string; mimetype: string; blocked?: boolean };

function parseRange(h: Headers, size: number): { offset: number; length: number } | null {
	const m = /^bytes=(\d*)-(\d*)$/.exec(h.get("Range") ?? "");
	if (!m) return null; // malformed or multi-range: R2 reads the whole object
	const [, a, b] = m;
	if (a === "") {
		const n = Math.min(Number(b), size);
		return { offset: size - n, length: n };
	}
	const offset = Number(a);
	// Production R2 throws 10039; Miniflare (local dev) instead serves the
	// whole object, which `LOCAL_R2` switches to.
	if (offset >= size) {
		if (LOCAL_R2.on) return { offset: 0, length: size };
		throw new Error("get: The requested range is not satisfiable (10039)");
	}
	const end = b === "" ? size - 1 : Math.min(Number(b), size - 1);
	return { offset, length: end - offset + 1 };
}

const LOCAL_R2 = { on: false };

function fakeBucket(blobs: Record<string, string>) {
	const calls: { key: string; options?: R2GetOptions }[] = [];
	const meta = (key: string) => ({
		key,
		size: blobs[key]!.length,
		etag: ETAG,
		httpEtag: `"${ETAG}"`,
	});
	return {
		calls,
		async head(key: string) {
			if (key === `mailboxes/${MAILBOX}.json`) return { key };
			return key in blobs ? meta(key) : null;
		},
		async get(key: string, options?: R2GetOptions) {
			if (key.startsWith("mailboxes/")) return { json: async () => ({}) };
			if (key.startsWith("access/")) return null;
			calls.push({ key, options });
			if (!(key in blobs)) return null;
			const data = blobs[key]!;
			const cond = options?.onlyIf;
			if (cond instanceof Headers) {
				const inm = cond.get("If-None-Match");
				if (inm && (inm === "*" || inm.split(",").some((t) => t.trim().replace(/^W\//, "") === `"${ETAG}"`))) {
					return meta(key);
				}
			} else if (cond?.etagMatches !== undefined && cond.etagMatches !== ETAG) {
				return meta(key);
			}
			let range = { offset: 0, length: data.length };
			if (options?.range instanceof Headers) range = parseRange(options.range, data.length) ?? range;
			const slice = data.slice(range.offset, range.offset + range.length);
			return {
				...meta(key),
				range,
				body: new Response(slice).body,
			};
		},
	};
}

const ATT: Attachment = { id: "att-1", filename: "clip.mp4", mimetype: "video/mp4" };

function build(opts: { attachment?: Attachment | null; blocked?: boolean; blobs?: Record<string, string> } = {}) {
	const attachment = opts.attachment === undefined ? ATT : opts.attachment;
	const blobs = opts.blobs ?? {
		[attachmentKey("msg-1", ATT.id, ATT.filename)]: BYTES,
		[rawMessageKey("msg-1")]: BYTES,
	};
	const bucket = fakeBucket(blobs);
	const stub = {
		getAttachment: vi.fn(async () => attachment),
		originalInfo: vi.fn(async () => ({ size: BYTES.length, subject: "Hello there" })),
		hasBlockedAttachment: vi.fn(async () => opts.blocked ?? false),
	};
	const env = {
		ADMIN_EMAILS: ADMIN,
		DOMAINS: "example.org",
		BUCKET: bucket,
		MAILBOX: { idFromName: (name: string) => ({ name }), get: () => stub },
	} as unknown as Env;
	const outer = new Hono();
	outer.use("*", async (c, next) => {
		c.set("accessIdentity" as never, { kind: "user", id: ADMIN, subject: "uuid-1" } as never);
		return next();
	});
	outer.route("/", app);
	const ctx = { waitUntil: () => undefined, passThroughOnException: () => undefined } as unknown as ExecutionContext;
	const get = (path: string, headers: Record<string, string> = {}) =>
		outer.fetch(new Request(`https://mailer.example.org/api/v1/mailboxes/${MAILBOX}/emails/msg-1${path}`, { headers }), env, ctx);
	return { get, bucket, stub };
}

const ATT_PATH = "/attachments/att-1";

describe("attachment download", () => {
	it("serves the whole object with ETag, Content-Length and Accept-Ranges", async () => {
		const { get } = build();
		const res = await get(ATT_PATH);
		expect(res.status).toBe(200);
		expect(await res.text()).toBe(BYTES);
		expect(res.headers.get("ETag")).toBe(`"${ETAG}"`);
		expect(res.headers.get("Content-Length")).toBe("10");
		expect(res.headers.get("Accept-Ranges")).toBe("bytes");
		// Existing safety and cache headers are unchanged.
		expect(res.headers.get("Content-Type")).toBe("video/mp4");
		expect(res.headers.get("Content-Disposition")).toMatch(/^attachment; filename="clip.mp4"/);
		expect(res.headers.get("Cache-Control")).toBe("private, max-age=31536000, immutable");
		expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
	});

	it("answers a satisfiable range with 206 and Content-Range", async () => {
		const { get, bucket } = build();
		const res = await get(ATT_PATH, { Range: "bytes=2-5" });
		expect(res.status).toBe(206);
		expect(await res.text()).toBe("2345");
		expect(res.headers.get("Content-Range")).toBe("bytes 2-5/10");
		expect(res.headers.get("Content-Length")).toBe("4");
		expect(res.headers.get("ETag")).toBe(`"${ETAG}"`);
		expect(res.headers.get("Content-Disposition")).toMatch(/^attachment;/);
		expect(bucket.calls[0]!.options?.range).toBeInstanceOf(Headers);
	});

	it("answers open-ended and suffix ranges, trimming an end past the object", async () => {
		const { get } = build();
		let res = await get(ATT_PATH, { Range: "bytes=7-" });
		expect([res.status, res.headers.get("Content-Range"), await res.text()]).toEqual([206, "bytes 7-9/10", "789"]);
		res = await get(ATT_PATH, { Range: "bytes=-3" });
		expect([res.status, res.headers.get("Content-Range"), await res.text()]).toEqual([206, "bytes 7-9/10", "789"]);
		res = await get(ATT_PATH, { Range: "bytes=8-999" });
		expect([res.status, res.headers.get("Content-Range"), await res.text()]).toEqual([206, "bytes 8-9/10", "89"]);
	});

	it("answers a range starting past the end with 416 and the size", async () => {
		const { get } = build();
		const res = await get(ATT_PATH, { Range: "bytes=10-20" });
		expect(res.status).toBe(416);
		expect(res.headers.get("Content-Range")).toBe("bytes */10");
		expect(await res.text()).toBe("");
	});

	it("answers 416 too when local R2 serves the whole object instead of throwing", async () => {
		LOCAL_R2.on = true;
		try {
			const { get } = build();
			const res = await get(ATT_PATH, { Range: "bytes=10-20" });
			expect([res.status, res.headers.get("Content-Range")]).toEqual([416, "bytes */10"]);
			expect(await res.text()).toBe("");
		} finally {
			LOCAL_R2.on = false;
		}
	});

	it("serves a multi-range request whole, with 200", async () => {
		const { get, bucket } = build();
		const res = await get(ATT_PATH, { Range: "bytes=0-1,4-5" });
		expect(res.status).toBe(200);
		expect(await res.text()).toBe(BYTES);
		expect(res.headers.get("Content-Range")).toBeNull();
		// Not even passed to R2: the route decides, not the storage fallback.
		expect(bucket.calls[0]!.options?.range).toBeUndefined();
	});

	it("ignores a malformed range", async () => {
		const { get } = build();
		for (const value of ["bytes=5-2", "items=0-1", "bytes=-", "bytes=a-b"]) {
			const res = await get(ATT_PATH, { Range: value });
			expect(res.status, value).toBe(200);
			expect(await res.text()).toBe(BYTES);
		}
	});

	it("answers a matching If-None-Match with 304 and no body", async () => {
		const { get } = build();
		const res = await get(ATT_PATH, { "If-None-Match": `"${ETAG}"` });
		expect(res.status).toBe(304);
		expect(res.headers.get("ETag")).toBe(`"${ETAG}"`);
		expect(res.headers.get("Cache-Control")).toBe("private, max-age=31536000, immutable");
		expect(await res.text()).toBe("");
	});

	it("serves the object when If-None-Match does not match", async () => {
		const { get } = build();
		const res = await get(ATT_PATH, { "If-None-Match": '"other"' });
		expect(res.status).toBe(200);
		expect(await res.text()).toBe(BYTES);
	});

	it("honours If-Range: the range when the ETag matches, the whole object when not", async () => {
		const { get } = build();
		let res = await get(ATT_PATH, { Range: "bytes=0-1", "If-Range": `"${ETAG}"` });
		expect([res.status, await res.text()]).toEqual([206, "01"]);
		res = await get(ATT_PATH, { Range: "bytes=0-1", "If-Range": '"stale"' });
		expect([res.status, await res.text()]).toEqual([200, BYTES]);
		// A date cannot be checked against R2 here, so the range is dropped.
		res = await get(ATT_PATH, { Range: "bytes=0-1", "If-Range": "Wed, 21 Oct 2015 07:28:00 GMT" });
		expect([res.status, await res.text()]).toEqual([200, BYTES]);
	});

	it("still refuses a blocked attachment before reading anything", async () => {
		const { get, bucket } = build({ attachment: { ...ATT, filename: "run.exe", mimetype: "application/octet-stream" } });
		const res = await get(ATT_PATH, { Range: "bytes=0-1" });
		expect(res.status).toBe(403);
		expect(bucket.calls).toHaveLength(0);
	});

	it("keeps the 404s for a missing row and a missing blob", async () => {
		expect((await build({ attachment: null }).get(ATT_PATH)).status).toBe(404);
		const res = await build({ blobs: {} }).get(ATT_PATH, { Range: "bytes=0-1" });
		expect(res.status).toBe(404);
		expect(await res.json()).toEqual({ error: "Attachment file not found" });
	});

	it("keeps an inline disposition on a ranged read", async () => {
		const pdf = { id: "att-1", filename: "doc.pdf", mimetype: "application/pdf" };
		const { get } = build({ attachment: pdf, blobs: { [attachmentKey("msg-1", "att-1", "doc.pdf")]: BYTES } });
		const res = await get(`${ATT_PATH}?disposition=inline`, { Range: "bytes=0-3" });
		expect(res.status).toBe(206);
		expect(res.headers.get("Content-Disposition")).toBe("inline");
	});
});

describe("original download", () => {
	it("serves the whole original with ETag and Accept-Ranges", async () => {
		const { get } = build();
		const res = await get("/original");
		expect(res.status).toBe(200);
		expect(await res.text()).toBe(BYTES);
		expect(res.headers.get("Content-Type")).toBe("message/rfc822");
		expect(res.headers.get("Content-Length")).toBe("10");
		expect(res.headers.get("ETag")).toBe(`"${ETAG}"`);
		expect(res.headers.get("Accept-Ranges")).toBe("bytes");
		expect(res.headers.get("Content-Disposition")).toBe('attachment; filename="Hello_there.eml"');
	});

	it("resumes with a range, and answers 416 and 304", async () => {
		const { get } = build();
		let res = await get("/original", { Range: "bytes=4-" });
		expect([res.status, res.headers.get("Content-Range"), await res.text()]).toEqual([206, "bytes 4-9/10", "456789"]);
		res = await get("/original", { Range: "bytes=50-" });
		expect([res.status, res.headers.get("Content-Range")]).toEqual([416, "bytes */10"]);
		res = await get("/original", { "If-None-Match": `"${ETAG}"` });
		expect(res.status).toBe(304);
	});

	it("still refuses a message with a blocked part, before reading", async () => {
		const { get, bucket } = build({ blocked: true });
		const res = await get("/original", { Range: "bytes=0-1" });
		expect(res.status).toBe(403);
		expect(bucket.calls).toHaveLength(0);
	});

	it("keeps the 404 for a missing blob", async () => {
		const res = await build({ blobs: {} }).get("/original");
		expect(res.status).toBe(404);
		expect(await res.json()).toEqual({ error: "Original file not found", stored_original: false });
	});
});

describe("isSingleByteRange", () => {
	it("accepts one range and refuses the rest", () => {
		for (const ok of ["bytes=0-1", "bytes=5-", "bytes=-5", "Bytes=0-0"]) expect(isSingleByteRange(ok), ok).toBe(true);
		for (const no of [null, "", "bytes=1-0", "bytes=0-1,3-4", "bytes=-", "bytes=x-"]) expect(isSingleByteRange(no), String(no)).toBe(false);
	});
});

describe("isSingleByteRange on hostile input", () => {
	it("rejects a long run of spaces quickly instead of backtracking", async () => {
		const { isSingleByteRange } = await import("../workers/lib/r2-download");
		const header = "bytes=" + " ".repeat(50_000) + "x";
		const t = performance.now();
		expect(isSingleByteRange(header)).toBe(false);
		expect(performance.now() - t).toBeLessThan(50);
		expect(isSingleByteRange("bytes= 0 - 9 ")).toBe(true);
		// Whitespace inside a number is not a range: ignored, whole object.
		expect(isSingleByteRange("bytes=1 0-1 1")).toBe(false);
	});
});

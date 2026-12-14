/**
 * Range and conditional reads of an R2 blob, for the download routes.
 *
 * Without this every request for an attachment or an original read the whole
 * object and answered 200: seeking in a video or audio file, a PDF viewer
 * fetching pages, a resumed download and a revalidation all paid for the full
 * object again. This answers the cases HTTP defines:
 *
 * - 304 when `If-None-Match` matches the blob's ETag (no body is read);
 * - 206 with `Content-Range` for one satisfiable byte range;
 * - 416 with `Content-Range: bytes * /size` for a range starting past the end;
 * - 200 for everything else, always with `ETag`, `Content-Length` and
 *   `Accept-Ranges: bytes`.
 *
 * Multi-range requests (`bytes=0-1,5-9`) get the whole object with 200. HTTP
 * lets a server ignore `Range`, R2 only reads one range, and building a
 * `multipart/byteranges` body here would cost more than the full read it
 * saves. No browser media or PDF client depends on multi-range answers.
 *
 * The caller keeps its own headers (Content-Type, Content-Disposition,
 * Cache-Control, nosniff): the object's stored HTTP metadata is deliberately
 * not copied over with `writeHttpMetadata`, because the routes decide the
 * served Content-Type from a safety allowlist, not from what was written to R2.
 */

/**
 * `bytes=a-b`, `bytes=a-` or `bytes=-n`, with optional whitespace around the
 * tokens but not inside a number; anything else is not a single range. The
 * pattern has no adjacent optional runs, so it cannot backtrack on a crafted
 * header, and over-long headers are refused before matching.
 */
const SINGLE_RANGE = /^bytes[ \t]*=[ \t]*(\d*)[ \t]*-[ \t]*(\d*)[ \t]*$/i;
/** Range headers longer than this are not a single range anyone sends. */
const MAX_RANGE_HEADER = 200;

/** The parsed single range, or null. `bytes=5-2` (last before first) is invalid. */
function parseSingleRange(value: string | null): { first: number | null; last: number | null } | null {
	if (!value || value.length > MAX_RANGE_HEADER) return null;
	const m = SINGLE_RANGE.exec(value);
	if (!m) return null;
	const [, a, b] = m;
	if (a === "" && b === "") return null;
	const first = a === "" ? null : Number(a);
	const last = b === "" ? null : Number(b);
	if (first !== null && last !== null && last < first) return null;
	return { first, last };
}

/**
 * Whether `value` is one syntactically valid byte range. A malformed or
 * multi-range header is ignored (whole object, 200), as RFC 9110 §14.2 allows.
 */
export function isSingleByteRange(value: string | null): value is string {
	return parseSingleRange(value) !== null;
}

/** R2 reports an unsatisfiable range by throwing with code 10039. */
function isUnsatisfiableRange(err: unknown): boolean {
	return err instanceof Error && /\b10039\b/.test(err.message);
}

/** A strong entity tag (quoted, no `W/`), the only kind `If-Range` may compare. */
function strongEtag(value: string | null): string | null {
	if (!value) return null;
	const m = /^\s*"([^"]*)"\s*$/.exec(value);
	return m ? m[1]! : null;
}

type Body = R2ObjectBody;

/**
 * Read `key` from `bucket` honouring the request's `Range`, `If-Range` and
 * `If-None-Match`, and build the response with `headers` (the route's own
 * headers; this adds ETag, Accept-Ranges, Content-Length, Content-Range).
 * Returns `null` when the object does not exist, so the route keeps its own
 * 404 body.
 *
 * Only `If-None-Match` is forwarded as a condition. Passing the whole request
 * header set to R2's `onlyIf` would also apply `If-Match` and
 * `If-Unmodified-Since`, whose failure means 412, not 304; nothing in this app
 * sends those, so they are ignored rather than half-implemented.
 */
export async function serveR2Object(
	bucket: R2Bucket,
	key: string,
	request: Request,
	headers: Headers,
): Promise<Response | null> {
	const ifNoneMatch = request.headers.get("If-None-Match");
	const rangeHeader = request.headers.get("Range");
	const ifRange = request.headers.get("If-Range");

	/**
	 * `If-Range` says "send the range only if the blob is still this one". R2
	 * does not evaluate it, so it becomes `etagMatches`, and a mismatch (an
	 * object without a body) falls back to a full read below. A date or weak
	 * validator cannot be checked that way and simply disables the range:
	 * serving the whole object is always a correct answer to `If-Range`.
	 *
	 * When `If-None-Match` is also present it takes the single `onlyIf` slot
	 * (R2 accepts one condition source) and the range is dropped instead; a
	 * client sending both is revalidating, and a 304 or a full 200 both answer
	 * it correctly.
	 */
	const parsed = parseSingleRange(rangeHeader);
	// Normalised for R2: `bytes=a-b` with no whitespace.
	let range: string | null = parsed
		? `bytes=${parsed.first ?? ""}-${parsed.last ?? ""}`
		: null;
	let onlyIf: R2Conditional | Headers | undefined;
	let ifRangeTag: string | null = null;
	if (ifNoneMatch) {
		onlyIf = new Headers({ "If-None-Match": ifNoneMatch });
		if (ifRange) range = null;
	} else if (range && ifRange) {
		ifRangeTag = strongEtag(ifRange);
		if (ifRangeTag === null) range = null;
		else onlyIf = { etagMatches: ifRangeTag };
	}

	let obj: R2Object | R2ObjectBody | null;
	try {
		obj = await bucket.get(key, {
			...(onlyIf ? { onlyIf } : {}),
			// The header form, not a parsed `R2Range`: R2 then trims an end past
			// the object's size (`bytes=0-999999` on a 10-byte blob) the way HTTP
			// says to, rather than us guessing the size before the read.
			...(range ? { range: new Headers({ Range: range }) } : {}),
		});
	} catch (err) {
		if (!range || !isUnsatisfiableRange(err)) throw err;
		// The 416 must say how big the object is. One `head` on this rare path
		// rather than on every request.
		const meta = await bucket.head(key);
		if (!meta) return null;
		headers.set("Content-Range", `bytes */${meta.size}`);
		headers.set("Accept-Ranges", "bytes");
		headers.set("ETag", meta.httpEtag);
		return new Response(null, { status: 416, headers });
	}
	if (!obj) return null;

	if (!("body" in obj) || !obj.body) {
		if (ifRangeTag !== null) {
			// `If-Range` did not match: the client's partial copy is stale, so it
			// gets the current object whole.
			const full = await bucket.get(key);
			if (!full) return null;
			return fullResponse(full, headers);
		}
		// `If-None-Match` matched: the client's copy is current.
		headers.set("ETag", obj.httpEtag);
		headers.set("Accept-Ranges", "bytes");
		return new Response(null, { status: 304, headers });
	}

	const body = obj as Body;
	// R2 in production throws 10039 for a start past the end; local R2
	// (Miniflare) instead serves the whole object. Check the start against the
	// size here so both give the 416 HTTP asks for.
	if (range && parsed?.first !== null && parsed?.first !== undefined && parsed.first >= body.size) {
		headers.set("Content-Range", `bytes */${body.size}`);
		headers.set("Accept-Ranges", "bytes");
		headers.set("ETag", body.httpEtag);
		// Nothing of the body is sent; release the stream.
		void body.body?.cancel().catch(() => undefined);
		return new Response(null, { status: 416, headers });
	}
	if (range && body.range) {
		const { offset, length } = resolvedRange(body.range, body.size);
		headers.set("ETag", body.httpEtag);
		headers.set("Accept-Ranges", "bytes");
		headers.set("Content-Length", String(length));
		headers.set("Content-Range", `bytes ${offset}-${offset + length - 1}/${body.size}`);
		return new Response(body.body, { status: 206, headers });
	}
	return fullResponse(body, headers);
}

function fullResponse(obj: Body, headers: Headers): Response {
	headers.set("ETag", obj.httpEtag);
	headers.set("Accept-Ranges", "bytes");
	headers.set("Content-Length", String(obj.size));
	return new Response(obj.body, { status: 200, headers });
}

/**
 * The byte span R2 returned. For `get` R2 reports `offset` and `length` even
 * for a suffix request; the suffix branch is defensive in case it ever echoes
 * the request shape instead.
 */
function resolvedRange(r: R2Range, size: number): { offset: number; length: number } {
	if ("suffix" in r && r.suffix !== undefined) {
		const length = Math.min(r.suffix, size);
		return { offset: size - length, length };
	}
	const span = r as { offset?: number; length?: number };
	const offset = span.offset ?? 0;
	const length = span.length ?? size - offset;
	return { offset, length };
}

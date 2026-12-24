/**
 * Reading the body of a route that works without signing in.
 *
 * Anyone can call these, so the size is checked while reading, not only by the
 * `Content-Length` header, which can be missing or wrong: a body that is too
 * large is dropped before it is held in memory or parsed. Zod's limits come
 * too late for that, since they see the parsed value.
 */

import type { Context } from "hono";
import { BodyTooLargeError, readRawBody } from "./eas/http";

/** Far above anything these routes take; a passkey, the largest, stays under 128 KB. */
export const PUBLIC_JSON_MAX_BYTES = 256 * 1024;

export const REQUEST_TOO_LARGE = {
	error: "This request is too large. Shorten what you entered and try again.",
	code: "request_too_large",
} as const;

/** The parsed JSON; throws `BodyTooLargeError`, or a `SyntaxError` when it is not JSON. */
export async function readPublicJson(c: Pick<Context, "req">, maxBytes = PUBLIC_JSON_MAX_BYTES): Promise<unknown> {
	// Read already by a middleware (Idempotency-Key), which leaves Hono's copy.
	if (c.req.raw.bodyUsed) return c.req.json();
	return JSON.parse(new TextDecoder().decode(await readRawBody(c.req.raw, maxBytes)));
}

export { BodyTooLargeError };

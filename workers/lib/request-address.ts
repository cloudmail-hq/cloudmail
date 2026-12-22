/**
 * Gives every part of the app one spelling of a request's address. Every
 * request passes through here first (the `fetch` export in ../app.ts).
 *
 * Letters, digits and `-._~` never need an escape, and RFC 3986 (6.2.2.2) calls
 * the two spellings the same address, so they are written plainly. Every other
 * escape is left alone: `%40` in a mailbox, `%20` in a file name and `%2F`
 * inside one segment mean what they did. An address that needs no change is
 * passed on as the very same request, which is every ordinary one.
 */

import { withSecurityHeaders } from "./security-headers";

const NEEDLESS_ESCAPE = /%(?:2[DdEe]|3[0-9]|4[1-9A-Fa-f]|5[0-9AaFf]|6[1-9A-Fa-f]|7[0-9AaEe])/g;

/** `pathname` with its needless escapes written plainly, or null when that uncovers another one. */
export function plainPathname(pathname: string): string | null {
	const plain = pathname.replace(NEEDLESS_ESCAPE, (escape) => String.fromCharCode(Number.parseInt(escape.slice(1), 16)));
	// Still escaped after one pass: refuse.
	return plain.search(NEEDLESS_ESCAPE) === -1 ? plain : null;
}

/** The request to serve: the same one, one with a plain address, or null to refuse it. */
export function requestWithPlainAddress(request: Request): Request | null {
	const url = new URL(request.url);
	const plain = plainPathname(url.pathname);
	if (plain === null) return null;
	if (plain !== url.pathname) url.pathname = plain;
	// Handed on in its parsed form, with any `..` resolved.
	return url.href === request.url ? request : new Request(url, request);
}

/** Wrap a `fetch` handler so that it only ever sees a plain address. */
export function withPlainAddress<Env, Ctx>(
	handler: (request: Request, env: Env, ctx: Ctx) => Response | Promise<Response>,
): (request: Request, env: Env, ctx: Ctx) => Response | Promise<Response> {
	return (request, env, ctx) => {
		const plain = requestWithPlainAddress(request);
		if (plain) return handler(plain, env, ctx);
		return withSecurityHeaders(
			new Response(JSON.stringify({ error: "Malformed address" }), { status: 400, headers: { "Content-Type": "application/json" } }),
			request.url,
		);
	};
}

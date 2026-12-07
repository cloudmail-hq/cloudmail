/**
 * Calendar and contacts apps over CalDAV and CardDAV: `/dav/`, plus
 * `/.well-known/caldav` and `/.well-known/carddav` (RFC 6764).
 *
 * Mounted on the outer app ahead of the session sign-in, like ActiveSync: an
 * app sends the mailbox address and an app password with every request (HTTP
 * Basic), checked by the same `authenticateEas` as mail apps, along with the
 * licence and the mailbox. That credential reaches one mailbox's calendars and
 * address books and the deployment's directory, nothing else. Reading needs
 * `read`; any change needs `organise`.
 *
 * WebDAV clients send neither Origin nor Sec-Fetch-Site, so the CSRF guard
 * passes them; a browser that does send them is held to it as usual.
 */

import { Hono, type Context } from "hono";
import type { AuthDeps } from "../auth/middleware";
import { canDo } from "../lib/authz";
import { authenticateEas } from "../lib/eas/auth";
import { BodyTooLargeError, readBody } from "../lib/eas/http";
import { ALLOW, DAV_HEADER, text, type DavContext, type DavStub } from "../lib/dav/context";
import { handleDelete, handleGet, handleMake, handleMove, handleProppatch, handlePropfind, handlePut } from "../lib/dav/methods";
import { DAV_ROOT, parseDavPath } from "../lib/dav/paths";
import { handleReport } from "../lib/dav/report";
import { XmlError, parseXml, type XmlElement } from "../lib/dav/xml";
import { loadDirectory } from "../lib/directory";
import { getMailboxStub } from "../lib/email-helpers";
import type { MailboxContext } from "../lib/mailbox";
import { readMailboxSettings } from "../lib/triage";

/** XML bodies (PROPFIND, REPORT). A multiget of 1,000 hrefs is about 150 KB. */
const MAX_XML_BYTES = 1024 * 1024;
/** Object bodies (PUT): the store's own limits are smaller still. */
const MAX_OBJECT_BYTES = 1024 * 1024;

const METHODS = ["OPTIONS", "GET", "HEAD", "PUT", "DELETE", "PROPFIND", "PROPPATCH", "REPORT", "MKCALENDAR", "MKCOL", "MOVE"];

type C = Context<MailboxContext>;

function waitUntilOf(c: C): (p: Promise<unknown>) => void {
	return (p) => {
		try {
			c.executionCtx.waitUntil(p.catch(() => undefined));
		} catch {
			void p.catch(() => undefined);
		}
	};
}

function withDavHeaders(res: Response): Response {
	const headers = new Headers(res.headers);
	headers.set("DAV", DAV_HEADER);
	headers.set("Allow", ALLOW);
	headers.set("MS-Author-Via", "DAV");
	return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

export interface DavRouteOptions {
	getStub?: (env: C["env"], mailboxId: string) => DavStub;
	directory?: (env: C["env"]) => ReturnType<typeof loadDirectory>;
}

export function createDavRoutes(authDeps: AuthDeps, options: DavRouteOptions = {}) {
	const routes = new Hono<MailboxContext>();
	const stubFor = options.getStub ?? ((env, mailboxId) => getMailboxStub(env, mailboxId) as unknown as DavStub);
	const directoryFor = options.directory ?? ((env) => loadDirectory(env));

	async function serve(c: C): Promise<Response> {
		const method = c.req.method.toUpperCase();
		const url = new URL(c.req.url);
		if (!METHODS.includes(method)) return withDavHeaders(text(405, "Method not allowed."));

		const auth = await authenticateEas({
			env: c.env,
			deps: authDeps,
			authorization: c.req.header("authorization"),
			ip: c.req.header("cf-connecting-ip") ?? null,
			userAgent: c.req.header("user-agent") ?? null,
			waitUntil: waitUntilOf(c),
		});
		if (!auth.ok) return withDavHeaders(auth.response);
		if (method === "OPTIONS") return withDavHeaders(new Response(null, { status: 200 }));

		const resource = parseDavPath(url.pathname);
		if (!resource) return withDavHeaders(text(404, "Not found."));

		const identity = auth.identity;
		const mailboxId = identity.mailboxId;
		let directoryCache: ReturnType<typeof loadDirectory> | null = null;
		const settings = await readMailboxSettings(c.env, mailboxId);
		const ctx: DavContext = {
			env: c.env,
			request: c.req.raw,
			url,
			identity,
			mailboxId,
			stub: stubFor(c.env, mailboxId),
			canWrite: canDo(identity.principal, mailboxId, "organise"),
			directory: () => (directoryCache ??= directoryFor(c.env)),
			displayName: settings.fromName?.trim() || identity.user.name || mailboxId,
		};

		let raw: Uint8Array;
		try {
			raw = await readBody(c.req.raw, method === "PUT" ? MAX_OBJECT_BYTES : MAX_XML_BYTES);
		} catch (e) {
			if (e instanceof BodyTooLargeError) return withDavHeaders(text(413, "The request is too large."));
			return withDavHeaders(text(400, "The request body could not be read."));
		}
		let bodyText: string;
		try {
			bodyText = new TextDecoder("utf-8", { fatal: true }).decode(raw);
		} catch {
			return withDavHeaders(text(415, "Send UTF-8."));
		}

		let xml: XmlElement | null = null;
		if (["PROPFIND", "PROPPATCH", "REPORT", "MKCALENDAR", "MKCOL"].includes(method) && bodyText.trim()) {
			try {
				xml = parseXml(bodyText);
			} catch (e) {
				if (e instanceof XmlError) return withDavHeaders(text(400, "The XML body could not be read."));
				throw e;
			}
		}

		try {
			let res: Response;
			switch (method) {
				case "PROPFIND":
					res = await handlePropfind(ctx, resource, xml);
					break;
				case "PROPPATCH":
					res = await handleProppatch(ctx, resource, xml);
					break;
				case "REPORT":
					res = xml ? await handleReport(ctx, resource, xml) : text(400, "REPORT needs a body.");
					break;
				case "GET":
				case "HEAD":
					res = await handleGet(ctx, resource, method === "HEAD");
					break;
				case "PUT":
					res = await handlePut(ctx, resource, bodyText);
					break;
				case "DELETE":
					res = await handleDelete(ctx, resource);
					break;
				case "MKCALENDAR":
				case "MKCOL":
					res = await handleMake(ctx, resource, xml, method);
					break;
				case "MOVE":
					res = await handleMove(ctx, resource);
					break;
				default:
					res = text(405, "Method not allowed.");
			}
			return withDavHeaders(res);
		} catch (e) {
			console.error(`DAV ${method} ${url.pathname} failed:`, (e as Error)?.stack ?? e);
			return withDavHeaders(text(500, "Something went wrong. Try again shortly."));
		}
	}

	routes.on(METHODS, "*", async (c, next) => {
		const path = new URL(c.req.url).pathname;
		const lower = path.toLowerCase();
		if (lower === "/.well-known/caldav" || lower === "/.well-known/carddav" || lower === "/.well-known/caldav/" || lower === "/.well-known/carddav/") {
			// RFC 6764 §5: point the client at the context path. Clients follow
			// a redirect for PROPFIND as well as GET.
			return new Response(null, { status: 301, headers: { Location: DAV_ROOT, "Cache-Control": "private, no-store" } });
		}
		if (path === "/dav" || path.startsWith("/dav/")) return serve(c);
		return next();
	});
	return routes;
}

/**
 * The IMAP bridge's API: `/imap-bridge/v1/*`. See `docs/imap.md`.
 *
 * Only the IMAP bridge (`bridge/`) calls these. It is not part of the public
 * REST API, the SDKs or the CLI: the shapes follow what an IMAP server needs
 * and change with the bridge.
 *
 * Every request carries two credentials:
 *
 * - `Authorization: Basic`, the mail app's own address and app password,
 *   passed through by the bridge. Checked by the same `authenticateEas` as
 *   ActiveSync, CalDAV and CardDAV, with the same rate limit, licence check
 *   and mailbox grant. It reaches one mailbox's mail, nothing else.
 * - `X-Cloudmail-Bridge-Key`, the key made when an administrator turned IMAP
 *   on. Without it an app password alone, sent from anywhere, reaches none of
 *   this.
 *
 * While IMAP is off every route answers 404, before any credential is read.
 *
 * Mounted on the outer app ahead of the session sign-in, like ActiveSync.
 */

import { Hono, type Context } from "hono";
import { buildMimeMessage, type MimeAttachment } from "../../shared/eas/mime";
import { htmlToEmailText, isPlainTextBody } from "../../shared/plain-text-html";
import { IMPORT_MAX_MESSAGE_BYTES } from "../../shared/mail-import";
import type { AuthDeps } from "../auth/middleware";
import type { ImapCaps, ImapFlagChange, ImapTextQuery } from "../durableObject/imap";
import type { EasItem } from "../durableObject/eas-sync";
import { canDo } from "../lib/authz";
import { authenticateEas, parseBasicAuth, usernameAddress, type EasIdentity } from "../lib/eas/auth";
import { BodyTooLargeError, readBody } from "../lib/eas/http";
import { fromField } from "../lib/eas/item";
import { openChangeSignal } from "../lib/eas/wait";
import { rawMessageKey } from "../lib/attachments";
import { getMailboxStub } from "../lib/email-helpers";
import { bridgeKeyMatches, readImapBridgeConfig } from "../lib/imap-bridge-config";
import type { MailboxContext } from "../lib/mailbox";

export const IMAP_BRIDGE_PREFIX = "/imap-bridge/v1";

/** Folder routes whose request or answer names messages by UID. */
const UID_ROUTES = /^\/(flags|move|expunge|search|messages\/\d{1,12}\/raw)$/;

/** JSON request bodies. A STORE of 5,000 UIDs is about 200 KB. */
const MAX_JSON_BYTES = 1024 * 1024;
/** Most attachment bytes read to rebuild one message, as ActiveSync allows. */
const MAX_REBUILD_ATTACHMENT_BYTES = 20 * 1024 * 1024;
/** Longest one wait may run, in seconds. The bridge waits again. */
export const IMAP_MAX_WAIT_SECONDS = 300;

type C = Context<MailboxContext>;

/** The MailboxDO methods these routes use. */
export interface ImapBridgeStub {
	imapTouch(): Promise<void>;
	imapFolders(): Promise<unknown[]>;
	imapMessages(folderId: string, fromUid: number, limit: number): Promise<unknown>;
	imapMessagesByUid(folderId: string, uids: number[]): Promise<{ uid: number; emailId: string; size: number | null; rawSize: number | null }[]>;
	imapChanges(folderId: string, sinceModseq: number): Promise<unknown | null>;
	imapStoreFlags(folderId: string, changes: ImapFlagChange[]): Promise<unknown>;
	imapMove(from: string, uids: number[], to: string, caps: ImapCaps, mailbox: string): Promise<unknown | null>;
	imapExpunge(folderId: string, only: number[] | undefined, caps: ImapCaps): Promise<{ expunged: number[]; attachmentKeys: string[]; refused: number }>;
	imapAppend(folderId: string, raw: Uint8Array, flags: string[], caps: ImapCaps, mailbox: string, copy?: boolean): Promise<unknown>;
	imapSearchText(folderId: string, queries: ImapTextQuery[]): Promise<number[]>;
	imapItem(emailId: string): Promise<EasItem | null>;
	imapAttachments(emailId: string): Promise<{ key: string; filename: string; mimetype: string; size: number; contentId: string | null; inline: boolean; blocked: boolean }[]>;
	imapNoteSize(emailId: string, uid: number, size: number): Promise<void>;
	imapCreateFolder(name: string): Promise<unknown | null>;
	imapRenameFolder(id: string, name: string): Promise<unknown | null>;
	imapDeleteFolder(id: string): Promise<{ deleted: boolean; reason?: string }>;
	hasBlockedAttachment(id: string): Promise<boolean>;
}

export interface ImapBridgeRouteOptions {
	getStub?: (env: C["env"], mailboxId: string) => ImapBridgeStub;
	/** Off in tests: the change signal needs a real Durable Object. */
	changeSignal?: boolean;
	sleep?: (ms: number) => Promise<void>;
}

function json(status: number, body: unknown): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
	});
}

function notFound(): Response {
	return json(404, { error: "Not found" });
}

function waitUntilOf(c: C): (p: Promise<unknown>) => void {
	return (p) => {
		try {
			c.executionCtx.waitUntil(p.catch((e) => console.error("IMAP bridge background work failed:", (e as Error)?.message)));
		} catch {
			void p.catch(() => undefined);
		}
	};
}

/**
 * What failed sign-ins through the bridge are counted against. The bridge
 * sends the mail app's address; with a public one, failures from one app
 * block only that app. Behind a proxy without the PROXY header every app
 * arrives from the same private address, and counting on it would let anyone
 * lock everyone out with a few wrong passwords, so then the count is per
 * mailbox address instead.
 */
export function bridgeClientKey(c: Pick<C, "req">): string {
	const ip = (c.req.header("x-cloudmail-client-ip") ?? "").trim();
	if (ip && !isPrivateAddress(ip)) return `imap:${ip}`;
	const basic = parseBasicAuth(c.req.header("authorization"));
	const user = basic ? usernameAddress(basic.username) : "";
	return `imap-user:${user.slice(0, 254) || "unknown"}`;
}

/** Loopback, private, link-local, CGNAT and unique-local addresses. */
export function isPrivateAddress(ip: string): boolean {
	const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip.replace(/^::ffff:/i, ""));
	if (v4) {
		const [a, b] = [Number(v4[1]), Number(v4[2])];
		return a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
	}
	const lower = ip.toLowerCase();
	return lower === "::1" || lower === "::" || lower.startsWith("fc") || lower.startsWith("fd") || lower.startsWith("fe80");
}

function capsFor(identity: EasIdentity): ImapCaps {
	const { principal, mailboxId } = identity;
	// The app password's own token holds mail scopes only, so the right to
	// store uploaded mail outside Drafts is read from the account's grant.
	const account = { ...principal, token: undefined };
	return {
		organise: canDo(principal, mailboxId, "organise"),
		delete: canDo(principal, mailboxId, "delete"),
		destroy: canDo(principal, mailboxId, "deletePermanently"),
		draft: canDo(principal, mailboxId, "draft"),
		append: canDo(principal, mailboxId, "organise") && canDo(account, mailboxId, "manageSettings"),
	};
}

/** A list of positive integers from JSON, capped. Null when it is not one. */
function uidList(value: unknown, max = 5000): number[] | null {
	if (!Array.isArray(value) || value.length > max) return null;
	const out: number[] = [];
	for (const v of value) {
		if (typeof v !== "number" || !Number.isSafeInteger(v) || v <= 0) return null;
		out.push(v);
	}
	return out;
}

function stringList(value: unknown, max = 32): string[] | null {
	if (value === undefined) return [];
	if (!Array.isArray(value) || value.length > max) return null;
	if (!value.every((v) => typeof v === "string" && v.length > 0 && v.length <= 64 && !/[\s()"\\]/.test(v.replace(/^\\/, "")))) return null;
	return value as string[];
}

function folderParam(value: unknown): string | null {
	return typeof value === "string" && value.length > 0 && value.length <= 200 ? value : null;
}

/**
 * The MIME boundary for a rebuilt message, from its id: the same bytes every
 * time, which IMAP needs (a client caches by UID and checks the size).
 */
function stableBoundary(emailId: string): () => string {
	let n = 0;
	const base = emailId.replace(/[^A-Za-z0-9]/g, "").slice(0, 32) || "message";
	return () => `cm${base}${(n++).toString(36)}`;
}

/** Rebuild a message that has no stored original, from its stored fields and attachments. */
export async function rebuildMessage(env: C["env"], stub: ImapBridgeStub, emailId: string): Promise<Uint8Array | null> {
	const item = await stub.imapItem(emailId);
	if (!item) return null;
	const refs = item.attachments.length ? await stub.imapAttachments(emailId) : [];
	const attachments: MimeAttachment[] = [];
	let budget = MAX_REBUILD_ATTACHMENT_BYTES;
	for (const ref of refs) {
		if (ref.blocked || ref.size > budget) continue;
		const object = await env.BUCKET.get(ref.key);
		if (!object) continue;
		const content = new Uint8Array(await object.arrayBuffer());
		budget -= content.byteLength;
		attachments.push({ filename: ref.filename, mimetype: ref.mimetype, content, contentId: ref.contentId, inline: ref.inline });
	}
	const html = item.body && !isPlainTextBody(item.body) ? item.body : null;
	return buildMimeMessage(
		{
			from: fromField(item),
			to: item.headers.to ?? item.recipient,
			cc: item.headers.cc ?? item.cc,
			replyTo: item.headers["reply-to"] ?? null,
			subject: item.subject,
			date: item.date,
			messageId: item.message_id,
			inReplyTo: item.in_reply_to && item.in_reply_to.includes("@") ? item.in_reply_to : null,
			references: item.references.filter((r) => r.includes("@")),
			html,
			text: html ? htmlToEmailText(html) : item.body,
			attachments,
		},
		{ boundary: stableBoundary(emailId) },
	);
}

async function readJson(c: C): Promise<Record<string, unknown> | Response> {
	let raw: Uint8Array;
	try {
		raw = await readBody(c.req.raw, MAX_JSON_BYTES);
	} catch (e) {
		if (e instanceof BodyTooLargeError) return json(413, { error: "The request is too large." });
		return json(400, { error: "The request body could not be read." });
	}
	try {
		const parsed = JSON.parse(new TextDecoder().decode(raw)) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return json(400, { error: "Send a JSON object." });
		return parsed as Record<string, unknown>;
	} catch {
		return json(400, { error: "The request body is not JSON." });
	}
}

export function createImapBridgeRoutes(authDeps: AuthDeps, options: ImapBridgeRouteOptions = {}) {
	const routes = new Hono<MailboxContext>();
	const stubFor = options.getStub ?? ((env, mailboxId) => getMailboxStub(env, mailboxId) as unknown as ImapBridgeStub);
	const sleep = options.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));

	routes.all(`${IMAP_BRIDGE_PREFIX}/*`, async (c) => {
		const config = await readImapBridgeConfig(c.env.BUCKET);
		if (!config.enabled) return notFound();
		if (!(await bridgeKeyMatches(config, c.req.header("x-cloudmail-bridge-key")))) return notFound();

		const auth = await authenticateEas({
			env: c.env,
			deps: authDeps,
			authorization: c.req.header("authorization"),
			ip: bridgeClientKey(c),
			userAgent: c.req.header("x-cloudmail-client") ?? c.req.header("user-agent") ?? null,
			waitUntil: waitUntilOf(c),
		});
		if (!auth.ok) {
			// Same status, JSON body: the bridge turns it into an IMAP answer.
			const status = auth.response.status;
			return json(status, { error: await auth.response.text(), retryAfter: auth.response.headers.get("retry-after") });
		}
		const identity = auth.identity;
		const mailboxId = identity.mailboxId;
		const stub = stubFor(c.env, mailboxId);
		try {
			// The first IMAP request turns IMAP state on for this mailbox.
			await stub.imapTouch();
		} catch (e) {
			console.error("IMAP bridge: turning IMAP state on failed:", (e as Error)?.stack ?? e);
			return json(503, { error: "Try again shortly.", retryAfter: "30" });
		}
		const caps = capsFor(identity);
		const path = new URL(c.req.url).pathname.slice(IMAP_BRIDGE_PREFIX.length);
		const method = c.req.method.toUpperCase();

		try {
			if (method === "GET" && path === "/session") {
				return json(200, { mailbox: mailboxId, name: identity.user.name ?? null, caps });
			}
			if (method === "GET" && path === "/folders") {
				return json(200, { folders: await stub.imapFolders() });
			}
			if (method === "POST" && path === "/folders") {
				if (!caps.organise) return json(403, { error: "This app password may not make folders." });
				const body = await readJson(c);
				if (body instanceof Response) return body;
				const name = folderParam(body.name);
				if (!name) return json(400, { error: "Name the folder." });
				const made = await stub.imapCreateFolder(name);
				return made ? json(201, made) : json(409, { error: "A folder with this name already exists, or the name is reserved." });
			}
			const folderMatch = /^\/folders\/([^/]+)(\/.*)?$/.exec(path);
			if (!folderMatch) return notFound();
			const folderId = decodeURIComponent(folderMatch[1]!);
			const rest = folderMatch[2] ?? "";

			if (rest === "" && method === "PATCH") {
				if (!caps.organise) return json(403, { error: "This app password may not rename folders." });
				const body = await readJson(c);
				if (body instanceof Response) return body;
				const name = folderParam(body.name);
				if (!name) return json(400, { error: "Name the folder." });
				const renamed = await stub.imapRenameFolder(folderId, name);
				return renamed ? json(200, renamed) : json(409, { error: "This folder can't be renamed to that name." });
			}
			if (rest === "" && method === "DELETE") {
				if (!caps.organise) return json(403, { error: "This app password may not delete folders." });
				const result = await stub.imapDeleteFolder(folderId);
				return result.deleted ? json(200, result) : json(result.reason === "not_found" ? 404 : 409, result);
			}
			if (rest === "/messages" && method === "GET") {
				const from = Math.max(1, Number(c.req.query("from") ?? 1) || 1);
				const limit = Math.max(1, Math.min(5000, Number(c.req.query("limit") ?? 5000) || 5000));
				return json(200, await stub.imapMessages(folderId, from, limit));
			}
			if (rest === "/messages" && method === "POST") {
				// APPEND: the body is the message itself; flags come in a header.
				let raw: Uint8Array;
				try {
					raw = await readBody(c.req.raw, IMPORT_MAX_MESSAGE_BYTES);
				} catch (e) {
					if (e instanceof BodyTooLargeError) return json(413, { error: "The message is larger than 25 MB." });
					return json(400, { error: "The message could not be read." });
				}
				const flags = stringList((c.req.header("x-imap-flags") ?? "").split(" ").filter(Boolean));
				if (!flags) return json(400, { error: "Bad flags." });
				const copy = c.req.header("x-imap-copy") === "1";
				const result = (await stub.imapAppend(folderId, raw, flags, caps, mailboxId, copy)) as { ok: boolean; reason?: string };
				if (result.ok) return json(201, result);
				return json(result.reason === "forbidden" ? 403 : result.reason === "no_folder" ? 404 : 400, result);
			}
			// A request about UIDs carries the UIDVALIDITY the bridge holds for the
			// folder. If the numbering changed since (IMAP state was turned off and
			// on), those UIDs name other messages now, so the request is refused
			// and the bridge ends the session; the mail app syncs again.
			// Required: a bridge that sends none (one from before 1.12.1) could
			// otherwise change other messages after a renumber.
			const heldValidity = c.req.header("x-imap-uidvalidity");
			if (UID_ROUTES.test(rest) && heldValidity === undefined) {
				return json(400, { error: "Update the IMAP bridge: this request needs X-Imap-Uidvalidity.", code: "bridge_outdated" });
			}
			if (heldValidity !== undefined && UID_ROUTES.test(rest)) {
				const folders = (await stub.imapFolders()) as { id: string; uidvalidity: number }[];
				const current = folders.find((f) => f.id === folderId)?.uidvalidity;
				if (current === undefined) return notFound();
				if (String(current) !== heldValidity) {
					return json(409, { error: "This folder was renumbered; sync it again.", code: "uidvalidity_changed" });
				}
			}
			if (rest === "/changes" && method === "GET") {
				const since = Math.max(0, Number(c.req.query("since") ?? 0) || 0);
				const changes = await stub.imapChanges(folderId, since);
				return changes ? json(200, changes) : notFound();
			}
			if (rest === "/flags" && method === "POST") {
				if (!caps.organise) return json(403, { error: "This app password may not change flags." });
				const body = await readJson(c);
				if (body instanceof Response) return body;
				const changes = parseFlagChanges(body.changes);
				if (!changes) return json(400, { error: "Bad flag changes." });
				return json(200, { messages: await stub.imapStoreFlags(folderId, changes) });
			}
			if (rest === "/move" && method === "POST") {
				const body = await readJson(c);
				if (body instanceof Response) return body;
				const uids = uidList(body.uids);
				const to = folderParam(body.to);
				if (!uids || !to) return json(400, { error: "Say which messages and where." });
				const result = await stub.imapMove(folderId, uids, to, caps, mailboxId);
				return result ? json(200, result) : json(404, { error: "No such folder." });
			}
			if (rest === "/expunge" && method === "POST") {
				const body = await readJson(c);
				if (body instanceof Response) return body;
				const only = body.uids === undefined ? undefined : uidList(body.uids);
				if (only === null) return json(400, { error: "Bad UIDs." });
				const result = await stub.imapExpunge(folderId, only, caps);
				if (result.attachmentKeys.length > 0) {
					const keys = result.attachmentKeys;
					waitUntilOf(c)(
						(async () => {
							for (let i = 0; i < keys.length; i += 1000) await c.env.BUCKET.delete(keys.slice(i, i + 1000));
						})(),
					);
				}
				return json(200, { expunged: result.expunged, refused: result.refused });
			}
			if (rest === "/search" && method === "POST") {
				const body = await readJson(c);
				if (body instanceof Response) return body;
				const queries = parseTextQueries(body.text);
				if (!queries) return json(400, { error: "Bad search." });
				return json(200, { uids: await stub.imapSearchText(folderId, queries) });
			}
			const rawMatch = /^\/messages\/(\d{1,12})\/raw$/.exec(rest);
			if (rawMatch && method === "GET") {
				const uid = Number(rawMatch[1]);
				const [msg] = await stub.imapMessagesByUid(folderId, [uid]);
				if (!msg) return notFound();
				return await serveRaw(c, stub, msg);
			}
			if (rest === "/wait" && method === "GET") {
				return await waitForChange(c, stub, folderId, identity, authDeps, options.changeSignal !== false, sleep);
			}
			return notFound();
		} catch (e) {
			console.error(`IMAP bridge ${method} ${path} failed:`, (e as Error)?.stack ?? e);
			return json(500, { error: "Something went wrong. Try again shortly." });
		}
	});
	return routes;
}

function parseFlagChanges(value: unknown): ImapFlagChange[] | null {
	if (!Array.isArray(value) || value.length > 5000) return null;
	const out: ImapFlagChange[] = [];
	for (const v of value) {
		if (!v || typeof v !== "object") return null;
		const o = v as Record<string, unknown>;
		if (typeof o.uid !== "number" || !Number.isSafeInteger(o.uid) || o.uid <= 0) return null;
		const add = o.add === undefined ? undefined : stringList(o.add);
		const remove = o.remove === undefined ? undefined : stringList(o.remove);
		const set = o.set === undefined ? undefined : stringList(o.set);
		if (add === null || remove === null || set === null) return null;
		out.push({ uid: o.uid, ...(add ? { add } : {}), ...(remove ? { remove } : {}), ...(set ? { set } : {}) });
	}
	return out;
}

const TEXT_FIELDS = new Set(["text", "body", "subject", "from", "to"]);

function parseTextQueries(value: unknown): ImapTextQuery[] | null {
	if (!Array.isArray(value) || value.length > 8) return null;
	const out: ImapTextQuery[] = [];
	for (const v of value) {
		const o = (v ?? {}) as Record<string, unknown>;
		if (typeof o.field !== "string" || !TEXT_FIELDS.has(o.field) || typeof o.value !== "string" || o.value.length > 200) return null;
		out.push({ field: o.field as ImapTextQuery["field"], value: o.value });
	}
	return out;
}

/**
 * The message's bytes: the stored original, or a rebuild. A message with a
 * blocked attachment is rebuilt without that part, so the executable the web
 * app refuses to hand out does not come back through IMAP either.
 */
async function serveRaw(
	c: C,
	stub: ImapBridgeStub,
	msg: { uid: number; emailId: string; rawSize: number | null },
): Promise<Response> {
	const headers = { "Content-Type": "message/rfc822", "Cache-Control": "no-store", "X-Imap-Uid": String(msg.uid) };
	if (msg.rawSize !== null && !(await stub.hasBlockedAttachment(msg.emailId))) {
		const object = await c.env.BUCKET.get(rawMessageKey(msg.emailId));
		if (object) {
			return new Response(object.body as ReadableStream, {
				headers: { ...headers, "Content-Length": String(object.size), "X-Imap-Source": "original" },
			});
		}
	}
	const bytes = await rebuildMessage(c.env, stub, msg.emailId);
	if (!bytes) return notFound();
	// Listings give the size from here on, without rebuilding.
	waitUntilOf(c)(stub.imapNoteSize(msg.emailId, msg.uid, bytes.byteLength));
	return new Response(bytes as Uint8Array<ArrayBuffer>, { headers: { ...headers, "Content-Length": String(bytes.byteLength), "X-Imap-Source": "rebuilt" } });
}

/**
 * IDLE support: wait until anything in the mailbox changes, the credential
 * stops being valid, or `seconds` pass. The answer only says "look"; the
 * bridge then asks `/changes`. Uses the same hibernating change signal as
 * ActiveSync, with a backstop check every 30 seconds.
 */
async function waitForChange(
	c: C,
	stub: ImapBridgeStub,
	folderId: string,
	identity: EasIdentity,
	authDeps: AuthDeps,
	useSignal: boolean,
	sleep: (ms: number) => Promise<void>,
): Promise<Response> {
	const since = Math.max(0, Number(c.req.query("since") ?? 0) || 0);
	const seconds = Math.max(1, Math.min(IMAP_MAX_WAIT_SECONDS, Number(c.req.query("seconds") ?? 60) || 60));
	const deadline = Date.now() + seconds * 1000;
	const signal = useSignal
		? await openChangeSignal(getMailboxStub(c.env, identity.mailboxId) as unknown as { fetch(r: Request): Promise<Response> }).catch(() => null)
		: null;
	const authorization = c.req.header("authorization");
	let lastValidated = Date.now();
	try {
		for (;;) {
			const changes = (await stub.imapChanges(folderId, since)) as { highestmodseq: number } | null;
			if (!changes) return json(404, { error: "No such folder." });
			if (changes.highestmodseq > since) return json(200, { changed: true, highestmodseq: changes.highestmodseq });
			const remaining = deadline - Date.now();
			if (remaining <= 0) return json(200, { changed: false, highestmodseq: changes.highestmodseq });
			// IMAP turned off, or the bridge key changed: stop waiting. The
			// config read is cached for 15 seconds per isolate.
			if (!(await bridgeKeyMatches(await readImapBridgeConfig(c.env.BUCKET), c.req.header("x-cloudmail-bridge-key")))) {
				return json(404, { error: "Not found" });
			}
			if (Date.now() - lastValidated >= 60_000) {
				const again = await authenticateEas({
					env: c.env,
					deps: authDeps,
					authorization,
					ip: bridgeClientKey(c),
					userAgent: c.req.header("x-cloudmail-client") ?? null,
				});
				if (!again.ok || again.identity.appPassword.id !== identity.appPassword.id) return json(401, { error: "Sign in again." });
				lastValidated = Date.now();
			}
			const step = Math.min(remaining, signal?.open ? 30_000 : 10_000);
			if (signal?.open) {
				if (await signal.next(step)) await sleep(300);
			} else {
				await sleep(step);
			}
		}
	} finally {
		signal?.close();
	}
}

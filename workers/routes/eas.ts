/**
 * Mail apps over Exchange ActiveSync: `/Microsoft-Server-ActiveSync` and
 * Autodiscover.
 *
 * Mounted on the outer app ahead of the session sign-in, because a mail app
 * has no session: it sends an app password with every request (HTTP Basic).
 * `authenticateEas` checks it, the licence and the mailbox each time. The
 * handlers are in `workers/lib/eas/`.
 *
 * Every request names a command. The body is WBXML, except 12.1's SendMail
 * family (raw MIME) and Autodiscover (plain XML).
 */

import { Hono, type Context } from "hono";
import { decodeWbxml, WbxmlError, type EasNode } from "../../shared/eas/wbxml";
import type { AuthDeps } from "../auth/middleware";
import { canDo } from "../lib/authz";
import { authenticateEas, parseBasicAuth, usernameAddress } from "../lib/eas/auth";
import { deviceKeyFor, type EasContext, type EasStub } from "../lib/eas/context";
import { handleGetAttachment, handleItemOperations } from "../lib/eas/fetch";
import { handleFolderChange, handleFolderSync, handleGetItemEstimate, handleMoveItems } from "../lib/eas/folders";
import {
	BodyTooLargeError,
	EAS_PATH,
	commonErrorFor,
	httpError,
	isKnownCommand,
	optionsResponse,
	parseEasRequest,
	readBody,
	type EasRequestInfo,
} from "../lib/eas/http";
import { handleMeetingResponse } from "../lib/eas/meeting";
import { handleProvision, handleResolveRecipients, handleSearch, handleSettings } from "../lib/eas/misc";
import { handlePing } from "../lib/eas/ping";
import { MAX_SEND_MIME_BYTES, handleSend } from "../lib/eas/send";
import { handleSync } from "../lib/eas/sync";
import { openChangeSignal } from "../lib/eas/wait";
import { getMailboxStub } from "../lib/email-helpers";
import type { MailboxContext } from "../lib/mailbox";

/** WBXML bodies other than a send. Sync with 200 changes is far below this. */
const MAX_WBXML_BYTES = 2 * 1024 * 1024;
/** A send carries the whole message. WBXML adds a few bytes around the MIME. */
const MAX_SEND_BYTES = MAX_SEND_MIME_BYTES + 64 * 1024;
const MAX_AUTODISCOVER_BYTES = 16 * 1024;

const SEND_COMMANDS = new Set(["SendMail", "SmartReply", "SmartForward"]);
/** Commands that may arrive with no body at all. */
const BODYLESS = new Set(["Sync", "Ping", "GetAttachment"]);

type C = Context<MailboxContext>;

function waitUntilOf(c: C): (p: Promise<unknown>) => void {
	return (p) => {
		try {
			c.executionCtx.waitUntil(p.catch((e) => console.error("ActiveSync background work failed:", (e as Error)?.message)));
		} catch {
			void p.catch(() => undefined);
		}
	};
}

async function dispatch(ctx: EasContext, body: EasNode | null, raw: Uint8Array): Promise<Response> {
	switch (ctx.info.command) {
		case "FolderSync":
			return handleFolderSync(ctx, body);
		case "FolderCreate":
		case "FolderUpdate":
		case "FolderDelete":
			return handleFolderChange(ctx, body, ctx.info.command);
		case "Sync":
			return handleSync(ctx, body);
		case "GetItemEstimate":
			return handleGetItemEstimate(ctx, body);
		case "MoveItems":
			return handleMoveItems(ctx, body);
		case "Ping":
			return handlePing(ctx, body);
		case "ItemOperations":
			return handleItemOperations(ctx, body);
		case "GetAttachment":
			return handleGetAttachment(ctx);
		case "Search":
			return handleSearch(ctx, body);
		case "Settings":
			return handleSettings(ctx, body);
		case "Provision":
			return handleProvision(ctx, body);
		case "ResolveRecipients":
			return handleResolveRecipients(ctx, body);
		case "MeetingResponse":
			return handleMeetingResponse(ctx, body);
		case "SendMail":
		case "SmartReply":
		case "SmartForward":
			return handleSend(ctx, ctx.info.command, body, raw);
		default:
			return commonErrorFor(ctx.info, "commandNotSupported", "This command is not supported.");
	}
}

/** Whether a body is WBXML: version 1.3, public id 1, UTF-8. */
function looksLikeWbxml(raw: Uint8Array): boolean {
	return raw.byteLength >= 4 && raw[0] === 0x03 && raw[1] === 0x01;
}

export function createEasRoutes(authDeps: AuthDeps, options: { getStub?: (env: C["env"], mailboxId: string) => EasStub } = {}) {
	const routes = new Hono<MailboxContext>();
	const stubFor = options.getStub ?? ((env, mailboxId) => getMailboxStub(env, mailboxId) as unknown as EasStub);

	async function serve(c: C): Promise<Response> {
		if (c.req.method === "OPTIONS") {
			// Clients ask before signing in, but the answer names the server's
			// abilities only after one: a stranger learns nothing.
			const auth = await authenticateEas({
				env: c.env,
				deps: authDeps,
				authorization: c.req.header("authorization"),
				ip: c.req.header("cf-connecting-ip") ?? null,
				userAgent: c.req.header("user-agent") ?? null,
				waitUntil: waitUntilOf(c),
			});
			return auth.ok ? optionsResponse() : auth.response;
		}
		if (c.req.method !== "POST") return httpError(405, "Use POST.", { Allow: "OPTIONS,POST" });

		const url = new URL(c.req.url);
		const parsed = parseEasRequest(url, c.req.raw.headers);
		if (!parsed.ok) {
			const headers: Record<string, string> =
				parsed.error.kind === "bad_version" ? { "MS-ASProtocolVersions": "12.1,14.0,14.1" } : {};
			return httpError(400, parsed.error.message, headers);
		}
		const info: EasRequestInfo = parsed.info;
		if (!isKnownCommand(info.command)) return httpError(501, "This command is not supported.");

		const auth = await authenticateEas({
			env: c.env,
			deps: authDeps,
			authorization: c.req.header("authorization"),
			ip: c.req.header("cf-connecting-ip") ?? null,
			userAgent: c.req.header("user-agent") ?? null,
			waitUntil: waitUntilOf(c),
		});
		if (!auth.ok) return auth.response;
		const identity = auth.identity;

		let raw: Uint8Array;
		try {
			raw = await readBody(c.req.raw, SEND_COMMANDS.has(info.command) ? MAX_SEND_BYTES : MAX_WBXML_BYTES);
		} catch (e) {
			if (e instanceof BodyTooLargeError) {
				return SEND_COMMANDS.has(info.command)
					? commonErrorFor(info, "attachmentTooLarge", "The message is too large to send.")
					: httpError(413, "The request is too large.");
			}
			return commonErrorFor(info, "invalidContent", "The request body could not be read.");
		}

		let body: EasNode | null = null;
		const rawMime = SEND_COMMANDS.has(info.command) && info.version === "12.1";
		if (raw.byteLength > 0 && !rawMime) {
			if (!looksLikeWbxml(raw)) return commonErrorFor(info, "invalidWbxml", "The request is not WBXML.");
			try {
				body = decodeWbxml(raw);
			} catch (e) {
				if (e instanceof WbxmlError) return commonErrorFor(info, "invalidWbxml", "The request is not valid WBXML.");
				throw e;
			}
		} else if (raw.byteLength === 0 && !BODYLESS.has(info.command) && !SEND_COMMANDS.has(info.command)) {
			return commonErrorFor(info, "invalidXml", `${info.command} needs a request body.`);
		}

		const principal = identity.principal;
		const mailboxId = identity.mailboxId;
		const stub = stubFor(c.env, mailboxId);
		const deviceKey = deviceKeyFor(identity.appPassword.id, info.deviceId);
		await stub.easTouch({
			deviceId: deviceKey,
			deviceType: info.deviceType,
			userAgent: c.req.header("user-agent")?.slice(0, 200) ?? null,
			version: info.version,
			appPasswordId: identity.appPassword.id,
			now: Date.now(),
		});

		const authorization = c.req.header("authorization");
		const ctx: EasContext = {
			env: c.env,
			request: c.req.raw,
			info,
			identity,
			mailboxId,
			stub,
			deviceKey,
			caps: {
				organise: canDo(principal, mailboxId, "organise"),
				delete: canDo(principal, mailboxId, "delete"),
				destroy: canDo(principal, mailboxId, "deletePermanently"),
			},
			now: Date.now,
			waitUntil: waitUntilOf(c),
			sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
			// Asked during a long wait: the app password may be revoked, the
			// account disabled or the mailbox removed while the device waits.
			revalidate: async () => {
				const again = await authenticateEas({
					env: c.env,
					deps: authDeps,
					authorization,
					ip: c.req.header("cf-connecting-ip") ?? null,
					userAgent: c.req.header("user-agent") ?? null,
				});
				return again.ok && again.identity.appPassword.id === identity.appPassword.id;
			},
			subscribe: options.getStub
				? undefined
				: () => openChangeSignal(getMailboxStub(c.env, mailboxId) as unknown as { fetch(r: Request): Promise<Response> }),
		};

		try {
			return await dispatch(ctx, body, raw);
		} catch (e) {
			console.error(`ActiveSync ${info.command} failed:`, (e as Error)?.stack ?? e);
			return commonErrorFor(info, "serverErrorRetry", "Something went wrong. Try again shortly.");
		}
	}

	// Mail apps vary the case of the path.
	routes.on(["POST", "OPTIONS", "GET"], "*", async (c, next) => {
		const path = new URL(c.req.url).pathname.toLowerCase();
		if (path === EAS_PATH.toLowerCase() || path === `${EAS_PATH.toLowerCase()}/`) return serve(c);
		if (path === "/autodiscover/autodiscover.xml") return autodiscover(c, authDeps);
		return next();
	});
	return routes;
}

// ── Autodiscover ───────────────────────────────────────────────────

const AUTODISCOVER_REQUEST_SCHEMA = "http://schemas.microsoft.com/exchange/autodiscover/mobilesync/requestschema/2006";
const AUTODISCOVER_RESPONSE_SCHEMA = "http://schemas.microsoft.com/exchange/autodiscover/mobilesync/responseschema/2006";

function xmlEscape(text: string): string {
	return text.replace(/[<>&"']/g, (ch) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[ch]!);
}

function xmlResponse(body: string, status = 200): Response {
	return new Response(`<?xml version="1.0" encoding="utf-8"?>\n${body}`, {
		status,
		headers: { "Content-Type": "text/xml; charset=utf-8", "Cache-Control": "private, no-store" },
	});
}

/** The address in an Autodiscover request, or null. */
export function autodiscoverAddress(xml: string): string | null {
	const match = /<(?:\w+:)?EMailAddress>\s*([^<\s]{3,320})\s*<\/(?:\w+:)?EMailAddress>/i.exec(xml);
	return match ? match[1]!.trim().toLowerCase() : null;
}

/** A mobile sync answer naming this server, for the address that signed in. */
export function autodiscoverResponse(origin: string, address: string, displayName: string | null): string {
	const server = `${origin}${EAS_PATH}`;
	return [
		'<Autodiscover xmlns:autodiscover="http://schemas.microsoft.com/exchange/autodiscover/mobilesync/responseschema/2006">',
		`  <autodiscover:Response xmlns="${AUTODISCOVER_RESPONSE_SCHEMA}">`,
		"    <Culture>en:us</Culture>",
		"    <User>",
		displayName ? `      <DisplayName>${xmlEscape(displayName)}</DisplayName>` : null,
		`      <EMailAddress>${xmlEscape(address)}</EMailAddress>`,
		"    </User>",
		"    <Action>",
		"      <Settings>",
		"        <Server>",
		"          <Type>MobileSync</Type>",
		`          <Url>${xmlEscape(server)}</Url>`,
		`          <Name>${xmlEscape(server)}</Name>`,
		"        </Server>",
		"      </Settings>",
		"    </Action>",
		"  </autodiscover:Response>",
		"</Autodiscover>",
	]
		.filter((line): line is string => line !== null)
		.join("\n");
}

function autodiscoverError(code: number, message: string): Response {
	return xmlResponse(
		[
			'<Autodiscover xmlns:autodiscover="http://schemas.microsoft.com/exchange/autodiscover/mobilesync/responseschema/2006">',
			`  <autodiscover:Response xmlns="${AUTODISCOVER_RESPONSE_SCHEMA}">`,
			"    <Culture>en:us</Culture>",
			"    <Action>",
			"      <Error>",
			`        <Status>${code}</Status>`,
			`        <Message>${xmlEscape(message)}</Message>`,
			"      </Error>",
			"    </Action>",
			"  </autodiscover:Response>",
			"</Autodiscover>",
		].join("\n"),
	);
}

/**
 * Tell a mail app where the server is. The app posts the address the person
 * typed with their app password; only a request that signs in gets an answer,
 * so this does not reveal which addresses exist.
 */
async function autodiscover(c: C, authDeps: AuthDeps): Promise<Response> {
	if (c.req.method !== "POST") return new Response("Use POST.", { status: 405, headers: { Allow: "POST" } });
	const auth = await authenticateEas({
		env: c.env,
		deps: authDeps,
		authorization: c.req.header("authorization"),
		ip: c.req.header("cf-connecting-ip") ?? null,
		userAgent: c.req.header("user-agent") ?? null,
		waitUntil: waitUntilOf(c),
	});
	if (!auth.ok) return auth.response;

	let xml = "";
	try {
		xml = new TextDecoder().decode(await readBody(c.req.raw, MAX_AUTODISCOVER_BYTES));
	} catch {
		return autodiscoverError(600, "Invalid request");
	}
	// Only the mobile sync schema is answered; Outlook's desktop schema is a different protocol.
	if (xml && !xml.includes(AUTODISCOVER_REQUEST_SCHEMA)) return autodiscoverError(600, "Invalid request");
	const asked = autodiscoverAddress(xml) ?? usernameAddress(parseBasicAuth(c.req.header("authorization"))?.username ?? "");
	if (asked !== auth.identity.mailboxId) return autodiscoverError(600, "Invalid request");
	return xmlResponse(autodiscoverResponse(new URL(c.req.url).origin, auth.identity.mailboxId, auth.identity.user.name || null));
}

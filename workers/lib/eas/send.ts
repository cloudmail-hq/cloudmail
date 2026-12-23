/**
 * Sending from a mail app: SendMail, SmartReply and SmartForward
 * ([MS-ASCMD] 2.2.1.17, 2.2.1.20, 2.2.1.19).
 *
 * The device sends a whole MIME message. It is parsed and then sent the way
 * the web app sends: the same pre-send gate (licence, caps, suppressions,
 * provider limits), the same Sent row, the same tracking and delivery record.
 * The MIME's own `From` is never trusted: the message leaves from the mailbox
 * (or one of its aliases, when the device chose one).
 *
 * SmartReply and SmartForward name a stored message. Unless the device says
 * `ReplaceMime`, the server adds the original: a quote for a reply, the
 * original body and attachments for a forward.
 *
 * A device retries a send whose answer it lost. `ClientId` (14.x), or the
 * MIME's Message-ID (12.1), is claimed before anything is sent, so a retry is
 * answered "already sent" (118) instead of delivering the message twice. The
 * claim is given back when the send is refused before the provider sees it.
 *
 * Sent mail is always filed in Sent, whatever `SaveInSentItems` says: the
 * delivery result and any bounce are recorded on that row, and the web app
 * shows it. A device cannot add mail through Sync, so this never duplicates.
 */

import PostalMime, { type Address, type Email as ParsedEmail } from "postal-mime";
import { blockedAttachmentMessage, isBlockedAttachment } from "../../../shared/attachment-types";
import { child, childText, has, type EasNode } from "../../../shared/eas/wbxml";
import { Folders } from "../../../shared/folders";
import { buildForwardHeaderBlock, forwardBodyBytes, selectForwardAttachments } from "../../../shared/forwarding";
import { buildForwardQuote, forwardableHtml } from "../../../shared/compose-quote";
import { base64EncodedSize } from "../../../shared/limits";
import { parseStoredMailboxSettings } from "../../../shared/mailbox-settings";
import { parseMessageId, parseMessageIdList } from "../../../shared/message-ids";
import { splitQuotedBody } from "../../../shared/quoted-text";
import { htmlToEmailText, isPlainTextBody, storedBody } from "../../../shared/plain-text-html";
import { toBase64 } from "../../durableObject/features";
import { sendEmail } from "../../email-sender";
import { sanitizeAttachmentFilename, storeAttachments } from "../attachments";
import { auditActorRole, credentialDetail, recordAudit } from "../audit";
import { sendAttributionFor } from "../authz";
import {
	buildOutgoingHeaders,
	buildQuotedReplyBlock,
	buildReferencesChain,
	formatEmailDate,
	generateMessageId,
	recordDelivery,
	textToHtml,
} from "../email-helpers";
import { preSend, type PreSendRefusal, type QuotaStub, type SendActor } from "../pre-send";
import type { EmailFull } from "../schemas";
import { noteProviderSuppression } from "../suppressions";
import { trackingOptOutStore } from "../tracking-opt-outs";
import { trackOutgoingHtml, trackingBaseUrlFromRequest } from "../tracking-send";
import { senderAddressesFor } from "../../routes/domains";
import type { EasContext } from "./context";
import { CommonStatus, commonErrorFor, emptyResponse } from "./http";

const CM = "ComposeMail";

export type SendCommand = "SendMail" | "SmartReply" | "SmartForward";

/**
 * Bytes of MIME a send may carry: Cloudflare Email Service's 25 MiB message
 * limit plus room for the headers and boundaries the device wrote. It only
 * bounds the parse; the transport's own limit is checked in `preSend`.
 */
export const MAX_SEND_MIME_BYTES = 26 * 1024 * 1024;
/** `ClientId` is at most 40 characters ([MS-ASCMD] 2.2.3.29). Some clients send more; a little room is allowed. */
const CLIENT_ID_MAX = 128;

/** What the device asked for, read out of the request. */
export interface SendRequest {
	mime: Uint8Array;
	/** The dedupe key: `ClientId`, or the MIME's Message-ID on 12.1. Null when there is none. */
	clientId: string | null;
	replaceMime: boolean;
	/** The stored message a reply or forward is about: a ServerId or a search LongId. */
	sourceId: string | null;
	sourceFolder: string | null;
}

type Fail = { fail: keyof typeof CommonStatus; message: string };

/** Read a 14.x WBXML request, or a 12.1 raw MIME body plus its query. */
export function readSendRequest(
	command: SendCommand,
	ctx: Pick<EasContext, "info">,
	body: EasNode | null,
	raw: Uint8Array,
): SendRequest | Fail {
	if (ctx.info.version === "12.1") {
		if (raw.byteLength === 0) return { fail: "invalidContent", message: "The message is empty." };
		// A WBXML body here is the spec's own example of invalid content.
		if (raw[0] === 0x03 && raw[1] === 0x01) return { fail: "invalidContent", message: "Protocol 12.1 sends the message as MIME." };
		const sourceId = ctx.info.longId ?? ctx.info.itemId;
		if (command !== "SendMail" && !sourceId) return { fail: "invalidIds", message: "Say which message this answers." };
		return { mime: raw, clientId: null, replaceMime: false, sourceId: command === "SendMail" ? null : sourceId, sourceFolder: ctx.info.collectionId };
	}

	if (!body || body.tag !== `${CM}:${command}`) return { fail: "invalidXml", message: `Expected a ${command} element.` };
	const clientId = childText(body, `${CM}:ClientId`)?.trim() ?? "";
	if (!clientId || clientId.length > CLIENT_ID_MAX) return { fail: "invalidXml", message: "A ClientId is required." };
	const mimeNode = child(body, `${CM}:Mime`);
	// Opaque data per the spec; a few clients send it as an inline string.
	const mime = mimeNode?.opaque ?? (mimeNode?.text !== undefined ? new TextEncoder().encode(mimeNode.text) : undefined);
	if (!mime || mime.byteLength === 0) return { fail: "invalidXml", message: "The message is missing." };
	if (has(body, `${CM}:AccountId`)) return { fail: "invalidXml", message: "Only the mailbox's own account can send." };

	let sourceId: string | null = null;
	let sourceFolder: string | null = null;
	if (command !== "SendMail") {
		const source = child(body, `${CM}:Source`);
		if (!source) return { fail: "invalidXml", message: "Say which message this answers." };
		const longId = childText(source, `${CM}:LongId`)?.trim();
		const itemId = childText(source, `${CM}:ItemId`)?.trim();
		sourceId = longId || itemId || null;
		sourceFolder = childText(source, `${CM}:FolderId`)?.trim() || null;
		if (!sourceId || sourceId.length > 256) return { fail: "invalidIds", message: "Say which message this answers." };
	}
	return { mime, clientId, replaceMime: has(body, `${CM}:ReplaceMime`), sourceId, sourceFolder };
}

// ── Addresses ──────────────────────────────────────────────────────

/** Every mailbox address in a parsed field, groups flattened, lower-case, no duplicates. */
export function addressesOf(list: Address[] | undefined): string[] {
	const out: string[] = [];
	for (const entry of list ?? []) {
		for (const box of entry.group ?? [entry]) {
			const address = box.address?.trim().toLowerCase();
			if (address && /^[^\s@<>]+@[^\s@<>]+$/.test(address) && !out.includes(address)) out.push(address);
		}
	}
	return out;
}

// ── Bodies ─────────────────────────────────────────────────────────

/** Add HTML at the end of a body, inside `<body>` when there is one. */
export function appendHtml(html: string, extra: string): string {
	const close = html.search(/<\/body\s*>/i);
	return close >= 0 ? html.slice(0, close) + extra + html.slice(close) : html + extra;
}

function quoteText(original: EmailFull): string {
	const { visible } = splitQuotedBody(original.body ?? "");
	const text = isPlainTextBody(visible) ? visible : htmlToEmailText(visible);
	if (!text.trim()) return "";
	const lines = text.slice(0, 200_000).split(/\r?\n/).map((line) => `> ${line}`);
	return `\n\nOn ${formatEmailDate(original.date ?? "")}, ${original.sender ?? "unknown"} wrote:\n${lines.join("\n")}`;
}

function senderLabel(email: EmailFull): string | null {
	const name = (email as { sender_name?: string | null }).sender_name;
	if (!email.sender) return null;
	return name ? `${name} <${email.sender}>` : email.sender;
}

// ── Attachments ────────────────────────────────────────────────────

interface OutgoingAttachment {
	content: string;
	filename: string;
	type: string;
	disposition: "attachment" | "inline";
	contentId?: string;
}

function partBytes(content: ArrayBuffer | Uint8Array | string): Uint8Array {
	if (typeof content === "string") return new TextEncoder().encode(content);
	return content instanceof Uint8Array ? content : new Uint8Array(content);
}

/** The device's attachments, ready to send. Blocked file types are named, not dropped. */
export function deviceAttachments(parsed: ParsedEmail): { attachments: OutgoingAttachment[]; blocked: string[] } {
	const attachments: OutgoingAttachment[] = [];
	const blocked: string[] = [];
	for (const part of parsed.attachments ?? []) {
		const filename = sanitizeAttachmentFilename(part.filename ?? (part.mimeType === "message/rfc822" ? "message.eml" : "attachment"));
		if (isBlockedAttachment(filename)) {
			blocked.push(filename);
			continue;
		}
		const contentId = part.contentId?.replace(/^<|>$/g, "") || undefined;
		attachments.push({
			content: toBase64(partBytes(part.content)),
			filename,
			type: part.mimeType || "application/octet-stream",
			// Inline only when the body can point at it.
			disposition: part.disposition === "inline" && contentId ? "inline" : "attachment",
			...(contentId ? { contentId } : {}),
		});
	}
	return { attachments, blocked };
}

// ── Refusals ───────────────────────────────────────────────────────

/** The common status for a pre-send refusal. */
export function refusalStatus(refusal: PreSendRefusal): keyof typeof CommonStatus {
	switch (refusal.code) {
		case "rate_limited":
			return "sendQuotaExceeded";
		case "licence_unavailable":
			return "serverErrorRetry";
		case "invalid_message":
			return refusal.status === 413 || refusal.providerCode === "E_CONTENT_TOO_LARGE" ? "attachmentTooLarge" : "invalidMime";
		case "all_suppressed":
			return "noRecipient";
		default:
			return "submissionFailed";
	}
}

// ── The command ────────────────────────────────────────────────────

function fail(ctx: EasContext, which: keyof typeof CommonStatus, message: string): Response {
	// 12.1 has no "already sent" status; the message did go, so it is a success.
	if (which === "previouslySent" && ctx.info.version === "12.1") return emptyResponse();
	return commonErrorFor(ctx.info, which, message);
}

async function mailboxFromName(ctx: EasContext): Promise<string> {
	try {
		const object = await ctx.env.BUCKET.get(`mailboxes/${ctx.mailboxId}.json`);
		return parseStoredMailboxSettings(object ? await object.json() : {}).fromName.trim();
	} catch {
		return "";
	}
}

/** The original's attachments that fit beside the new message, read from storage. */
async function forwardedAttachments(
	ctx: EasContext,
	original: EmailFull,
	usedBytes: number,
): Promise<{ attachments: OutgoingAttachment[]; omitted: string[] }> {
	const blocked: string[] = [];
	const candidates = (original.attachments ?? []).filter((a) => {
		if ((a as { blocked?: unknown }).blocked || isBlockedAttachment(a.filename)) {
			blocked.push(`${a.filename} (blocked file type)`);
			return false;
		}
		return true;
	});
	const selection = selectForwardAttachments(candidates, usedBytes);
	const attachments: OutgoingAttachment[] = [];
	const missing: string[] = [];
	for (const a of selection.included) {
		const object = await ctx.env.BUCKET.get(`attachments/${original.id}/${a.id}/${a.filename}`);
		if (!object) {
			missing.push(a.filename);
			continue;
		}
		attachments.push({
			content: toBase64(new Uint8Array(await object.arrayBuffer())),
			filename: a.filename,
			type: a.mimetype || "application/octet-stream",
			disposition: a.disposition === "inline" && a.content_id ? "inline" : "attachment",
			...(a.content_id ? { contentId: a.content_id.replace(/^<|>$/g, "") } : {}),
		});
	}
	return { attachments, omitted: [...blocked, ...selection.omitted, ...missing] };
}

export async function handleSend(ctx: EasContext, command: SendCommand, body: EasNode | null, raw: Uint8Array): Promise<Response> {
	const request = readSendRequest(command, ctx, body, raw);
	if ("fail" in request) return fail(ctx, request.fail, request.message);
	if (request.mime.byteLength > MAX_SEND_MIME_BYTES) return fail(ctx, "attachmentTooLarge", "The message is too large to send.");

	const attribution = sendAttributionFor(ctx.identity.principal, ctx.mailboxId);
	if (!attribution) return fail(ctx, "accessDenied", "This app password may not send from this mailbox.");

	let parsed: ParsedEmail;
	try {
		parsed = await PostalMime.parse(request.mime, { attachmentEncoding: "arraybuffer" });
	} catch {
		return fail(ctx, "invalidMime", "The message could not be read.");
	}
	if (parsed.headers.length === 0) return fail(ctx, "invalidMime", "The message has no headers.");

	const to = addressesOf(parsed.to);
	const cc = addressesOf(parsed.cc).filter((a) => !to.includes(a));
	const bcc = addressesOf(parsed.bcc).filter((a) => !to.includes(a) && !cc.includes(a));
	if (to.length + cc.length + bcc.length === 0) return fail(ctx, "noRecipient", "The message has no recipients.");

	// The mailbox's own address, or an alias the device picked; never anything else.
	const aliases = await senderAddressesFor(ctx.env, ctx.mailboxId);
	const chosen = addressesOf(parsed.from ? [parsed.from] : [])[0];
	const fromEmail = chosen && aliases.some((a) => a.toLowerCase() === chosen) ? chosen : ctx.mailboxId;
	const fromDomain = fromEmail.split("@")[1];
	if (!fromDomain) return fail(ctx, "serverError", "The mailbox address is not valid.");
	const fromName = (await mailboxFromName(ctx)) || (parsed.from && !parsed.from.group ? parsed.from.name.trim() : "");
	const from = fromName ? { email: fromEmail, name: fromName.slice(0, 200) } : fromEmail;

	const { attachments: own, blocked } = deviceAttachments(parsed);
	// Refused like the web app refuses it: the person can remove the file and send again.
	if (blocked.length) return fail(ctx, "submissionFailed", blockedAttachmentMessage(blocked));

	// Threading, and for SmartReply / SmartForward the original.
	let original: EmailFull | null = null;
	if (request.sourceId) {
		original = (await ctx.stub.getEmailByRef(request.sourceId)) as EmailFull | null;
		if (!original) return fail(ctx, "itemNotFound", "The message being answered is gone.");
	}
	let inReplyTo: string | null;
	let references: string[];
	let threadId: string | null;
	if (original) {
		const chain = buildReferencesChain(original);
		inReplyTo = chain.originalMsgId;
		references = chain.references;
		threadId = chain.threadId;
	} else {
		// A reply the device composed itself: its own headers say what it answers.
		inReplyTo = parseMessageId(parsed.inReplyTo ?? null);
		references = parseMessageIdList(parsed.references ?? null);
		if (inReplyTo && !references.includes(inReplyTo)) references.push(inReplyTo);
		const parent = inReplyTo ? ((await ctx.stub.getEmailByRef(inReplyTo)) as EmailFull | null) : null;
		threadId = parent ? parent.thread_id || parent.id : null;
	}
	// A forward is not a reply: it stays in the conversation but does not cite a parent.
	const isForward = command === "SmartForward";
	const headers = buildOutgoingHeaders({ inReplyTo: isForward ? null : inReplyTo, references });

	let html = parsed.html?.trim() ? parsed.html : undefined;
	let text = parsed.text?.trim() ? parsed.text : undefined;
	let attachments = own;
	if (original && !request.replaceMime) {
		if (command === "SmartReply") {
			const quote = buildQuotedReplyBlock({ date: original.date ?? undefined, sender: senderLabel(original) ?? undefined, body: original.body ?? undefined });
			if (html && quote) html = appendHtml(html, quote);
			if (text) text += quoteText(original);
		} else {
			const ownBytes = own.reduce((n, a) => n + base64EncodedSize(Math.floor((a.content.length * 3) / 4)), 0);
			// The body as it is sent, so the attachment budget matches the message.
			const originalHtml = forwardableHtml(original.body);
			const originalText = isPlainTextBody(original.body) ? (original.body ?? "") : htmlToEmailText(original.body ?? "");
			const envelope = { from: senderLabel(original), date: original.date ? formatEmailDate(original.date) : null, subject: original.subject ?? null, to: original.recipient ?? null, cc: original.cc ?? null };
			const used = forwardBodyBytes((html ?? "") + buildForwardHeaderBlock(envelope).html + originalHtml, (text ?? "") + originalText) + ownBytes;
			const forwarded = await forwardedAttachments(ctx, original, used);
			const header = buildForwardHeaderBlock({ ...envelope, omittedAttachments: forwarded.omitted });
			// The same block every other forward path sends (shared/compose-quote):
			// the original's body content, not its whole document, without its
			// tracking pixels.
			const quoteBlock = buildForwardQuote({
				from: original.sender ?? "",
				fromName: (original as { sender_name?: string | null }).sender_name ?? null,
				date: envelope.date,
				subject: envelope.subject,
				to: envelope.to,
				cc: envelope.cc,
				body: original.body,
				omittedAttachments: forwarded.omitted,
			});
			const noteHtml = html ?? (text ? textToHtml(text) : "");
			html = noteHtml.trim() ? `${noteHtml}<br>${quoteBlock}` : quoteBlock;
			text = `${text ?? ""}\n\n---------- Forwarded message ---------\n${header.text}\n${originalText}`;
			attachments = [...own, ...forwarded.attachments];
		}
	}
	if (!html && !text) text = "";
	const subject = (parsed.subject ?? "").replace(/[\r\n]+/g, " ").slice(0, 998);

	// From here on a retry must not send twice.
	const dedupeKey = request.clientId ?? parseMessageId(parsed.messageId ?? null);
	if (dedupeKey && !(await ctx.stub.easClaimSend(ctx.deviceKey, dedupeKey, ctx.now()))) {
		return fail(ctx, "previouslySent", "This message was already sent.");
	}
	const release = () => (dedupeKey ? ctx.stub.easReleaseSend(ctx.deviceKey, dedupeKey).catch(() => undefined) : Promise.resolve());

	const actor: SendActor = { principal: ctx.identity.principal, credential: { method: "app_password" }, via: "rest" };
	let gate: Awaited<ReturnType<typeof preSend>>;
	try {
		gate = await preSend(
			ctx.env,
			{ kind: "transactional", from: fromEmail, mailboxId: ctx.mailboxId, to, cc, bcc, html, text, attachments, headers, actor },
			{ quota: () => ctx.stub as unknown as QuotaStub },
		);
	} catch (e) {
		await release();
		throw e;
	}
	if (!gate.ok) {
		await release();
		return fail(ctx, refusalStatus(gate), gate.error);
	}

	const { messageId, outgoingMessageId } = generateMessageId(fromDomain);
	const toStr = gate.to.join(", ").toLowerCase();
	const ccStr = gate.cc.length ? gate.cc.join(", ").toLowerCase() : null;
	const bccStr = gate.bcc.length ? gate.bcc.join(", ").toLowerCase() : null;
	const sentAt = new Date(ctx.now()).toISOString();
	try {
		const stored = await storeAttachments(ctx.env.BUCKET, messageId, attachments);
		await ctx.stub.createEmail(
			Folders.SENT,
			{
				id: messageId,
				subject,
				sender: fromEmail,
				sender_name: fromName || null,
				recipient: toStr,
				cc: ccStr,
				bcc: bccStr,
				date: sentAt,
				body: storedBody(html, text),
				in_reply_to: isForward ? null : inReplyTo,
				email_references: references.length ? JSON.stringify(references) : null,
				thread_id: threadId || messageId,
				message_id: outgoingMessageId,
				delivery_status: "queued",
				raw_headers: JSON.stringify([
					{ key: "from", value: typeof from === "string" ? from : `${from.name} <${from.email}>` },
					{ key: "to", value: gate.to.join(", ") },
					...(ccStr ? [{ key: "cc", value: gate.cc.join(", ") }] : []),
					...(bccStr ? [{ key: "bcc", value: gate.bcc.join(", ") }] : []),
					{ key: "subject", value: subject },
					{ key: "date", value: sentAt },
					...(!isForward && inReplyTo ? [{ key: "in-reply-to", value: `<${inReplyTo}>` }] : []),
					...(references.length ? [{ key: "references", value: references.map((r) => `<${r}>`).join(" ") }] : []),
				]),
			},
			stored,
		);
	} catch (e) {
		await release();
		throw e;
	}
	// The Sent row exists and the claim is held, so from here the message must
	// go out: nothing below may stop it. Marking the thread read is a courtesy,
	// and tracking falls back to the untracked body by design.
	if (command === "SmartReply" && threadId) {
		await ctx.stub.markThreadRead(threadId).catch((e) => console.error("ActiveSync reply: mark read failed:", (e as Error)?.message));
	}

	const outgoingHtml = await trackOutgoingHtml({
		stub: ctx.stub as unknown as Parameters<typeof trackOutgoingHtml>[0]["stub"],
		mailboxId: ctx.mailboxId,
		emailId: messageId,
		html,
		baseUrl: trackingBaseUrlFromRequest(ctx.request.url),
		to: toStr,
		cc: gate.cc,
		bcc: gate.bcc,
		text,
		attachments,
		optOuts: trackingOptOutStore(ctx.env),
		fromAddress: fromEmail,
	}).catch(() => html);

	const stub = ctx.stub;
	ctx.waitUntil(
		sendEmail(
			ctx.env,
			{
				sendTag: messageId,
				to: gate.to,
				cc: gate.cc.length ? gate.cc : undefined,
				bcc: gate.bcc.length ? gate.bcc : undefined,
				from,
				subject,
				html: outgoingHtml,
				text,
				attachments,
				headers,
			},
			gate.clearance
		)
			.then((result) => recordDelivery(stub, messageId, { sent: result }))
			.catch(async (e) => {
				console.error("ActiveSync send failed:", (e as Error).message);
				await recordDelivery(stub, messageId, { thrown: e });
				await noteProviderSuppression(ctx.env, [...gate.to, ...gate.cc, ...gate.bcc], e);
			}),
	);
	ctx.waitUntil(
		recordAudit(ctx.env.BUCKET, {
			action: "mail.send",
			actor: ctx.identity.principal.identity?.id ?? null,
			actorRole: auditActorRole(ctx.identity.principal, ctx.mailboxId),
			mailboxId: ctx.mailboxId,
			detail: {
				attribution: attribution.mode === "as" ? "as" : "onBehalfOf",
				recipients: gate.to.length + gate.cc.length + gate.bcc.length,
				via: "activesync",
				...credentialDetail(ctx.identity.principal),
			},
		}),
	);
	return emptyResponse();
}

/**
 * Getting one thing out of the mailbox: ItemOperations (a whole message, an
 * attachment, or "empty this folder"), GetAttachment (the 12.1 way to fetch an
 * attachment), and building a stored message's MIME form.
 *
 * Element shapes and status numbers: [MS-ASCMD] 2.2.1.10 and 2.2.1.8.
 */

import { buildMimeMessage, type MimeAttachment } from "../../../shared/eas/mime";
import { child, childText, childrenOf, el, encodeWbxml, type EasNode } from "../../../shared/eas/wbxml";
import { htmlToEmailText, isPlainTextBody } from "../../../shared/plain-text-html";
import { EAS_ID_MAX } from "../../durableObject/eas";
import { EAS_MAX_FETCH_BODY_CHARS } from "../../durableObject/eas-commands";
import type { EasItem } from "../../durableObject/eas-sync";
import { auditActorRole, credentialDetail, recordAudit } from "../audit";
import { deleteBlobs, type EasContext } from "./context";
import { baseHeaders, commonErrorFor, httpError, wbxmlResponse } from "./http";
import {
	EasProtocolError,
	bodyLoadChars,
	fromField,
	itemProperties,
	parseBodyOptions,
	parseFileReference,
	wantsMime,
	BODY_MIME,
	type BodyContext,
} from "./item";

const IO = "ItemOperations";

/** Operations one ItemOperations request may carry ([MS-ASCMD] 3.1.5.10). */
const MAX_OPERATIONS = 100;
/** Largest attachment handed out in one answer. Larger ones are fetched in ranges. */
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
/** Bytes of attachments and bodies one answer may carry in total. */
const MAX_RESPONSE_BYTES = 40 * 1024 * 1024;
/** Attachment bytes read to rebuild a message as MIME. Past this the MIME is marked truncated. */
const MAX_MIME_ATTACHMENT_BYTES = 20 * 1024 * 1024;

export const MULTIPART_TYPE = "application/vnd.ms-sync.multipart";

function base64(bytes: Uint8Array): string {
	let out = "";
	// In pieces: spreading a large array into `fromCharCode` overflows the stack.
	for (let i = 0; i < bytes.byteLength; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(out);
}

export interface MimeBudget {
	/** Attachment bytes that may still be read for this answer. */
	bytes: number;
}

/**
 * A stored message as `message/rfc822` bytes. The original bytes are not
 * kept, so this is rebuilt from the stored parts: same headers, body and
 * attachments, not the same byte stream.
 *
 * `limit` is the device's truncation size. When the whole message would not
 * fit in it anyway, the attachments are not read at all: the device gets the
 * headers and body, marked truncated, and fetches the rest when it is opened.
 */
export async function buildItemMime(
	ctx: Pick<EasContext, "env" | "stub">,
	item: EasItem,
	options: { limit?: number; budget?: MimeBudget } = {},
): Promise<{ bytes: Uint8Array; partial: boolean; estimatedSize: number }> {
	const refs = item.attachments.length ? await ctx.stub.easAttachments(item.id) : [];
	const encodedSize = refs.reduce((n, r) => n + Math.ceil((r.size * 4) / 3), 0);
	const estimatedSize = item.body_size + encodedSize + 1024;
	const budget = options.budget ?? { bytes: MAX_MIME_ATTACHMENT_BYTES };
	const skipAll = options.limit !== undefined && estimatedSize > options.limit;

	const attachments: MimeAttachment[] = [];
	let read = 0;
	let partial = item.body.length < item.body_size;
	for (const ref of refs) {
		if (skipAll || read + ref.size > MAX_MIME_ATTACHMENT_BYTES || ref.size > budget.bytes) {
			partial = true;
			continue;
		}
		const object = await ctx.env.BUCKET.get(ref.key);
		if (!object) {
			partial = true;
			continue;
		}
		const content = new Uint8Array(await object.arrayBuffer());
		read += content.byteLength;
		budget.bytes -= content.byteLength;
		attachments.push({ filename: ref.filename, mimetype: ref.mimetype, content, contentId: ref.contentId, inline: ref.inline });
	}
	const html = item.body && !isPlainTextBody(item.body) ? item.body : null;
	const bytes = buildMimeMessage({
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
	});
	return { bytes, partial, estimatedSize: Math.max(estimatedSize, bytes.byteLength) };
}

/** The body context for one message under one set of options, building MIME only when asked for. */
export async function bodyContextFor(
	ctx: Pick<EasContext, "env" | "stub" | "info">,
	item: EasItem,
	options: BodyContext["options"],
	extra: { part?: BodyContext["part"]; budget?: MimeBudget } = {},
): Promise<BodyContext> {
	const limit = options.preferences.find((p) => p.type === BODY_MIME)?.truncationSize;
	const mime = wantsMime(options) ? await buildItemMime(ctx, item, { limit, budget: extra.budget }) : null;
	return { options, version: ctx.info.version, mime, part: extra.part };
}

/** `m-n`, zero-based and inclusive. Null when malformed. */
function parseRange(text: string | undefined): { start: number; end: number } | null | undefined {
	if (text === undefined) return undefined;
	const m = /^\s*(\d{1,12})-(\d{1,12})\s*$/.exec(text);
	if (!m) return null;
	const start = Number(m[1]);
	const end = Number(m[2]);
	return start <= end ? { start, end } : null;
}

interface AttachmentBytes {
	bytes: Uint8Array;
	contentType: string;
	total: number;
	start: number;
}

/** Read an attachment (or a byte range of it) for a message a mail app can see. */
async function readAttachment(
	ctx: EasContext,
	reference: string | null | undefined,
	range?: { start: number; end: number },
): Promise<AttachmentBytes | "not_found" | "bad_range" | "too_large"> {
	const ref = parseFileReference(reference);
	if (!ref) return "not_found";
	const found = await ctx.stub.easAttachment(ref.emailId, ref.attachmentId);
	if (!found) return "not_found";
	const head = await ctx.env.BUCKET.head(found.key);
	if (!head) return "not_found";
	const total = head.size;
	let start = 0;
	let length = total;
	if (range) {
		if (range.start >= total && total > 0) return "bad_range";
		start = range.start;
		length = Math.min(range.end, Math.max(total - 1, 0)) - start + 1;
	}
	if (length > MAX_ATTACHMENT_BYTES) return "too_large";
	const object = total === 0 ? null : await ctx.env.BUCKET.get(found.key, range ? { range: { offset: start, length } } : undefined);
	if (total > 0 && !object) return "not_found";
	const bytes = object ? new Uint8Array(await object.arrayBuffer()) : new Uint8Array(0);
	return { bytes, contentType: found.mimetype || "application/octet-stream", total, start };
}

/** Parts of a multipart answer, in order. Part 0 is the WBXML document. */
class Parts {
	readonly list: Uint8Array[] = [];
	size = 0;
	/** Add a part and return its index in the finished answer. */
	add = (bytes: Uint8Array): number => {
		this.list.push(bytes);
		this.size += bytes.byteLength;
		return this.list.length;
	};
}

function multipartResponse(root: EasNode, parts: Uint8Array[]): Response {
	const all = [encodeWbxml(root), ...parts];
	const header = 4 + 8 * all.length;
	const total = header + all.reduce((n, p) => n + p.byteLength, 0);
	const out = new Uint8Array(total);
	const view = new DataView(out.buffer);
	// Little-endian, offsets from the first byte of the answer ([MS-ASCMD] 2.2.1.10.1.1).
	view.setUint32(0, all.length, true);
	let offset = header;
	all.forEach((part, i) => {
		view.setUint32(4 + i * 8, offset, true);
		view.setUint32(8 + i * 8, part.byteLength, true);
		out.set(part, offset);
		offset += part.byteLength;
	});
	return new Response(out, {
		status: 200,
		headers: { ...baseHeaders(), "Content-Type": MULTIPART_TYPE, "Content-Length": String(total) },
	});
}

export async function handleItemOperations(ctx: EasContext, body: EasNode | null): Promise<Response> {
	const fail = (status: number) => wbxmlResponse(el(`${IO}:ItemOperations`, [el(`${IO}:Status`, String(status))]));
	if (!body || body.tag !== `${IO}:ItemOperations`) return fail(2);
	const operations = body.children ?? [];
	if (operations.length === 0) return fail(2);
	if (operations.length > MAX_OPERATIONS) return fail(11);

	const multipart = ctx.info.acceptMultipart;
	const parts = new Parts();
	let inlineBytes = 0;
	const responses: EasNode[] = [];

	for (const op of operations) {
		if (op.tag === `${IO}:EmptyFolderContents`) {
			const folderId = childText(op, "AirSync:CollectionId")?.trim() ?? "";
			const outcome = folderId && folderId.length <= EAS_ID_MAX ? await ctx.stub.easEmptyFolder(folderId, ctx.caps) : null;
			// 1 done, 2 malformed, 16 not allowed, 6 no such folder.
			const status = !outcome ? 2 : outcome.ok ? 1 : outcome.reason === "not_found" ? 6 : 16;
			if (outcome?.ok && outcome.deleted > 0) {
				ctx.waitUntil(deleteBlobs(ctx.env.BUCKET, outcome.attachmentKeys));
				ctx.waitUntil(
					recordAudit(ctx.env.BUCKET, {
						action: "mail.destroy",
						actor: ctx.identity.principal.identity?.id ?? null,
						actorRole: auditActorRole(ctx.identity.principal, ctx.mailboxId),
						mailboxId: ctx.mailboxId,
						detail: { messages: outcome.deleted, emptiedTrash: true, ...credentialDetail(ctx.identity.principal) },
					}),
				);
			}
			responses.push(el(`${IO}:EmptyFolderContents`, [el(`${IO}:Status`, String(status)), el("AirSync:CollectionId", folderId)]));
			continue;
		}
		if (op.tag !== `${IO}:Fetch`) {
			// Move (conversations) and anything else is not served.
			responses.push(el(op.tag, [el(`${IO}:Status`, "2")]));
			continue;
		}

		const store = childText(op, `${IO}:Store`)?.trim();
		if (store !== "Mailbox") {
			responses.push(el(`${IO}:Fetch`, [el(`${IO}:Status`, "9")]));
			continue;
		}
		const options = child(op, `${IO}:Options`);
		const references = childrenOf(op, "AirSyncBase:FileReference");

		if (references.length > 0) {
			const reference = childText(op, "AirSyncBase:FileReference") ?? "";
			const echo = el("AirSyncBase:FileReference", reference);
			const range = parseRange(options ? childText(options, `${IO}:Range`) : undefined);
			if (references.length > 1) {
				responses.push(el(`${IO}:Fetch`, [el(`${IO}:Status`, "2"), echo]));
				continue;
			}
			if (range === null) {
				responses.push(el(`${IO}:Fetch`, [el(`${IO}:Status`, "8"), echo]));
				continue;
			}
			const got = await readAttachment(ctx, reference, range);
			if (typeof got === "string") {
				const status = got === "not_found" ? 15 : got === "bad_range" ? 8 : 11;
				responses.push(el(`${IO}:Fetch`, [el(`${IO}:Status`, String(status)), echo]));
				continue;
			}
			if (inlineBytes + parts.size + got.bytes.byteLength > MAX_RESPONSE_BYTES) {
				responses.push(el(`${IO}:Fetch`, [el(`${IO}:Status`, "11"), echo]));
				continue;
			}
			const rangeNode = range
				? el(`${IO}:Range`, `${got.start}-${Math.max(got.start + got.bytes.byteLength - 1, got.start)}`)
				: null;
			let data: EasNode;
			if (multipart) data = el(`${IO}:Part`, String(parts.add(got.bytes)));
			else {
				inlineBytes += got.bytes.byteLength;
				data = el(`${IO}:Data`, base64(got.bytes));
			}
			responses.push(
				el(`${IO}:Fetch`, [
					el(`${IO}:Status`, "1"),
					echo,
					el(`${IO}:Properties`, [
						rangeNode,
						el(`${IO}:Total`, String(got.total)),
						el("AirSyncBase:ContentType", got.contentType),
						data,
					]),
				]),
			);
			continue;
		}

		// A message, by folder and id, or by the id a search returned.
		const longId = childText(op, "Search:LongId")?.trim();
		const serverId = childText(op, "AirSync:ServerId")?.trim();
		const collectionId = childText(op, "AirSync:CollectionId")?.trim();
		const id = longId ?? serverId ?? "";
		const echo = longId
			? [el("Search:LongId", longId)]
			: [collectionId ? el("AirSync:CollectionId", collectionId) : null, el("AirSync:ServerId", id)];
		if (!id || id.length > 300) {
			responses.push(el(`${IO}:Fetch`, [el(`${IO}:Status`, "2"), ...echo]));
			continue;
		}
		let bodyOptions;
		try {
			bodyOptions = parseBodyOptions(options);
		} catch (e) {
			if (!(e instanceof EasProtocolError)) throw e;
			responses.push(el(`${IO}:Fetch`, [el(`${IO}:Status`, "2"), ...echo]));
			continue;
		}
		const item = await ctx.stub.easFetchItem(id, bodyLoadChars(bodyOptions, EAS_MAX_FETCH_BODY_CHARS));
		// A message that moved since the device last synced is still fetched: the
		// id names it wherever it is. Only a folder it never was in is "not found".
		if (!item || (collectionId && !longId && item.folder_id !== collectionId)) {
			responses.push(el(`${IO}:Fetch`, [el(`${IO}:Status`, "6"), ...echo]));
			continue;
		}
		const context = await bodyContextFor(ctx, item, bodyOptions, { part: multipart ? parts.add : undefined });
		const properties = itemProperties(item, context);
		responses.push(
			el(`${IO}:Fetch`, [
				el(`${IO}:Status`, "1"),
				...echo,
				el("AirSync:Class", "Email"),
				el(`${IO}:Properties`, properties),
			]),
		);
		if (parts.size > MAX_RESPONSE_BYTES) return fail(11);
	}

	const root = el(`${IO}:ItemOperations`, [el(`${IO}:Status`, "1"), el(`${IO}:Response`, responses)]);
	return multipart ? multipartResponse(root, parts.list) : wbxmlResponse(root);
}

/** GetAttachment (12.1): the attachment's bytes as the answer body. */
export async function handleGetAttachment(ctx: EasContext): Promise<Response> {
	if (ctx.info.version !== "12.1") {
		return commonErrorFor(ctx.info, "commandNotSupported", "GetAttachment is for protocol 12.1; use ItemOperations.");
	}
	const got = await readAttachment(ctx, ctx.info.attachmentName);
	// The spec's only defined failure is 500, for an attachment that is gone.
	if (typeof got === "string") return httpError(got === "too_large" ? 507 : 500, "The attachment is not available.");
	return new Response(got.bytes as Uint8Array<ArrayBuffer>, {
		status: 200,
		headers: { ...baseHeaders(), "Content-Type": got.contentType, "Content-Length": String(got.bytes.byteLength) },
	});
}


/**
 * One stored message as the Email class item a mail app expects
 * ([MS-ASEMAIL], [MS-ASAIRS]), and the device's body preferences that decide
 * which form of the body it gets.
 *
 * The app stores a message's body once, as HTML or as plain text. A device
 * asks for the forms it can show, in order of preference, each with a size
 * limit. The form that matches how the message is stored wins; the other is
 * converted. A device that asks for the whole message as MIME gets it rebuilt
 * from the stored parts (see `shared/eas/mime.ts`), because the original bytes
 * are not kept.
 *
 * Pure: the caller loads the message and, for MIME, the attachment bytes.
 */

import { child, childText, childrenOf, el, has, type EasNode } from "../../../shared/eas/wbxml";
import { htmlToEmailText, isPlainTextBody, plainTextToHtml } from "../../../shared/plain-text-html";
import type { EasItem } from "../../durableObject/eas-sync";
import type { EasVersion } from "./http";

export const BODY_PLAIN = 1;
export const BODY_HTML = 2;
export const BODY_MIME = 4;

export interface BodyPreference {
	type: number;
	/** Bytes. Absent means the whole body. */
	truncationSize?: number;
	allOrNone?: boolean;
	/** 14.0+: characters of plain-text preview wanted. */
	preview?: number;
}

export interface BodyOptions {
	preferences: BodyPreference[];
	/** 0 never MIME, 1 only for S/MIME (none here), 2 MIME for everything. */
	mimeSupport: number;
}

export const NO_BODY: BodyOptions = { preferences: [], mimeSupport: 0 };

/** Thrown for a request that breaks the element rules; the caller picks the status. */
export class EasProtocolError extends Error {}

function uint(text: string | undefined, max: number): number | undefined {
	if (text === undefined) return undefined;
	if (!/^\d{1,10}$/.test(text.trim())) throw new EasProtocolError("not a number");
	return Math.min(Number(text.trim()), max);
}

/**
 * Read the body options out of an `Options` element (Sync, ItemOperations,
 * Search). Two preferences of one type, or a type outside 1 to 4, are protocol
 * errors ([MS-ASAIRS] 3.2.5.1).
 */
export function parseBodyOptions(options: EasNode | undefined): BodyOptions {
	if (!options) return NO_BODY;
	const preferences: BodyPreference[] = [];
	const seen = new Set<number>();
	for (const pref of childrenOf(options, "AirSyncBase:BodyPreference")) {
		const type = uint(childText(pref, "AirSyncBase:Type"), 255);
		if (type === undefined || type < 1 || type > 4 || seen.has(type)) throw new EasProtocolError("bad BodyPreference");
		seen.add(type);
		const allOrNone = childText(pref, "AirSyncBase:AllOrNone");
		preferences.push({
			type,
			truncationSize: uint(childText(pref, "AirSyncBase:TruncationSize"), 0xffffffff),
			allOrNone: allOrNone === "1",
			preview: uint(childText(pref, "AirSyncBase:Preview"), 255),
		});
		if (preferences.length > 8) throw new EasProtocolError("too many BodyPreference");
	}
	const mime = uint(childText(options, "AirSync:MIMESupport"), 255) ?? 0;
	if (mime > 2) throw new EasProtocolError("bad MIMESupport");
	return { preferences, mimeSupport: mime };
}

/** Whether a device's options ask for the message as MIME. */
export function wantsMime(options: BodyOptions): boolean {
	return options.mimeSupport === 2 && options.preferences.some((p) => p.type === BODY_MIME);
}

/**
 * How many characters of the stored body to load for these options. HTML is
 * several times longer than the text it holds, so a plain-text limit is
 * multiplied before it is applied to stored HTML.
 */
export function bodyLoadChars(options: BodyOptions, max: number): number {
	if (options.preferences.length === 0) return 2000;
	const mime = wantsMime(options);
	let wanted = 0;
	for (const p of options.preferences) {
		if (p.type === BODY_MIME ? !mime : p.type !== BODY_PLAIN && p.type !== BODY_HTML) continue;
		if (p.truncationSize === undefined || p.allOrNone) return max;
		wanted = Math.max(wanted, p.truncationSize * 8);
	}
	return Math.min(Math.max(wanted, 32_000), max);
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Cut text to at most `maxBytes` of UTF-8, never inside a character. */
export function truncateUtf8(text: string, maxBytes: number): { text: string; bytes: number; cut: boolean } {
	const all = encoder.encode(text);
	if (all.byteLength <= maxBytes) return { text, bytes: all.byteLength, cut: false };
	let end = Math.max(0, maxBytes);
	// Step back off continuation bytes (10xxxxxx).
	while (end > 0 && (all[end]! & 0xc0) === 0x80) end--;
	return { text: decoder.decode(all.subarray(0, end)), bytes: end, cut: true };
}

/** NUL cannot travel in a WBXML string, and other C0 controls confuse clients. */
export function clean(text: string | null | undefined, max = 32_768): string {
	if (!text) return "";
	// eslint-disable-next-line no-control-regex
	const out = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
	return out.length > max ? out.slice(0, max) : out;
}

export function nativeBodyType(item: Pick<EasItem, "body">): number {
	return item.body && !isPlainTextBody(item.body) ? BODY_HTML : BODY_PLAIN;
}

function bodyAs(item: EasItem, type: number): string {
	const native = nativeBodyType(item);
	if (type === native) return item.body;
	return type === BODY_PLAIN ? htmlToEmailText(item.body) : plainTextToHtml(item.body);
}

function previewOf(item: EasItem, length: number): string {
	const source = item.snippet || (nativeBodyType(item) === BODY_HTML ? htmlToEmailText(item.body.slice(0, 4000)) : item.body);
	return clean(source.replace(/\s+/g, " ").trim(), length);
}

export interface BodyContext {
	options: BodyOptions;
	version: EasVersion;
	/** The message as MIME bytes, when the caller built it. `partial` when attachments or body were left out. */
	mime?: { bytes: Uint8Array; partial: boolean; estimatedSize: number } | null;
	/** ItemOperations multipart: the body goes in a part and `Part` replaces `Data`. */
	part?: (bytes: Uint8Array) => number;
}

/** The `airsyncbase:Body` element for a message. */
export function bodyElement(item: EasItem, ctx: BodyContext): EasNode {
	const native = nativeBodyType(item);
	const storedCut = item.body.length < item.body_size;
	const data = (bytes: Uint8Array | string): EasNode => {
		if (ctx.part) {
			return el("ItemOperations:Part", String(ctx.part(typeof bytes === "string" ? encoder.encode(bytes) : bytes)));
		}
		return el("AirSyncBase:Data", typeof bytes === "string" ? bytes : decoder.decode(bytes));
	};

	if (wantsMime(ctx.options) && ctx.mime) {
		const pref = ctx.options.preferences.find((p) => p.type === BODY_MIME)!;
		const limit = pref.truncationSize ?? Number.MAX_SAFE_INTEGER;
		const full = ctx.mime.bytes;
		const cut = full.byteLength > limit;
		const bytes = cut ? full.subarray(0, limit) : full;
		const truncated = cut || ctx.mime.partial;
		return el("AirSyncBase:Body", [
			el("AirSyncBase:Type", String(BODY_MIME)),
			el("AirSyncBase:EstimatedDataSize", String(Math.max(ctx.mime.estimatedSize, full.byteLength))),
			truncated ? el("AirSyncBase:Truncated", "1") : null,
			// MIME from the builder is 7-bit text (bodies and attachments are encoded), so it is a valid string.
			bytes.byteLength ? data(bytes) : null,
		]);
	}

	const usable = ctx.options.preferences.filter((p) => p.type === BODY_PLAIN || p.type === BODY_HTML);
	const ordered = [...usable.filter((p) => p.type === native), ...usable.filter((p) => p.type !== native)];
	for (const pref of ordered) {
		const text = clean(bodyAs(item, pref.type), Number.MAX_SAFE_INTEGER);
		const limit = pref.truncationSize ?? Number.MAX_SAFE_INTEGER;
		const part = truncateUtf8(text, limit);
		const truncated = part.cut || storedCut;
		// All or nothing: a body that does not fit is not sent in this form.
		if (pref.allOrNone && pref.truncationSize !== undefined && truncated) continue;
		const estimated = Math.max(encoder.encode(text).byteLength, storedCut ? item.body_size : 0);
		const wantPreview = ctx.version !== "12.1" && pref.preview && !(pref.type === BODY_PLAIN && part.text);
		return el("AirSyncBase:Body", [
			el("AirSyncBase:Type", String(pref.type)),
			el("AirSyncBase:EstimatedDataSize", String(estimated)),
			truncated ? el("AirSyncBase:Truncated", "1") : null,
			part.text ? data(part.text) : null,
			wantPreview ? el("AirSyncBase:Preview", previewOf(item, pref.preview!)) : null,
		]);
	}

	// No usable preference: describe the body without sending it.
	return el("AirSyncBase:Body", [
		el("AirSyncBase:Type", String(native)),
		el("AirSyncBase:EstimatedDataSize", String(item.body_size)),
		el("AirSyncBase:Truncated", "1"),
	]);
}

// ── Addresses ──────────────────────────────────────────────────────

function quoteName(name: string): string {
	return `"${name.replace(/[\\"]/g, "\\$&")}"`;
}

export function fromField(item: EasItem): string {
	if (item.headers.from) return clean(item.headers.from);
	const address = item.sender ?? "";
	return clean(item.sender_name ? `${quoteName(item.sender_name)} <${address}>` : address);
}

/** Display names of the To line, for `DisplayTo`: names where there are any, addresses otherwise. */
export function displayNames(list: string): string {
	const out: string[] = [];
	// Split on commas that are outside quotes.
	for (const part of list.match(/(?:"(?:[^"\\]|\\.)*"|[^,])+/g) ?? []) {
		const entry = part.trim();
		if (!entry) continue;
		const named = /^\s*"?((?:[^"\\<]|\\.)*?)"?\s*<([^>]*)>\s*$/.exec(entry);
		out.push((named?.[1]?.trim() || named?.[2] || entry).replace(/\\(.)/g, "$1"));
	}
	return out.join("; ");
}

function threadTopic(subject: string): string {
	return subject.replace(/^(?:\s*(?:re|fwd?|aw|wg)\s*:\s*)+/i, "").trim();
}

function importance(headers: Record<string, string>): string {
	const named = (headers.importance ?? "").toLowerCase();
	const numeric = /^\s*(\d)/.exec(headers["x-priority"] ?? "")?.[1];
	if (named === "high" || numeric === "1" || numeric === "2") return "2";
	if (named === "low" || numeric === "4" || numeric === "5") return "0";
	return "1";
}

/** `2009-07-29T19:25:37.817Z`, the [MS-ASDTYPE] dateTime form. Empty for an unreadable date. */
export function easDate(value: string | null | undefined): string {
	if (!value) return "";
	const date = new Date(value);
	return Number.isNaN(date.getTime()) ? "" : date.toISOString();
}

// ── Conversations (14.0+) ──────────────────────────────────────────

/** 16 bytes that are the same for every message of a thread. */
export function conversationId(threadId: string): Uint8Array {
	const out = new Uint8Array(16);
	const hexOnly = threadId.replace(/-/g, "");
	if (/^[0-9a-fA-F]{32}$/.test(hexOnly)) {
		for (let i = 0; i < 16; i++) out[i] = parseInt(hexOnly.slice(i * 2, i * 2 + 2), 16);
		return out;
	}
	// Not a UUID (an imported Message-ID, say): four FNV-1a hashes with different seeds.
	for (let block = 0; block < 4; block++) {
		let h = (0x811c9dc5 ^ (block * 0x9e3779b1)) >>> 0;
		for (let i = 0; i < threadId.length; i++) {
			h ^= threadId.charCodeAt(i);
			h = Math.imul(h, 0x01000193) >>> 0;
		}
		new DataView(out.buffer).setUint32(block * 4, h);
	}
	return out;
}

/**
 * The 5-byte conversation index header ([MS-ASCON] 2.2.2.4): bits 55 to 16 of
 * the message time as a FILETIME, most significant byte first.
 */
export function conversationIndex(date: string | null | undefined): Uint8Array {
	const ms = new Date(date ?? "").getTime();
	const filetime = (BigInt(Number.isNaN(ms) ? 0 : ms) + 11_644_473_600_000n) * 10_000n;
	const bits = (filetime >> 16n) & 0xff_ffff_ffffn;
	const out = new Uint8Array(5);
	for (let i = 0; i < 5; i++) out[i] = Number((bits >> BigInt(8 * (4 - i))) & 0xffn);
	return out;
}

// ── The item ───────────────────────────────────────────────────────

/** `emailId:attachmentId`, the reference a device fetches an attachment by. */
export function fileReference(emailId: string, attachmentId: string): string {
	return `${emailId}:${attachmentId}`;
}

export function parseFileReference(reference: string | null | undefined): { emailId: string; attachmentId: string } | null {
	if (!reference || reference.length > 300) return null;
	let text = reference;
	try {
		text = decodeURIComponent(reference);
	} catch {
		/* use it as sent */
	}
	const at = text.indexOf(":");
	if (at <= 0 || at === text.length - 1) return null;
	return { emailId: text.slice(0, at), attachmentId: text.slice(at + 1) };
}

export function flagElement(flagged: boolean): EasNode {
	if (!flagged) return el("Email:Flag");
	return el("Email:Flag", [el("Email:Status", "2"), el("Email:FlagType", "for Follow Up")]);
}

function attachmentsElement(item: EasItem): EasNode | null {
	if (item.attachments.length === 0) return null;
	return el(
		"AirSyncBase:Attachments",
		item.attachments.map((a) => {
			const inline = a.disposition === "inline" && !!a.content_id;
			return el("AirSyncBase:Attachment", [
				el("AirSyncBase:DisplayName", clean(a.filename, 255) || "attachment"),
				el("AirSyncBase:FileReference", fileReference(item.id, a.id)),
				el("AirSyncBase:Method", "1"),
				el("AirSyncBase:EstimatedDataSize", String(Math.max(0, a.size))),
				a.content_id ? el("AirSyncBase:ContentId", clean(a.content_id.replace(/^<|>$/g, ""), 255)) : null,
				inline ? el("AirSyncBase:IsInline", "1") : null,
			]);
		}),
	);
}

/** Every property of a message: the children of `ApplicationData` or `Properties`. */
export function itemProperties(item: EasItem, ctx: BodyContext): EasNode[] {
	const to = clean(item.headers.to ?? item.recipient);
	const cc = clean(item.headers.cc ?? item.cc);
	const subject = clean(item.subject, 2000);
	const received = easDate(item.date);
	const v14 = ctx.version !== "12.1";
	const nodes: (EasNode | null)[] = [
		to ? el("Email:To", to) : null,
		cc ? el("Email:Cc", cc) : null,
		el("Email:From", fromField(item)),
		el("Email:Subject", subject),
		item.headers["reply-to"] ? el("Email:ReplyTo", clean(item.headers["reply-to"])) : null,
		received ? el("Email:DateReceived", received) : null,
		to ? el("Email:DisplayTo", clean(displayNames(to))) : null,
		el("Email:ThreadTopic", threadTopic(subject)),
		el("Email:Importance", importance(item.headers)),
		el("Email:Read", item.read ? "1" : "0"),
		attachmentsElement(item),
		bodyElement(item, ctx),
		el("Email:MessageClass", "IPM.Note"),
		// 65001 is UTF-8: everything stored here is.
		el("Email:InternetCPID", "65001"),
		flagElement(item.starred),
		el("Email:ContentClass", "urn:content-classes:message"),
		el("AirSyncBase:NativeBodyType", String(nativeBodyType(item))),
		v14 ? el("Email2:ConversationId", conversationId(item.thread_id || item.id)) : null,
		v14 ? el("Email2:ConversationIndex", conversationIndex(item.date)) : null,
		v14 ? el("Email:Categories") : null,
	];
	return nodes.filter((n): n is EasNode => n !== null);
}

/** Only what changed, for a read or flag change ([MS-ASEMAIL] 3.2.5.2). */
export function flagProperties(item: EasItem, readChanged: boolean, flagChanged: boolean): EasNode[] {
	const nodes: EasNode[] = [];
	if (readChanged) nodes.push(el("Email:Read", item.read ? "1" : "0"));
	if (flagChanged) nodes.push(flagElement(item.starred));
	return nodes;
}

/**
 * What a device's `Change` asks for. Null fields were not sent. Throws
 * {@link EasProtocolError} for values the item rules forbid (Sync status 6).
 */
export function parseItemChange(data: EasNode | undefined): { read?: boolean; flagged?: boolean } {
	const out: { read?: boolean; flagged?: boolean } = {};
	if (!data) return out;
	const read = childText(data, "Email:Read");
	if (read !== undefined) {
		if (read !== "0" && read !== "1") throw new EasProtocolError("Read is not a boolean");
		out.read = read === "1";
	}
	if (has(data, "Email:Flag")) {
		const status = childText(child(data, "Email:Flag")!, "Email:Status");
		if (status === undefined || status === "" || status === "0" || status === "1") out.flagged = false;
		else if (status === "2") out.flagged = true;
		else throw new EasProtocolError("Flag status is not 0, 1 or 2");
	}
	return out;
}

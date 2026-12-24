/**
 * The HTTP side of Exchange ActiveSync ([MS-ASHTTP]): reading the request
 * line a mail app sends, and shaping the answers it expects.
 *
 * A device talks to one URL, `/Microsoft-Server-ActiveSync`, with `OPTIONS`
 * (what do you support?) and `POST` (one command). The command and the device
 * are named in the query string, in one of two forms:
 *
 * - plain: `?Cmd=Sync&User=a@b.c&DeviceId=ABC123&DeviceType=iPhone`, with the
 *   protocol version in the `MS-ASProtocolVersion` header;
 * - base64: a packed byte string that carries the same things, version
 *   included (section 2.2.1.1.1.1). iOS and Outlook use this one.
 *
 * Errors are reported differently by version. From 14.0 the answer is HTTP 200
 * with a status number inside the command's top element; 12.1 gets an HTTP
 * error code instead ([MS-ASCMD] 2.2.2).
 *
 * Pure: no bindings, so the tests run it directly.
 */

import { el, encodeWbxml, type EasNode } from "../../../shared/eas/wbxml";

export const EAS_PATH = "/Microsoft-Server-ActiveSync";
export const WBXML_TYPE = "application/vnd.ms-sync.wbxml";

/** Protocol versions served, oldest first. */
export const EAS_VERSIONS = ["12.1", "14.0", "14.1"] as const;
export type EasVersion = (typeof EAS_VERSIONS)[number];

/** Commands served, as advertised in `MS-ASProtocolCommands`. */
export const EAS_COMMANDS = [
	"Sync",
	"SendMail",
	"SmartForward",
	"SmartReply",
	"GetAttachment",
	"FolderSync",
	"FolderCreate",
	"FolderDelete",
	"FolderUpdate",
	"MoveItems",
	"GetItemEstimate",
	"Search",
	"Settings",
	"Ping",
	"ItemOperations",
	"Provision",
	"ResolveRecipients",
	"MeetingResponse",
] as const;
export type EasCommand = (typeof EAS_COMMANDS)[number];

/** [MS-ASHTTP] 2.2.1.1.1.1.2. Codes for commands this server does not serve are named so the refusal can say which. */
const COMMAND_CODES: Record<number, string> = {
	0: "Sync",
	1: "SendMail",
	2: "SmartForward",
	3: "SmartReply",
	4: "GetAttachment",
	9: "FolderSync",
	10: "FolderCreate",
	11: "FolderDelete",
	12: "FolderUpdate",
	13: "MoveItems",
	14: "GetItemEstimate",
	15: "MeetingResponse",
	16: "Search",
	17: "Settings",
	18: "Ping",
	19: "ItemOperations",
	20: "Provision",
	21: "ResolveRecipients",
	22: "ValidateCert",
	23: "Find",
};

/** The top element of each command's answer, where a 14.x status goes. */
const TOP_TAGS: Record<string, string> = {
	Sync: "AirSync:Sync",
	SendMail: "ComposeMail:SendMail",
	SmartForward: "ComposeMail:SmartForward",
	SmartReply: "ComposeMail:SmartReply",
	FolderSync: "FolderHierarchy:FolderSync",
	FolderCreate: "FolderHierarchy:FolderCreate",
	FolderDelete: "FolderHierarchy:FolderDelete",
	FolderUpdate: "FolderHierarchy:FolderUpdate",
	MoveItems: "Move:MoveItems",
	GetItemEstimate: "ItemEstimate:GetItemEstimate",
	Search: "Search:Search",
	Settings: "Settings:Settings",
	Ping: "Ping:Ping",
	ItemOperations: "ItemOperations:ItemOperations",
	Provision: "Provision:Provision",
	ResolveRecipients: "ResolveRecipients:ResolveRecipients",
};

export interface EasRequestInfo {
	command: string;
	version: EasVersion;
	deviceId: string;
	deviceType: string;
	/** The `User` parameter. Informational only: the credential decides who this is. */
	user: string | null;
	policyKey: string | null;
	attachmentName: string | null;
	collectionId: string | null;
	itemId: string | null;
	longId: string | null;
	saveInSent: boolean;
	acceptMultipart: boolean;
}

export type EasQueryError =
	| { kind: "bad_query"; message: string }
	| { kind: "bad_device"; message: string }
	| { kind: "bad_version"; message: string; version: string | null };

type Headers = { get(name: string): string | null };

function isVersion(v: string | null | undefined): v is EasVersion {
	return !!v && (EAS_VERSIONS as readonly string[]).includes(v);
}

/** Letters, digits and a few separators; long enough for a GUID in hex. */
const DEVICE_ID = /^[A-Za-z0-9._-]{1,64}$/;

function cleanDeviceType(value: string | null | undefined): string {
	// Shown in Settings and logs, so printable ASCII only and bounded.
	return (value ?? "").replace(/[^\x20-\x7e]/g, "").trim().slice(0, 64);
}

function base64ToBytes(text: string): Uint8Array | null {
	const clean = text.replace(/-/g, "+").replace(/_/g, "/");
	if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean) || clean.length === 0) return null;
	try {
		const bin = atob(clean);
		const out = new Uint8Array(bin.length);
		for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
		return out;
	} catch {
		return null;
	}
}

const utf8 = new TextDecoder("utf-8", { fatal: false });

function printable(bytes: Uint8Array): boolean {
	for (const b of bytes) if (b < 0x20 || b > 0x7e) return false;
	return bytes.length > 0;
}

function hex(bytes: Uint8Array): string {
	let out = "";
	for (const b of bytes) out += b.toString(16).padStart(2, "0");
	return out;
}

/** Read the base64 query form. Null when the bytes do not parse. */
function parseBase64Query(bytes: Uint8Array): (Omit<EasRequestInfo, "version"> & { rawVersion: string }) | null {
	let at = 0;
	const need = (n: number) => at + n <= bytes.length;
	if (!need(5)) return null;
	const versionByte = bytes[at++]!;
	const code = bytes[at++]!;
	at += 2; // locale, not used
	const idLength = bytes[at++]!;
	if (idLength === 0 || !need(idLength + 1)) return null;
	const idBytes = bytes.subarray(at, at + idLength);
	at += idLength;
	const keyLength = bytes[at++]!;
	if (keyLength !== 0 && keyLength !== 4) return null;
	let policyKey: string | null = null;
	if (keyLength === 4) {
		if (!need(4)) return null;
		// Little-endian, like the locale field. The spec gives no example with a key.
		policyKey = String(new DataView(bytes.buffer, bytes.byteOffset + at, 4).getUint32(0, true));
		at += 4;
	}
	if (!need(1)) return null;
	const typeLength = bytes[at++]!;
	if (!need(typeLength)) return null;
	const deviceType = utf8.decode(bytes.subarray(at, at + typeLength));
	at += typeLength;

	const info = {
		command: COMMAND_CODES[code] ?? `Code${code}`,
		rawVersion: `${Math.floor(versionByte / 10)}.${versionByte % 10}`,
		// A GUID arrives as 16 raw bytes; keep it as hex.
		deviceId: printable(idBytes) ? utf8.decode(idBytes) : hex(idBytes),
		deviceType: cleanDeviceType(deviceType),
		user: null as string | null,
		policyKey,
		attachmentName: null as string | null,
		collectionId: null as string | null,
		itemId: null as string | null,
		longId: null as string | null,
		saveInSent: false,
		acceptMultipart: false,
	};
	// Encoded parameters: tag, length, value ([MS-ASHTTP] 2.2.1.1.1.1.3).
	while (at < bytes.length) {
		if (!need(2)) return null;
		const tag = bytes[at++]!;
		const length = bytes[at++]!;
		if (!need(length)) return null;
		const value = bytes.subarray(at, at + length);
		at += length;
		const text = utf8.decode(value);
		if (tag === 0) info.attachmentName = text;
		else if (tag === 1) info.collectionId = text;
		else if (tag === 3) info.itemId = text;
		else if (tag === 4) info.longId = text;
		else if (tag === 8) info.user = text;
		else if (tag === 7 && length >= 1) {
			info.saveInSent = (value[0]! & 0x01) !== 0;
			info.acceptMultipart = (value[0]! & 0x02) !== 0;
		}
	}
	return info;
}

/** Work out what a request asks for, from its query string and headers. */
export function parseEasRequest(url: URL, headers: Headers): { ok: true; info: EasRequestInfo } | { ok: false; error: EasQueryError } {
	const raw = url.search.startsWith("?") ? url.search.slice(1) : url.search;
	const bad = (message: string) => ({ ok: false as const, error: { kind: "bad_query" as const, message } });
	if (!raw) return bad("Missing query");
	if (raw.length > 4096) return bad("Query too long");

	let parsed: (Omit<EasRequestInfo, "version"> & { rawVersion: string | null }) | null = null;
	const params = new URLSearchParams(raw);
	const find = (name: string) => {
		for (const [key, value] of params) if (key.toLowerCase() === name.toLowerCase()) return value;
		return null;
	};
	if (find("Cmd") !== null) {
		parsed = {
			command: find("Cmd") ?? "",
			rawVersion: headers.get("ms-asprotocolversion")?.trim() ?? null,
			deviceId: find("DeviceId") ?? "",
			deviceType: cleanDeviceType(find("DeviceType")),
			user: find("User"),
			policyKey: headers.get("x-ms-policykey")?.trim() || null,
			attachmentName: find("AttachmentName"),
			collectionId: find("CollectionId"),
			itemId: find("ItemId"),
			longId: find("LongId"),
			saveInSent: (find("SaveInSent") ?? "").toUpperCase() === "T",
			acceptMultipart: (headers.get("ms-asacceptmultipart") ?? "").trim().toUpperCase() === "T",
		};
	} else {
		let text = raw;
		try {
			text = decodeURIComponent(raw);
		} catch {
			/* not percent-encoded */
		}
		const bytes = base64ToBytes(text);
		const decoded = bytes ? parseBase64Query(bytes) : null;
		if (!decoded) return bad("Query is neither the plain nor the base64 form");
		// The spec writes the version byte in decimal (141 is 14.1). Some clients
		// write it as hex digits (0x91) and also send the usual version header;
		// when the byte names no version served here, the header decides.
		const header = headers.get("ms-asprotocolversion")?.trim() ?? null;
		if (!isVersion(decoded.rawVersion) && isVersion(header)) decoded.rawVersion = header;
		parsed = decoded;
	}

	if (!/^[A-Za-z0-9]{1,40}$/.test(parsed.command)) return bad("Missing or malformed Cmd");
	if (!DEVICE_ID.test(parsed.deviceId)) {
		return { ok: false, error: { kind: "bad_device", message: "Missing or malformed DeviceId" } };
	}
	if (!isVersion(parsed.rawVersion)) {
		return {
			ok: false,
			error: {
				kind: "bad_version",
				version: parsed.rawVersion,
				message: `Protocol version ${parsed.rawVersion ?? "(none)"} is not supported; use ${EAS_VERSIONS.join(", ")}`,
			},
		};
	}
	const bounded = (v: string | null, max: number) => (v === null ? null : v.slice(0, max));
	const { rawVersion, ...rest } = parsed;
	return {
		ok: true,
		info: {
			...rest,
			version: rawVersion,
			user: bounded(rest.user, 320),
			policyKey: bounded(rest.policyKey, 64),
			attachmentName: bounded(rest.attachmentName, 300),
			collectionId: bounded(rest.collectionId, 64),
			itemId: bounded(rest.itemId, 64),
			longId: bounded(rest.longId, 300),
		},
	};
}

export function isKnownCommand(command: string): command is EasCommand {
	return (EAS_COMMANDS as readonly string[]).includes(command);
}

/** Whether errors travel as HTTP codes (12.1) or as a status in the answer (14.x). */
export function usesHttpErrors(version: EasVersion): boolean {
	return version === "12.1";
}

// ── Answers ────────────────────────────────────────────────────────

/** Headers every answer carries. */
export function baseHeaders(): Record<string, string> {
	return {
		"MS-Server-ActiveSync": "14.1",
		"Cache-Control": "private, no-store",
		"X-Content-Type-Options": "nosniff",
	};
}

/** What OPTIONS advertises ([MS-ASHTTP] 2.2.3). */
export function capabilityHeaders(): Record<string, string> {
	return {
		"MS-ASProtocolVersions": EAS_VERSIONS.join(","),
		"MS-ASProtocolCommands": EAS_COMMANDS.join(","),
	};
}

export function optionsResponse(): Response {
	return new Response(null, {
		status: 200,
		headers: { ...baseHeaders(), ...capabilityHeaders(), Allow: "OPTIONS,POST", Public: "OPTIONS,POST", "Content-Length": "0" },
	});
}

export function wbxmlResponse(root: EasNode, extra: Record<string, string> = {}): Response {
	const body = encodeWbxml(root);
	return new Response(body, {
		status: 200,
		headers: { ...baseHeaders(), "Content-Type": WBXML_TYPE, "Content-Length": String(body.byteLength), ...extra },
	});
}

/** HTTP 200 with no body: a send that worked, or a Sync with nothing to report. */
export function emptyResponse(extra: Record<string, string> = {}): Response {
	return new Response(null, { status: 200, headers: { ...baseHeaders(), "Content-Length": "0", ...extra } });
}

export function httpError(status: number, message: string, extra: Record<string, string> = {}): Response {
	return new Response(message, {
		status,
		headers: { ...baseHeaders(), "Content-Type": "text/plain; charset=utf-8", ...extra },
	});
}

/**
 * A failure that is not specific to one command ([MS-ASCMD] 2.2.2). From 14.0
 * it is a status inside the command's top element; 12.1 gets `httpStatus`.
 */
export function commonError(
	info: Pick<EasRequestInfo, "command" | "version">,
	status: number,
	httpStatus: number,
	message: string,
): Response {
	const top = TOP_TAGS[info.command];
	if (usesHttpErrors(info.version) || !top) return httpError(httpStatus, message);
	return wbxmlResponse(el(top, [el(`${top.split(":")[0]}:Status`, String(status))]));
}

/** The common status numbers this server uses, with the HTTP code 12.1 gets. */
export const CommonStatus = {
	invalidContent: [101, 400],
	invalidWbxml: [102, 400],
	invalidXml: [103, 400],
	invalidIds: [106, 400],
	invalidMime: [107, 400],
	deviceIdInvalid: [108, 400],
	serverError: [110, 500],
	serverErrorRetry: [111, 503],
	sendQuotaExceeded: [115, 503],
	noRecipient: [119, 400],
	submissionFailed: [120, 500],
	replyFailed: [121, 500],
	attachmentTooLarge: [122, 400],
	previouslySent: [118, 200],
	accessDenied: [130, 403],
	commandNotSupported: [137, 501],
	versionNotSupported: [138, 400],
	itemNotFound: [150, 404],
	deviceInformationRequired: [165, 400],
} as const satisfies Record<string, readonly [number, number]>;

export function commonErrorFor(
	info: Pick<EasRequestInfo, "command" | "version">,
	which: keyof typeof CommonStatus,
	message: string,
): Response {
	const [status, http] = CommonStatus[which];
	return commonError(info, status, http, message);
}

// ── Request bodies ─────────────────────────────────────────────────

export class BodyTooLargeError extends Error {
	constructor(readonly limit: number) {
		super(`Request body is larger than ${limit} bytes`);
		this.name = "BodyTooLargeError";
	}
}

/**
 * Read a request body with a hard cap, undoing gzip when the client used it.
 * The cap applies to the decoded size, but the runtime may hold more than that
 * while it unpacks: only for callers whose password has been checked.
 */
export async function readBody(request: Request, maxBytes: number): Promise<Uint8Array> {
	const gzip = (request.headers.get("content-encoding") ?? "").toLowerCase().includes("gzip");
	return readCapped(request, maxBytes, gzip ? new DecompressionStream("gzip") : null);
}

/**
 * The same without undoing gzip, for routes anyone can call. Workers unpacks a
 * chunk completely before the reader sees any of it, so a small compressed body
 * would fill the memory whatever the cap says.
 */
export function readRawBody(request: Request, maxBytes: number): Promise<Uint8Array> {
	return readCapped(request, maxBytes, null);
}

async function readCapped(request: Request, maxBytes: number, unpack: DecompressionStream | null): Promise<Uint8Array> {
	const declared = Number(request.headers.get("content-length") ?? "");
	if (Number.isFinite(declared) && declared > maxBytes) throw new BodyTooLargeError(maxBytes);
	if (!request.body) return new Uint8Array(0);
	const stream = unpack ? request.body.pipeThrough(unpack) : request.body;
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > maxBytes) {
			await reader.cancel().catch(() => {});
			throw new BodyTooLargeError(maxBytes);
		}
		chunks.push(value);
	}
	if (chunks.length === 1) return chunks[0]!;
	const out = new Uint8Array(size);
	let at = 0;
	for (const chunk of chunks) {
		out.set(chunk, at);
		at += chunk.byteLength;
	}
	return out;
}

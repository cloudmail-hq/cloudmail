/**
 * Pieces the bring-your-own transports (./ses-transport.ts,
 * ./resend-transport.ts) share: the error they throw, the bounded retry
 * loop, and address formatting with header-injection checks.
 *
 * ## Two kinds of failure
 *
 * A {@link ProviderSendError} is either a definite rejection (the provider
 * said no before accepting, so nothing was sent; `E_SES_*` / `E_RESEND_*`) or
 * unconfirmed (`E_SES_UNCONFIRMED` / `E_RESEND_UNCONFIRMED`: a 5xx, a timeout,
 * a dropped connection or an unreadable success, after which the message may
 * have gone out). An unconfirmed send is never retried by the app; the
 * provider's events settle it through the `cm_send` tag the error carries.
 */

import { describeSendError, sendErrorCode } from "../../shared/send-errors";
import { SendValidationError } from "../../shared/send-validation";
import type { SendingProvider } from "../../shared/ses-sending";

export const UNCONFIRMED_CODES = ["E_SES_UNCONFIRMED", "E_RESEND_UNCONFIRMED"] as const;

/** A send the provider refused, or whose outcome is unknown. Never carries a credential. */
export class ProviderSendError extends Error {
	constructor(
		readonly code: string,
		message: string,
		readonly provider: Exclude<SendingProvider, "cloudflare">,
		/** The `cm_send` tag the request carried; events for it settle an unconfirmed send. */
		readonly sendTag: string,
		/** HTTP status of the last attempt, when there was one. */
		readonly status: number | null = null,
	) {
		super(message);
		this.name = "ProviderSendError";
	}

	get unconfirmed(): boolean {
		return (UNCONFIRMED_CODES as readonly string[]).includes(this.code);
	}
}

/** True for an error after which the message may have been sent by a provider. */
export function isUnconfirmedProviderError(error: unknown): error is ProviderSendError {
	return error instanceof ProviderSendError
		? error.unconfirmed
		: !!error &&
				typeof error === "object" &&
				(UNCONFIRMED_CODES as readonly string[]).includes(String((error as { code?: unknown }).code));
}

/**
 * Codes the provider returns BEFORE accepting a message. These mean "not sent",
 * so a retry cannot duplicate anything. Everything else is ambiguous.
 */
const DEFINITE_REJECTIONS = new Set([
	"E_VALIDATION_ERROR",
	"E_FIELD_MISSING",
	"E_TOO_MANY_RECIPIENTS",
	"E_TOO_MANY_ATTACHMENTS",
	"E_CONTENT_TOO_LARGE",
	"E_SENDER_NOT_VERIFIED",
	"E_SENDER_DOMAIN_NOT_AVAILABLE",
	"E_SENDER_DOMAIN_NOT_CONFIGURED",
	// "Domain onboarding has not finished. Retry the send later."
	"E_EMAIL_SENDING_NOT_READY",
	"E_RECIPIENT_NOT_ALLOWED",
	"E_RECIPIENT_PLAN_RESTRICTED",
	"E_RECIPIENT_SUPPRESSED",
	"E_ACCOUNT_SUSPENDED",
	"E_RATE_LIMIT_EXCEEDED",
	"E_DAILY_LIMIT_EXCEEDED",
	"E_HEADER_NOT_ALLOWED",
	"E_HEADER_USE_API_FIELD",
	"E_HEADER_VALUE_INVALID",
	"E_HEADER_VALUE_TOO_LONG",
	"E_HEADER_NAME_INVALID",
	"E_HEADERS_TOO_LARGE",
	"E_HEADERS_TOO_MANY",
	// Our own SES / Resend limit checks (shared/provider-limits.ts), before any request.
	"E_ATTACHMENT_BLOCKED",
	"E_ATTACHMENT_INVALID",
	"E_TOO_MANY_PARTS",
	// Raised by the transport layer (lib/mail-transport.ts) before any provider
	// is called: the domain's provider is unusable, so nothing was sent.
	"E_PROVIDER_NOT_CONFIGURED",
	"E_PROVIDER_NOT_IMPLEMENTED",
	"E_PROVIDER_LOOKUP_FAILED",
]);

/**
 * How to record a thrown send. `rejected`: the provider refused before
 * accepting, so a retry is safe. `unconfirmed`: it may have gone out (timeout,
 * network, 5xx, `E_DELIVERY_FAILED`, anything unknown), so it must never be
 * retried by the app itself. Pure; exported for tests.
 *
 * Used wherever the app would otherwise try again by itself: a send released
 * from approval (./held-send.ts) and a scheduled or undo-window send (the
 * mailbox's alarm). Cloudflare's reference lists the binding's codes but does
 * not say which can follow an accepted message, so only the codes that name a
 * reason the message could not be taken count as refusals.
 */
export function classifySendFailure(error: unknown): "rejected" | "unconfirmed" {
	const code = sendErrorCode(error);
	if (!code) return "unconfirmed";
	if (DEFINITE_REJECTIONS.has(code)) return "rejected";
	// SES and Resend: every `E_SES_*` / `E_RESEND_*` code is a refusal before
	// acceptance except the two unconfirmed ones (lib/provider-send.ts).
	if ((code.startsWith("E_SES_") || code.startsWith("E_RESEND_")) && !isUnconfirmedProviderError(error) &&
		!(UNCONFIRMED_CODES as readonly string[]).includes(code)) {
		return "rejected";
	}
	return "unconfirmed";
}

const HANDED_OVER = Symbol.for("cloudmail.send.handedOver");

/**
 * Mark an error as thrown by the provider call itself, at or after the moment
 * the message was handed over. A transport does this around its one call to
 * the provider. Everything thrown earlier (loading an attachment, a send
 * rule, resolving the provider, building the request) is unmarked, and so is
 * known not to be a send.
 */
export function markHandedOver<T>(error: T): T {
	if (error && typeof error === "object") {
		try {
			(error as Record<symbol, unknown>)[HANDED_OVER] = true;
		} catch {
			// A frozen error: it stays unmarked, which errs towards a retry.
		}
	}
	return error;
}

export function wasHandedOver(error: unknown): boolean {
	return !!error && typeof error === "object" && (error as Record<symbol, unknown>)[HANDED_OVER] === true;
}

/**
 * Whether a thrown send may have gone out, for a path that prepares the
 * message and calls the provider inside one `try` (a scheduled send).
 *
 * `classifySendFailure` alone would call every error without a known code
 * unclear, and a storage error while loading an attachment has no code. So an
 * error counts as unclear only when the provider was actually called: SES and
 * Resend say so with their own unconfirmed codes, and Cloudflare's transport
 * marks what its binding throws.
 */
export function mayHaveBeenSent(error: unknown): boolean {
	if (isUnconfirmedProviderError(error)) return true;
	return wasHandedOver(error) && classifySendFailure(error) === "unconfirmed";
}

/** The `cm_send` tag on a thrown provider error, if any. */
export function sendTagOf(error: unknown): string | null {
	const tag = error && typeof error === "object" ? (error as { sendTag?: unknown }).sendTag : null;
	return typeof tag === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(tag) ? tag : null;
}

/** Overridable in tests. */
export const providerSendDeps = {
	sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
	random: () => Math.random(),
	/** Per-attempt timeout. */
	timeoutMs: 15_000,
	/** At most this many retries after the first attempt. */
	maxRetries: 2,
	/**
	 * All attempts together. Many sends run after the answer to the browser, and
	 * Cloudflare ends such work after 30 seconds: what became of the message has
	 * to be written down before that.
	 */
	totalMs: 24_000,
	now: () => Date.now(),
};

/** Full-jitter backoff: `random() * min(cap, base * 2^n)` (AWS retry guidance). */
export function backoffMs(retry: number, baseMs = 1000, capMs = 20_000): number {
	return Math.floor(providerSendDeps.random() * Math.min(capMs, baseMs * 2 ** retry));
}

/** `fetch` with an abort after `timeoutMs`. Rejects with an AbortError on timeout. */
export async function fetchWithTimeout(
	fetchImpl: typeof fetch,
	input: Request | string,
	init: RequestInit = {},
	timeoutMs = providerSendDeps.timeoutMs,
): Promise<Response> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		return await fetchImpl(input, { ...init, signal: controller.signal });
	} finally {
		clearTimeout(timer);
	}
}

/** A response's text, or a rejection when it doesn't end in time: the abort above covers only its start. */
export async function textInTime(res: Response, timeoutMs = providerSendDeps.timeoutMs): Promise<string> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			res.text(),
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new DOMException("The answer did not end in time", "TimeoutError")), timeoutMs);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

// -- addresses ---------------------------------------------------------------------

const ASCII_PRINTABLE = /^[ -~]*$/;

function invalidAddress(detail: string): SendValidationError {
	return new SendValidationError("E_HEADER_VALUE_INVALID", `Invalid address: ${detail}`);
}

/** RFC 2047 encoded-word for a display name (UTF-8, base64), split at 75 characters. */
export function encodeDisplayName(name: string): string {
	if (ASCII_PRINTABLE.test(name)) {
		// A quoted-string; escape `\` and `"`.
		return `"${name.replace(/(["\\])/g, "\\$1")}"`;
	}
	const bytes = new TextEncoder().encode(name);
	const words: string[] = [];
	let i = 0;
	while (i < bytes.length) {
		let end = Math.min(i + 45, bytes.length);
		while (end < bytes.length && end > i && (bytes[end]! & 0xc0) === 0x80) end--;
		let bin = "";
		for (const b of bytes.subarray(i, end)) bin += String.fromCharCode(b);
		words.push(`=?UTF-8?B?${btoa(bin)}?=`);
		i = end;
	}
	return words.join(" ");
}

/** Punycode the domain of an address. The local part must already be 7-bit (SES rule). */
export function asciiAddress(address: string): string {
	const addr = address.trim();
	if (/[\r\n\0]/.test(addr)) throw invalidAddress("line break in an address");
	const at = addr.lastIndexOf("@");
	if (at <= 0 || at === addr.length - 1) throw invalidAddress(`'${addr.slice(0, 80)}'`);
	const local = addr.slice(0, at);
	const domain = addr.slice(at + 1);
	if (!/^[!-~]+$/.test(local) || /[<>\s,]/.test(local)) {
		throw invalidAddress(`the part before @ must be plain ASCII ('${addr.slice(0, 80)}')`);
	}
	let host = domain.toLowerCase();
	if (!/^[a-z0-9.-]+$/.test(host)) {
		try {
			host = new URL(`http://${domain}`).hostname;
		} catch {
			throw invalidAddress(`'${addr.slice(0, 80)}'`);
		}
		if (!/^[a-z0-9.-]+$/.test(host)) throw invalidAddress(`'${addr.slice(0, 80)}'`);
	}
	return `${local}@${host}`;
}

/** `Name <addr>` or `addr`, parsed; refuses line breaks anywhere. */
export function parseAddress(raw: string): { name: string | null; email: string } {
	if (/[\r\n\0]/.test(raw)) throw invalidAddress("line break in an address");
	const m = /^\s*(.*?)\s*<([^<>]+)>\s*$/.exec(raw);
	if (m) {
		const name = m[1]!.replace(/^"(.*)"$/, "$1").trim();
		return { name: name || null, email: m[2]!.trim() };
	}
	return { name: null, email: raw.trim() };
}

/** One address for a provider: ASCII address, encoded display name when there is one. */
export function formatAddress(value: string | { email: string; name?: string | null }): string {
	const { name, email } = typeof value === "string" ? parseAddress(value) : { name: value.name ?? null, email: value.email };
	if (name && /[\r\n\0]/.test(name)) throw invalidAddress("line break in a display name");
	const addr = asciiAddress(email);
	return name ? `${encodeDisplayName(name)} <${addr}>` : addr;
}

/** An address field (string, comma list or array) as a list of formatted addresses. */
export function formatAddressList(value: string | string[] | undefined | null): string[] {
	if (!value) return [];
	const list = Array.isArray(value) ? value : splitAddressList(value);
	return list.map((a) => a.trim()).filter(Boolean).map((a) => formatAddress(a));
}

/** Split a comma list, keeping commas inside quoted display names. */
function splitAddressList(value: string): string[] {
	const out: string[] = [];
	let cur = "";
	let quoted = false;
	for (const ch of value) {
		if (ch === '"') quoted = !quoted;
		if (ch === "," && !quoted) {
			out.push(cur);
			cur = "";
		} else cur += ch;
	}
	out.push(cur);
	return out;
}

/** A subject line safe for a provider: line breaks folded to spaces. */
export function oneLine(value: string): string {
	return value.replace(/[\r\n]+/g, " ");
}

/** A tag value: `[A-Za-z0-9_-]`, at most 256 characters (SES and Resend rule). */
export function tagValue(value: string): string {
	return value.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 256) || "_";
}

/** A fresh `cm_send` tag. */
export function newSendTag(): string {
	return crypto.randomUUID();
}

/** Starts the stored reason of a send whose provider gave no clear answer. */
export const UNCLEAR_SEND_PREFIX = "It is not known whether this message was sent, so it was not tried again.";

/**
 * The stored reason for a send whose provider gave no clear answer: what is
 * known, then the provider's own words. Not the friendly sentence for the
 * code, which may say "try sending again" or "the server refused it", the
 * two things that are not known here.
 */
export function describeUnclearSend(error: unknown): string {
	// SES and Resend word their own unconfirmed answers.
	if (isUnconfirmedProviderError(error)) return describeSendError(error);
	const code = sendErrorCode(error);
	const raw =
		error && typeof error === "object" && typeof (error as { message?: unknown }).message === "string"
			? (error as { message: string }).message.trim()
			: "";
	const words = (code ? raw.replace(new RegExp(`^${code}\\s*[:\\-]?\\s*`), "") : raw).trim();
	const said = words ? `The sending service answered: ${words.slice(0, 240)}` : "The sending service gave no answer.";
	return `${UNCLEAR_SEND_PREFIX} ${said}${code ? ` (${code})` : ""}`;
}

/** The reason to store and show for a send that threw, whichever way it ended. */
export function describeFailedSend(error: unknown): string {
	return mayHaveBeenSent(error) ? describeUnclearSend(error) : describeSendError(error);
}

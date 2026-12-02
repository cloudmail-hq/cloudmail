/**
 * Signing a mail app in.
 *
 * A mail app sends `Authorization: Basic` on every request: the mailbox
 * address and an app password (`shared/app-passwords.ts`). It cannot do a
 * passkey, a two-factor prompt or a cookie, so this is the whole sign-in.
 *
 * What the credential reaches is fixed here, once, for every command:
 *
 * - the account's own grant on the mailbox, narrowed to the mail scopes
 *   (read, send, draft, organise) and to the one mailbox the app password
 *   names. It never carries settings, rules, delegates or admin authority;
 * - the user name must be that mailbox's address. An app password typed
 *   against another address is refused, so a phone can never show one
 *   mailbox's mail under another's name.
 *
 * Validations are cached per isolate through the same `AuthCache` sessions
 * and API tokens use, so revoking an app password, changing the account
 * password, or switching app passwords off takes effect within seconds.
 */

import { parseAppPassword } from "../../../shared/app-passwords";
import { MAIL_SCOPES } from "../../../shared/token-scopes";
import { resolveAuthMode } from "../../auth/config";
import { sha256Hex } from "../../auth/crypto";
import { principalForUser, type AuthDeps } from "../../auth/middleware";
import { authLimit } from "../../auth/ratelimit";
import type { AppPasswordInfo, AuthUser } from "../../auth/types";
import type { Env } from "../../types";
import { canDo, normalizeAddress, type Principal } from "../authz";
import { LicenceUnavailableError, isLicenceLocked } from "../licence";
import { baseHeaders } from "./http";

export interface EasIdentity {
	user: AuthUser;
	appPassword: AppPasswordInfo;
	/** The mailbox this credential reaches, lower-case. */
	mailboxId: string;
	/** The account's authority, narrowed to mail in that one mailbox. */
	principal: Principal;
}

export type EasAuthResult = { ok: true; identity: EasIdentity } | { ok: false; response: Response };

const REALM = 'Basic realm="Mail", charset="UTF-8"';

function refuse(status: number, message: string, extra: Record<string, string> = {}): EasAuthResult {
	return {
		ok: false,
		response: new Response(message, {
			status,
			headers: { ...baseHeaders(), "Content-Type": "text/plain; charset=utf-8", ...extra },
		}),
	};
}

/** One answer for every failed sign-in, so it says nothing about which part was wrong. */
function unauthorized(): EasAuthResult {
	return refuse(401, "Sign in with the mailbox address and an app password.", { "WWW-Authenticate": REALM });
}

/** `Authorization: Basic …` as a user name and password. Null when absent or malformed. */
export function parseBasicAuth(header: string | null | undefined): { username: string; password: string } | null {
	if (!header || header.length > 2048) return null;
	const match = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(header);
	if (!match) return null;
	let decoded: string;
	try {
		const bin = atob(match[1]!);
		const bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
		decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
	} catch {
		return null;
	}
	const at = decoded.indexOf(":");
	if (at <= 0) return null;
	return { username: decoded.slice(0, at), password: decoded.slice(at + 1) };
}

/**
 * The address a mail app means by its user name. Some send `DOMAIN\user` or
 * a leading backslash; the part after the last backslash is the address.
 */
export function usernameAddress(username: string): string {
	const bare = username.slice(username.lastIndexOf("\\") + 1).trim();
	return normalizeAddress(bare);
}

/**
 * Addresses refused for a minute after too many failed sign-ins, so a client
 * sending a wrong password in a loop stops reaching the account store. Per
 * isolate; the rate limiter binding it mirrors is what counts the failures.
 */
const blockedUntil = new Map<string, number>();
const BLOCK_MS = 60_000;
const MAX_BLOCKED = 5_000;

/** For tests. */
export function clearEasAuthBlocks(): void {
	blockedUntil.clear();
}

async function noteFailure(env: Env, ip: string, now: number): Promise<void> {
	if (await authLimit(env, `eas:${ip}`)) return;
	if (blockedUntil.size >= MAX_BLOCKED) {
		const oldest = blockedUntil.keys().next().value;
		if (oldest !== undefined) blockedUntil.delete(oldest);
	}
	blockedUntil.set(ip, now + BLOCK_MS);
}

export interface EasAuthInput {
	env: Env;
	deps: AuthDeps;
	authorization: string | null | undefined;
	ip: string | null;
	userAgent: string | null;
	waitUntil?: (promise: Promise<unknown>) => void;
}

type Validation = { user: AuthUser; appPassword: AppPasswordInfo };

/** Check the credential a mail app sent and work out what it may reach. */
export async function authenticateEas(input: EasAuthInput): Promise<EasAuthResult> {
	const { env, deps } = input;
	// Access mode has no accounts of its own, so there is nothing to sign in to.
	if (resolveAuthMode(env) === "access") {
		return refuse(404, "Mail app access needs the built-in sign-in, which this deployment does not use.");
	}
	const now = (deps.now ?? Date.now)();
	const ip = input.ip ?? "unknown";

	const basic = parseBasicAuth(input.authorization);
	if (!basic) return unauthorized();
	const parsed = parseAppPassword(basic.password);
	// Not an app password at all (an account password typed by mistake, say):
	// refused without asking the store, and never compared against anything.
	if (!parsed) {
		await noteFailure(env, ip, now);
		return unauthorized();
	}

	const blocked = blockedUntil.get(ip);
	if (blocked !== undefined) {
		if (blocked > now) {
			return refuse(503, "Too many failed sign-ins. Try again in a minute.", { "Retry-After": "60" });
		}
		blockedUntil.delete(ip);
	}

	const store = deps.getStore(env);
	const cache = deps.authCache;
	const secretHash = await sha256Hex(parsed.secret);
	// The secret's hash is in the key, so a wrong secret for a real id misses.
	const key = `ap:${parsed.id}:${secretHash}:${ip}`;

	let validation: Validation | null = null;
	const view = cache && typeof store.getAuthEpoch === "function" ? cache.epochView() : null;
	if (cache && view) {
		if (view.stale) {
			const refresh = cache.refreshEpoch(() => store.getAuthEpoch!());
			input.waitUntil?.(refresh);
		}
		validation = cache.get<Validation>(key, view.epoch);
	}
	if (!validation) {
		const attempt = cache ? { generation: cache.generation, sentAt: cache.clock() } : null;
		const result = await store.validateAppPassword(parsed.id, secretHash, now, input.ip, input.userAgent);
		if (!result) {
			await noteFailure(env, ip, now);
			return unauthorized();
		}
		validation = { user: result.user, appPassword: result.appPassword };
		if (cache && attempt && typeof result.epoch === "number") {
			cache.noteEpoch(result.epoch, attempt.sentAt, attempt.generation);
			cache.set(key, validation, result.epoch, attempt.generation, attempt.sentAt, null);
		}
	}

	const mailboxId = normalizeAddress(validation.appPassword.mailbox);
	if (usernameAddress(basic.username) !== mailboxId) {
		await noteFailure(env, ip, now);
		return unauthorized();
	}

	try {
		if (await isLicenceLocked(env)) {
			return refuse(403, "This deployment has no valid licence, so mail app access is paused.");
		}
	} catch (e) {
		if (e instanceof LicenceUnavailableError) return refuse(503, "Try again shortly.", { "Retry-After": "30" });
		throw e;
	}

	// The mailbox may have been deleted, or the account's access to it removed,
	// since the app password was made. Checked on every request, like a session.
	if ((await env.BUCKET.head(`mailboxes/${mailboxId}.json`)) === null) {
		return refuse(403, "This mailbox is no longer available.");
	}
	const base = await principalForUser(env, validation.user);
	const principal: Principal = {
		...base,
		token: { id: `ap:${validation.appPassword.id}`, scopes: [...MAIL_SCOPES], mailboxes: [mailboxId] },
		credential: {
			method: "app_password",
			appPasswordId: validation.appPassword.id,
			appPasswordName: validation.appPassword.name,
			sendAuto: false,
		},
	};
	if (!canDo(principal, mailboxId, "read")) {
		return refuse(403, "This account can no longer open this mailbox.");
	}
	return { ok: true, identity: { user: validation.user, appPassword: validation.appPassword, mailboxId, principal } };
}

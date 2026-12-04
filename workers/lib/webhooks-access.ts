/**
 * Whether a webhook endpoint's owner still holds the authority it needs.
 *
 * An endpoint sends a mailbox's mail to a URL its owner chose. If that person
 * is later removed from the mailbox, or an administrator is demoted, the
 * endpoint must stop: otherwise a removed member keeps reading `support@`
 * through their own server. So the webhook object asks this before every
 * attempt (the first one included, which enqueueing starts at once) and
 * before a manual retry. The test button sends sample data and is not checked.
 *
 * The question is the same one the API asks a person managing the endpoint
 * (`canManageEndpoint`), against the owner's grant as it is now. Being an
 * administrator when the endpoint was created counts for nothing once that
 * role is gone. A token's narrowing is not part of it: the endpoint runs on
 * the account, not on the token that created it.
 *
 * Three answers. `lost` pauses the endpoint until an administrator adopts it.
 * `unknown` (R2 or the AuthDO could not be read) holds the delivery for a few
 * minutes and asks again; a transient failure must never pause anything.
 */

import type { Env } from "../types";
import { isDevBypass, resolveAuthMode } from "../auth/config";
import { resolvePrincipalFor, type AccessIdentity, type Principal } from "./authz";
import { pushRpc } from "./push";
import { canManageEndpoint } from "./webhooks";
import type { EndpointOwner } from "./webhooks-store";

export type OwnerVerdict = "ok" | "lost" | "unknown";

/** How long an `ok` verdict is reused. Grant writes do not bump the auth epoch, so this is time based. */
export const OWNER_CHECK_TTL_MS = 60_000;

/** How long a delivery waits when the owner's authority could not be read. */
export const OWNER_CHECK_RETRY_MS = 5 * 60_000;

/** A principal with no authority at all, for a disabled account. */
function nobody(identity: AccessIdentity): Principal {
	return { identity, role: "member", mailboxes: [], access: [], enforced: true, developmentBypass: false };
}

export interface OwnerCheckDeps {
	/** Replaces the R2 grant read and the AuthDO account lookup (tests). */
	principalFor?: (identity: AccessIdentity | null) => Promise<Principal>;
	isDev?: boolean;
}

/** The authority `identity` holds right now. Throws when it cannot be read. */
async function currentPrincipal(env: Env, identity: AccessIdentity | null, deps: OwnerCheckDeps): Promise<Principal> {
	if (deps.principalFor) return deps.principalFor(identity);
	const passwordMode = resolveAuthMode(env) === "password";
	const developmentBypass = isDevBypass(env, deps.isDev ?? import.meta.env?.DEV === true);
	let isOwner = false;
	if (identity?.kind === "user" && passwordMode) {
		const rpc = pushRpc(env);
		if (!rpc) throw new Error("auth store unavailable");
		const flags = await rpc.pushAccountFlags(identity.id);
		if (flags.disabled) return nobody(identity);
		isOwner = flags.isOwner;
	}
	return resolvePrincipalFor({
		adminEmailsRaw: env.ADMIN_EMAILS,
		bucket: env.BUCKET,
		identity,
		developmentBypass,
		forceEnforced: passwordMode,
		extraAdminEmails: isOwner && identity ? [identity.id] : [],
	});
}

/**
 * Whether `owner` may still hold an endpoint covering `mailboxes`.
 *
 * An endpoint with no recorded owner was created where nobody is identified
 * (an unenforced deployment, local development); it is judged as nobody, which
 * those deployments treat as an administrator and every other one refuses. An
 * owner stored before its kind was recorded is tried as a person, then as a
 * service token.
 */
export async function checkEndpointOwner(
	env: Env,
	owner: EndpointOwner,
	mailboxes: string[] | null,
	deps: OwnerCheckDeps = {},
): Promise<OwnerVerdict> {
	try {
		if (!owner.id) {
			return canManageEndpoint(await currentPrincipal(env, null, deps), mailboxes) ? "ok" : "lost";
		}
		const kinds: AccessIdentity["kind"][] = owner.kind ? [owner.kind] : ["user", "service"];
		for (const kind of kinds) {
			const principal = await currentPrincipal(env, { kind, id: owner.id, subject: null }, deps);
			if (canManageEndpoint(principal, mailboxes)) return "ok";
		}
		return "lost";
	} catch (e) {
		console.error("webhook owner check failed:", (e as Error).message);
		return "unknown";
	}
}

/**
 * Remembers `ok` verdicts for {@link OWNER_CHECK_TTL_MS}, keyed on the owner
 * and the mailbox list, so a busy endpoint costs one grant read a minute. A
 * changed owner or mailbox list is a new key. `lost` is not cached: it pauses
 * the endpoint, which is stored.
 */
export class OwnerCheckCache {
	private readonly ok = new Map<string, number>();

	constructor(
		private readonly check: (owner: EndpointOwner, mailboxes: string[] | null) => Promise<OwnerVerdict>,
		private readonly ttlMs = OWNER_CHECK_TTL_MS,
	) {}

	async verdict(owner: EndpointOwner, mailboxes: string[] | null, now: number): Promise<OwnerVerdict> {
		const key = JSON.stringify([owner.kind, owner.id, mailboxes]);
		const at = this.ok.get(key);
		if (at !== undefined && now - at < this.ttlMs) return "ok";
		const result = await this.check(owner, mailboxes);
		if (result === "ok") this.ok.set(key, now);
		else this.ok.delete(key);
		if (this.ok.size > 500) {
			// Drop what has expired first, so one busy run does not re-check every owner at once.
			for (const [k, at] of this.ok) if (now - at >= this.ttlMs) this.ok.delete(k);
			if (this.ok.size > 500) this.ok.clear();
		}
		return result;
	}
}

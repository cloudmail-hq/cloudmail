/**
 * Worker-side helpers for mailbox looks: the AuthDO stub, where the picture is
 * kept, and the shape the API returns. The rules are in `shared/mailbox-look.ts`.
 */

import type { Env } from "../types";
import type { MailboxLook, MailboxLookPatch } from "../../shared/mailbox-look";
import { listAllKeys } from "./r2";
import type { LookWriteResult, StoredLook } from "./mailbox-look-store";

export interface LookRpc {
	listLooks(): Promise<Record<string, StoredLook>>;
	getLook(mailbox: string): Promise<StoredLook>;
	updateLook(mailbox: string, patch: MailboxLookPatch, now: number): Promise<LookWriteResult>;
	setLookImage(mailbox: string, image: { type: string; version: string }, now: number): Promise<LookWriteResult & { ok: true }>;
	deleteLook(mailbox: string): Promise<void>;
	listDomainLooks(): Promise<Record<string, StoredLook>>;
}

export function lookRpc(env: Env): LookRpc | null {
	const ns = (env as unknown as { AUTH_STORE?: DurableObjectNamespace }).AUTH_STORE;
	if (!ns) return null;
	return ns.get(ns.idFromName("global")) as unknown as LookRpc;
}

export const lookImagePrefix = (mailbox: string) => `mailbox-looks/${mailbox.toLowerCase()}/`;

/**
 * One object per upload. With one shared key, a reader could store the new
 * picture's bytes under the old picture's URL, which is cached for good.
 */
export const lookImageKey = (mailbox: string, version: string) => `${lookImagePrefix(mailbox)}${version}`;

/** What clients see. Null when nothing was chosen, so the list stays small. */
export function publicLook(mailbox: string, look: StoredLook | undefined): MailboxLook | null {
	if (!look || (look.kind === "auto" && !look.name && !look.color)) return null;
	const { image, ...rest } = look;
	return {
		...rest,
		imageUrl:
			look.kind === "image" && image
				? `/api/v1/mailboxes/${encodeURIComponent(mailbox)}/look/image?v=${encodeURIComponent(image.version)}`
				: null,
	};
}

/**
 * Every look, or none when they can't be read: a missing picture must never
 * stop the mailbox list from loading.
 */
export async function allLooks(env: Env): Promise<Record<string, StoredLook>> {
	try {
		return (await lookRpc(env)?.listLooks()) ?? {};
	} catch (e) {
		console.error("Mailbox looks unavailable:", (e as Error).message);
		return {};
	}
}

/**
 * Every domain look, keyed by `domain:<hostname>`, or none: a missing one
 * must never stop the domain list from loading.
 */
export async function allDomainLooks(env: Env): Promise<Record<string, StoredLook>> {
	try {
		return (await lookRpc(env)?.listDomainLooks()) ?? {};
	} catch (e) {
		console.error("Domain looks unavailable:", (e as Error).message);
		return {};
	}
}

/** Remove a deleted mailbox's look, so a re-created address starts fresh. */
export async function forgetLook(env: Env, mailbox: string): Promise<void> {
	await lookRpc(env)?.deleteLook(mailbox);
	const keys = await listAllKeys(env.BUCKET, lookImagePrefix(mailbox));
	for (let i = 0; i < keys.length; i += 1000) await env.BUCKET.delete(keys.slice(i, i + 1000));
}

/**
 * Delete the picture a write replaced, and only that one: deleting "all but
 * mine" would take the picture of an upload that ran at the same time.
 */
export async function deleteReplaced(env: Env, mailbox: string, version: string | null): Promise<void> {
	if (!version) return;
	try {
		await env.BUCKET.delete(lookImageKey(mailbox, version));
	} catch (e) {
		console.error("Old mailbox picture kept:", (e as Error).message);
	}
}

// ── domain looks ────────────────────────────────────────────────────────────

/**
 * A domain's own picture and colour, stored in the same table as the looks of
 * its mailboxes under the key `domain:<hostname>`. It fills in where a product
 * sets no logo or accent; a product's choice always wins.
 */
export const domainLookKey = (hostname: string) => `domain:${hostname.toLowerCase()}`;

export const isDomainLookKey = (key: string) => key.startsWith("domain:");

/** What clients see for a domain, or null when nothing was chosen. */
export function publicDomainLook(hostname: string, look: StoredLook | undefined): MailboxLook | null {
	if (!look || (look.kind === "auto" && !look.name && !look.color)) return null;
	const { image, ...rest } = look;
	return {
		...rest,
		// A domain has no internal name: that field is a mailbox's.
		name: null,
		imageUrl:
			look.kind === "image" && image
				? `/api/v1/domains/${encodeURIComponent(hostname.toLowerCase())}/look/image?v=${encodeURIComponent(image.version)}`
				: null,
	};
}

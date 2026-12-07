/**
 * The deployment's directory: every mailbox and group address on a domain it
 * serves, with display names.
 *
 * It appears as a read-only "Directory" address book over CardDAV, feeds
 * ActiveSync's ResolveRecipients and GAL search, and suggests recipients in
 * the composer. Everyone who can sign in to a mailbox here can see it: the
 * addresses are the deployment's own, the same list an Exchange or Google
 * Workspace directory shows colleagues.
 *
 * Built from R2 (mailbox settings, for the display name) and the AuthDO
 * (groups), and cached per isolate for a minute.
 */

import { directoryVCard } from "../../shared/vcard";
import type { Env } from "../types";
import { listMailboxes } from "./email-helpers";
import { readMailboxSettings } from "./triage";
import { domainOfAddress, isDomainAllowed } from "./zones";

export interface DirectoryEntry {
	/** Stable id: the address. */
	uid: string;
	address: string;
	name: string;
	kind: "mailbox" | "group";
}

const TTL_MS = 60_000;
/** Mailboxes whose settings are read for a name; past this the address stands in. */
const MAX_NAMED = 500;

let cached: { at: number; entries: DirectoryEntry[]; key: string } | null = null;

/** For tests. */
export function clearDirectoryCache(): void {
	cached = null;
}

interface GroupSource {
	listGroups(): Promise<{ address: string; name: string }[]>;
}

function groupStore(env: Env): GroupSource | null {
	const ns = env.AUTH_STORE as unknown as DurableObjectNamespace | undefined;
	if (!ns) return null;
	return ns.get(ns.idFromName("global")) as unknown as GroupSource;
}

export async function loadDirectory(env: Env, now = Date.now(), groups: GroupSource | null = groupStore(env)): Promise<DirectoryEntry[]> {
	const key = String(env.DOMAINS ?? "");
	if (cached && cached.key === key && now - cached.at < TTL_MS) return cached.entries;
	const mailboxes = (await listMailboxes(env.BUCKET)).filter((m) => isDomainAllowed(env, domainOfAddress(m.email)));
	const entries: DirectoryEntry[] = [];
	const named = await Promise.all(
		mailboxes.map(async (m, i) => {
			if (i >= MAX_NAMED) return "";
			const settings = await readMailboxSettings(env, m.id);
			return settings.fromName?.trim() ?? "";
		}),
	);
	mailboxes.forEach((m, i) => entries.push({ uid: m.email, address: m.email, name: named[i] || "", kind: "mailbox" }));
	try {
		for (const g of (await groups?.listGroups()) ?? []) {
			if (isDomainAllowed(env, domainOfAddress(g.address))) {
				entries.push({ uid: g.address, address: g.address, name: g.name || "", kind: "group" });
			}
		}
	} catch (e) {
		console.error("Directory: groups unavailable:", (e as Error).message);
	}
	entries.sort((a, b) => (a.name || a.address).localeCompare(b.name || b.address));
	cached = { at: now, entries, key };
	return entries;
}

/** Entries whose name or address contains `query`, case-insensitive. */
export function searchDirectory(entries: DirectoryEntry[], query: string, limit: number): DirectoryEntry[] {
	const q = query.trim().toLowerCase();
	if (!q) return entries.slice(0, limit);
	return entries.filter((e) => e.address.includes(q) || e.name.toLowerCase().includes(q)).slice(0, limit);
}

/** The entry for one address, or null. */
export function directoryEntry(entries: DirectoryEntry[], address: string): DirectoryEntry | null {
	const a = address.trim().toLowerCase();
	return entries.find((e) => e.address === a) ?? null;
}

/** A directory entry as a vCard and its etag. */
export function directoryCard(entry: DirectoryEntry): { vcard: string; etag: string; name: string } {
	const vcard = directoryVCard(entry);
	let h = 0;
	for (let i = 0; i < vcard.length; i += 1) h = (Math.imul(h, 31) + vcard.charCodeAt(i)) | 0;
	return { vcard, etag: `"d${(h >>> 0).toString(16)}"`, name: `${entry.address}.vcf` };
}

/**
 * A sync token for the directory: a hash of what it holds, since it has no
 * counter of its own. A client holding an older token is told to start over
 * (RFC 6578 §3.2), which for a list this size is a cheap full sync.
 */
export function directoryToken(entries: DirectoryEntry[]): string {
	let h = 0;
	for (const e of entries) {
		const s = `${e.address}|${e.name}|${e.kind};`;
		for (let i = 0; i < s.length; i += 1) h = (Math.imul(h, 31) + s.charCodeAt(i)) | 0;
	}
	return `d${(h >>> 0).toString(16)}-${entries.length}`;
}

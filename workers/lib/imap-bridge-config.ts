/**
 * IMAP access for desktop mail apps: the deployment-wide switch and the
 * bridge's key. See `docs/imap.md`.
 *
 * IMAP needs a long-lived TCP server, which a Worker alone cannot be (no TLS
 * server on an inbound socket). So it is a separate small program, the IMAP
 * bridge (`bridge/`), that a customer runs on a server or as a Cloudflare
 * Container. The bridge speaks IMAP to mail apps and calls this Worker's
 * `/imap-bridge/v1/*` routes with each app's own app password.
 *
 * Off by default. An administrator turns it on in Settings → Mail apps, which
 * makes the bridge key and shows the steps to run the bridge. While it is off
 * every bridge route answers 404, so a deployment that never uses IMAP
 * exposes nothing new.
 *
 * The bridge key is a second check on top of the app password: the bridge
 * sends it in `X-Cloudmail-Bridge-Key`, so an app password alone, sent from
 * anywhere else, cannot reach these routes. Only its SHA-256 is stored; the
 * key is shown once, when it is made.
 */

import { sha256Hex } from "../auth/crypto";

export const IMAP_BRIDGE_CONFIG_KEY = "config/imap-bridge.json";

export interface ImapBridgeConfig {
	enabled: boolean;
	/** SHA-256 hex of the bridge key, or null before one is made. */
	keyHash: string | null;
	/** When the key was made, ms. */
	keyCreatedAt: number | null;
	/** The host name mail apps connect to, shown in Settings and the setup profile. */
	host: string | null;
	/** IMAPS port, 993 unless the bridge listens elsewhere. */
	port: number;
	updatedAt: number | null;
}

export const DEFAULT_IMAP_BRIDGE_CONFIG: ImapBridgeConfig = {
	enabled: false,
	keyHash: null,
	keyCreatedAt: null,
	host: null,
	port: 993,
	updatedAt: null,
};

/** A host name a mail app can be pointed at: letters, digits, dots and dashes, no scheme or port. */
export function validImapHost(value: string): boolean {
	return /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(value);
}

function normalize(raw: unknown): ImapBridgeConfig {
	const v = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
	const port = Number(v.port);
	return {
		enabled: v.enabled === true,
		keyHash: typeof v.keyHash === "string" && /^[0-9a-f]{64}$/.test(v.keyHash) ? v.keyHash : null,
		keyCreatedAt: typeof v.keyCreatedAt === "number" ? v.keyCreatedAt : null,
		host: typeof v.host === "string" && validImapHost(v.host) ? v.host.toLowerCase() : null,
		port: Number.isInteger(port) && port > 0 && port < 65536 ? port : 993,
		updatedAt: typeof v.updatedAt === "number" ? v.updatedAt : null,
	};
}

/** Per isolate, so the hot path (every IMAP command) does not read R2 each time. */
const CACHE_MS = 15_000;
let cached: { at: number; bucket: object; value: ImapBridgeConfig } | null = null;

export function clearImapBridgeConfigCache(): void {
	cached = null;
}

/** `fresh` skips this isolate's cache: the admin screen reads what is stored. */
export async function readImapBridgeConfig(
	bucket: R2Bucket,
	options: { fresh?: boolean; now?: number } = {},
): Promise<ImapBridgeConfig> {
	const now = options.now ?? Date.now();
	if (!options.fresh && cached && cached.bucket === bucket && now - cached.at < CACHE_MS) return cached.value;
	let value = DEFAULT_IMAP_BRIDGE_CONFIG;
	const obj = await bucket.get(IMAP_BRIDGE_CONFIG_KEY);
	if (obj) {
		try {
			value = normalize(await obj.json());
		} catch (e) {
			console.error("Unreadable IMAP bridge config, treating IMAP as off:", (e as Error).message);
		}
	}
	cached = { at: now, bucket, value };
	return value;
}

export async function writeImapBridgeConfig(bucket: R2Bucket, value: ImapBridgeConfig): Promise<ImapBridgeConfig> {
	const clean = normalize(value);
	await bucket.put(IMAP_BRIDGE_CONFIG_KEY, JSON.stringify(clean));
	clearImapBridgeConfigCache();
	return clean;
}

/** A new bridge key: `cmb_` and 40 base32 characters (200 random bits). */
export function generateBridgeKey(random: (b: Uint8Array) => Uint8Array = (b) => crypto.getRandomValues(b)): string {
	const alphabet = "abcdefghijklmnopqrstuvwxyz234567";
	const bytes = random(new Uint8Array(40));
	let out = "cmb_";
	for (const b of bytes) out += alphabet[b & 31];
	return out;
}

/** Constant-time compare of two hex strings of the same length. */
function sameHex(a: string, b: string): boolean {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return diff === 0;
}

/** Whether a presented bridge key matches the stored one. False when IMAP is off or no key exists. */
export async function bridgeKeyMatches(config: ImapBridgeConfig, presented: string | null | undefined): Promise<boolean> {
	if (!config.enabled || !config.keyHash) return false;
	if (typeof presented !== "string" || !/^cmb_[a-z2-7]{40}$/.test(presented)) return false;
	return sameHex(await sha256Hex(presented), config.keyHash);
}

/** What the admin API and Settings show: never the hash. */
export function publicImapBridgeConfig(config: ImapBridgeConfig) {
	return {
		enabled: config.enabled,
		hasKey: config.keyHash !== null,
		keyCreatedAt: config.keyCreatedAt,
		host: config.host,
		port: config.port,
		updatedAt: config.updatedAt,
	};
}

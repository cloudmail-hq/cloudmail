/**
 * App passwords: the credential a phone or desktop mail app signs in with.
 *
 * A mail app cannot do a passkey or a two-factor prompt. It sends an address
 * and a password on every request (HTTP Basic, over TLS). So the password it
 * holds is not the account password: it is a random one, made in Settings,
 * that reaches one mailbox's mail and nothing else, and can be revoked on its
 * own. See `workers/lib/eas/` for what accepts it.
 *
 * ## Format
 *
 * 24 characters from a 31-character alphabet, shown in groups of four:
 *
 *     k7mq-2xdn-p4wv-8hcr-t6yb-3fjz
 *
 * The first 8 are the public id (about 40 bits, the lookup key). The last 16
 * are the secret (about 79 bits), stored only as a SHA-256 hash. That many
 * random bits cannot be guessed online or brute-forced from a leaked hash, so
 * no slow hash is needed.
 *
 * The alphabet has no `0 o 1 l i` so a password read off one screen and typed
 * into another survives. Input is normalised before it is parsed: case, spaces
 * and dashes do not matter.
 *
 * Pure module, used by the Worker and the settings screen.
 */

/** 31 characters: digits and lowercase letters without `0 1 i l o`. */
export const APP_PASSWORD_ALPHABET = "23456789abcdefghjkmnpqrstuvwxyz";

/** Characters in the public id. */
export const APP_PASSWORD_ID_LENGTH = 8;
/** Characters in the secret. */
export const APP_PASSWORD_SECRET_LENGTH = 16;
/** Total characters, without separators. */
export const APP_PASSWORD_LENGTH = APP_PASSWORD_ID_LENGTH + APP_PASSWORD_SECRET_LENGTH;

/** Most app passwords one account may hold at a time. */
export const APP_PASSWORDS_PER_USER = 20;

/** Longest name a person may give one ("iPhone", "Work laptop"). */
export const APP_PASSWORD_NAME_MAX = 60;

const ALPHABET_SET: ReadonlySet<string> = new Set(APP_PASSWORD_ALPHABET);

export interface ParsedAppPassword {
	/** The public id: what the row is looked up by. */
	id: string;
	/** The secret half. Hash it; never store or log it. */
	secret: string;
}

/**
 * Make a new app password. `random` fills a byte array (pass
 * `crypto.getRandomValues.bind(crypto)`), so tests can make it deterministic.
 *
 * Rejection sampling over bytes: a byte above 247 is discarded, because 248 is
 * the largest multiple of the alphabet's length that fits, and taking the rest
 * modulo the length would favour the first characters.
 */
export function generateAppPassword(random: (bytes: Uint8Array) => Uint8Array): ParsedAppPassword & { raw: string } {
	const size = APP_PASSWORD_ALPHABET.length;
	const limit = 256 - (256 % size);
	let raw = "";
	while (raw.length < APP_PASSWORD_LENGTH) {
		const bytes = random(new Uint8Array(APP_PASSWORD_LENGTH * 2));
		for (const byte of bytes) {
			if (byte >= limit) continue;
			raw += APP_PASSWORD_ALPHABET[byte % size];
			if (raw.length === APP_PASSWORD_LENGTH) break;
		}
	}
	return { raw, id: raw.slice(0, APP_PASSWORD_ID_LENGTH), secret: raw.slice(APP_PASSWORD_ID_LENGTH) };
}

/** `k7mq2xdn…` as `k7mq-2xdn-…`, for showing once after it is made. */
export function formatAppPassword(raw: string): string {
	return raw.match(/.{1,4}/g)?.join("-") ?? raw;
}

/**
 * Read what a mail app sent as its password. Null when it is not an app
 * password at all (wrong length or a character outside the alphabet), which
 * is also what an account password typed by mistake comes out as.
 */
export function parseAppPassword(input: string | null | undefined): ParsedAppPassword | null {
	if (typeof input !== "string") return null;
	// Bounded before any work: this runs on unauthenticated input.
	if (input.length > APP_PASSWORD_LENGTH * 3) return null;
	const raw = input.replace(/[\s-]/g, "").toLowerCase();
	if (raw.length !== APP_PASSWORD_LENGTH) return null;
	for (const ch of raw) if (!ALPHABET_SET.has(ch)) return null;
	return { id: raw.slice(0, APP_PASSWORD_ID_LENGTH), secret: raw.slice(APP_PASSWORD_ID_LENGTH) };
}

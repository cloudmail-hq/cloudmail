/**
 * Names from before the product was called cloudmail.
 *
 * Deployments made before the rename stored data and sent mail under these
 * names, so the code still reads them. New data is written under the
 * cloudmail name defined next to each writer, and the reader accepts both.
 * Three kinds of name are still written or sent, each for the reason given
 * at its entry: the key labels, the events grant header and the webhook
 * header prefix. This is the only
 * source file that spells the old names out, and the
 * template build (scripts/build-template.mjs) fails if the old name turns up
 * anywhere else.
 *
 * Each entry says where the old name lives:
 *   stored   in a database row, a browser, or a file a user downloaded
 *   sent     in mail or a request that an older build may still produce
 *
 * An entry can go once no deployment can still hold or receive the old form.
 * For the key labels that means never, short of re-encrypting every row.
 */

/** The old name itself, for the tests that check it is absent from output. */
export const LEGACY_NAME = "tapetide";

// ── Key labels (stored) ─────────────────────────────────────────────
// HKDF `info` strings. A secret encrypted under one of these can only be
// decrypted with the same label, so they stay readable for as long as such
// a row can exist. Each has a cloudmail successor that is already read.
// New secrets are still encrypted under these until a later release, for
// the reasons at `keyLabels` in workers/auth/crypto.ts.

/** Two-factor (TOTP) seeds. */
export const LEGACY_TOTP_INFO = "tapetide-totp-v1";
/** The Cloudflare API token from Settings → Cloudflare connection. */
export const LEGACY_CF_CONNECTION_INFO = "tapetide/cf-connection/v1";
/** Per-domain sending credentials (Amazon SES, Resend). */
export const LEGACY_DOMAIN_SENDING_INFO = "tapetide/domain-sending/v1";
/** AI provider keys and secret headers. */
export const LEGACY_AI_PROVIDER_KEY_INFO = "tapetide-ai-provider-v1";
/** The IMAP password of a running mail import. */
export const LEGACY_IMPORT_IMAP_INFO = "tapetide-import-imap-v1";

// ── Signatures (sent) ───────────────────────────────────────────────

/**
 * HMAC context of image-proxy URLs. A page rendered by the previous build
 * holds URLs signed with it for up to two days.
 */
export const LEGACY_IMAGE_PROXY_CONTEXT = "tapetide-image-proxy:v2:";

// ── Headers ─────────────────────────────────────────────────────────

/**
 * Sent: the loop marker on forwarded mail. A deployment on an older build
 * still adds it, and a forwarding loop between the two must still stop.
 */
export const LEGACY_FORWARDED_HEADER = "X-Tapetide-Forwarded-For";
/**
 * Stored: written into .mbox exports by older builds, so a message imported
 * from one carries them. Dropped on export like their cloudmail successors.
 */
export const LEGACY_MBOX_FOLDER_HEADER = "X-Tapetide-Folder";
export const LEGACY_MBOX_ATTACHMENT_HEADER = "X-Tapetide-Attachment";
/**
 * Sent, inside one deployment: the Worker's grant to its events Durable
 * Object. Still sent beside the new name, and still read, for the minutes
 * after a deploy when the two run different versions
 * (workers/lib/events.ts).
 */
export const LEGACY_EVENTS_GRANT_HEADER = "x-tapetide-events-grant";

/**
 * Sent: the prefix the headers on a webhook delivery had before 1.3.0. Every
 * delivery carries its values under the cloudmail prefix and under this one
 * (workers/lib/webhooks-deliver.ts), because receivers written for an older
 * build read these names. The SDKs read only the cloudmail names.
 */
export const LEGACY_WEBHOOK_HEADER_PREFIX = "X-Tapetide-";

// ── Browser storage (stored) ────────────────────────────────────────

/** localStorage: "the setup banner was dismissed in this browser". */
export const LEGACY_ONBOARDING_DISMISS_KEY = "tapetide:onboarding-dismissed";

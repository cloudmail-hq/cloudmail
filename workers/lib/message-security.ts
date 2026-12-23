/**
 * Security fields added to messages on the way out of the read endpoints.
 *
 * - `warnings`: the stored reader warnings, parsed, so API and MCP clients get
 *   an array rather than a JSON string. Always present on received mail.
 * - `image_proxy`: raw `<img src>` → signed `/img/` path for every remote image
 *   in the body, which the reading pane substitutes once the reader allows
 *   images. Signed here because only the Worker holds the secret.
 * - `url` on each attachment the body draws with `cid:`: a signed `/img/part/`
 *   path, for the same reason and because the frame sends no session cookie.
 */

import { Folders } from "../../shared/folders";
import { buildImageProxyMap } from "../../shared/image-proxy";
import { normalizeContentId, referencedContentIds } from "../../shared/compose-quote";
import { signedInlinePartPath } from "../../shared/inline-part";
import { isBlockedAttachment } from "../../shared/attachment-types";
import { sameOrganization } from "../../shared/domain-safety";
import { parseSenderWarnings, type SenderWarning } from "../../shared/sender-warning-types";
import { isInlineImage } from "./attachments";
import { getImageProxySecret } from "./image-proxy";
import type { Env } from "../types";

const OUTBOUND = new Set<string>([Folders.SENT, Folders.DRAFT, Folders.SCHEDULED]);

interface PartLike {
	id: string;
	filename: string;
	mimetype: string;
	content_id?: string | null;
	blocked?: boolean | number | null;
}

interface MessageLike {
	id?: string;
	attachments?: PartLike[] | null;
	body?: string | null;
	folder_id?: string | null;
	security_warnings?: string | null;
}

const domainOf = (address: unknown) =>
	typeof address === "string" && address.includes("@") ? address.slice(address.lastIndexOf("@") + 1) : "";

/**
 * A display-name warning stored before same-organisation senders were
 * exempt (shared/sender-warnings.ts). Warnings are computed at delivery, so
 * mail already in the box keeps the old verdict unless it is dropped here.
 */
function isSameOrgNameWarning(w: SenderWarning): boolean {
	if (w.kind !== "display_name_spoof") return false;
	const usual = domainOf(w.detail?.usual);
	const actual = domainOf(w.detail?.actual);
	return !!usual && !!actual && sameOrganization(usual, actual);
}

/** The parsed warnings, or [] for our own mail. */
export function warningsFor(row: MessageLike): SenderWarning[] {
	if (row.folder_id && OUTBOUND.has(row.folder_id)) return [];
	return parseSenderWarnings(row.security_warnings).filter((w) => !isSameOrgNameWarning(w));
}

/** The message's attachments, with a signed `url` on every image its body draws. */
async function withInlineUrls(secret: string, mailbox: string, row: MessageLike): Promise<PartLike[]> {
	const parts = row.attachments ?? [];
	const drawn = parts.length && row.id ? referencedContentIds(row.body) : new Set<string>();
	if (drawn.size === 0) return parts;
	return Promise.all(
		parts.map(async (part) =>
			part.content_id && drawn.has(normalizeContentId(part.content_id)) && !part.blocked && !isBlockedAttachment(part.filename) && isInlineImage(part.mimetype)
				? { ...part, url: await signedInlinePartPath(secret, { mailbox, emailId: row.id!, attachmentId: part.id }) }
				: part,
		),
	);
}

/** Add `warnings`, `image_proxy` and inline image URLs to each message. Never throws. */
export async function withMessageSecurity<T extends MessageLike>(
	env: Env,
	rows: T[],
	mailbox: string,
): Promise<(T & { warnings: SenderWarning[]; image_proxy: Record<string, string> })[]> {
	let secret: string | null = null;
	try {
		if (rows.some((r) => r.body && /<img\b/i.test(r.body))) secret = await getImageProxySecret(env);
	} catch (e) {
		// No secret means no proxy URLs; the reader then keeps images blocked.
		console.error("Image proxy secret unavailable:", (e as Error).message);
	}
	return Promise.all(
		rows.map(async (row) => ({
			...row,
			...(secret && row.attachments ? { attachments: await withInlineUrls(secret, mailbox, row).catch(() => row.attachments) } : {}),
			warnings: warningsFor(row),
			image_proxy: secret ? await buildImageProxyMap(secret, row.body).catch(() => ({})) : {},
		})),
	);
}

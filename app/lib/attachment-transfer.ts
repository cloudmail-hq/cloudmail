/**
 * Pulling stored attachments back into the composer.
 *
 * Two flows need this and neither worked before:
 *
 *   - Reopening a draft. The files were staged in the browser, so a draft
 *     restored from the server had nothing to show and the composer explicitly
 *     reset its attachment list to empty.
 *   - Forwarding. The original's attachments live in R2 under the *original*
 *     message's id, so a forward went out without them.
 *
 * Both are solved by fetching the bytes and handing the composer ordinary
 * `File` objects, which makes the rest of the send path — validation, size
 * accounting, base64 encoding — work unchanged. The alternative, a server-side
 * "copy these attachment ids onto the new message" endpoint, would avoid the
 * round trip through the browser but needs its own authorisation story and a
 * second code path for size limits. Messages are capped at a few MB, so the
 * round trip is cheap and this keeps one way to attach a file.
 */

import { normalizeContentId, referencedContentIds, stripContentIdBrackets } from "shared/compose-quote";
import type { AttachmentFile } from "~/components/mail/AttachmentPicker";
import { fileToBase64, getAttachmentUrl, isImageMimeType } from "~/lib/utils";
import type { Attachment } from "~/types";

/** An attachment encoded the way the send and draft routes expect it. */
export interface ApiAttachment {
	content: string;
	filename: string;
	type: string;
	disposition: "attachment" | "inline";
	/** For an inline part, the Content-ID the HTML refers to as `cid:`. */
	contentId?: string;
}

/**
 * Base64-encode staged files for the API.
 *
 * Shared rather than private to the composer because the reading pane sends
 * drafts too, and the copy that lived there omitted attachments entirely — a
 * draft sent from the list went out without the files it was saved with.
 */
export async function prepareAttachmentsForApi(
	attachments: AttachmentFile[],
): Promise<ApiAttachment[]> {
	return Promise.all(
		attachments.map(async (att) => ({
			content: await fileToBase64(att.file),
			filename: att.file.name,
			type: att.file.type || "application/octet-stream",
			disposition: "attachment" as const,
		})),
	);
}

/**
 * Fetch attachments belonging to `emailId` and stage them as composer files.
 *
 * Inline parts are skipped: they are `cid:` references inside the original HTML
 * body, and re-attaching them would show the reader a duplicate of an image
 * already embedded in the quoted message.
 *
 * Individual failures are dropped rather than thrown. A forward that loses one
 * of four attachments is worth completing — the caller reports the shortfall so
 * the user can decide, which is better than refusing to open the composer at
 * all because one blob is missing.
 */
export async function stageStoredAttachments(
	mailboxId: string,
	emailId: string,
	attachments: Attachment[] | undefined,
): Promise<{ files: AttachmentFile[]; failed: string[] }> {
	const source = (attachments ?? []).filter(
		(att) => att.disposition !== "inline" || !att.content_id,
	);
	if (source.length === 0) return { files: [], failed: [] };

	const files: AttachmentFile[] = [];
	const failed: string[] = [];

	const results = await Promise.all(
		source.map(async (att) => {
			try {
				// Plain fetch rather than the API client: this is a binary body, and
				// the client's JSON-first response handling would have to be worked
				// around anyway.
				const response = await fetch(
					getAttachmentUrl(mailboxId, emailId, att.id),
				);
				if (!response.ok) throw new Error(`HTTP ${response.status}`);
				const blob = await response.blob();
				return {
					att,
					file: new File([blob], att.filename, {
						type: att.mimetype || "application/octet-stream",
					}),
				};
			} catch {
				return { att, file: null };
			}
		}),
	);

	for (const { att, file } of results) {
		if (!file) {
			failed.push(att.filename);
			continue;
		}
		files.push({
			id: crypto.randomUUID(),
			file,
			preview: isImageMimeType(file.type)
				? URL.createObjectURL(file)
				: undefined,
		});
	}

	return { files, failed };
}

/**
 * A stable identity for a staged attachment set.
 *
 * Autosave compares this against the last saved value to decide whether to
 * re-upload. Without it every save would re-encode and re-store bytes that had
 * not changed, on a timer, while the user typed.
 *
 * Keyed on name, size and last-modified time rather than content: reading every
 * file to hash it would cost more than the upload it is meant to avoid, and two
 * distinct files agreeing on all three is not a case worth paying for.
 */
export function attachmentsSignature(attachments: AttachmentFile[]): string {
	return attachments
		.map((a) => `${a.file.name}:${a.file.size}:${a.file.lastModified}`)
		.join("|");
}

/**
 * Load a stored message's attachments straight into API payload form.
 *
 * For send paths that have no composer to stage files into — sending a draft
 * from the reading pane or the list. Object URLs are deliberately not created
 * here: nothing is going to render a thumbnail, and there would be no unmount
 * to revoke them on.
 *
 * Failures are returned rather than thrown so the caller can decide. Refusing
 * to send a draft because one blob is unreachable is worse than sending it and
 * saying which file did not make it.
 */
export async function loadAttachmentsForSend(
	mailboxId: string,
	emailId: string,
	attachments: Attachment[] | undefined,
): Promise<{ attachments: ApiAttachment[]; failed: string[] }> {
	const source = (attachments ?? []).filter(
		(att) => att.disposition !== "inline" || !att.content_id,
	);
	if (source.length === 0) return { attachments: [], failed: [] };

	const failed: string[] = [];
	const results = await Promise.all(
		source.map(async (att): Promise<ApiAttachment | null> => {
			try {
				const response = await fetch(
					getAttachmentUrl(mailboxId, emailId, att.id),
				);
				if (!response.ok) throw new Error(`HTTP ${response.status}`);
				const blob = await response.blob();
				const file = new File([blob], att.filename, {
					type: att.mimetype || "application/octet-stream",
				});
				return {
					content: await fileToBase64(file),
					filename: att.filename,
					type: file.type,
					disposition: "attachment" as const,
				};
			} catch {
				failed.push(att.filename);
				return null;
			}
		}),
	);

	return {
		attachments: results.filter((r): r is ApiAttachment => r !== null),
		failed,
	};
}

/**
 * The inline images a quoted original shows, ready to send as inline parts.
 *
 * A forwarded or quoted message keeps the original's HTML, and that HTML points
 * at its embedded images as `cid:<id>`. Those parts are stored under the
 * original message, so without this the recipient saw broken images where the
 * original had a logo or a screenshot. Only parts the outgoing HTML actually
 * refers to are loaded, each with its Content-ID, so they render in place and
 * are not listed as attachments.
 *
 * Best effort: a part that cannot be fetched is left out, and its image shows
 * as missing rather than holding up the send.
 */
export async function loadInlinePartsForSend(
	mailboxId: string,
	emailId: string,
	attachments: Attachment[] | undefined,
	html: string,
): Promise<ApiAttachment[]> {
	const wanted = referencedContentIds(html);
	if (wanted.size === 0) return [];
	const source = (attachments ?? []).filter(
		(att) => !att.blocked && att.content_id && wanted.has(normalizeContentId(att.content_id)),
	);
	const parts = await Promise.all(
		source.map(async (att): Promise<ApiAttachment | null> => {
			try {
				const response = await fetch(getAttachmentUrl(mailboxId, emailId, att.id));
				if (!response.ok) return null;
				const file = new File([await response.blob()], att.filename, {
					type: att.mimetype || "application/octet-stream",
				});
				return {
					content: await fileToBase64(file),
					filename: att.filename,
					type: file.type,
					disposition: "inline",
					contentId: stripContentIdBrackets(att.content_id),
				};
			} catch {
				return null;
			}
		}),
	);
	return parts.filter((p): p is ApiAttachment => p !== null);
}

/**
 * The files to send next to the inline parts, without copies of them.
 *
 * Mail often stores an embedded image (a related part with a Content-ID but no
 * Content-Disposition) as an ordinary attachment, so a forward stages it as a
 * file and also sends it inline for the quoted HTML. The inline part wins: the
 * recipient sees the image in place, once, and the bytes travel once.
 */
export function withoutInlineDuplicates<T extends { filename: string; content: string }>(
	files: readonly T[],
	inlineParts: readonly { filename: string; content: string }[],
): T[] {
	if (inlineParts.length === 0) return [...files];
	const inline = new Set(inlineParts.map((p) => `${p.filename}\u0000${p.content}`));
	return files.filter((f) => !inline.has(`${f.filename}\u0000${f.content}`));
}

/**
 * Inline images for the quote in a message being sent.
 *
 * They are looked for in each source in turn, and a later source is only
 * loaded when an image is still missing. A draft that came back from Undo Send
 * holds its own copies, so it is asked before the message it quotes: that
 * message may be known only by its Message-ID, which the read API does not
 * look up.
 */
export async function loadQuoteInlineParts(
	mailboxId: string,
	html: string,
	sources: readonly (() => Promise<{ id: string; attachments?: Attachment[] } | null | undefined>)[],
): Promise<ApiAttachment[]> {
	const wanted = referencedContentIds(html);
	if (wanted.size === 0) return [];
	const parts: ApiAttachment[] = [];
	const found = new Set<string>();
	for (const load of sources) {
		if (found.size >= wanted.size) break;
		const source = await load().catch(() => null);
		if (!source?.attachments?.length) continue;
		const missing = source.attachments.filter((att) => !found.has(normalizeContentId(att.content_id)));
		for (const part of await loadInlinePartsForSend(mailboxId, source.id, missing, html)) {
			const id = normalizeContentId(part.contentId);
			if (found.has(id)) continue;
			found.add(id);
			parts.push(part);
		}
	}
	return parts;
}

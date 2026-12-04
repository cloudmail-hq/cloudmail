/**
 * What the composer's quote preview reads its images and sender from.
 *
 * A forward or reply opened on a message has that message as its source. A
 * reopened draft is harder: its quote is the original's HTML, but the draft row
 * is not the original. Its sender is the mailbox itself, so the remote-image
 * trust check asked about the wrong address, and a draft saved from the
 * composer holds none of the original's `cid:` parts, so those images showed
 * broken. A draft back from Undo Send does hold copies of them.
 *
 * So the preview takes inline parts from every message that may hold them (the
 * original when loaded, the draft, the parent named by `in_reply_to`), and the
 * sender only from the message quoted, never from the draft. With no parent to
 * ask, the sender is unknown and remote images stay hidden.
 */

import { normalizeContentId } from "shared/compose-quote";
import type { Attachment } from "~/types";

/** The fields the preview needs from a stored message. */
export interface QuoteSourceMessage {
	id: string;
	sender?: string | null;
	attachments?: Attachment[];
	image_proxy?: Record<string, string>;
}

/** A source attachment, tagged with the message whose endpoint serves it. */
export type QuoteSourceAttachment = Attachment & { email_id: string };

export interface QuoteSource {
	/** The message the cid map falls back to; each part names its own. */
	id: string;
	sender: string | null;
	attachments: QuoteSourceAttachment[];
	image_proxy: Record<string, string>;
}

export function quotePreviewSource(options: {
	original?: QuoteSourceMessage | null;
	draft?: QuoteSourceMessage | null;
	/** The message the draft's `in_reply_to` names, when it could be read. */
	parent?: QuoteSourceMessage | null;
}): QuoteSource | null {
	const { original, draft, parent } = options;
	// The original first: a part it holds is the one quoted. The draft's copies
	// come next, ahead of the parent, which may be the same message again.
	const ordered = [original, draft, parent].filter(
		(m): m is QuoteSourceMessage => !!m,
	);
	if (ordered.length === 0) return null;

	// One part per Content-ID, the first source's, so a later copy of the same
	// image does not replace it.
	const attachments: QuoteSourceAttachment[] = [];
	const seen = new Set<string>();
	for (const message of ordered) {
		for (const att of message.attachments ?? []) {
			const cid = normalizeContentId(att.content_id);
			if (cid) {
				if (seen.has(cid)) continue;
				seen.add(cid);
			}
			attachments.push({ ...att, email_id: message.id });
		}
	}

	// The draft's map is signed for its own body, which holds the quote; the
	// original's covers the same images under the original's markup.
	const image_proxy = Object.assign(
		{},
		...[...ordered].reverse().map((m) => m.image_proxy ?? {}),
	) as Record<string, string>;

	const quoted = original ?? parent ?? null;
	return {
		id: ordered[0]!.id,
		sender: quoted?.sender ?? null,
		attachments,
		image_proxy,
	};
}

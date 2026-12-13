/**
 * Every file in a conversation, in one strip above the messages, after Zero's
 * "Attachments [n]" row (Mail-0/Zero, MIT). Each message still lists its own
 * files; this strip saves scrolling a long thread to find the PDF someone sent
 * three replies ago. It shows only when the files are spread over two or more
 * messages, since a lone message's list sits right under the header already.
 */

import { Paperclip } from "lucide-react";
import {
	formatBytes,
	getAttachmentUrl,
	getNonInlineAttachments,
	isImageMimeType,
} from "~/lib/utils";
import type { Email } from "~/types";

export default function ThreadAttachments({
	mailboxId,
	messages,
	onPreview,
}: {
	mailboxId: string;
	messages: Email[];
	onPreview?: (preview: { url: string; filename: string; mimetype: string }) => void;
}) {
	const files = messages.flatMap((msg) =>
		getNonInlineAttachments(msg.attachments)
			.filter((att) => !att.blocked)
			.map((att) => ({ att, emailId: msg.id })),
	);
	const fromMessages = new Set(files.map((f) => f.emailId)).size;
	if (files.length === 0 || fromMessages < 2) return null;

	return (
		<section aria-label="Attachments in this conversation" className="border-b border-border px-4 py-3">
			<h3 className="mb-2 flex items-center gap-1.5 text-[13px] font-medium text-text-primary">
				<Paperclip size={13} className="text-text-tertiary" aria-hidden />
				Attachments
				<span className="font-normal tabular-nums text-text-tertiary">
					<span aria-hidden>[{files.length}]</span>
					<span className="sr-only">{` (${files.length})`}</span>
				</span>
			</h3>
			<ul className="flex flex-wrap gap-1.5">
				{files.map(({ att, emailId }) => {
					const url = getAttachmentUrl(mailboxId, emailId, att.id);
					const previewable =
						isImageMimeType(att.mimetype) || att.mimetype === "application/pdf";
					return (
						<li key={`${emailId}/${att.id}`}>
							<button
								type="button"
								title={att.filename}
								onClick={() => {
									if (previewable && onPreview) {
										onPreview({
											url: getAttachmentUrl(mailboxId, emailId, att.id, { inline: true }),
											filename: att.filename,
											mimetype: att.mimetype,
										});
									} else {
										window.open(url, "_blank", "noopener,noreferrer");
									}
								}}
								className="inline-flex h-7 max-w-[240px] items-center gap-1.5 rounded-lg bg-bg-muted px-2.5 text-xs font-medium text-text-primary transition-colors hover:bg-border touch:h-11"
							>
								<span className="truncate">{att.filename}</span>
								<span className="shrink-0 font-normal text-text-tertiary">{formatBytes(att.size)}</span>
							</button>
						</li>
					);
				})}
			</ul>
		</section>
	);
}

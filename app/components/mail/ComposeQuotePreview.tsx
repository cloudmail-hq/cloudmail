/**
 * The original under a forward or reply, shown below the composer's editor.
 *
 * It is not editable. The editor rebuilds whatever it loads from its own
 * schema (paragraphs, lists, simple tables), so an original loaded into it lost
 * its layout, buttons and colours before it was ever sent. Gmail keeps the
 * quoted original out of the way in the same manner: shown, sent as it is,
 * removable as a whole.
 *
 * Rendered through `EmailIframe`, the sandboxed frame the reading pane uses,
 * so the preview looks like what the recipient gets and the original's markup
 * never runs in the app's own document.
 */

import { useMemo, useState } from "react";
import { X } from "lucide-react";
import EmailIframe from "~/components/EmailIframe";
import { useRemoteImageStore } from "~/hooks/useRemoteImageStore";
import { prepareEmailHtml } from "~/lib/email-html";
import { allowsRemoteImages } from "~/lib/remote-images";
import { cn } from "~/lib/utils";
import type { Attachment } from "~/types";
import type { ComposeQuote } from "~/hooks/useComposeForm";

interface ComposeQuotePreviewProps {
	quote: ComposeQuote;
	mailboxId: string;
	/** The message quoted, for its inline images and signed image proxy. */
	source?: {
		id: string;
		sender?: string | null;
		attachments?: Attachment[];
		image_proxy?: Record<string, string>;
	} | null;
	onRemove: () => void;
	disabled?: boolean;
}

export default function ComposeQuotePreview({
	quote,
	mailboxId,
	source,
	onRemove,
	disabled,
}: ComposeQuotePreviewProps) {
	// A forward is the point of the message, so it starts open. A reply quote
	// starts folded, as it does in the reading pane.
	const [isOpen, setIsOpen] = useState(quote.kind === "forward");

	// The same choice the reading pane made for this sender. Opening Forward on
	// a message whose images the reader had not allowed must not load them: that
	// would report an open to the sender. The message is sent with its images
	// either way; this only decides what the preview fetches.
	const trustedSenders = useRemoteImageStore((s) => s.trustedSenders);
	const showRemoteImages = allowsRemoteImages(trustedSenders, source?.sender);

	const prepared = useMemo(
		() =>
			prepareEmailHtml(quote.html, {
				mailboxId,
				emailId: source?.id ?? "",
				attachments: source?.attachments,
				allowRemoteImages: showRemoteImages,
				imageProxy: source?.image_proxy,
				cleanLinks: false,
			}),
		[quote.html, mailboxId, source, showRemoteImages],
	);

	const label = quote.kind === "forward" ? "Forwarded message" : "Quoted text";

	return (
		<div className="px-4 pb-3" data-testid="compose-quote">
			<div className="flex items-center gap-1.5">
				<button
					type="button"
					onClick={() => setIsOpen((open) => !open)}
					aria-expanded={isOpen}
					title={isOpen ? `Hide ${label.toLowerCase()}` : `Show ${label.toLowerCase()}`}
					className={cn(
						"flex h-6 items-center gap-1.5 rounded-[6px] px-2 text-xs leading-none transition-colors",
						isOpen
							? "bg-violet/15 text-violet"
							: "bg-bg-muted text-text-tertiary hover:bg-bg-subtle hover:text-text-secondary",
					)}
				>
					<span className="tracking-widest">•••</span>
					<span>{label}</span>
				</button>
				<button
					type="button"
					onClick={onRemove}
					disabled={disabled}
					title={`Remove ${label.toLowerCase()}`}
					aria-label={`Remove ${label.toLowerCase()}`}
					className="inline-flex h-6 w-6 items-center justify-center rounded-[6px] text-text-tertiary transition-colors hover:bg-bg-muted hover:text-text-primary disabled:opacity-40"
				>
					<X size={12} aria-hidden />
				</button>
			</div>
			{isOpen && (
				<div className="mt-2 overflow-hidden rounded-[8px] border border-border">
					<EmailIframe
						body={prepared.html}
						autoSize
						allowRemoteImages={showRemoteImages}
						padding="12px 16px"
					/>
				</div>
			)}
			{isOpen && prepared.blockedRemoteCount > 0 && (
				<p className="mt-1.5 text-xs text-text-tertiary">
					Images are hidden in this preview. They are sent as in the original.
				</p>
			)}
		</div>
	);
}

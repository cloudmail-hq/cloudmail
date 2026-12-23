// Copyright (c) 2026 Cloudflare, Inc. Licensed under the Apache License 2.0 (LICENSES/Apache-2.0.txt).
// This file has been modified. This file as a whole is licensed under the Fair Core License (LICENSE).

import DOMPurify from "dompurify";
import { useCallback, useEffect, useRef, useState } from "react";
import { useThemeStore } from "~/hooks/useThemeStore";
import { buildEmailDocument, MAX_FRAME_HEIGHT } from "~/lib/email-document";

/*
 * The document itself — its CSS, its CSP, the fit-and-measure script — moved to
 * `~/lib/email-document`, and the typography rules it depends on to
 * `~/lib/reading-typography`. Both were template literals inside this effect,
 * where the only way to check any of it was to open a browser and look. What is
 * left here is the part that genuinely needs the component: a DOM to sanitise
 * against, and the height that arrives asynchronously by `postMessage`.
 */

interface EmailIframeProps {
	body: string;
	/** When true, iframe auto-sizes to content height instead of filling parent */
	autoSize?: boolean;
	/**
	 * Whether remote images may load.
	 *
	 * Defaults to false so a tracking pixel cannot report the open before the
	 * reader trusts the sender. `prepareEmailHtml` strips the URLs; this only
	 * controls the CSP, which is the backstop for anything it missed.
	 */
	allowRemoteImages?: boolean;
	/**
	 * CSS padding for the document body.
	 *
	 * Sender HTML almost never carries its own outer gutter, so the frame has to
	 * supply one or the text sits against the card border. Overridable because a
	 * quote chain reads better tighter than a top-level message.
	 */
	padding?: string;
	/**
	 * With `autoSize`, the tallest the frame may grow. Past it the frame stops
	 * following the content and scrolls inside instead. A frame as tall as its
	 * content has the message as its viewport, so a body sized in viewport units
	 * would otherwise grow the frame on every height report. Unset: no cap.
	 */
	maxHeight?: number;
}

/**
 * Renders email HTML inside a sandboxed iframe.
 *
 * Security model:
 * - DOMPurify sanitises the HTML before injection.
 * - The iframe sandbox does NOT include `allow-same-origin`, so even if
 *   DOMPurify has a bypass the attacker's code runs in an opaque origin
 *   with no access to the parent page's cookies, DOM, or API.
 * - Because the iframe is cross-origin we cannot read `contentDocument`
 *   for auto-sizing. Instead, the injected HTML includes a tiny inline
 *   script that posts its content height to the parent via `postMessage`.
 *   The `allow-scripts` flag is required for this, but scripts inside
 *   the opaque-origin sandbox cannot access anything useful.
 * - A strict CSP meta tag blocks external resource loads inside the
 *   iframe as a defense-in-depth layer.
 *
 * Navigation model: every link opens in a new browser tab.
 * - `<base target="_blank">` sets the default for the document.
 * - `target` is stripped from the sender's markup, because an explicit target on
 *   the element beats `<base>` and plenty of senders set one. Stripping it is
 *   what makes the base tag authoritative.
 * - The sandbox withholds top-level navigation, so a link cannot replace the
 *   app even if something slips past the two rules above.
 * - Fragment links are the exception and stay in the frame; see the anchor
 *   script in `~/lib/email-document`.
 *
 * Width model: the frame is as wide as the column it sits in, and the document
 * fits itself to that width rather than overflowing it. See the fit script in
 * `~/lib/email-document` for why a fixed-width newsletter cannot simply be left
 * to overflow.
 */
export default function EmailIframe({
	body,
	autoSize,
	allowRemoteImages = false,
	padding,
	maxHeight,
}: EmailIframeProps) {
	const iframeRef = useRef<HTMLIFrameElement>(null);
	const [height, setHeight] = useState(autoSize ? 100 : 0);
	/*
	 * Every document gets a frame of its own (the `key` below), never a second
	 * `srcdoc` in the same one. Chromium loses the layout of a document that
	 * replaces another before that one has loaded: every size in it is 0, so it
	 * stays blank and reports only its padding as its height. Two sets within
	 * about 20 ms are enough, such as a theme that settles as a message opens.
	 */
	const [doc, setDoc] = useState<{ id: number; html: string } | null>(null);
	// Reached the cap: from here the frame is fixed at it and scrolls inside.
	const capped = !!autoSize && maxHeight !== undefined && height >= maxHeight;
	const sizing = autoSize && !capped;
	// A new body starts measuring again: a short revision of a capped message sizes to its content.
	const [sizedBody, setSizedBody] = useState(body);
	if (sizedBody !== body) {
		setSizedBody(body);
		if (capped) setHeight(100);
	}
	// The frame is a separate document, so it inherits nothing from the host page
	// and has to be told which theme to render.
	const resolvedTheme = useThemeStore((state) => state.resolvedTheme);

	// Listen for height reports from the sandboxed iframe
	const handleMessage = useCallback(
		(event: MessageEvent) => {
			if (!autoSize) return;
			// Only accept messages from our own iframe
			if (event.source !== iframeRef.current?.contentWindow) return;
			if (
				event.data &&
				typeof event.data === "object" &&
				event.data.__emailIframeHeight &&
				typeof event.data.height === "number" &&
				event.data.height > 0
			) {
				// Clamped here as well as in the frame: the frame runs the sender's
				// document, so its word on how tall it is cannot be the only bound.
				// A caller's own cap (approvals) applies on top.
				const reported = Math.min(Math.ceil(event.data.height), MAX_FRAME_HEIGHT);
				setHeight(maxHeight === undefined ? reported : Math.min(reported, maxHeight));
			}
		},
		[autoSize, maxHeight],
	);

	useEffect(() => {
		window.addEventListener("message", handleMessage);
		return () => window.removeEventListener("message", handleMessage);
	}, [handleMessage]);

	useEffect(() => {
		if (!body) return;

		const cleanBody = DOMPurify.sanitize(body, {
			USE_PROFILES: { html: true },
			FORBID_TAGS: ["style"],
			// Drop any target the sender chose so the document's `<base>` decides
			// where links open. `formtarget` is the same trick spelled differently.
			FORBID_ATTR: ["target", "formtarget"],
			FORCE_BODY: true,
		});

		// Use srcdoc so the iframe is truly sandboxed (no same-origin access).
		// We can't use doc.write() because that requires allow-same-origin.
		const html = buildEmailDocument({
			cleanBody,
			autoSize: sizing,
			allowRemoteImages,
			padding,
			theme: resolvedTheme === "dark" ? "dark" : "light",
		});
		setDoc((current) => (current?.html === html ? current : { id: (current?.id ?? 0) + 1, html }));
		// `resolvedTheme` is a dependency: the document is a string baked at effect
		// time, so switching theme has to rebuild it.
	}, [body, sizing, allowRemoteImages, padding, resolvedTheme]);

	return (
		<iframe
			key={doc?.id ?? 0}
			ref={iframeRef}
			srcDoc={doc?.html}
			className="block w-full border-0"
			style={autoSize ? { height: `${height}px` } : { height: "100%" }}
			/*
			 * `allow-popups-to-escape-sandbox` matters as much as `allow-popups`:
			 * without it the new tab inherits this opaque origin, so the destination
			 * loads with no cookies or storage and the reader lands on a broken
			 * logged-out page.
			 *
			 * Top-level navigation is deliberately absent. With it, a `target="_top"`
			 * link replaces the whole mailbox app with whatever the sender chose.
			 */
			sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox"
			title="Email content"
		/>
	);
}

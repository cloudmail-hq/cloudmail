/**
 * Browser entry for the frame-height suite: renders the real `EmailIframe`
 * around the output of the real `prepareEmailHtml`, so each case goes through
 * the same pipeline as a message in the reader.
 *
 * Bundled by `frame-suite.mjs`; not part of the app build.
 */
import { createRoot } from "react-dom/client";
import EmailIframe from "~/components/EmailIframe";
import { prepareEmailHtml } from "~/lib/email-html";

declare global {
	interface Window {
		renderCase: (html: string, width: number) => void;
		reassign: () => void;
	}
}

let root: ReturnType<typeof createRoot> | null = null;

let current = "";
let reassigned = 0;

/**
 * Re-render the same component with a different padding, which makes it
 * reassign `srcdoc` while keeping the height it has. That is what a theme
 * settling after first paint, or "show images", does in the reader.
 */
window.reassign = () => {
	reassigned += 1;
	const prepared = prepareEmailHtml(current, {
		mailboxId: "reader@example.com",
		emailId: "email-1",
		allowRemoteImages: false,
	});
	root?.render(<EmailIframe body={prepared.html} autoSize padding={`14px ${16 + (reassigned % 2)}px`} />);
};

window.renderCase = (html, width) => {
	current = html;
	const host = document.getElementById("host")!;
	host.style.width = `${width}px`;
	root?.unmount();
	root = createRoot(host);
	const prepared = prepareEmailHtml(html, {
		mailboxId: "reader@example.com",
		emailId: "email-1",
		allowRemoteImages: false,
	});
	root.render(<EmailIframe body={prepared.html} autoSize />);
};

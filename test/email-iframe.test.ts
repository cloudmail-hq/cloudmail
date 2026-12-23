/**
 * Each document of the message frame gets a frame of its own.
 *
 * Chromium leaves a document without any layout when it replaces another one
 * that has not loaded yet, so a frame whose `srcdoc` was set twice within
 * about 20 ms stayed blank ("Quoted text" opened as an empty box). jsdom has no
 * layout to show that, so these tests hold the rule that prevents it: `srcdoc`
 * is set before a frame enters the page, and never again.
 */
import { JSDOM } from "jsdom";
import { afterEach, beforeEach, expect, it } from "vitest";

// A DOM for this file only, installed before React DOM loads; see mail-list-rows.test.ts.
const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true });
const g = globalThis as Record<string, unknown>;
for (const key of ["window", "document", "navigator", "Node", "Element", "HTMLElement", "Event", "MessageEvent", "MutationObserver", "getComputedStyle", "DOMParser", "localStorage"]) {
	let value: unknown;
	try {
		value = (dom.window as unknown as Record<string, unknown>)[key];
	} catch {
		// No storage for a page without an address.
	}
	if (value !== undefined) Object.defineProperty(g, key, { value, configurable: true, writable: true });
}
(dom.window as unknown as Record<string, unknown>).matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
g.IS_REACT_ACT_ENVIRONMENT = true;

const { act, createElement: h, StrictMode } = await import("react");
const { createRoot } = await import("react-dom/client");
const { default: EmailIframe } = await import("~/components/EmailIframe");
const { useThemeStore } = await import("~/hooks/useThemeStore");

let host: HTMLElement;
let root: ReturnType<typeof createRoot>;
let resets: number;
let observer: MutationObserver;

beforeEach(() => {
	useThemeStore.setState({ resolvedTheme: "light" });
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	resets = 0;
	// Only frames already in the page are seen, which is exactly the mistake.
	observer = new MutationObserver((records) => {
		resets += records.length;
	});
	observer.observe(host, { subtree: true, attributes: true, attributeFilter: ["srcdoc"] });
});
afterEach(() => {
	act(() => root.unmount());
	observer.disconnect();
	host.remove();
});

const frame = () => host.querySelector("iframe")!;
const render = async (props: Parameters<typeof EmailIframe>[0]) => {
	await act(async () => root.render(h(StrictMode, null, h(EmailIframe, props))));
};

it("sets a frame's document once, before the frame is in the page", async () => {
	await render({ body: "<p>First</p>", autoSize: true });
	expect(host.querySelectorAll("iframe")).toHaveLength(1);
	expect(frame().getAttribute("srcdoc")).toContain("<p>First</p>");
	expect(resets).toBe(0);
});

it("gives a changed message, theme or padding a new frame", async () => {
	await render({ body: "<p>First</p>", autoSize: true });
	const seen = [frame()];
	const next = async (change: () => Promise<void>) => {
		await change();
		expect(seen).not.toContain(frame());
		seen.push(frame());
	};
	await next(() => act(async () => useThemeStore.setState({ resolvedTheme: "dark" })));
	await next(() => render({ body: "<p>Second</p>", autoSize: true }));
	await next(() => render({ body: "<p>Second</p>", autoSize: true, padding: "1px" }));
	expect(frame().getAttribute("srcdoc")).toContain("<p>Second</p>");
	expect(host.querySelectorAll("iframe")).toHaveLength(1);
	expect(resets).toBe(0);
});

it("keeps the frame when nothing about the document changed", async () => {
	await render({ body: "<p>First</p>", autoSize: true });
	const before = frame();
	await render({ body: "<p>First</p>", autoSize: true });
	expect(frame()).toBe(before);
});

it("follows the height its current frame reports, and no other frame's", async () => {
	await render({ body: "<p>First</p>", autoSize: true });
	const old = frame().contentWindow;
	await render({ body: "<p>Second</p>", autoSize: true });
	const report = (source: unknown, height: number) =>
		act(async () => void dom.window.dispatchEvent(new dom.window.MessageEvent("message", { data: { __emailIframeHeight: true, height }, source: source as never })));
	await report(frame().contentWindow, 321);
	expect(frame().style.height).toBe("321px");
	await report(old, 999);
	expect(frame().style.height).toBe("321px");
	// A new document starts from the height it had, so the page doesn't jump.
	await act(async () => useThemeStore.setState({ resolvedTheme: "dark" }));
	expect(frame().style.height).toBe("321px");
});

/**
 * A part of the page that cannot load says so in its own place, and the error
 * page keeps the theme. Both used to end on a light, full-page error.
 */
import { JSDOM } from "jsdom";
import { beforeEach, expect, it, vi } from "vitest";

// A DOM for this file only, installed before React DOM loads; see mail-list-rows.test.ts.
const dom = new JSDOM("<!doctype html><html><body></body></html>", { url: "https://mail.example.com/", pretendToBeVisual: true });
const g = globalThis as Record<string, unknown>;
for (const key of ["window", "document", "navigator", "Node", "Element", "HTMLElement", "Event", "localStorage"]) {
	Object.defineProperty(g, key, { value: (dom.window as unknown as Record<string, unknown>)[key], configurable: true, writable: true });
}
g.IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("~/components/mail/Editor", () => { throw new TypeError("Failed to fetch dynamically imported module"); });
vi.mock("~/components/mail/Composer", () => { throw new TypeError("Failed to fetch dynamically imported module"); });
vi.mock("~/components/EnhancedAgentPanel", () => { throw new TypeError("Failed to fetch dynamically imported module"); });

const { act, createElement } = await import("react");
const { createRoot } = await import("react-dom/client");

beforeEach(() => {
	vi.spyOn(console, "error").mockImplementation(() => {});
	document.body.innerHTML = "<div id='root'></div>";
});

async function render(element: ReturnType<typeof createElement>) {
	const errors: unknown[] = [];
	const root = createRoot(document.getElementById("root")!, { onUncaughtError: (e) => errors.push(e) });
	await act(async () => root.render(createElement("div", null, createElement("p", null, "The page"), element)));
	await vi.waitFor(async () => {
		await act(async () => {});
		expect(errors.length || document.querySelector("[role=alert]")).toBeTruthy();
	});
	return { errors, text: document.body.textContent ?? "", unmount: () => act(async () => root.unmount()) };
}

it("an editor that cannot load leaves the page around it", async () => {
	const { default: LazyEditor } = await import("~/components/mail/LazyEditor");
	const lazy = await import("~/components/lazy");
	for (const Component of [LazyEditor, lazy.LazyEditor]) {
		const onSubmit = vi.fn((e: { preventDefault: () => void }) => e.preventDefault());
		const editor = createElement(Component, { value: "<p>Hello</p>", onChange: () => {}, ariaLabel: "Message" });
		const { errors, text, unmount } = await render(createElement("form", { onSubmit }, editor));
		expect(errors).toEqual([]);
		expect(text).toContain("The page");
		expect(text).toContain("The editor could not load.");
		// What it would have shown can still be read, and Reload doesn't send the form around it.
		expect(document.querySelector<HTMLTextAreaElement>("textarea[aria-label='Message HTML']")?.value).toBe("<p>Hello</p>");
		const reload = [...document.querySelectorAll("button")].find((b) => b.textContent === "Reload");
		await act(async () => reload?.click());
		expect(onSubmit).not.toHaveBeenCalled();
		await unmount();
	}
});

it("a compose window that cannot load can be closed", async () => {
	const { LazyComposer } = await import("~/components/lazy");
	const { useUIStore } = await import("~/hooks/useUIStore");
	useUIStore.setState({ isComposing: true });
	const { errors, text, unmount } = await render(createElement(LazyComposer, { mailboxId: "me@acme.com" } as never));
	expect(errors).toEqual([]);
	expect(text).toContain("The pageThe compose window could not load.");
	const close = [...document.querySelectorAll("button")].find((b) => b.textContent === "Close");
	await act(async () => close?.click());
	expect(useUIStore.getState().isComposing).toBe(false);
	await unmount();
});

it("an agent panel that cannot load can be closed", async () => {
	const { LazyAgentPanel } = await import("~/components/lazy");
	const onClose = vi.fn();
	const { errors, text, unmount } = await render(createElement(LazyAgentPanel, { mailboxId: "me@acme.com", onClose }));
	expect(errors).toEqual([]);
	expect(text).toContain("The agent could not load.");
	const close = [...document.querySelectorAll("button")].find((b) => b.textContent === "Close");
	await act(async () => close?.click());
	expect(onClose).toHaveBeenCalledOnce();
	await unmount();
});

it("puts the dark theme back when the document lost it", async () => {
	const { restoreTheme, useThemeStore } = await import("~/hooks/useThemeStore");
	useThemeStore.getState().setTheme("dark");
	document.documentElement.removeAttribute("class");
	document.documentElement.removeAttribute("style");
	useThemeStore.getState().reconcile();
	expect(document.documentElement.classList.contains("dark")).toBe(false);
	restoreTheme();
	expect(document.documentElement.classList.contains("dark")).toBe(true);
	expect(document.documentElement.style.colorScheme).toBe("dark");
});

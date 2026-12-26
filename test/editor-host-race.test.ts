/**
 * What the editor hands to the page around it when it has just been loaded.
 *
 * The editor's code loads on demand. When it arrives quickly, React has drawn
 * the placeholder moments before and holds the editor back for up to 300 ms,
 * so the two don't flicker. TipTap destroys an editor that is not in use a
 * millisecond after it was made, and makes another once it is. The first
 * effects therefore see a destroyed editor, which has no schema: reading its
 * text throws. "Edit" on a held message did, and the whole app was replaced by
 * "Something went wrong".
 */
import { JSDOM } from "jsdom";
import { afterEach, expect, it, vi } from "vitest";

// A DOM for this file only, installed before React DOM loads; see mail-list-rows.test.ts.
const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { pretendToBeVisual: true });
const g = globalThis as Record<string, unknown>;
for (const key of ["window", "document", "navigator", "Node", "Element", "HTMLElement", "Event", "getComputedStyle", "DOMParser", "MutationObserver", "innerHeight", "innerWidth", "requestAnimationFrame", "cancelAnimationFrame"]) {
	Object.defineProperty(g, key, { value: (dom.window as unknown as Record<string, unknown>)[key], configurable: true, writable: true });
}
dom.window.Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
dom.window.Range.prototype.getBoundingClientRect = () => ({ top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }) as DOMRect;

const { createElement, lazy, Suspense } = await import("react");
const { createRoot } = await import("react-dom/client");
const { default: Editor } = await import("~/components/mail/Editor");
const { editorBodyHtml } = await import("~/lib/editor-html");
type Props = Parameters<typeof Editor>[0];

const roots: { unmount: () => void }[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) root.unmount();
});

/** Mounts the editor the way the pages do, its code arriving after 5 ms; answers with the errors that reached React. */
function mountLazy(props: Partial<Props>) {
	const errors: unknown[] = [];
	const LoadedEditor = lazy(() => new Promise<{ default: typeof Editor }>((done) => setTimeout(() => done({ default: Editor }), 5)));
	const root = createRoot(document.getElementById("root")!, { onUncaughtError: (e) => errors.push(e) });
	roots.push(root);
	root.render(
		createElement(
			Suspense,
			{ fallback: "Loading" },
			createElement(LoadedEditor, { value: "<p>Hello</p>", onChange: () => {}, ...props }),
		),
	);
	return errors;
}

it("a host only ever gets an editor it can read", async () => {
	const seen: (string | null)[] = [];
	let destroyed = 0;
	const errors = mountLazy({
		autoFocus: true,
		// As the Pending approval page does.
		onEditor: (editor) => {
			if (editor?.isDestroyed) destroyed++;
			seen.push(editor ? editorBodyHtml(editor) : null);
		},
	});
	await vi.waitFor(() => expect(seen.at(-1) ?? errors[0]).toBeTruthy());
	expect(errors).toEqual([]);
	expect(destroyed).toBe(0);
	// The first editor was destroyed before the page saw it, so this run did cover it.
	expect(seen).toContain(null);
	expect(seen.at(-1)).toBe("<p>Hello</p>");
	expect(document.querySelector(".mail-editor")?.textContent).toBe("Hello");
});

it("the insert handle is given for a live editor", async () => {
	const handles: { insertText: (text: string) => void }[] = [];
	const onChange = vi.fn();
	const errors = mountLazy({ onChange, onReady: (handle) => handles.push(handle) });
	await vi.waitFor(() => expect(document.querySelector(".mail-editor")?.textContent).toBe("Hello"));
	await vi.waitFor(() => expect(handles).toHaveLength(1));
	handles[0].insertText("Hi. ");
	expect(errors).toEqual([]);
	expect(onChange).toHaveBeenCalledTimes(1);
});

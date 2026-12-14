/**
 * The list re-renders only the rows whose state changed.
 *
 * Moving the cursor, opening a message or ticking a box used to re-render
 * every row on the page (19 rows x 16 commits to open one thread), redoing
 * each row's snippet stripping and secret redaction. `MailRow` is memoised;
 * these tests count row renders through the avatar, which every row draws once
 * per render, and drive the real UI store.
 */
import { JSDOM } from "jsdom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

/*
 * A DOM for this file only, installed before React DOM loads. Not the jsdom
 * environment: under it Vite resolves imports for the browser, and the app's
 * bare `shared/...` imports only resolve in the node mode the suite runs in.
 */
const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true });
const g = globalThis as Record<string, unknown>;
for (const key of [
	"window",
	"document",
	"navigator",
	"Node",
	"Element",
	"HTMLElement",
	"HTMLInputElement",
	"Event",
	"MouseEvent",
	"KeyboardEvent",
	"FocusEvent",
	"PointerEvent",
	"CustomEvent",
	"getComputedStyle",
	"requestAnimationFrame",
	"cancelAnimationFrame",
	"DOMParser",
]) {
	const value = (dom.window as unknown as Record<string, unknown>)[key];
	if (value !== undefined)
		Object.defineProperty(g, key, { value, configurable: true, writable: true });
}
// jsdom has neither; the list uses both to bring the cursor row into view.
g.CSS = { escape: (v: string) => v.replace(/[^\w-]/g, (c) => `\\${c}`) };
dom.window.HTMLElement.prototype.scrollIntoView = () => {};
g.IS_REACT_ACT_ENVIRONMENT = true;

const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { act, createElement: h } = await import("react");
const { createRoot } = await import("react-dom/client");
type Root = ReturnType<typeof createRoot>;

const renders = vi.hoisted(() => ({ byAddress: new Map<string, number>() }));

vi.mock("~/components/mail/SenderAvatar", () => ({
	default: ({ address }: { address: string }) => {
		renders.byAddress.set(address, (renders.byAddress.get(address) ?? 0) + 1);
		return null;
	},
}));

const confirmCalls = vi.hoisted(() => ({ n: 0 }));
vi.mock("~/lib/confirm", async (orig) => ({
	...(await orig<object>()),
	confirmAction: async () => {
		confirmCalls.n += 1;
		return false;
	},
}));

const { default: MailList } = await import("~/components/mail/MailList");
const { useUIStore } = await import("~/hooks/useUIStore");

const email = (id: string) => ({
	id,
	mailbox_id: "mb",
	sender: `${id}@example.com`,
	recipient: "me@example.com",
	subject: `Subject ${id}`,
	snippet: `Snippet body for ${id}`,
	date: "2026-08-20T00:00:00.000Z",
	read: true,
	starred: false,
	folder_id: "inbox",
});
const emails = ["a", "b", "c", "d", "e"].map(email);

let root: Root;
let container: HTMLDivElement;
const initial = useUIStore.getState();

function mount(folderId = "inbox") {
	const qc = new QueryClient({ defaultOptions: { queries: { retry: false, enabled: false } } });
	const props = {
		mailboxId: "mb",
		title: "Inbox",
		emails,
		totalCount: emails.length,
		isRefreshing: false,
		page: 1,
		onPageChange: () => {},
		onRefresh: () => {},
		empty: null,
		collectionKey: `folder:${folderId}`,
		folderId,
	};
	act(() => {
		root.render(h(QueryClientProvider, { client: qc }, h(MailList as never, props)));
	});
}

/** Row renders since the last call, by row id. */
function take(): Record<string, number> {
	const out: Record<string, number> = {};
	for (const [address, n] of renders.byAddress) out[address.split("@")[0]] = n;
	renders.byAddress.clear();
	return out;
}

beforeEach(() => {
	useUIStore.setState(initial, true);
	container = document.createElement("div");
	document.body.appendChild(container);
	root = createRoot(container);
	vi.stubGlobal("fetch", () => new Promise(() => {}));
	mount();
	take();
});

afterEach(() => {
	act(() => root.unmount());
	container.remove();
	vi.unstubAllGlobals();
});

it("re-renders only the rows the cursor leaves and enters", () => {
	act(() => useUIStore.getState().setCursorEmailId("b"));
	// Row a loses its tab stop to b, so it redraws too.
	expect(take()).toEqual({ a: 1, b: 1 });
	act(() => useUIStore.getState().setCursorEmailId("c"));
	expect(take()).toEqual({ b: 1, c: 1 });
});

it("re-renders only the opened row (and the one the cursor left) on open", () => {
	act(() => useUIStore.getState().setCursorEmailId("b"));
	take();
	act(() => useUIStore.getState().selectEmail("d"));
	expect(take()).toEqual({ b: 1, d: 1 });
});

it("leaves rows alone for store changes that are not theirs", () => {
	act(() => useUIStore.getState().toggleSidebar());
	act(() => useUIStore.getState().toggleAgentPanel());
	expect(take()).toEqual({});
});

it("ticks through the row's checkbox against the latest store state", () => {
	const box = (id: string) =>
		container.querySelector<HTMLInputElement>(`#mailcheck-folder\\:inbox-${id}`)!;
	act(() => box("b").click());
	expect(useUIStore.getState().checkedEmailIds).toEqual(["b"]);
	// The first tick reveals every row's checkbox, so all rows redraw once.
	expect(Object.keys(take()).sort()).toEqual(["a", "b", "c", "d", "e"]);
	act(() => box("d").click());
	expect(useUIStore.getState().checkedEmailIds).toEqual(["b", "d"]);
	expect(take()).toEqual({ d: 1 });
});

it("opens the clicked row", () => {
	const open = container.querySelector<HTMLElement>(
		'[data-mail-row="c"] [data-row-open]',
	)!;
	act(() => open.click());
	expect(useUIStore.getState().selectedEmailId).toBe("c");
	expect(useUIStore.getState().cursorEmailId).toBe("c");
});

it("asks before destroying when a Trash swipe lands after the list showed another folder", async () => {
	act(() => root.unmount());
	root = createRoot(container);
	mount("trash");
	const row = container.querySelector<HTMLElement>('[data-mail-row="b"]')!;
	// The swipe surface is the element with the pointer handlers inside the row.
	const propsOf = (el: Element) => {
		const key = Object.keys(el).find((k) => k.startsWith("__reactProps"));
		return key ? ((el as unknown as Record<string, Record<string, unknown>>)[key] ?? {}) : {};
	};
	const surface = [row, ...row.querySelectorAll<HTMLElement>("*")].find(
		(el) => typeof propsOf(el).onPointerMove === "function" && typeof propsOf(el).onPointerUp === "function",
	)!;
	Object.defineProperty(surface, "offsetWidth", { value: 300, configurable: true });
	vi.useFakeTimers();
	try {
		// jsdom has no PointerEvent; React reads these fields off any event.
		const ptr = (type: string, x: number, _t: number) => {
			const ev = new dom.window.MouseEvent(type, { bubbles: true, clientX: x, clientY: 10 });
			Object.assign(ev, { pointerId: 7, pointerType: "touch", isPrimary: true });
			return ev;
		};
		act(() => {
			surface.dispatchEvent(ptr("pointerdown", 250, 0));
			surface.dispatchEvent(ptr("pointermove", 200, 10));
			surface.dispatchEvent(ptr("pointermove", 40, 20));
			surface.dispatchEvent(ptr("pointerup", 40, 30));
		});
		// The list now shows Inbox (a navigation during the slide-out), then the
		// swipe's delayed action runs.
		mount("inbox");
		confirmCalls.n = 0;
		await act(async () => {
			vi.advanceTimersByTime(200);
		});
		expect(confirmCalls.n).toBe(1);
	} finally {
		vi.useRealTimers();
	}
});

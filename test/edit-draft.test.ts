/**
 * Edit draft reads the stored copy before it opens. By then the person may have
 * gone on to something else, and the draft must not take its place.
 */
import { JSDOM } from "jsdom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true });
const g = globalThis as Record<string, unknown>;
for (const key of ["window", "document", "navigator", "Node", "Element", "HTMLElement", "Event", "getComputedStyle"]) {
	Object.defineProperty(g, key, { value: (dom.window as unknown as Record<string, unknown>)[key], configurable: true, writable: true });
}
g.IS_REACT_ACT_ENVIRONMENT = true;

const toasts = vi.hoisted(() => [] as string[]);
vi.mock("~/lib/toast", async (original) => ({
	...(await original<typeof import("~/lib/toast")>()),
	showToast: (toast: { message: string }) => void toasts.push(toast.message),
	dismissToast: () => {},
}));
const server = vi.hoisted(() => ({ answer: (_: unknown) => {}, fail: (_: Error) => {} }));
vi.mock("~/services/api", async (original) => ({
	...(await original<typeof import("~/services/api")>()),
	default: { getEmail: () => new Promise((resolve, reject) => Object.assign(server, { answer: resolve, fail: reject })) },
}));

const { act, createElement: h } = await import("react");
const { createRoot } = await import("react-dom/client");
const { useEditDraft } = await import("~/hooks/useEditDraft");
const { useUIStore } = await import("~/hooks/useUIStore");
const { ApiError } = await import("~/services/api");
const { endSending, startSending } = await import("~/lib/draft-rows");

let edit: ReturnType<typeof useEditDraft>;
let root: ReturnType<typeof createRoot>;
const View = ({ mailboxId }: { mailboxId: string }) => {
	edit = useEditDraft(mailboxId);
	return null;
};
const show = (mailboxId: string) => act(async () => root.render(h(View, { mailboxId })));
const opened = () => useUIStore.getState().composeOptions.draftEmail?.body;
const click = () => {
	const done = edit("d1", (draftEmail) => ({ mode: "new", draftEmail }));
	return (end = () => server.answer({ id: "d1", body: "stored" })) =>
		act(async () => {
			end();
			await done;
		});
};

beforeEach(async () => {
	toasts.length = 0;
	useUIStore.setState({ isComposing: false, selectedEmailId: "d1", composeOptions: { mode: "new", originalEmail: null } });
	root = createRoot(document.createElement("div"));
	await show("me@acme.com");
});
afterEach(() => act(async () => root.unmount()));

it("opens the stored copy", async () => {
	await click()();
	expect(opened()).toBe("stored");
	expect(useUIStore.getState().isComposing).toBe(true);
});

it("does not open when another message, mailbox or page took its place meanwhile", async () => {
	let answer = click();
	useUIStore.setState({ selectedEmailId: "other" });
	await answer();
	expect(opened()).toBeUndefined();

	answer = click();
	act(() => useUIStore.getState().startCompose({ mode: "reply", originalEmail: null }));
	await answer();
	expect(opened()).toBeUndefined();

	answer = click();
	await show("sales@acme.com");
	await answer();
	expect(opened()).toBeUndefined();

	answer = click();
	await act(async () => root.unmount());
	await answer();
	expect(opened()).toBeUndefined();
	root = createRoot(document.createElement("div"));
	expect(toasts).toEqual([]);
});

it("says when it was sent, is being sent, or could not be read", async () => {
	vi.spyOn(console, "error").mockImplementation(() => {});
	await click()(() => server.fail(new ApiError(404, { error: "Not found" })));
	expect(toasts.pop()).toBe("That draft is no longer there. It may have been sent or deleted.");
	await click()(() => server.fail(new TypeError("Failed to fetch")));
	expect(toasts.pop()).toBe("Could not open that draft. Check your connection and try again.");
	await click()(() => server.answer({ id: "d1", body: "stored", folder_id: "trash" }));
	expect(toasts.pop()).toBe("That draft is no longer there. It may have been sent or deleted.");
	const sender = {};
	startSending("d1", sender);
	await click()();
	expect(toasts.pop()).toBe("This message is being sent.");
	endSending(sender);
	expect(opened()).toBeUndefined();
});

it("opens the draft that was clicked last", async () => {
	const first = click();
	const answerFirst = server.answer;
	const second = click();
	await first(() => answerFirst({ id: "d1", body: "first" }));
	expect(opened()).toBeUndefined();
	await second();
	expect(opened()).toBe("stored");
});

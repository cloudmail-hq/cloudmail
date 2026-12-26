/**
 * Settings shows an error and a retry button when the current-user request
 * fails, instead of leaving the loading skeleton on screen.
 */
import { JSDOM } from "jsdom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ReactNode } from "react";

// A DOM for this file only, installed before React DOM loads; see mail-list-rows.test.ts.
const dom = new JSDOM("<!doctype html><html><body></body></html>", {
	url: "https://mail.example.com/settings/account",
	pretendToBeVisual: true,
});
const g = globalThis as Record<string, unknown>;
for (const key of [
	"window",
	"document",
	"navigator",
	"Node",
	"Element",
	"HTMLElement",
	"Event",
	"MouseEvent",
	"localStorage",
	"getComputedStyle",
	"requestAnimationFrame",
	"cancelAnimationFrame",
	"DOMParser",
]) {
	const value = (dom.window as unknown as Record<string, unknown>)[key];
	if (value !== undefined) Object.defineProperty(g, key, { value, configurable: true, writable: true });
}
g.IS_REACT_ACT_ENVIRONMENT = true;

const people = vi.hoisted(() => ({
	refetch: vi.fn(async () => {}),
	state: { isError: true },
}));

vi.mock("~/queries/people", async (importOriginal) => ({
	...(await importOriginal<object>()),
	useDashboardUser: () => null,
	useCurrentUser: () => ({
		data: undefined,
		isError: people.state.isError,
		refetch: people.refetch,
	}),
}));

vi.mock("~/components/DashboardLayout", async () => {
	const { createElement } = await import("react");
	return {
		default: ({ children }: { children?: ReactNode }) => createElement("div", null, children),
	};
});

const { act, createElement: h } = await import("react");
const { createRoot } = await import("react-dom/client");
const { MemoryRouter } = await import("react-router");
const { default: AppSettingsPage } = await import("~/routes/app-settings");

let root: ReturnType<typeof createRoot> | null = null;

beforeEach(() => {
	people.state.isError = true;
	people.refetch.mockClear();
	document.body.innerHTML = '<div id="root"></div>';
});

afterEach(async () => {
	if (root) await act(async () => root?.unmount());
	root = null;
});

async function renderPage() {
	root = createRoot(document.getElementById("root")!);
	await act(async () => {
		root?.render(h(MemoryRouter, { initialEntries: ["/settings/account"] }, h(AppSettingsPage)));
	});
}

it("shows a failed account load and retries it from the Try again button", async () => {
	await renderPage();
	const alert = document.querySelector('[role="alert"]');
	expect(alert?.textContent).toContain("Couldn't load your account");
	expect(alert?.textContent).toContain("Check your connection and try again.");
	const button = [...document.querySelectorAll("button")].find((b) => b.textContent === "Try again");
	expect(button).toBeTruthy();
	await act(async () => {
		button?.click();
	});
	expect(people.refetch).toHaveBeenCalledTimes(1);
});

it("still shows the loading frame while the account request is in flight", async () => {
	people.state.isError = false;
	await renderPage();
	expect(document.querySelector('[aria-label="Loading settings"]')).toBeTruthy();
	expect(document.querySelector('[role="alert"]')).toBeNull();
});
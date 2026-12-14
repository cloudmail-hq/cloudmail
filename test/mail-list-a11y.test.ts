import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import MailList from "~/components/mail/MailList";

// `getSnippetText` -> `stripHtml` reaches for `DOMParser`, which the project's
// node-environment Vitest config does not provide. The snippets here are plain
// text, so tag-stripping is all the shim owes it.
//
// Cast because assigning a stub onto the global object is exactly the case the
// compiler cannot express: nothing to validate at runtime, and the real
// `DOMParser` interface is far wider than the one method under test.
const globals = globalThis as typeof globalThis & { DOMParser: unknown };
globals.DOMParser = class {
	parseFromString(html: string) {
		return { body: { textContent: html.replace(/<[^>]*>/g, "") } };
	}
};

/**
 * The UI store is mocked rather than driven with `setState`.
 *
 * Zustand v5 hands `useSyncExternalStore` `getInitialState` as the server
 * snapshot, so under `renderToStaticMarkup` a `setState` before the render is
 * invisible and every row would report no cursor and nothing ticked. Mocking the
 * hook is what lets this assert the cursor markup at all.
 */
const state = vi.hoisted(() => ({
	current: {
		selectedEmailId: null as string | null,
		cursorEmailId: null as string | null,
		selectionAnchorId: null as string | null,
		checkedEmailIds: [] as string[],
	},
}));

vi.mock("~/hooks/useUIStore", () => {
	const actions = {
		selectEmail: () => {},
		closePanel: () => {},
		setNavigableRows: () => {},
		setCursorEmailId: () => {},
		toggleChecked: () => {},
		setCheckedEmailIds: () => {},
		clearChecked: () => {},
	};
	// The list reads the store through selectors; a bare call returns it all.
	return {
		useUIStore: (selector?: (s: Record<string, unknown>) => unknown) => {
			const store = { ...state.current, ...actions };
			return selector ? selector(store) : store;
		},
	};
});

const email = (id: string, over: Record<string, unknown> = {}) => ({
	id,
	mailbox_id: "mb",
	sender: `${id}@example.com`,
	recipient: "me@example.com",
	subject: `Subject ${id}`,
	snippet: `Snippet body for ${id}`,
	date: "2026-08-20T00:00:00.000Z",
	read: false,
	starred: false,
	folder: "inbox",
	...over,
});

function render(cursorId: string | null, checked: string[] = []) {
	state.current = {
		selectedEmailId: null,
		cursorEmailId: cursorId,
		selectionAnchorId: null,
		checkedEmailIds: checked,
	};
	const qc = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	return renderToStaticMarkup(
		h(
			QueryClientProvider,
			{ client: qc },
			h(MailList as never, {
				mailboxId: "mb",
				title: "Inbox",
				emails: [
					email("a"),
					email("b"),
					email("c", { delivery_status: "failed" }),
				],
				totalCount: 3,
				isRefreshing: false,
				page: 1,
				onPageChange: () => {},
				onRefresh: () => {},
				empty: null,
				collectionKey: "folder:inbox",
			}),
		),
	);
}

/** The markup of each row, in order. */
const rowsOf = (html: string) => html.split("data-mail-row=").slice(1);

it("renders a list whose rows hold sibling controls, never nested ones", () => {
	const html = render("b", ["a"]);

	expect(html).toContain('role="list"');
	expect(html).toContain('aria-label="Inbox — 3 conversations"');
	expect(html).toContain('id="mailrow-folder:inbox-b"');

	// A row is not a control: a checkbox or a button inside `role="option"` (or
	// inside a `role="button"` row) is what axe reports as nested-interactive.
	expect(html).not.toContain('role="listbox"');
	expect(html).not.toContain('role="option"');
	expect(html).not.toContain('role="button"');
	expect(html).not.toContain("aria-activedescendant");
	expect(html).not.toContain("aria-selected");

	const rows = rowsOf(html);
	expect(rows).toHaveLength(3);
	for (const row of rows) {
		// One button opens the row, and no button sits inside another.
		expect(row.match(/data-row-open/g)).toHaveLength(1);
		const openButton = row.slice(row.indexOf("data-row-open"), row.indexOf("</button>"));
		expect(openButton).not.toContain("<button");
		expect(openButton).not.toContain("<input");
		expect(openButton).not.toContain("<a ");
	}
	// The ticked row says so through its checkbox.
	expect(rows[0]).toContain('checked=""');
	expect(rows[1]).not.toContain('checked=""');
});

it("makes only the cursor row's controls tab stops", () => {
	const rows = rowsOf(render("b"));
	// Checkbox, open button, mark read, delete.
	expect(rows[1].match(/tabindex="0"/g)).toHaveLength(4);
	expect(rows[0]).not.toContain('tabindex="0"');
	expect(rows[2]).not.toContain('tabindex="0"');
	expect(rows[0].match(/tabindex="-1"/g)).toHaveLength(4);

	// With no cursor the first row takes Tab, so the list can be entered.
	const cold = rowsOf(render(null));
	expect(cold[0].match(/tabindex="0"/g)).toHaveLength(4);
	expect(cold[1]).not.toContain('tabindex="0"');
});

it("names the row's button with the row's text", () => {
	const rows = rowsOf(render("b"));
	const button = rows[1].slice(rows[1].indexOf("data-row-open"), rows[1].indexOf("</button>"));
	expect(button).toContain("Unread. ");
	expect(button).toContain("Subject b");
	expect(button).toContain("Snippet body for b");
	// The date is under the hover actions on the cursor row. It is faded, not
	// `invisible`, so it is still part of the name that is read out.
	expect(button).toContain("opacity-0");
	expect(button).not.toContain("invisible");
});

it("gives the cursor row a marker distinct from open and checked", () => {
	const cursorAndChecked = render("b", ["b"]);
	const rows = rowsOf(cursorAndChecked);

	// Ring plus solid rail: two cues, so the cursor survives high-contrast modes
	// and rows already tinted by the open state.
	expect(rows[1]).toContain("ring-2 ring-inset ring-ring");
	expect(rows[1]).toContain("absolute inset-y-0 left-0 w-[3px] bg-ring");
	expect(rows[0]).not.toContain("ring-2 ring-inset ring-ring");

	// The cursor has no fill of its own any more — ring and rail mark it — so a
	// row that is both cursor and checked keeps the selection tint underneath.
	expect(rows[1]).toContain("bg-accent-subtle/60");
	expect(rows[1]).toContain('checked=""');

	// Checked without the cursor gets the selection tint.
	const checkedOnly = render(null, ["b"]);
	expect(rowsOf(checkedOnly)[1]).toContain("bg-accent-subtle/60");

	// The open row's violet treatment is untouched by all of this.
	expect(rows[1]).not.toContain("border-l-violet");
});

it("shows hover actions on the cursor row so a keyboard reaches them", () => {
	const html = render("b");
	const rows = rowsOf(html);
	expect(rows).toHaveLength(3);
	// Cursor row's action cluster is flex; the others stay hidden.
	expect(rows[1]).toContain("group-hover:flex flex");
	expect(rows[0]).toContain("group-hover:flex hidden");
	expect(rows[2]).toContain("group-hover:flex hidden");
});

it("keeps main's density, preview and delivery behaviour", () => {
	const html = render(null);
	// cozy default geometry survived the a11y merge.
	expect(html).toContain("gap-3 pl-4 pr-1.5 py-2.5");
	// previewText default true draws the snippet.
	expect(html).toContain("Snippet body for a");
	// #44's bounce cue, still labelled (React escapes the apostrophe).
	expect(html).toContain("aria-label=\"Couldn&#x27;t be sent\"");
	// Nothing open => no row claims to be the current one.
	expect(html).not.toContain("aria-current");
});

it("meets the SC 2.5.8 24px floor on every row action", () => {
	const html = render("b");
	// The inline star came out of the row in #75; starring now lives in the
	// filter bar and the cursor row's More menu, so there is no per-row star
	// target left for this floor to apply to. Asserting its 24px box here
	// would only re-test a control the row no longer renders.
	//
	// Whatever the row does render still has to clear 24px, and nothing may
	// reintroduce the 17x17 target that `p-0.5` around a 13px glyph produced.
	expect(html).not.toContain("shrink-0 p-0.5");
	// Checkbox: 16px control padded out to 24px.
	expect(html).toContain("h-4 w-4 cursor-pointer accent-violet box-content p-1");
	// Action buttons carry the floor beside their density size.
	expect(html).toContain("h-6 w-6 min-h-6 min-w-6");
	// The icons themselves did not grow.
	expect(html).toContain('width="13" height="13"');
});

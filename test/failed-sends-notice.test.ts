/**
 * A message that is refused after its composer has closed: the app says so
 * over the mailbox until somebody deals with it. Checked on the real schema
 * and with the real component.
 */
import { JSDOM } from "jsdom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { cancelScheduledSend, countFailedSends, listFailedSends, listScheduledSends, processDueScheduledSends } from "../workers/durableObject/features";
import { stateEtag } from "../workers/lib/mailbox-state";
import type { Env } from "../workers/types";
import { mailboxSqlite } from "./helpers/mailbox-sqlite";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true });
const g = globalThis as Record<string, unknown>;
for (const key of ["window", "document", "navigator", "Node", "Element", "HTMLElement", "Event", "CustomEvent", "getComputedStyle"]) {
	Object.defineProperty(g, key, { value: (dom.window as unknown as Record<string, unknown>)[key], configurable: true, writable: true });
}
g.IS_REACT_ACT_ENVIRONMENT = true;

const DAY = 86_400_000;

/** A mailbox whose queued messages were all refused for good just now. */
async function refused(ids: string[]) {
	vi.spyOn(console, "error").mockImplementation(() => {});
	const box = mailboxSqlite();
	Object.assign(box.ctx.storage, { get: async () => undefined, put: async () => {}, delete: async () => false });
	for (const id of ids) {
		box.db
			.prepare(
				`INSERT INTO emails (id, folder_id, subject, sender, recipient, date, body, message_id, thread_id)
				 VALUES (?, 'scheduled', ?, 'ada@example.com', 'grace@example.org', ?, '<p>Hi</p>', ?, ?)`,
			)
			.run(id, `Invoice ${id}`, new Date().toISOString(), `${id}@example.com`, id);
		box.db.prepare(`INSERT INTO scheduled_sends (email_id, send_at, status) VALUES (?, ?, 'pending')`).run(id, new Date(Date.now() - 1000).toISOString());
	}
	const env = {
		EMAIL: {
			send: async () => {
				throw Object.assign(new Error("Recipient is suppressed"), { code: "E_RECIPIENT_SUPPRESSED" });
			},
		},
		BUCKET: { get: async () => null },
	} as unknown as Env;
	await processDueScheduledSends(box.ctx, env, { now: new Date(), licenceLocked: async () => false });
	return box;
}

describe("what counts as a failed send that nobody has dealt with", () => {
	it("one that was refused after the undo delay, with its reason", async () => {
		const { ctx } = await refused(["m1", "m2"]);
		expect(countFailedSends(ctx)).toBe(2);
		expect(listFailedSends(ctx)[0]).toMatchObject({ subject: expect.stringContaining("Invoice"), recipient: "grace@example.org", last_error: expect.stringContaining("E_RECIPIENT_SUPPRESSED") });
	});

	it("not one whose draft was changed, moved to Trash or deleted, nor one of last week", async () => {
		const { ctx, db } = await refused(["m1", "m2", "m3", "m4"]);
		// As `updateDraft` leaves a draft that was edited.
		db.exec(`UPDATE emails SET delivery_status = NULL, delivery_error = NULL WHERE id = 'm1'`);
		db.exec(`UPDATE emails SET folder_id = 'trash' WHERE id = 'm2'`);
		db.exec(`DELETE FROM emails WHERE id = 'm3'`);
		expect(listFailedSends(ctx).map((s) => s.email_id)).toEqual(["m4"]);
		expect(countFailedSends(ctx)).toBe(1);
		expect(countFailedSends(ctx, new Date(Date.now() + 8 * DAY))).toBe(0);
	});

	it("not one that was dismissed: the message stays in Drafts with its reason", async () => {
		const { ctx, db } = await refused(["m1"]);
		expect(cancelScheduledSend(ctx, "m1")).toEqual({ cancelled: true, status: "cancelled" });
		expect(countFailedSends(ctx)).toBe(0);
		expect(listScheduledSends(ctx)).toEqual([]);
		expect(db.prepare(`SELECT folder_id, delivery_status FROM emails WHERE id = 'm1'`).get()).toMatchObject({ folder_id: "draft", delivery_status: "failed" });
	});

	it("changes the tag of the state poll, and storage that cannot be read counts as none", () => {
		const base = { version: 7, inboxUnread: 1, inboxUnreadHighPriority: 0 };
		expect(stateEtag({ ...base, sendsFailed: 1 })).not.toBe(stateEtag(base));
		expect(stateEtag({ ...base, sendsFailed: 1 })).not.toBe(stateEtag({ ...base, sendsUnconfirmed: 1 }));
		const broken = { storage: { sql: { exec: () => { throw new Error("no such table"); } } } } as unknown as DurableObjectState;
		expect(countFailedSends(broken)).toBe(0);
	});
});

const api = vi.hoisted(() => ({
	sends: [] as object[],
	dismissed: [] as string[],
}));
vi.mock("~/services/api", async (original) => {
	const real = await original<typeof import("~/services/api")>();
	return {
		...real,
		default: {
			listFailedSends: async () => api.sends,
			listUnconfirmedSends: async () => [{ email_id: "u1", subject: "Offer", recipient: "kim@example.org", last_error: "Timed out.", attempts: 1 }],
			cancelScheduledSend: async (_box: string, id: string) => void api.dismissed.push(id),
			getEmail: async (_box: string, id: string) => ({ id, folder_id: "draft", body: "<p>Hi</p>" }),
		},
	};
});

describe("the notice", () => {
	beforeEach(() => {
		api.dismissed.length = 0;
	});

	it("names the message and the reason, opens the draft, and can be dismissed", async () => {
		const { act, createElement: h } = await import("react");
		const { createRoot } = await import("react-dom/client");
		const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
		const { default: Notice } = await import("~/components/mail/FailedSendsNotice");
		const { useUIStore } = await import("~/hooks/useUIStore");
		const host = document.createElement("div");
		const root = createRoot(host);
		const checked = vi.fn();
		/** The list is asked for once the notice is drawn, and drawn once it is there. */
		const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 20))));
		const show = async (count: number) => {
			await act(async () => root.render(h(QueryClientProvider, { client }, h(Notice, { mailboxId: "me@acme.com", count, onDismissed: checked }))));
			await settle();
		};
		const client = new QueryClient();
		const press = async (label: string) => {
			await act(async () => (host.querySelector(`button[aria-label^="${label}"]`) as HTMLButtonElement).click());
			await settle();
		};

		await show(0);
		expect(host.textContent).toBe("");

		api.sends = [{ email_id: "m1", subject: "Invoice 42", recipient: "grace@example.org", last_error: "A recipient is on the suppression list." }];
		await show(1);
		expect(host.textContent).toContain("A message couldn't be sent. It is in Drafts.");
		expect(host.textContent).toContain("Invoice 42 to grace@example.org");
		expect(host.textContent).toContain("A recipient is on the suppression list.");
		await press("Open draft");
		expect(useUIStore.getState()).toMatchObject({ isComposing: true, composeOptions: { draftEmail: { id: "m1" } } });
		await press("Dismiss");
		expect(api.dismissed).toEqual(["m1"]);
		expect(checked).toHaveBeenCalled();

		api.sends = [api.sends[0]!, { email_id: "m2", subject: "", recipient: "jo@example.org", last_error: null }];
		await show(2);
		expect(host.textContent).toContain("2 messages couldn't be sent.");
		expect(host.textContent).not.toContain("jo@example.org");
		await act(async () => (host.querySelector("button[aria-expanded]") as HTMLButtonElement).click());
		expect(host.textContent).toContain("(no subject) to jo@example.org");
		await act(async () => root.unmount());
	});

	it("is one bar with both counts and one Review when some sends are not confirmed either", async () => {
		const { act, createElement: h } = await import("react");
		const { createRoot } = await import("react-dom/client");
		const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
		const { default: Notices } = await import("~/components/mail/SendNotices");
		const host = document.createElement("div");
		const root = createRoot(host);
		const client = new QueryClient();
		const show = async (failed: number, unconfirmed: number) => {
			await act(async () => root.render(h(QueryClientProvider, { client }, h(Notices, { mailboxId: "me@acme.com", failed, unconfirmed, onDismissed: () => {} }))));
			await act(async () => void (await new Promise((r) => setTimeout(r, 20))));
		};
		const bars = () => [...host.querySelectorAll("[role=status]")].map((bar) => bar.getAttribute("data-testid"));
		api.sends = [{ email_id: "m1", subject: "Invoice 42", recipient: "grace@example.org", last_error: "Blocked." }];

		await show(1, 1);
		expect(bars()).toEqual(["send-notices"]);
		expect(host.textContent).toBe("1 not sent, 1 not confirmed.Review");
		await act(async () => (host.querySelector("button") as HTMLButtonElement).click());
		const labels = [...host.querySelectorAll("button")].map((button) => button.getAttribute("aria-label") ?? button.textContent);
		expect(labels).toEqual(["Hide", "Open draft: Invoice 42", "Dismiss: Invoice 42", "Send again: Offer", "It was sent: Offer"]);
		// Back to the plain notice when only one kind is left.
		await show(1, 0);
		expect(bars()).toEqual(["failed-sends-notice"]);
		await show(0, 1);
		expect(bars()).toEqual(["unconfirmed-sends-notice"]);
		await show(0, 0);
		expect(bars()).toEqual([]);
		await act(async () => root.unmount());
	});
});

/**
 * A draft save that is still on its way when the message is sent or discarded.
 *
 * Send names the draft it replaces. While the first autosave was still under
 * way there was no id to name, and a save that arrived after its draft was
 * gone made a new one, so a copy of a sent message stayed in Drafts. The real
 * hook runs here against a small Drafts folder that answers when told to.
 */
import { JSDOM } from "jsdom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// A DOM for this file only, installed before React DOM loads; see mail-list-rows.test.ts.
const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true });
const g = globalThis as Record<string, unknown>;
for (const key of ["window", "document", "navigator", "Node", "Element", "HTMLElement", "Event", "getComputedStyle", "DOMParser"]) {
	Object.defineProperty(g, key, { value: (dom.window as unknown as Record<string, unknown>)[key], configurable: true, writable: true });
}
g.IS_REACT_ACT_ENVIRONMENT = true;

const server = vi.hoisted(() => {
	const state = {
		drafts: new Map<string, string>(),
		sent: [] as string[],
		n: 0,
		/** Saves wait here until released. */
		hold: null as Promise<void> | null,
		failSave: false,
		failRemove: false,
		save: async ({ draft }: { draft: { body: string; draft_id?: string } }) => {
			await state.hold;
			if (state.failSave) throw new Error("offline");
			// As POST /drafts: an id that is gone makes a new row.
			const id = draft.draft_id && state.drafts.has(draft.draft_id) ? draft.draft_id : `d${++state.n}`;
			state.drafts.set(id, draft.body);
			return { id };
		},
		send: async (args: { email: { html: string; supersedes_draft_id?: string }; supersedesDraftId?: string }) => {
			state.sent.push(args.email.html);
			const old = args.supersedesDraftId ?? args.email.supersedes_draft_id;
			if (old) state.drafts.delete(old);
		},
		remove: async ({ id }: { id: string }) => {
			if (state.failRemove || !state.drafts.delete(id)) throw new Error("not found");
		},
	};
	return state;
});
const stable = vi.hoisted(() => ({
	mailbox: { data: { id: "me@acme.com", email: "me@acme.com", name: "Me", settings: {} } },
	none: { data: [] },
	nothing: { data: null },
	save: { mutateAsync: (a: never) => server.save(a) },
	remove: { mutateAsync: (a: never) => server.remove(a) },
	schedule: { mutateAsync: (a: never) => server.send(a) },
	send: (a: never) => server.send(a),
}));
vi.mock("~/queries/emails", () => ({ useSaveDraft: () => stable.save, useDeleteEmail: () => stable.remove }));
vi.mock("~/queries/scheduled-sends", () => ({ useScheduleEmail: () => stable.schedule }));
vi.mock("~/hooks/useSendWithUndo", () => ({ useSendWithUndo: () => stable.send }));
vi.mock("~/queries/signatures", () => ({ useDefaultSignature: () => stable.nothing }));
vi.mock("~/queries/mailboxes", () => ({ useMailbox: () => stable.mailbox }));
vi.mock("~/queries/domains", () => ({ useMailboxAliases: () => stable.none }));
vi.mock("~/queries/products", () => ({ useProducts: () => stable.none }));
const toasts = vi.hoisted(() => [] as { kind: string; message: string }[]);
vi.mock("~/lib/toast", () => ({ showToast: (toast: { kind: string; message: string }) => void toasts.push(toast) }));
vi.mock("~/services/api", () => ({ default: {} }));
vi.mock("~/components/mail/FollowupMenu", () => ({ choiceForDefault: () => null, followupRequestFor: () => undefined }));

const { act, createElement: h } = await import("react");
const { createRoot } = await import("react-dom/client");
const { useComposeForm } = await import("~/hooks/useComposeForm");
const { useUIStore } = await import("~/hooks/useUIStore");

let form: ReturnType<typeof useComposeForm>;
let root: ReturnType<typeof createRoot>;
function Form() {
	form = useComposeForm("me@acme.com");
	return null;
}
const tick = (ms = 0) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
/** Hold every save from now on; the returned function lets them through. */
function holdSaves() {
	let release = () => {};
	server.hold = new Promise((resolve) => (release = resolve));
	return async () => {
		release();
		await tick();
	};
}
const write = async (body: string) => {
	await act(async () => {
		form.setTo("jo@shop.example.com");
		form.setSubject("Hello");
		form.setBody(`<p>${body}</p>`);
	});
};

beforeEach(async () => {
	vi.useFakeTimers();
	server.drafts.clear();
	server.sent.length = 0;
	server.hold = null;
	server.failSave = false;
	server.failRemove = false;
	server.n = 0;
	toasts.length = 0;
	useUIStore.setState({ composeOptions: { mode: "new", originalEmail: null } } as never);
	const host = document.createElement("div");
	root = createRoot(host);
	await act(async () => root.render(h(Form)));
});
afterEach(async () => {
	await act(async () => root.unmount());
	vi.useRealTimers();
});

const ways: [string, () => Promise<void>][] = [
	["Send", () => form.handleSend(null, () => {})],
	["Schedule", () => form.handleSchedule(new Date(Date.now() + 3_600_000), () => {})],
];
for (const [name, go] of ways) {
	it(`${name} during the first autosave leaves no draft behind`, async () => {
		await write("One");
		const release = holdSaves();
		await tick(3000);
		let done: Promise<void>;
		await act(async () => void (done = go()));
		await release();
		await act(async () => done);
		expect(server.sent).toHaveLength(1);
		expect([...server.drafts.values()]).toEqual([]);
	});

	it(`${name} during a later autosave leaves no draft behind`, async () => {
		await write("One");
		await tick(3000);
		expect(server.drafts.size).toBe(1);
		await write("One, two");
		const release = holdSaves();
		await tick(3000);
		let done: Promise<void>;
		await act(async () => void (done = go()));
		await release();
		await act(async () => done);
		expect(server.sent[0]).toContain("One, two");
		expect([...server.drafts.values()]).toEqual([]);
	});
}

it("Discard during an autosave leaves no draft behind", async () => {
	await write("One");
	const release = holdSaves();
	await tick(3000);
	let done: Promise<void>;
	await act(async () => void (done = form.handleDiscard(() => {})));
	await release();
	await act(async () => done);
	expect([...server.drafts.values()]).toEqual([]);
});

it("sends when the save fails", async () => {
	await write("One");
	server.failSave = true;
	await tick(3000);
	await act(async () => form.handleSend(null, () => {}));
	expect(server.sent).toHaveLength(1);
});

it("does not hold the mail back for a slow save", async () => {
	await write("One");
	holdSaves();
	await tick(3000);
	let done: Promise<void>;
	await act(async () => void (done = form.handleSend(null, () => {})));
	expect(server.sent).toHaveLength(0);
	await tick(2_000);
	await act(async () => done);
	expect(server.sent).toHaveLength(1);
});

it("removes the draft of a save that answers after the limit", async () => {
	await write("One");
	const release = holdSaves();
	await tick(3000);
	let done: Promise<void>;
	await act(async () => void (done = form.handleSend(null, () => {})));
	await tick(2_000);
	await act(async () => done);
	expect(server.sent).toHaveLength(1);
	await release();
	expect(server.n).toBe(1);
	expect([...server.drafts.values()]).toEqual([]);
});

it("sends once, with the text on screen, when Send is pressed twice", async () => {
	await write("One");
	const release = holdSaves();
	await tick(3000);
	await write("One, two");
	const pressed: Promise<void>[] = [];
	// The same handler twice, before any redraw could disable the button.
	const { handleSend } = form;
	await act(async () => void pressed.push(handleSend(null, () => {}), handleSend(null, () => {})));
	expect(form.isSending).toBe(true);
	await act(async () => void pressed.push(form.handleSend(null, () => {})));
	await release();
	await act(async () => void (await Promise.all(pressed)));
	expect(server.sent).toHaveLength(1);
	expect(server.sent[0]).toContain("One, two");
	expect([...server.drafts.values()]).toEqual([]);
});

it("sends once and leaves no draft when the composer closes during the wait", async () => {
	await write("One");
	const release = holdSaves();
	await tick(3000);
	// Typed after that save began, so closing saves once more.
	await write("One, two");
	let done: Promise<void>;
	await act(async () => void (done = form.handleSend(null, () => {})));
	await act(async () => root.unmount());
	await release();
	await act(async () => done);
	await tick();
	expect(server.sent).toHaveLength(1);
	expect(server.sent[0]).toContain("One, two");
	expect([...server.drafts.values()]).toEqual([]);
});

it("keeps the draft when sending fails, and can send again", async () => {
	await write("One");
	const release = holdSaves();
	await tick(3000);
	const send = server.send;
	server.send = async () => {
		throw new Error("refused");
	};
	let done: Promise<void>;
	await act(async () => void (done = form.handleSend(null, () => {})));
	await release();
	await act(async () => done);
	expect(form.error).toBe("refused");
	expect(server.drafts.size).toBe(1);
	server.send = send;
	await act(async () => form.handleSend(null, () => {}));
	expect(server.sent).toHaveLength(1);
	expect([...server.drafts.values()]).toEqual([]);
});

it("removes a slow save's draft after the composer has closed, and keeps to the limit", async () => {
	await write("One");
	const release = holdSaves();
	await tick(3000);
	await write("One, two");
	let done: Promise<void>;
	await act(async () => void (done = form.handleSend(null, () => {})));
	// Closing saves once more, behind the first save.
	await act(async () => root.unmount());
	await tick(2_000);
	await act(async () => done);
	expect(server.sent).toHaveLength(1);
	await release();
	await tick();
	expect([...server.drafts.values()]).toEqual([]);
});

it("removes the draft of a slow save when the message was discarded", async () => {
	await write("One");
	const release = holdSaves();
	await tick(3000);
	let done: Promise<void>;
	await act(async () => void (done = form.handleDiscard(() => {})));
	await tick(2_000);
	await act(async () => done);
	await release();
	await tick();
	expect(server.n).toBe(1);
	expect([...server.drafts.values()]).toEqual([]);
});

it("lets only the first of Send and Discard through when both are pressed at once", async () => {
	for (const first of ["send", "discard"]) {
		server.sent.length = 0;
		await write(`One ${first}`);
		await tick(3000);
		expect(server.drafts.size).toBe(1);
		const { handleSend, handleDiscard } = form;
		const both = [() => handleSend(null, () => {}), () => handleDiscard(() => {})];
		if (first === "discard") both.reverse();
		await act(async () => void (await Promise.all(both.map((press) => press()))));
		expect(server.sent).toHaveLength(first === "send" ? 1 : 0);
		expect([...server.drafts.values()]).toEqual([]);
		// The composer opens again for the next message.
		await act(async () => useUIStore.setState({ composeOptions: { mode: "new", originalEmail: null } } as never));
	}
});

/** The composer moves on to another message without closing, as Compose and Edit draft do. */
const moveOn = (draftEmail?: { id: string; body: string }) =>
	act(async () =>
		useUIStore.setState({ composeOptions: { mode: "new", originalEmail: null, ...(draftEmail ? { draftEmail: { recipient: "b@acme.com", subject: "B", ...draftEmail } } : {}) } } as never),
	);
const errors = () => toasts.filter((toast) => toast.kind === "error");

it("leaves an earlier message's draft alone when the next one is sent before its first save", async () => {
	await write("Message A");
	await tick(3000);
	await moveOn();
	await write("Message B");
	await act(async () => form.handleSend(null, () => {}));
	await tick();
	expect(server.sent[0]).toContain("Message B");
	expect([...server.drafts.values()]).toEqual([expect.stringContaining("Message A")]);
	expect(errors()).toEqual([]);
});

for (const [name, go] of [
	...ways.map(([way]) => [way, (done: () => void) => (way === "Send" ? form.handleSend(null, done) : form.handleSchedule(new Date(Date.now() + 3_600_000), done))] as const),
	["Discard", (done: () => void) => form.handleDiscard(done)] as const,
]) {
	it(`${name} touches only its own draft when the composer moves on during the wait`, async () => {
		server.drafts.set("draft-b", "<p>Draft B</p>");
		await write("Message A");
		const release = holdSaves();
		await tick(3000);
		let closed = false;
		let done: Promise<void>;
		await act(async () => void (done = go(() => (closed = true))));
		await moveOn({ id: "draft-b", body: "<p>Draft B</p>" });
		await tick(2_000);
		await act(async () => done);
		await release();
		server.hold = null;
		await tick();
		expect(server.sent).toHaveLength(name === "Discard" ? 0 : 1);
		expect([...server.drafts.entries()]).toEqual([["draft-b", "<p>Draft B</p>"]]);
		// B stays open, and its next save goes to its own row.
		expect(closed).toBe(false);
		await act(async () => form.setBody("<p>Draft B, edited</p>"));
		await tick(3000);
		expect([...server.drafts.entries()]).toEqual([["draft-b", expect.stringContaining("Draft B, edited")]]);
		expect(errors()).toEqual([]);
	});
}

it("keeps a slow save of one message out of the next one", async () => {
	await write("Message A");
	const release = holdSaves();
	await tick(3000);
	await moveOn();
	await release();
	server.hold = null;
	await write("Message B");
	await tick(3000);
	expect([...server.drafts.values()].sort()).toEqual([expect.stringContaining("Message A"), expect.stringContaining("Message B")]);
});

it("removes a late draft although the save behind it fails", async () => {
	await write("One");
	const release = holdSaves();
	await tick(3000);
	await write("One, two");
	let done: Promise<void>;
	await act(async () => void (done = form.handleSend(null, () => {})));
	await act(async () => root.unmount());
	await tick(2_000);
	await act(async () => done);
	const save = server.save;
	let answered = 0;
	server.save = (args) => (answered++ ? Promise.reject(new Error("offline")) : save(args));
	// The save under way was taken before this; the one behind it fails.
	answered = 1;
	await release();
	await tick();
	server.save = save;
	expect(server.n).toBe(1);
	expect([...server.drafts.values()]).toEqual([]);
});

it("says so when a late draft could not be removed, and only then", async () => {
	for (const fail of [false, true]) {
		server.failRemove = fail;
		server.drafts.clear();
		await write(`One ${fail}`);
		const release = holdSaves();
		await tick(3000);
		let done: Promise<void>;
		await act(async () => void (done = form.handleSend(null, () => {})));
		await tick(2_000);
		await act(async () => done);
		await release();
		server.hold = null;
		await tick();
		expect(errors()).toHaveLength(fail ? 1 : 0);
		await moveOn();
	}
});

it("does not complain about a reopened draft that was sent while it was being saved", async () => {
	server.drafts.set("draft-b", "<p>Draft B</p>");
	await moveOn({ id: "draft-b", body: "<p>Draft B</p>" });
	await act(async () => form.setBody("<p>Draft B, edited</p>"));
	const release = holdSaves();
	await tick(3000);
	let done: Promise<void>;
	await act(async () => void (done = form.handleSend(null, () => {})));
	await release();
	await act(async () => done);
	await tick();
	expect(server.sent[0]).toContain("Draft B, edited");
	expect([...server.drafts.values()]).toEqual([]);
	expect(errors()).toEqual([]);
});

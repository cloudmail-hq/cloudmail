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
		/** Rows have names of their own in every test: the app remembers rows across composers. */
		test: 0,
		/** Saves wait here until released. */
		hold: null as Promise<void> | null,
		failSave: false,
		failRemove: false,
		saved: [] as { body: string; draft_id?: string; in_reply_to?: string; thread_id?: string; replace_attachments?: boolean }[],
		save: async ({ draft }: { draft: { body: string; draft_id?: string } }) => {
			state.saved.push(draft);
			await state.hold;
			if (state.failSave) throw new Error("offline");
			// As POST /drafts: an id that is gone makes a new row.
			const id = draft.draft_id && state.drafts.has(draft.draft_id) ? draft.draft_id : `d${state.test}-${++state.n}`;
			state.drafts.set(id, draft.body);
			return { id, date: new Date().toISOString() };
		},
		send: async (args: { email: { html: string; supersedes_draft_id?: string }; supersedesDraftId?: string }) => {
			state.sent.push(args.email.html);
			const old = args.supersedesDraftId ?? args.email.supersedes_draft_id;
			if (old) state.drafts.delete(old);
			return { id: "queued", replaced: old };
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
}));
// A new object on every render, as `useMutation` returns: effects that depend on one run every time.
vi.mock("~/queries/emails", () => ({
	useSaveDraft: () => ({ mutateAsync: (a: never) => server.save(a) }),
	useDeleteEmail: () => ({ mutateAsync: (a: never) => server.remove(a) }),
}));
vi.mock("~/queries/scheduled-sends", () => ({ useScheduleEmail: () => ({ mutateAsync: (a: never) => server.send(a) }) }));
vi.mock("~/hooks/useSendWithUndo", () => ({ useSendWithUndo: () => (a: never) => server.send(a) }));
vi.mock("~/queries/signatures", () => ({ useDefaultSignature: () => stable.nothing }));
vi.mock("~/queries/mailboxes", () => ({ useMailbox: () => stable.mailbox }));
vi.mock("~/queries/domains", () => ({ useMailboxAliases: () => stable.none }));
vi.mock("~/queries/products", () => ({ useProducts: () => stable.none }));
type Toast = { id?: string; kind: string; message: string; action?: { label: string; onClick: (dismiss: () => void) => void } };
const toasts = vi.hoisted(() => [] as Toast[]);
vi.mock("~/lib/toast", () => ({
	// As the Toaster: one with an id that is up already takes its place.
	showToast: (toast: Toast) => {
		const at = toast.id ? toasts.findIndex((t) => t.id === toast.id) : -1;
		if (at >= 0) toasts[at] = toast;
		else toasts.push(toast);
	},
}));
vi.mock("~/services/api", () => ({
	default: {},
	ApiError: class extends Error {
		constructor(
			readonly status: number,
			readonly body: { error?: string },
		) {
			super(body.error);
		}
	},
}));
/** A draft's stored files arrive when told to. */
const files = vi.hoisted(() => ({ load: null as ((value: unknown) => void) | null }));
vi.mock("~/lib/attachment-transfer", async (original) => ({
	...(await original<typeof import("~/lib/attachment-transfer")>()),
	stageStoredAttachments: () => new Promise((resolve) => (files.load = resolve)),
}));
vi.mock("~/components/mail/FollowupMenu", () => ({ choiceForDefault: () => null, followupRequestFor: () => undefined }));

const { act, createElement: h } = await import("react");
const { createRoot } = await import("react-dom/client");
const { useComposeForm } = await import("~/hooks/useComposeForm");
const { useUIStore } = await import("~/hooks/useUIStore");
const { ApiError } = await import("~/services/api");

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
	server.test++;
	server.saved.length = 0;
	toasts.length = 0;
	useUIStore.setState({ isComposing: true, composeOptions: { mode: "new", originalEmail: null } } as never);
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
	expect(form.error).toMatch(/^The app got no answer/);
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
const moveOn = (draftEmail?: { id: string; body: string; date?: string; attachments?: unknown[] }) =>
	act(async () =>
		useUIStore.setState({ composeOptions: { mode: "new", originalEmail: null, ...(draftEmail ? { draftEmail: { recipient: "b@acme.com", subject: "B", ...draftEmail } } : {}) } } as never),
	);
const errors = () => toasts.filter((toast) => toast.kind === "error").map(({ kind, message }) => ({ kind, message }));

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
		// B stays open, and its next save goes to its own row. (Discard closes A's window at once, before B opens.)
		expect(closed).toBe(name === "Discard");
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

it("removes a late draft, and leaves out the save that waited behind it", async () => {
	await write("One");
	const release = holdSaves();
	await tick(3000);
	await write("One, two");
	await tick(3000);
	let done: Promise<void>;
	await act(async () => void (done = form.handleSend(null, () => {})));
	await tick(2_000);
	await act(async () => done);
	await release();
	await tick();
	expect(server.saved).toHaveLength(1);
	expect([...server.drafts.values()]).toEqual([]);
});

it("Discard closes a draft that is being sent from elsewhere without touching it", async () => {
	const { startSending, endSending } = await import("~/lib/draft-rows");
	server.drafts.set("draft-d", "<p>D</p>");
	await moveOn({ id: "draft-d", body: "<p>D</p>", date: new Date().toISOString() });
	const reader = {};
	startSending("draft-d", reader);
	let closed = false;
	await act(async () => form.handleDiscard(() => (closed = true)));
	expect(closed).toBe(true);
	expect([...server.drafts.keys()]).toEqual(["draft-d"]);
	expect(toasts).toEqual([]);
	endSending(reader);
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

it("saves what was typed since the last save when the composer moves on", async () => {
	const parent = { id: "mail-1", thread_id: "thread-1", sender: "jo@shop.example.com", recipient: "me@acme.com", subject: "Order", body: "<p>Hi</p>", date: "2026-12-23T08:00:00.000Z" };
	await act(async () => useUIStore.setState({ composeOptions: { mode: "reply", originalEmail: parent } } as never));
	await act(async () => form.setBody("<p>Half a sen</p>"));
	// No pause yet, so autosave has not run.
	await moveOn();
	await tick();
	expect([...server.drafts.values()]).toEqual([expect.stringContaining("Half a sen")]);
	// It still belongs to the conversation it answers, not to the new message.
	expect(server.saved).toEqual([expect.objectContaining({ in_reply_to: "mail-1", thread_id: "thread-1" })]);
	await write("Message B");
	await tick(3000);
	expect(server.drafts.size).toBe(2);
	expect(server.saved.at(-1)).toMatchObject({ in_reply_to: undefined, draft_id: undefined });
});

it("keeps a message whose sending fails after the composer moved on, and says so", async () => {
	await write("Message A");
	const send = server.send;
	server.send = async () => {
		await server.hold;
		throw new ApiError(422, { error: "Refused." });
	};
	const release = holdSaves();
	let done: Promise<void>;
	await act(async () => void (done = form.handleSend(null, () => {})));
	await tick(2_000);
	await moveOn();
	await write("Message B");
	await release();
	server.hold = null;
	await act(async () => done);
	await tick();
	server.send = send;
	expect([...server.drafts.values()]).toEqual([expect.stringContaining("Message A")]);
	// Not on B's window: a toast that names what happened.
	expect(form.error).toBeNull();
	expect(errors()).toEqual([{ kind: "error", message: "Refused. The message was not sent. It is in Drafts." }]);
	expect(toasts.filter((toast) => toast.kind === "success")).toEqual([]);
});

it("lets the next message be sent while the one before is still on its way", async () => {
	await write("Message A");
	const release = holdSaves();
	await tick(3000);
	let first: Promise<void>;
	await act(async () => void (first = form.handleSend(null, () => {})));
	expect(form.isSending).toBe(true);
	await moveOn();
	await write("Message B");
	expect(form.isSending).toBe(false);
	await act(async () => form.handleSend(null, () => {}));
	await release();
	await act(async () => first);
	await tick();
	expect([...server.sent].sort()).toEqual([expect.stringContaining("Message A"), expect.stringContaining("Message B")]);
	expect([...server.drafts.values()]).toEqual([]);
});

it("keeps what is on screen when the open draft is opened again, and closes once it is sent", async () => {
	server.drafts.set("draft-b", "<p>Stored</p>");
	await moveOn({ id: "draft-b", body: "<p>Stored</p>" });
	await act(async () => form.setBody("<p>Stored, then edited</p>"));
	await moveOn({ id: "draft-b", body: "<p>Stored</p>" });
	expect(form.body).toContain("then edited");
	const release = holdSaves();
	await tick(3000);
	let closed = false;
	let done: Promise<void>;
	await act(async () => void (done = form.handleSend(null, () => (closed = true))));
	await moveOn({ id: "draft-b", body: "<p>Stored</p>" });
	await release();
	await act(async () => done);
	expect(closed).toBe(true);
	expect(server.sent).toHaveLength(1);
	expect([...server.drafts.values()]).toEqual([]);
});

it("does not close a composer opened after its own was closed", async () => {
	await write("Message A");
	const release = holdSaves();
	await tick(3000);
	let closed = 0;
	let done: Promise<void>;
	await act(async () => void (done = form.handleSend(null, () => closed++)));
	await act(async () => root.unmount());
	await release();
	await act(async () => done);
	expect(server.sent).toHaveLength(1);
	expect(closed).toBe(0);
});

it("closes at once on Discard, with a save still on its way", async () => {
	await write("One");
	const release = holdSaves();
	await tick(3000);
	let closed = false;
	let done: Promise<void>;
	await act(async () => void (done = form.handleDiscard(() => (closed = true))));
	expect(closed).toBe(true);
	await release();
	await act(async () => done);
	expect([...server.drafts.values()]).toEqual([]);
});

it("sends the files again when a save had to make a new row", async () => {
	await write("One");
	await act(async () => form.setAttachments([{ id: "f1", file: new File(["x"], "a.txt"), name: "a.txt", size: 1, type: "text/plain" }] as never));
	await tick(3000);
	expect(server.saved.at(-1)?.replace_attachments).toBe(true);
	// Deleted in another tab.
	server.drafts.clear();
	await act(async () => form.setBody("<p>One, two</p>"));
	await tick(3000);
	expect(server.saved.at(-1)).toMatchObject({ replace_attachments: true, draft_id: [...server.drafts.keys()][0] });
	expect(server.drafts.size).toBe(1);
});

const STORED = { filename: "a.txt", mimetype: "text/plain", size: 1, disposition: "attachment", id: "f1" };
const loaded = { files: [{ id: "f1", file: new File(["x"], "a.txt") }], failed: [] };

it("still loads a draft's files when it is opened again before they arrived", async () => {
	const draft = { id: "draft-b", body: "<p>B</p>", date: "2026-12-23T08:00:00.000Z", attachments: [STORED] };
	await moveOn(draft);
	expect(form.isLoadingAttachments).toBe(true);
	await moveOn({ ...draft });
	await act(async () => files.load!(loaded));
	expect(form.isLoadingAttachments).toBe(false);
	expect(form.attachments).toHaveLength(1);
	// And what is typed is saved.
	server.drafts.set("draft-b", "<p>B</p>");
	await act(async () => form.setBody("<p>B, edited</p>"));
	await tick(3000);
	expect([...server.drafts.values()]).toEqual(["<p>B, edited</p>"]);
});

it("does not hold up the next message when the files of the one before are still loading", async () => {
	await moveOn({ id: "draft-b", body: "<p>B</p>", attachments: [STORED] });
	const late = files.load!;
	await moveOn();
	expect(form.isLoadingAttachments).toBe(false);
	await act(async () => late(loaded));
	expect(form.attachments).toEqual([]);
});

it("takes over a stored copy that was changed elsewhere, but never over an edit made here", async () => {
	const at = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
	await moveOn({ id: "draft-b", body: "<p>Old</p>", date: at(0) });
	await moveOn({ id: "draft-b", body: "<p>From another tab</p>", date: at(1) });
	expect(form.body).toContain("From another tab");
	await act(async () => form.setBody("<p>From another tab, edited here</p>"));
	await moveOn({ id: "draft-b", body: "<p>Changed again</p>", date: at(2) });
	expect(form.body).toContain("edited here");
	expect(toasts).toEqual([{ kind: "info", message: expect.stringContaining("changed somewhere else") }]);
});

it("does not send a draft a second time when it is opened again while it is being sent", async () => {
	server.drafts.set("draft-a", "<p>A</p>");
	const draft = { id: "draft-a", body: "<p>A</p>", date: "2026-12-23T08:00:00.000Z" };
	await moveOn(draft);
	const send = server.send;
	let answer = () => {};
	server.send = async (args) => {
		await new Promise<void>((resolve) => (answer = resolve));
		return send(args);
	};
	let closed = 0;
	let done: Promise<void>;
	await act(async () => void (done = form.handleSend(null, () => closed++)));
	await moveOn();
	await moveOn({ ...draft });
	await act(async () => form.handleSend(null, () => closed++));
	expect(form.error).toBe("This message is already being sent.");
	await act(async () => answer());
	await act(async () => done);
	server.send = send;
	expect(server.sent).toHaveLength(1);
	// Its window, on a stored draft that is gone, closes with it.
	expect(closed).toBe(0);
	expect(useUIStore.getState().isComposing).toBe(false);
	await act(async () => root.unmount());
	await tick();
	expect([...server.drafts.values()]).toEqual([]);
});

it("makes no copy of a message that is on its way when the composer moves on", async () => {
	await write("Message A");
	const release = holdSaves();
	await tick(3000);
	await write("Message A, more");
	let done: Promise<void>;
	await act(async () => void (done = form.handleSend(null, () => {})));
	await moveOn();
	await release();
	await act(async () => done);
	await tick();
	// The autosave that was under way, and nothing after it.
	expect(server.saved).toHaveLength(1);
	expect([...server.drafts.values()]).toEqual([]);
});

it("says that it does not know when no answer came", async () => {
	await write("Message A");
	const send = server.send;
	let fail = () => {};
	server.send = () => new Promise((_, reject) => (fail = () => reject(new Error("The operation was aborted."))));
	let done: Promise<void>;
	await act(async () => void (done = form.handleSend(null, () => {})));
	await moveOn();
	await act(async () => fail());
	await act(async () => done);
	await tick();
	server.send = send;
	expect(errors()).toEqual([{ kind: "error", message: expect.stringMatching(/not known whether the message was sent/) }]);
	expect([...server.drafts.values()]).toEqual([expect.stringContaining("Message A")]);
});

/** The composer as another page, or the same one entered again, mounts it: only while the store says one is open. */
async function enterPage() {
	root = createRoot(document.createElement("div"));
	await act(async () => useUIStore.getState().isComposing && root.render(h(Form)));
}
const leavePage = async () => {
	await act(async () => root.unmount());
	await tick();
};
/** Hold the send; the returned functions let it end. */
function holdSend() {
	const send = server.send;
	let accept = () => {};
	let refuse = (_: Error) => {};
	const answered = new Promise<void>((resolve, reject) => {
		accept = resolve;
		refuse = reject;
	});
	server.send = async (args) => {
		server.send = send;
		await answered;
		return send(args);
	};
	return { accept: () => act(async () => accept()), refuse: (error: Error) => act(async () => refuse(error)) };
}
const open = (draft: object) => ({ mode: "new", originalEmail: null, draftEmail: { recipient: "b@acme.com", subject: "B", ...draft } });

it("does not show a sent draft again after a page change", async () => {
	server.drafts.set("draft-p", "<p>P</p>");
	await moveOn({ id: "draft-p", body: "<p>P</p>" });
	const sending = holdSend();
	let done: Promise<void>;
	await act(async () => void (done = form.handleSend(null, () => useUIStore.getState().closeCompose())));
	await leavePage();
	await sending.accept();
	await act(async () => done);
	expect(server.sent).toHaveLength(1);
	expect(useUIStore.getState().isComposing).toBe(false);
	await enterPage();
	expect([...server.drafts.values()]).toEqual([]);
	expect(errors()).toEqual([]);
});

it("closes on a page change with the text saved, and leaves a composer opened since alone", async () => {
	await write("One");
	await leavePage();
	expect([...server.drafts.values()]).toEqual([expect.stringContaining("One")]);
	expect(useUIStore.getState().isComposing).toBe(false);

	useUIStore.setState({ isComposing: true, composeOptions: { mode: "new", originalEmail: null } } as never);
	await enterPage();
	await act(async () => {
		root.unmount();
		// Compose pressed on the way out.
		useUIStore.getState().startCompose({ mode: "new", originalEmail: null } as never);
	});
	expect(useUIStore.getState().isComposing).toBe(true);
});

it("keeps what was written, files included, in a draft opened again while its first version was sent", async () => {
	const file = { id: "f1", file: new File(["x"], "a.txt"), name: "a.txt", size: 1, type: "text/plain" };
	for (const saved of [true, false]) {
		const id = `draft-f-${saved}`;
		const draft = { id, body: "<p>First</p>", date: new Date().toISOString(), attachments: [STORED] };
		server.drafts.clear();
		server.saved.length = 0;
		server.drafts.set(id, "<p>First</p>");
		useUIStore.setState({ isComposing: true });
		await moveOn(draft);
		await act(async () => files.load!({ files: [file], failed: [] }));
		const sending = holdSend();
		let done: Promise<void>;
		await act(async () => void (done = form.handleSend(null, () => {})));
		await moveOn();
		await moveOn({ ...draft });
		await act(async () => files.load!({ files: [file], failed: [] }));
		await act(async () => form.setBody("<p>First, and more</p>"));
		if (saved) await tick(3000);
		await sending.accept();
		await act(async () => done);
		// Saved while the first version was on its way, they are a draft of their own, and stay open.
		expect(useUIStore.getState().isComposing).toBe(saved);
		await leavePage();
		expect([...server.drafts.values()]).toEqual(["<p>First, and more</p>"]);
		// The new row was given the files too.
		expect(server.saved.at(-1)).toMatchObject({ replace_attachments: true, body: "<p>First, and more</p>" });
		await enterPage();
		useUIStore.setState({ isComposing: true });
		await enterPage();
	}
});

it("does not store the words of a sent draft again when another window had saved them before", async () => {
	const { startSending, draftSent, endSending } = await import("~/lib/draft-rows");
	server.drafts.set("draft-r", "<p>R</p>");
	await moveOn({ id: "draft-r", body: "<p>R</p>" });
	await act(async () => form.setBody("<p>R, edited</p>"));
	await tick(3000);
	// Send draft in the message view, from that copy.
	const reader = {};
	expect(startSending("draft-r", reader)).toBe(true);
	await act(async () => form.handleSend(null, () => {}));
	expect(form.error).toBe("This message is already being sent.");
	server.drafts.delete("draft-r");
	await act(async () => draftSent("draft-r", reader));
	endSending(reader);
	expect(useUIStore.getState().isComposing).toBe(false);
	await leavePage();
	expect([...server.drafts.values()]).toEqual([]);
});

it("counts an added file as an edit when the stored copy was changed elsewhere", async () => {
	await moveOn({ id: "draft-b", body: "<p>Mine</p>", date: "2026-12-23T08:00:00.000Z" });
	await act(async () => form.setAttachments([{ id: "f1", file: new File(["x"], "a.txt"), name: "a.txt", size: 1, type: "text/plain" }] as never));
	await moveOn({ id: "draft-b", body: "<p>Theirs</p>", date: "2026-12-23T09:00:00.000Z" });
	expect(form.body).toContain("Mine");
	expect(form.attachments).toHaveLength(1);
	expect(server.saved).toEqual([]);
	expect(toasts).toEqual([expect.objectContaining({ message: expect.stringContaining("changed somewhere else") })]);
});

for (const saved of [true, false]) {
	it(`keeps both versions when a send fails after its draft was opened again and edited (${saved ? "saved" : "not saved yet"})`, async () => {
		const file = { id: "f1", file: new File(["x"], "a.txt"), name: "a.txt", size: 1, type: "text/plain" };
		const id = `draft-c-${saved}`;
		server.drafts.set(id, "<p>C</p>");
		const draft = { id, body: "<p>C</p>", date: new Date().toISOString(), attachments: [STORED] };
		await moveOn(draft);
		await act(async () => files.load!({ files: [file], failed: [] }));
		await act(async () => form.setBody("<p>C, first words</p>"));
		const sending = holdSend();
		let done: Promise<void>;
		await act(async () => void (done = form.handleSend(null, () => {})));
		await moveOn();
		await moveOn({ ...draft });
		await act(async () => files.load!({ files: [file], failed: [] }));
		await act(async () => form.setBody("<p>C, second words</p>"));
		if (saved) await tick(3000);
		await sending.refuse(new ApiError(422, { error: "Refused." }));
		await act(async () => done);
		await tick(3000);
		expect([...server.drafts.values()].sort()).toEqual(["<p>C, first words</p>", "<p>C, second words</p>"]);
		// The second of them to be saved got a draft of its own, with the file too.
		expect(server.saved.filter((draft) => draft.draft_id === undefined)).toEqual([
			expect.objectContaining({ body: `<p>C, ${saved ? "second" : "first"} words</p>`, replace_attachments: true }),
		]);
		expect(errors()).toEqual([{ kind: "error", message: "Refused. The message was not sent. It is in Drafts." }]);
	});
}

it("says so when the words of a failed send could not be saved, and saves them on Try again", async () => {
	await write("Message A");
	const sending = holdSend();
	let done: Promise<void>;
	await act(async () => void (done = form.handleSend(null, () => {})));
	await moveOn();
	server.failSave = true;
	await sending.refuse(new ApiError(422, { error: "Refused." }));
	await act(async () => done);
	await tick();
	expect(errors()).toEqual([{ kind: "error", message: "Refused. The message was not sent. Its last changes could not be saved." }]);
	server.failSave = false;
	await act(async () => toasts.at(-1)!.action!.onClick(() => {}));
	expect([...server.drafts.values()]).toEqual([expect.stringContaining("Message A")]);
	expect(errors()).toEqual([{ kind: "error", message: "Refused. The message was not sent. It is in Drafts." }]);
});

it("offers to try again when saving on close fails", async () => {
	await write("One");
	server.failSave = true;
	await leavePage();
	expect(errors()).toHaveLength(1);
	server.failSave = false;
	await act(async () => toasts.at(-1)!.action!.onClick(() => {}));
	expect([...server.drafts.values()]).toEqual([expect.stringContaining("One")]);
});

it("saves the text, and only the text, of a draft whose files are still loading", async () => {
	server.drafts.set("draft-b", "<p>B</p>");
	await moveOn({ id: "draft-b", body: "<p>B</p>", attachments: [STORED] });
	await act(async () => form.setBody("<p>B, edited</p>"));
	await moveOn();
	await tick();
	expect([...server.drafts.values()]).toEqual(["<p>B, edited</p>"]);
	expect(server.saved.at(-1)!.replace_attachments).toBeUndefined();
});

it("opens a draft from its stored copy, after the saves under way", async () => {
	const { newestDraft } = await import("~/lib/draft-rows");
	// A new message: its row has no name yet when the last words are typed and saved.
	await write("First words");
	const release = holdSaves();
	await tick(3000);
	await write("First words and the last");
	await moveOn();
	const { hold } = server;
	server.hold = null;
	const save = server.save;
	let second = () => {};
	server.save = async (args) => {
		await new Promise<void>((resolve) => (second = resolve));
		return save(args);
	};
	expect(hold).not.toBeNull();
	await release();
	// The first save landed, so the draft is in the list. The last words are still on their way.
	const row = [...server.drafts.keys()][0]!;
	expect(server.drafts.get(row)).not.toContain("the last");
	const read = vi.fn(async () => server.drafts.get(row));
	let copy: string | undefined;
	void newestDraft(row, read).then((c) => (copy = c));
	await tick(1000);
	expect(read).not.toHaveBeenCalled();
	await act(async () => second());
	await tick();
	server.save = save;
	expect(copy).toContain("First words and the last");
});

it("does not open a draft that is not saved yet after ten seconds, nor one sent while it was read", async () => {
	const { newestDraft, draftSaving, draftSent } = await import("~/lib/draft-rows");
	let saved = () => {};
	draftSaving("draft-s", new Promise<void>((resolve) => (saved = resolve)));
	const read = vi.fn(async () => "copy");
	const refused = expect(newestDraft("draft-s", read)).rejects.toThrow("still being saved");
	await tick(10_000);
	await refused;
	expect(read).not.toHaveBeenCalled();
	await act(async () => saved());
	expect(await newestDraft("draft-s", read)).toBe("copy");

	const sentMeanwhile = vi.fn(async () => {
		if (sentMeanwhile.mock.calls.length > 1) throw new Error("not found");
		draftSent("draft-s", {});
		return "copy";
	});
	await expect(newestDraft("draft-s", sentMeanwhile)).rejects.toThrow("not found");
});

for (const [name, send] of [["a failed save on close", false], ["a failed send", true]] as const) {
	it(`Try again after ${name} does not replace what was written since`, async () => {
		const id = `draft-t-${send}`;
		server.drafts.set(id, "<p>T</p>");
		// A cancelled scheduled message keeps the date it was to go out.
		const draft = { id, body: "<p>T</p>", date: new Date(Date.now() + 86_400_000).toISOString() };
		await moveOn(draft);
		await act(async () => form.setBody("<p>T, old words</p>"));
		server.failSave = true;
		if (send) {
			const sending = holdSend();
			let done: Promise<void>;
			await act(async () => void (done = form.handleSend(null, () => {})));
			await moveOn();
			await sending.refuse(new ApiError(422, { error: "Refused." }));
			await act(async () => done);
		} else await moveOn();
		await tick();
		server.failSave = false;
		const again = toasts.findLast((toast) => toast.action)!.action!;
		expect(again.label).toBe("Try again");
		await moveOn({ ...draft });
		await act(async () => form.setBody("<p>T, new words</p>"));
		await tick(3000);
		await act(async () => again.onClick(() => {}));
		await tick();
		expect([...server.drafts.values()].sort()).toEqual(["<p>T, new words</p>", "<p>T, old words</p>"]);
		expect(server.drafts.get(id)).toBe("<p>T, new words</p>");
	});
}

it("does not send a draft whose first save shows it is being sent from the list", async () => {
	const { startSending, endSending } = await import("~/lib/draft-rows");
	await write("One");
	const release = holdSaves();
	await tick(3000);
	let done: Promise<void>;
	await act(async () => void (done = form.handleSend(null, () => {})));
	// Its row is listed before the answer of the save, and Send draft is pressed there.
	const reader = {};
	startSending(`d${server.test}-1`, reader);
	await release();
	await act(async () => done);
	expect(server.sent).toHaveLength(0);
	expect(form.error).toBe("This message is already being sent.");
	endSending(reader);
});

it("keeps to the draft when another tab was the last to store it", async () => {
	const { draftWritten } = await import("~/lib/draft-rows");
	server.drafts.set("draft-o", "<p>O</p>");
	draftWritten("draft-o");
	await moveOn({ id: "draft-o", body: "<p>O</p>", date: "2026-12-23T09:00:00.000Z" });
	await act(async () => form.setBody("<p>O, edited</p>"));
	await moveOn();
	await tick();
	expect([...server.drafts.entries()]).toEqual([["draft-o", "<p>O, edited</p>"]]);
});

it("keeps words written while the message view is sending the same draft", async () => {
	const { startSending, draftSent, endSending } = await import("~/lib/draft-rows");
	for (const pause of [0, 3000]) {
		const id = `draft-v-${pause}`;
		server.drafts.clear();
		server.drafts.set(id, "<p>V</p>");
		useUIStore.setState({ isComposing: true });
		await moveOn({ id, body: "<p>V</p>", date: new Date().toISOString() });
		const reader = {};
		startSending(id, reader);
		await act(async () => form.setBody("<p>V, and more</p>"));
		// Closed at once, or after autosave had written it.
		await tick(pause);
		await moveOn();
		await tick();
		server.drafts.delete(id);
		await act(async () => draftSent(id, reader));
		endSending(reader);
		expect([...server.drafts.values()]).toEqual(["<p>V, and more</p>"]);
	}
});

it("keeps both texts when two saves of one draft wait at the same time", async () => {
	server.drafts.set("draft-w", "<p>W</p>");
	const draft = { id: "draft-w", body: "<p>W</p>", date: new Date().toISOString() };
	await moveOn(draft);
	await act(async () => form.setBody("<p>W, one</p>"));
	server.failSave = true;
	await moveOn();
	await tick();
	const again = toasts.findLast((toast) => toast.action)!.action!;
	server.failSave = false;
	await moveOn({ ...draft });
	await act(async () => form.setBody("<p>W, two</p>"));
	const release = holdSaves();
	await moveOn();
	// The second text is on its way, not answered, when the first is tried again.
	await act(async () => again.onClick(() => {}));
	await release();
	await tick();
	expect([...server.drafts.values()].sort()).toEqual(["<p>W, one</p>", "<p>W, two</p>"]);
});

it("says when an earlier version went out, and does not send a second one meanwhile", async () => {
	const { startSending, draftSent, endSending } = await import("~/lib/draft-rows");
	server.drafts.set("draft-e", "<p>E</p>");
	await moveOn({ id: "draft-e", body: "<p>E</p>", date: new Date().toISOString() });
	const reader = {};
	startSending("draft-e", reader);
	await act(async () => form.setBody("<p>E, and more</p>"));
	await tick(3000);
	await act(async () => form.handleSend(null, () => {}));
	expect(form.error).toBe("This message is already being sent.");
	expect(server.sent).toHaveLength(0);
	server.drafts.delete("draft-e");
	await act(async () => draftSent("draft-e", reader));
	endSending(reader);
	expect(form.error).toMatch(/^An earlier version of this message was sent/);
	expect(form.body).toContain("and more");
	expect(useUIStore.getState().isComposing).toBe(true);
	// Sending the later version is the person's to decide.
	await act(async () => form.handleSend(null, () => {}));
	expect(server.sent).toHaveLength(1);
});

it("reads a draft again when it was stored during the read", async () => {
	const { newestDraft, draftWritten } = await import("~/lib/draft-rows");
	const read = vi.fn(async () => {
		if (read.mock.calls.length === 1) draftWritten("draft-m");
		return `copy ${read.mock.calls.length}`;
	});
	expect(await newestDraft("draft-m", read)).toBe("copy 2");
});

it("does not take the older copy without a word when the save it waited for failed", async () => {
	const { newestDraft } = await import("~/lib/draft-rows");
	server.drafts.set("draft-x", "<p>X</p>");
	await moveOn({ id: "draft-x", body: "<p>X</p>", date: new Date().toISOString() });
	await act(async () => form.setBody("<p>X, edited</p>"));
	const release = holdSaves();
	server.failSave = true;
	await tick(3000);
	const read = vi.fn(async () => "older copy");
	const refused = expect(newestDraft("draft-x", read)).rejects.toThrow("could not be saved");
	await release();
	await refused;
	expect(read).not.toHaveBeenCalled();
	// Asked again, the person knows.
	expect(await newestDraft("draft-x", read)).toBe("older copy");
});

const file = { id: "f1", file: new File(["x"], "a.txt"), name: "a.txt", size: 1, type: "text/plain" };

it("never empties a draft's files because its text was saved while they were loading", async () => {
	for (const failFirst of [true, false]) {
		const id = `draft-y-${failFirst}`;
		server.saved.length = 0;
		toasts.length = 0;
		server.drafts.set(id, "<p>Y</p>");
		useUIStore.setState({ isComposing: true });
		await moveOn({ id, body: "<p>Y</p>", date: new Date().toISOString(), attachments: [STORED] });
		const arrive = files.load!;
		await act(async () => form.setBody("<p>Y, edited</p>"));
		const release = holdSaves();
		server.failSave = failFirst;
		await leavePage();
		// The files come after the composer has closed, before the save is answered or tried again.
		await act(async () => arrive({ files: [file], failed: [] }));
		await release();
		await tick();
		server.failSave = false;
		if (failFirst) await act(async () => toasts.findLast((toast) => toast.action)!.action!.onClick(() => {}));
		await tick();
		expect(server.drafts.get(id)).toBe("<p>Y, edited</p>");
		expect(server.saved.map((draft) => draft.replace_attachments)).toEqual(failFirst ? [undefined, undefined] : [undefined]);
		await enterPage();
		useUIStore.setState({ isComposing: true });
		await enterPage();
	}
});

for (const [name, end] of [
	["they arrive", "arrive"],
	["the save with them fails", "fail"],
	["they never arrive", "stall"],
] as const) {
	it(`gives words that need a draft of their own the files too: still loading, and ${name}`, async () => {
		const { startSending, endSending } = await import("~/lib/draft-rows");
		const id = `draft-z-${end}`;
		server.drafts.set(id, "<p>Z</p>");
		await moveOn({ id, body: "<p>Z</p>", date: new Date().toISOString(), attachments: [STORED] });
		const arrive = files.load!;
		const reader = {};
		startSending(id, reader);
		await act(async () => form.setBody("<p>Z, and more</p>"));
		await leavePage();
		// The words don't wait for the files.
		expect([...server.drafts.values()].sort()).toEqual(["<p>Z, and more</p>", "<p>Z</p>"].sort());
		if (end !== "arrive") {
			if (end === "fail") {
				server.failSave = true;
				await act(async () => arrive({ files: [file], failed: [] }));
			} else await tick(20_000);
			await tick();
			// Not called saved while the files are missing.
			expect(toasts.map((toast) => toast.message)).toEqual([expect.stringContaining("may be incomplete")]);
			server.failSave = false;
			toasts.at(-1)!.action!.onClick(() => {});
			await tick();
		}
		// Tried again, they are fetched again: the first request may never end.
		if (end === "stall") expect(files.load).not.toBe(arrive);
		if (end !== "fail") await act(async () => files.load!({ files: [file], failed: [] }));
		await tick();
		endSending(reader);
		// One draft of its own, with the file, and the one being sent as it was.
		const own = [...server.drafts.keys()].find((key) => key !== id)!;
		expect([...server.drafts.keys()].sort()).toEqual([id, own].sort());
		expect(server.saved.at(-1)).toMatchObject({ draft_id: own, replace_attachments: true, body: "<p>Z, and more</p>" });
		expect(server.saved.filter((draft) => draft.replace_attachments).every((draft) => (draft as { attachments?: unknown[] }).attachments?.length === 1)).toBe(true);
		expect(toasts.at(-1)).toMatchObject({ kind: "success", message: "Draft saved" });
	});
}

it("keeps the words typed in a new forward whose files are still loading, and its files", async () => {
	const parent = { id: "mail-2", thread_id: "thread-2", sender: "jo@shop.example.com", recipient: "me@acme.com", subject: "Plan", body: "<p>Hi</p>", date: "2026-12-23T08:00:00.000Z", attachments: [STORED] };
	await act(async () => useUIStore.setState({ composeOptions: { mode: "forward", originalEmail: parent } } as never));
	const arrive = files.load!;
	await act(async () => form.setBody("<p>For you</p>"));
	await leavePage();
	expect([...server.drafts.values()]).toEqual([expect.stringContaining("For you")]);
	await act(async () => arrive({ files: [file], failed: [] }));
	await tick();
	expect(server.drafts.size).toBe(1);
	expect(server.saved.at(-1)).toMatchObject({ draft_id: [...server.drafts.keys()][0], replace_attachments: true });
	expect(errors()).toEqual([]);
});

it("goes on saving the next message while Save of the one before is still waiting", async () => {
	await write("Message A");
	const release = holdSaves();
	let saving: Promise<void>;
	await act(async () => void (saving = form.handleSaveDraft()));
	expect(form.isSavingDraft).toBe(true);
	await moveOn();
	server.hold = null;
	expect(form.isSavingDraft).toBe(false);
	await write("Message B");
	await tick(3000);
	expect([...server.drafts.values()]).toEqual([expect.stringContaining("Message B")]);
	await release();
	await act(async () => saving);
	expect([...server.drafts.values()].sort()).toEqual([expect.stringContaining("Message A"), expect.stringContaining("Message B")]);
});

it("tries the files again on closing when they could not be stored with a draft made anew", async () => {
	await write("One");
	await act(async () => form.setAttachments([file] as never));
	await tick(3000);
	// Deleted in another tab, then edited here: the words make a new row, and the save of the files fails.
	server.drafts.clear();
	const save = server.save;
	server.save = async (args) => {
		if (server.drafts.size > 0) throw new Error("offline");
		return save(args);
	};
	await act(async () => form.setBody("<p>One, two</p>"));
	await tick(3000);
	server.save = save;
	const row = [...server.drafts.keys()][0];
	const before = server.saved.length;
	await leavePage();
	expect(server.saved).toHaveLength(before + 1);
	expect(server.saved.at(-1)).toMatchObject({ draft_id: row, replace_attachments: true });
	expect(toasts.at(-1)).toMatchObject({ message: "Draft saved" });
});

it("removes the draft a message got between two tries of the same send", async () => {
	await write("One");
	const release = holdSaves();
	await tick(3000);
	const send = server.send;
	// The first try is accepted, but its answer never comes. It could name no draft yet.
	server.send = async () => {
		throw new Error("The operation was aborted.");
	};
	let done: Promise<void>;
	await act(async () => void (done = form.handleSend(null, () => {})));
	await tick(2_000);
	await act(async () => done);
	await release();
	server.hold = null;
	await tick();
	expect(server.drafts.size).toBe(1);
	// The second is answered from the first, so the server removes no draft.
	server.send = async () => ({ id: "queued", replaced: undefined });
	await act(async () => form.handleSend(null, () => {}));
	await tick();
	server.send = send;
	expect([...server.drafts.values()]).toEqual([]);
	expect(errors().filter((toast) => /copy/.test(toast.message))).toEqual([]);
});

it("does not say that a message was not sent when only the second try was refused", async () => {
	await write("Message A");
	const send = server.send;
	server.send = async () => {
		throw new Error("The operation was aborted.");
	};
	await act(async () => form.handleSend(null, () => {}));
	const sending = holdSend();
	let done: Promise<void>;
	await act(async () => void (done = form.handleSend(null, () => {})));
	await moveOn();
	await sending.refuse(new ApiError(409, { error: "A request with this Idempotency-Key is still being processed.", code: "idempotency_request_in_progress" }));
	await act(async () => done);
	await tick();
	server.send = send;
	expect(errors()).toEqual([
		{ kind: "error", message: expect.stringMatching(/^The app got no answer.*Press Send again: it goes out only once\.$/) },
		{ kind: "error", message: expect.stringMatching(/^The first try is still being worked on.*not known whether the message was sent/) },
	]);
});

it("removes the files of a row that lacked them when the person has taken them out since", async () => {
	await write("One");
	await act(async () => form.setAttachments([file] as never));
	await tick(3000);
	server.drafts.clear();
	const save = server.save;
	// The words make a new row. The save with the files gets through, but its answer is lost.
	server.save = async (args) => {
		const result = await save(args);
		if ((args.draft as { replace_attachments?: boolean }).replace_attachments) throw new Error("The operation was aborted.");
		return result;
	};
	await act(async () => form.setBody("<p>One, two</p>"));
	await tick(3000);
	server.save = save;
	await act(async () => form.setAttachments([]));
	await leavePage();
	expect(server.saved.at(-1)).toMatchObject({ replace_attachments: true, attachments: [] });
});

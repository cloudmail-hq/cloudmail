/**
 * Every send of the web app takes one path, and goes out once.
 *
 * With the undo delay off, a message used to go to `POST /emails`, which knows
 * neither the message being answered nor the draft: replies left their
 * conversation and the draft stayed. It is queued now like any other and sent
 * at once. And a send whose answer never came, pressed again, repeats the same
 * request with the same key. The app's own code runs here, down to `fetch`,
 * against the server's real idempotency check.
 */
import { DatabaseSync } from "node:sqlite";
import { Hono } from "hono";
import { JSDOM } from "jsdom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { UNCONFIRMED_SEND_NOTICE } from "../shared/send-errors";
import { idempotency } from "../workers/lib/idempotency";
import {
	IDEMPOTENCY_INDEX_SQL,
	IDEMPOTENCY_TABLE_SQL,
	beginIdempotent,
	completeIdempotent,
	releaseIdempotent,
} from "../workers/lib/idempotency-store";

// A DOM for this file only, installed before React DOM loads; see mail-list-rows.test.ts.
const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true });
const g = globalThis as Record<string, unknown>;
for (const key of ["window", "document", "navigator", "Node", "Element", "HTMLElement", "Event", "getComputedStyle"]) {
	Object.defineProperty(g, key, { value: (dom.window as unknown as Record<string, unknown>)[key], configurable: true, writable: true });
}
g.IS_REACT_ACT_ENVIRONMENT = true;

const toasts = vi.hoisted(() => [] as { kind?: string; message: string; action?: { label: string; onClick: (dismiss: () => void) => void }; actions?: { label: string; onClick: (dismiss: () => void) => void }[] }[]);
vi.mock("~/lib/toast", async (original) => ({
	...(await original<typeof import("~/lib/toast")>()),
	showToast: (toast: never) => void toasts.push(toast),
	dismissToast: () => {},
}));

const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { act, createElement: h } = await import("react");
const { createRoot } = await import("react-dom/client");
const { DIRECT_SEND_FALLBACK_SECONDS, useSendWithUndo } = await import("~/hooks/useSendWithUndo");
const { ApiError } = await import("~/services/api");
const { approveNotice, sendNowNotice } = await import("~/lib/send-now-outcome");
const { DEFAULT_PREFERENCES } = await import("~/queries/preferences");
const { queryKeys } = await import("~/queries/keys");

const ME = "me@acme.com";
type Queued = { id: string; body: Record<string, unknown>; status: "pending" | "sent"; folder_id?: string; delivery_error?: string };

/** The two routes the app sends through, behind the real middleware. */
function makeServer() {
	const db = new DatabaseSync(":memory:");
	db.exec(IDEMPOTENCY_TABLE_SQL);
	db.exec(IDEMPOTENCY_INDEX_SQL);
	const sql = {
		exec(query: string, ...bindings: unknown[]) {
			const rows = db.prepare(query).all(...(bindings as never[])) as never[];
			return { toArray: () => rows };
		},
	};
	const backend = {
		idempotencyBegin: async (input: never) => beginIdempotent(sql, { ...(input as object), now: Date.now() } as never),
		idempotencyComplete: async (input: never) => completeIdempotent(sql, { ...(input as object), now: Date.now() } as never),
		idempotencyRelease: async (input: never) => releaseIdempotent(sql, input),
	};
	const state = {
		queue: [] as Queued[],
		paths: [] as string[],
		/** The next answer of the queueing route, after it has done its work. */
		answer: null as null | (() => Response),
		sendNow: (row: Queued): Response => {
			if (row.status === "sent") return Response.json({ error: "Cannot send — already sent" }, { status: 409 });
			row.status = "sent";
			return Response.json({ status: "sent" });
		},
	};
	const app = new Hono();
	app.use("*", async (c, next) => {
		state.paths.push(`${c.req.method} ${new URL(c.req.url).pathname.split("/").slice(5).join("/")}`);
		await next();
	});
	const route = "/api/v1/mailboxes/:mailboxId/scheduled-sends";
	app.use(route, idempotency({ route: `POST ${route}`, backend: () => backend as never, principal: () => "u1" }) as never);
	app.post(route, async (c) => {
		const refuse = state.answer;
		state.answer = null;
		if (refuse) return refuse();
		const row: Queued = { id: `q${state.queue.length + 1}`, body: await c.req.json(), status: "pending" };
		state.queue.push(row);
		return c.json({ id: row.id, status: "scheduled", send_at: new Date(Date.now() + Number(row.body.delay_seconds) * 1000).toISOString() }, 201);
	});
	app.get("/api/v1/mailboxes/:mailboxId/emails/:id", (c) => {
		const row = state.queue.find((r) => r.id === c.req.param("id"));
		if (!row) return c.json({ error: "Not found" }, 404);
		return c.json({ id: row.id, folder_id: row.folder_id ?? (row.status === "sent" ? "sent" : "scheduled"), delivery_error: row.delivery_error });
	});
	app.post(`${route}/:id/send-now`, (c) => state.sendNow(state.queue.find((row) => row.id === c.req.param("id"))!));
	app.delete(`${route}/:id`, (c) => c.json({ status: "cancelled" }));
	return { app, queue: state.queue, paths: state.paths, state };
}

let server: ReturnType<typeof makeServer>;
let send: ReturnType<typeof useSendWithUndo>;
let root: ReturnType<typeof createRoot>;
/** Set while the answer to the next request is to be lost; called once the server has done its work. */
let worked: (() => void) | null = null;

function Sender() {
	send = useSendWithUndo();
	return null;
}
const mount = async (undoWindowEnabled: boolean) => {
	const client = new QueryClient();
	client.setQueryData(queryKeys.preferences, { ...DEFAULT_PREFERENCES, sending: { undoWindowEnabled, undoWindowSeconds: 30 } });
	root = createRoot(document.createElement("div"));
	await act(async () => root.render(h(QueryClientProvider, { client }, h(Sender))));
};
const press = async (html: string, more: Record<string, unknown> = {}) => {
	let result: Awaited<ReturnType<typeof send>> | undefined;
	await act(async () => void (result = await send({ mailboxId: ME, email: { to: "jo@shop.example.com", subject: "Hi", html }, ...more })));
	return result;
};
/** Press Send, and let 30 seconds pass without an answer. */
const pressUnanswered = async (html: string, more: Record<string, unknown> = {}) => {
	const done = new Promise<void>((resolve) => (worked = resolve));
	let error: unknown;
	const pressed = send({ mailboxId: ME, email: { to: "jo@shop.example.com", subject: "Hi", html }, ...more }).catch((e: unknown) => (error = e));
	await act(async () => done);
	await act(async () => void (await vi.advanceTimersByTimeAsync(30_000)));
	await act(async () => void (await pressed));
	expect(error).toBeDefined();
};

beforeEach(() => {
	vi.useFakeTimers();
	server = makeServer();
	toasts.length = 0;
	worked = null;
	vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
		const lost = worked;
		worked = null;
		const { signal, ...request } = init;
		const response = await server.app.request(`http://localhost${url}`, request);
		if (!lost) return response;
		return new Promise<Response>((_, reject) => {
			signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
			lost();
		});
	});
});
afterEach(async () => {
	await act(async () => root.unmount());
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

const threading = { replyToEmailId: "mail-1", threadedMode: "reply", supersedesDraftId: "d1" };

it("with the delay off, queues the message like any other and sends it at once", async () => {
	await mount(false);
	const result = await press("<p>One</p>", threading);
	expect(server.queue).toEqual([
		{
			id: "q1",
			status: "sent",
			body: expect.objectContaining({ reply_to_email_id: "mail-1", threaded_mode: "reply", supersedes_draft_id: "d1", delay_seconds: DIRECT_SEND_FALLBACK_SECONDS }),
		},
	]);
	expect(server.paths).toEqual(["POST scheduled-sends", "POST scheduled-sends/q1/send-now"]);
	expect(result).toEqual({ id: "q1", replaced: "d1" });
	// Nothing to undo, so no card that offers it.
	expect(toasts).toEqual([{ kind: "success", message: "Message sent." }]);
});

it("says what happened although the composer has closed since", async () => {
	await mount(false);
	await act(async () => {
		await send({ mailboxId: ME, email: { to: "jo@shop.example.com", subject: "Hi", html: "<p>One</p>" } });
		root.unmount();
	});
	await act(async () => void (await vi.advanceTimersByTimeAsync(10)));
	expect(toasts).toEqual([{ kind: "success", message: "Message sent." }]);

	for (const [label, said] of [["Undo", "Send undone. Saved to Drafts."], ["Send now", "Message sent."]] as const) {
		await mount(true);
		await press("<p>Two</p>");
		await act(async () => root.unmount());
		const card = toasts.at(-1)!;
		await act(async () => [card.action!, ...card.actions!].find((action) => action.label === label)!.onClick(() => {}));
		await act(async () => void (await vi.advanceTimersByTimeAsync(10)));
		expect(toasts.at(-1)).toMatchObject({ kind: "success", message: said });
	}
	root = createRoot(document.createElement("div"));
});

it("with the delay on, waits for it and offers Undo and Send now", async () => {
	await mount(true);
	await press("<p>One</p>", threading);
	expect(server.queue).toEqual([{ id: "q1", status: "pending", body: expect.objectContaining({ reply_to_email_id: "mail-1", supersedes_draft_id: "d1", delay_seconds: 30 }) }]);
	expect(toasts.map((toast) => toast.message)).toEqual(["Sending in 30s"]);
	await act(async () => toasts[0]!.actions!.find((action) => action.label === "Send now")!.onClick(() => {}));
	expect(server.queue[0]!.status).toBe("sent");
	expect(toasts.at(-1)).toEqual({ kind: "success", message: "Message sent." });
});

it("says what became of a message that did not go out at once", async () => {
	await mount(false);
	const answers: [Record<string, unknown> | null, number, unknown][] = [
		[{ error: "Delivery failed and the message has been saved to Drafts: address blocked", code: "send_failed" }, 502, { kind: "error", message: "Delivery failed and the message has been saved to Drafts: address blocked", durationMs: 0 }],
		[{ error: "Delivery failed, and will be retried: rate limit", code: "send_will_retry" }, 502, { kind: "warning", message: "Not sent yet. It waits in Scheduled and is tried again by itself, so there is no need to send it again. rate limit", durationMs: 0 }],
		[{ error: UNCONFIRMED_SEND_NOTICE, code: "send_unconfirmed" }, 502, { kind: "warning", message: UNCONFIRMED_SEND_NOTICE, durationMs: 0 }],
		[{ error: "Sending limit reached." }, 503, { kind: "warning", message: "Not sent yet. It waits in Scheduled. Sending limit reached.", durationMs: 0 }],
		[{ error: "Cannot send — already sending" }, 409, { kind: "info", message: "Sending…" }],
		[{ error: "This message was not sent. The reason is shown with it.", code: "not_sent" }, 409, { kind: "error", message: "This message was not sent. The reason is shown with it.", durationMs: 0 }],
		[{ error: "Cannot send — already sent" }, 409, { kind: "success", message: "Message sent." }],
		// No answer at all: the message is on the server, which sends it by itself.
		[null, 0, { kind: "warning", message: expect.stringMatching(/goes out by itself: look for it/), durationMs: 10_000 }],
	];
	for (const [n, [body, status, toast]] of answers.entries()) {
		toasts.length = 0;
		server.state.sendNow = () => {
			if (!body) throw new Error("the server failed");
			return Response.json(body, { status });
		};
		await press(`<p>${n}</p>`);
		expect(toasts).toEqual([toast]);
	}
	// Signed out or too many requests: the message is queued all the same.
	for (const status of [401, 403, 429]) {
		expect(sendNowNotice(new ApiError(status, { error: "Too many requests." }))).toMatchObject({ kind: "warning", message: "The message is in Scheduled and goes out by itself." });
	}
	// A dropped connection says as little.
	expect(sendNowNotice(new TypeError("Failed to fetch"))).toEqual(answers.at(-1)![2]);
});

for (const undo of [true, false]) {
	it(`sends once when the answer is lost and Send is pressed again (undo ${undo ? "on" : "off"})`, async () => {
		await mount(undo);
		const draft = {};
		await pressUnanswered("<p>One</p>", { draft });
		expect(server.queue).toHaveLength(1);
		// A late autosave gave the message a row meanwhile: still the same message.
		const result = await press("<p>One</p>", { draft, supersedesDraftId: "late" });
		expect(server.queue).toHaveLength(1);
		expect(result).toEqual({ id: "q1", replaced: undefined });
		// Its half minute is over, so with the delay on it goes out now too.
		expect(server.queue[0]!.status).toBe("sent");
		expect(toasts).toEqual([{ kind: "success", message: "Message sent." }]);
	});
}

it("says what became of the message when its first request took its course meanwhile", async () => {
	await mount(true);
	const cases: [Partial<Queued>, unknown][] = [
		[{ status: "sent" }, { kind: "success", message: "Message sent." }],
		[{ folder_id: "draft", delivery_error: "Address not set up." }, { kind: "error", message: "The message was not sent. It is in Drafts. Address not set up.", durationMs: 0 }],
		[{ folder_id: "draft" }, { kind: "error", message: "The message was not sent. It is in Drafts.", durationMs: 0 }],
	];
	for (const [n, [became, toast]] of cases.entries()) {
		toasts.length = 0;
		await pressUnanswered(`<p>${n}</p>`);
		Object.assign(server.queue[n]!, became);
		await press(`<p>${n}</p>`);
		expect(server.queue).toHaveLength(n + 1);
		// No countdown, and no Undo, for something that is over.
		expect(toasts).toEqual([toast]);
	}
});

it("counts down only what is left of the delay when the first answer was lost at once", async () => {
	await mount(true);
	const fetchNow = globalThis.fetch;
	vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
		await fetchNow(url, init);
		vi.stubGlobal("fetch", fetchNow);
		throw new TypeError("Failed to fetch");
	});
	await expect(press("<p>One</p>")).rejects.toThrow("Failed to fetch");
	await vi.advanceTimersByTimeAsync(12_000);
	await press("<p>One</p>");
	expect(server.queue).toHaveLength(1);
	expect(toasts.map((toast) => toast.message)).toEqual(["Sending in 18s"]);
});

it("treats a changed message, and the same text sent again after it went out, as new ones", async () => {
	await mount(false);
	await pressUnanswered("<p>One</p>");
	await press("<p>One, changed</p>");
	await press("<p>One, changed</p>");
	expect(server.queue.map((row) => row.body.html)).toEqual(["<p>One</p>", "<p>One, changed</p>", "<p>One, changed</p>"]);
});

it("asks again after a refusal that can change, with nothing replayed", async () => {
	await mount(false);
	for (const status of [400, 422, 500, 503]) {
		server.state.answer = () => Response.json({ error: `no ${status}` }, { status });
		await expect(press("<p>One</p>")).rejects.toThrow(`no ${status}`);
	}
	expect(server.queue).toHaveLength(0);
	await press("<p>One</p>");
	expect(server.queue).toHaveLength(1);
});

it("tells whoever approved a held message the truth, in words that stay", () => {
	expect(approveNotice(new ApiError(502, { error: UNCONFIRMED_SEND_NOTICE, code: "send_unconfirmed" }))).toEqual({ kind: "warning", message: UNCONFIRMED_SEND_NOTICE, durationMs: 0 });
	expect(approveNotice(new ApiError(502, { error: "2 of 5 sent, and one may have been.", code: "send_unconfirmed" }))).toMatchObject({ message: "2 of 5 sent, and one may have been." });
	expect(approveNotice(new ApiError(502, { error: "The provider refused it." }))).toEqual({ kind: "error", message: "The provider refused it.", durationMs: 0 });
	for (const none of [new TypeError("Failed to fetch"), new ApiError(500, { error: "Internal server error" })]) {
		expect(approveNotice(none)).toMatchObject({ kind: "warning", message: expect.stringMatching(/not known yet whether the message was sent/), durationMs: 0 });
	}
});

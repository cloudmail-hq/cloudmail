/**
 * Opening a conversation without a request waterfall, and marking it read
 * without refetching what the reader just loaded.
 *
 * `listedThreadId` lets the reader key its thread query from the list row in
 * the cache, so the thread GET starts with the detail GET. `markThreadReadInCache`
 * is what `useMarkThreadRead` does on success: patch the open conversation's
 * cached read flags and refetch only lists, tabs, triage and counts.
 */
import { MutationObserver, QueryClient, QueryObserver } from "@tanstack/react-query";
import { beforeEach, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
	getEmail: vi.fn(async (_mb: string, id: string) => ({ id, thread_id: "t1", read: false })),
	getThread: vi.fn(async () => [
		{ id: "a", thread_id: "t1", read: false },
		{ id: "b", thread_id: "t1", read: false },
	]),
}));
vi.mock("~/services/api", () => ({ default: api }));

import { listedThreadId, markThreadReadInCache, prefetchConversation } from "~/queries/emails";
import { queryKeys } from "~/queries/keys";
import type { Email } from "~/types";

const settle = () => new Promise((r) => setTimeout(r, 0));
const row = (id: string, thread_id: string | null, read = false) => ({ id, thread_id, read }) as unknown as Email;

beforeEach(() => {
	api.getEmail.mockClear();
	api.getThread.mockClear();
});

// ---------- listedThreadId ----------

it("finds the row in a cached folder page", () => {
	const qc = new QueryClient();
	qc.setQueryData(queryKeys.emails.list("mb", { folder: "inbox", page: "2", threaded: "true" }), {
		emails: [row("x", "tx"), row("a", "t1")],
		totalCount: 2,
	});
	expect(listedThreadId(qc, "mb", "a")).toBe("t1");
});

it("finds the row in inbox tabs, label pages and search results", () => {
	const qc = new QueryClient();
	qc.setQueryData(["emails", "mb", "tab", "q", 1], { emails: [row("a", "tab-t")], totalCount: 1 });
	expect(listedThreadId(qc, "mb", "a")).toBe("tab-t");

	const qc2 = new QueryClient();
	qc2.setQueryData(queryKeys.labels.emails("mb", "l1", { page: "1" }), { emails: [row("a", "label-t")], totalCount: 1 });
	expect(listedThreadId(qc2, "mb", "a")).toBe("label-t");

	const qc3 = new QueryClient();
	qc3.setQueryData(queryKeys.search.results("mb", "hello", 1), { results: [row("a", "search-t")], totalCount: 1 });
	expect(listedThreadId(qc3, "mb", "a")).toBe("search-t");
});

it("prefers the cached detail, including a detail with no thread", () => {
	const qc = new QueryClient();
	qc.setQueryData(queryKeys.emails.list("mb", { folder: "inbox" }), { emails: [row("a", "t1")], totalCount: 1 });
	qc.setQueryData(queryKeys.emails.detail("mb", "a"), row("a", "t-detail"));
	expect(listedThreadId(qc, "mb", "a")).toBe("t-detail");
	qc.setQueryData(queryKeys.emails.detail("mb", "a"), row("a", null));
	expect(listedThreadId(qc, "mb", "a")).toBeNull();
});

it("ignores rows from another mailbox and says nothing when the row is not cached", () => {
	const qc = new QueryClient();
	qc.setQueryData(queryKeys.emails.list("other", { folder: "inbox" }), { emails: [row("a", "wrong")], totalCount: 1 });
	expect(listedThreadId(qc, "mb", "a")).toBeUndefined();
});

// ---------- markThreadReadInCache ----------

function seeded() {
	const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
	const threadKey = queryKeys.emails.thread("mb", "t1", "inbox");
	const listKey = queryKeys.emails.list("mb", { folder: "inbox", threaded: "true" });
	qc.setQueryData(threadKey, [row("a", "t1"), row("b", "t1")]);
	qc.setQueryData(queryKeys.emails.detail("mb", "a"), row("a", "t1"));
	qc.setQueryData(queryKeys.emails.detail("mb", "b"), row("b", "t1"));
	qc.setQueryData(queryKeys.emails.detail("mb", "z"), row("z", "t-other"));
	qc.setQueryData(["emails", "mb", "thread-summary", "t1"], { text: "s" });
	qc.setQueryData(listKey, { emails: [row("a", "t1")], totalCount: 1 });
	qc.setQueryData(["emails", "mb", "tab", "q", 1], { emails: [], totalCount: 0 });
	qc.setQueryData(queryKeys.triage.tabs("mb"), []);
	qc.setQueryData(queryKeys.folders.list("mb"), []);
	return { qc, threadKey, listKey };
}
const invalidated = (qc: QueryClient, key: readonly unknown[]) =>
	qc.getQueryCache().find({ queryKey: key, exact: true })!.state.isInvalidated;

it("patches the open conversation in place instead of refetching it", () => {
	const { qc, threadKey } = seeded();
	markThreadReadInCache(qc, "mb", "t1");
	expect(qc.getQueryData<Email[]>(threadKey)!.every((e) => e.read)).toBe(true);
	expect(qc.getQueryData<Email>(queryKeys.emails.detail("mb", "a"))!.read).toBe(true);
	expect(qc.getQueryData<Email>(queryKeys.emails.detail("mb", "b"))!.read).toBe(true);
	for (const key of [threadKey, queryKeys.emails.detail("mb", "a"), ["emails", "mb", "thread-summary", "t1"]]) {
		expect(invalidated(qc, key), JSON.stringify(key)).toBe(false);
	}
	expect(api.getEmail).not.toHaveBeenCalled();
	expect(api.getThread).not.toHaveBeenCalled();
});

it("leaves other conversations alone", () => {
	const { qc } = seeded();
	markThreadReadInCache(qc, "mb", "t1");
	expect(qc.getQueryData<Email>(queryKeys.emails.detail("mb", "z"))!.read).toBe(false);
	expect(invalidated(qc, queryKeys.emails.detail("mb", "z"))).toBe(false);
});

it("still refetches lists, inbox tabs and triage", () => {
	const { qc, listKey } = seeded();
	markThreadReadInCache(qc, "mb", "t1");
	expect(invalidated(qc, listKey)).toBe(true);
	expect(invalidated(qc, ["emails", "mb", "tab", "q", 1])).toBe(true);
	expect(invalidated(qc, queryKeys.triage.tabs("mb"))).toBe(true);
});

it("keeps a patched entry's age, so an old detail does not look fresh", () => {
	const { qc } = seeded();
	const key = queryKeys.emails.detail("mb", "a");
	const q = qc.getQueryCache().find({ queryKey: key, exact: true })!;
	q.setState({ dataUpdatedAt: 1000 });
	markThreadReadInCache(qc, "mb", "t1");
	expect(q.state.dataUpdatedAt).toBe(1000);
});

it("patches a thread GET that was in flight when the write landed, once it lands, without a second GET", async () => {
	const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const key = queryKeys.emails.thread("mb", "t1", "inbox");
	// Answered before the write: still unread.
	const queryFn = vi.fn(async () => {
		await settle();
		return [row("a", "t1", false)];
	});
	const observer = new QueryObserver(qc, { queryKey: key, queryFn });
	const unsubscribe = observer.subscribe(() => undefined);
	await Promise.resolve();
	expect(qc.getQueryCache().find({ queryKey: key })!.state.fetchStatus).toBe("fetching");
	markThreadReadInCache(qc, "mb", "t1");
	await vi.waitFor(() => expect(qc.getQueryData<Email[]>(key)?.[0]?.read).toBe(true));
	expect(queryFn).toHaveBeenCalledTimes(1);
	unsubscribe();
});

it("skips the deferred patch when mail changed after the write (live poll, Mark unread)", async () => {
	const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const key = queryKeys.emails.thread("mb", "t1", "inbox");
	// The GET resolves after a newer change: a reply "c" that is genuinely unread.
	let release: () => void = () => {};
	const gate = new Promise<void>((r) => (release = r));
	const queryFn = vi.fn(async () => {
		await gate;
		return [row("a", "t1", true), row("c", "t1", false)];
	});
	const observer = new QueryObserver(qc, { queryKey: key, queryFn });
	const unsubscribe = observer.subscribe(() => undefined);
	await Promise.resolve();
	markThreadReadInCache(qc, "mb", "t1");
	// The live poll sees the new reply and invalidates the mailbox's mail
	// queries (`useMailboxLiveUpdates`), without refetching this one yet.
	void qc.invalidateQueries({ queryKey: ["emails", "mb"] }, { cancelRefetch: false });
	release();
	await vi.waitFor(() => expect(qc.getQueryData<Email[]>(key)).toBeDefined());
	await settle();
	expect(qc.getQueryData<Email[]>(key)!.find((e) => e.id === "c")!.read).toBe(false);
	unsubscribe();
});

it("does not let a raced hover prefetch keep its pre-write answer as fresh", async () => {
	const qc = new QueryClient();
	let release!: () => void;
	api.getThread.mockImplementationOnce(
		() => new Promise((resolve) => { release = () => resolve([row("a", "t1", false)]); }) as never,
	);
	prefetchConversation(qc, "mb", { id: "a", thread_id: "t1", thread_count: 2 }, "inbox");
	await settle();
	// The mutation useMarkThreadRead runs, which the prefetch race counter sees.
	await qc.getMutationCache().build(qc, { mutationFn: async () => "ok" }).execute(undefined);
	markThreadReadInCache(qc, "mb", "t1");
	release();
	await settle();
	await settle();
	const key = queryKeys.emails.thread("mb", "t1", "inbox");
	expect(invalidated(qc, key)).toBe(true);
	// And the cached copy it left reads as read, so the list row and reader agree.
	expect(qc.getQueryData<Email[]>(key)!.every((e) => e.read)).toBe(true);
});

it("keeps a stale mark on a patched entry", () => {
	const { qc, threadKey } = seeded();
	void qc.invalidateQueries({ queryKey: threadKey, exact: true, refetchType: "none" });
	markThreadReadInCache(qc, "mb", "t1");
	expect(qc.getQueryData<Email[]>(threadKey)!.every((e) => e.read)).toBe(true);
	expect(invalidated(qc, threadKey)).toBe(true);
});

it("repairs a held GET when the patch runs inside a real mutation's onSuccess", async () => {
	// Production order: the helper runs in onSuccess, and the mutation's own
	// success event is published after it. That event must not cancel the
	// repair of a GET answered before the write.
	const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const key = queryKeys.emails.thread("mb", "t1", "inbox");
	let release: () => void = () => {};
	const gate = new Promise<void>((r) => (release = r));
	const queryFn = vi.fn(async () => {
		await gate;
		return [row("a", "t1", false)];
	});
	const observer = new QueryObserver(qc, { queryKey: key, queryFn });
	const unsubscribe = observer.subscribe(() => undefined);
	await Promise.resolve();
	const mutation = new MutationObserver(qc, {
		mutationFn: async () => ({ ok: true }),
		onSuccess: () => markThreadReadInCache(qc, "mb", "t1"),
	});
	await mutation.mutate();
	release();
	await vi.waitFor(() => expect(qc.getQueryData<Email[]>(key)?.[0]?.read).toBe(true));
	expect(queryFn).toHaveBeenCalledTimes(1);
	unsubscribe();
});

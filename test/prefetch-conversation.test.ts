import { QueryClient } from "@tanstack/react-query";
import { beforeEach, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
	getEmail: vi.fn(async (_mb: string, id: string) => ({ id, subject: `s-${id}` })),
	getThread: vi.fn(async () => [
		{ id: "a", subject: "first" },
		{ id: "b", subject: "second" },
	]),
}));
vi.mock("~/services/api", () => ({ default: api }));

import { prefetchConversation } from "~/queries/emails";
import { queryKeys } from "~/queries/keys";

const settle = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
	api.getEmail.mockClear();
	api.getThread.mockClear();
});

it("warms the message the reader opens first", async () => {
	const qc = new QueryClient();
	prefetchConversation(qc, "mb", { id: "x" }, "inbox");
	await settle();
	expect(api.getEmail).toHaveBeenCalledWith("mb", "x", expect.objectContaining({ signal: expect.anything() }));
	expect(api.getThread).not.toHaveBeenCalled();
	expect(qc.getQueryData(queryKeys.emails.detail("mb", "x"))).toEqual({ id: "x", subject: "s-x" });
});

it("warms a thread under the reader's own key and fills each message's detail", async () => {
	const qc = new QueryClient();
	prefetchConversation(qc, "mb", { id: "a", thread_id: "t1", thread_count: 2 }, "inbox");
	await settle();
	expect(api.getThread).toHaveBeenCalledWith(
		"mb",
		"t1",
		expect.objectContaining({ folder: "inbox", signal: expect.anything() }),
	);
	expect(qc.getQueryData(queryKeys.emails.thread("mb", "t1", "inbox"))).toHaveLength(2);
	expect(qc.getQueryData(queryKeys.emails.detail("mb", "b"))).toEqual({ id: "b", subject: "second" });
});

it("does not fetch again while the cache is fresh", async () => {
	const qc = new QueryClient();
	prefetchConversation(qc, "mb", { id: "x" });
	await settle();
	prefetchConversation(qc, "mb", { id: "x" });
	await settle();
	expect(api.getEmail).toHaveBeenCalledTimes(1);
});

it("writes no message details when the thread prefetch is cancelled mid-flight", async () => {
	const qc = new QueryClient();
	let release!: () => void;
	api.getThread.mockImplementationOnce(
		() => new Promise((resolve) => { release = () => resolve([{ id: "a", subject: "stale" }]); }),
	);
	prefetchConversation(qc, "mb", { id: "a", thread_id: "t1", thread_count: 2 }, "inbox");
	await settle();
	await qc.cancelQueries({ queryKey: ["emails", "mb", "thread"] });
	release();
	await settle();
	expect(qc.getQueryData(queryKeys.emails.detail("mb", "a"))).not.toEqual({ id: "a", subject: "stale" });
});

it("skips the detail fan-out when any mutation started during the thread GET", async () => {
	const qc = new QueryClient();
	qc.setQueryData(queryKeys.emails.detail("mb", "a"), { id: "a", subject: "fresh" });
	let release!: () => void;
	api.getThread.mockImplementationOnce(
		() => new Promise((resolve) => { release = () => resolve([{ id: "a", subject: "stale" }]); }),
	);
	prefetchConversation(qc, "mb", { id: "a", thread_id: "t2", thread_count: 2 }, "inbox");
	await settle();
	// Any mutation at all, e.g. a move or a priority change.
	void qc.getMutationCache().build(qc, { mutationFn: async () => "ok" }).execute(undefined);
	release();
	await settle();
	expect(qc.getQueryData(queryKeys.emails.detail("mb", "a"))).toEqual({ id: "a", subject: "fresh" });
});

it("skips the fan-out when a mutation was already pending as the GET began", async () => {
	const qc = new QueryClient();
	qc.setQueryData(queryKeys.emails.detail("mb", "a"), { id: "a", subject: "fresh" });
	let finishMutation!: () => void;
	void qc
		.getMutationCache()
		.build(qc, { mutationFn: () => new Promise<void>((r) => { finishMutation = r; }) })
		.execute(undefined);
	await settle();
	let release!: () => void;
	api.getThread.mockImplementationOnce(
		() => new Promise((resolve) => { release = () => resolve([{ id: "a", subject: "stale" }]); }),
	);
	prefetchConversation(qc, "mb", { id: "a", thread_id: "t3", thread_count: 2 }, "inbox");
	await settle();
	// The star finishes first, then the older GET lands.
	finishMutation();
	await settle();
	release();
	await settle();
	expect(qc.getQueryData(queryKeys.emails.detail("mb", "a"))).toEqual({ id: "a", subject: "fresh" });
	// And the raced thread answer is marked stale so the reader refetches it.
	expect(qc.getQueryState(queryKeys.emails.thread("mb", "t3", "inbox"))?.isInvalidated).toBe(true);
});

it("re-invalidates a thread whose key was invalidated while the prefetch GET was out", async () => {
	const qc = new QueryClient();
	let release!: () => void;
	api.getThread.mockImplementationOnce(
		() => new Promise((resolve) => { release = () => resolve([{ id: "a", subject: "before reply" }]); }),
	);
	prefetchConversation(qc, "mb", { id: "a", thread_id: "t4", thread_count: 2 }, "inbox");
	await settle();
	// The live-update poll, with no mutation involved.
	void qc.invalidateQueries({ queryKey: ["emails", "mb"] });
	release();
	await settle();
	await settle();
	expect(qc.getQueryState(queryKeys.emails.thread("mb", "t4", "inbox"))?.isInvalidated).toBe(true);
});

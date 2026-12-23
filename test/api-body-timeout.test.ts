/** An answer that starts and then stalls ends at the same limit as one that never comes. */
import { afterEach, expect, it, vi } from "vitest";
import { request } from "~/services/api";

afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

it("gives up on a body that stalls", async () => {
	vi.useFakeTimers();
	vi.stubGlobal("fetch", async (_url: string, { signal }: RequestInit) => {
		const body = new ReadableStream({
			start(controller) {
				controller.enqueue(new TextEncoder().encode('{"id":'));
				signal!.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")));
			},
		});
		return new Response(body, { headers: { "Content-Type": "application/json" } });
	});
	const ended = vi.fn();
	const answer = request("/api/v1/x").then(ended, ended);
	await vi.advanceTimersByTimeAsync(29_000);
	expect(ended).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(1_000);
	await answer;
	expect(ended.mock.calls[0]![0]).toBeInstanceOf(Error);
});

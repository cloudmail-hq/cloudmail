/** One send for one draft, however often Send is pressed, and never another draft's. */
import { expect, it } from "vitest";
import { repeatedSendNotice } from "../app/lib/send-now-outcome";
import { SendAttempts } from "../app/lib/send-attempt";
import { ApiError } from "../app/services/api";

const words = JSON.stringify(["Hi", "ada@example.com"]);

it("repeats an unanswered send of the same draft, with its key and its request", () => {
	const attempts = new SendAttempts<{ n: number }>();
	const first = attempts.begin("a", words, () => ({ n: 1 }));
	attempts.end("a", first.key, new TypeError("fetch failed"));
	expect(attempts.begin("a", words, () => ({ n: 2 }))).toEqual(first);
	attempts.end("a", first.key);
	expect(attempts.begin("a", words, () => ({ n: 3 })).key).not.toBe(first.key);
});

it("two drafts with the same words are two messages", () => {
	const attempts = new SendAttempts<{ from: string }>();
	const a = attempts.begin("a", words, () => ({ from: "a" }));
	attempts.end("a", a.key, new TypeError("fetch failed"));
	const b = attempts.begin("b", words, () => ({ from: "b" }));
	expect(b.key).not.toBe(a.key);
	expect(b.request).toEqual({ from: "b" });
});

it("the end of one draft's send leaves the other's open, and an old end leaves the draft's newer one", () => {
	const attempts = new SendAttempts<object>();
	const a = attempts.begin("a", words, () => ({}));
	const b = attempts.begin("b", words, () => ({}));
	attempts.end("b", b.key, new TypeError("fetch failed"));
	attempts.end("a", a.key);
	expect(attempts.begin("b", words, () => ({})).key).toBe(b.key);

	const changed = attempts.begin("b", "other words", () => ({}));
	attempts.end("b", b.key);
	expect(attempts.begin("b", "other words", () => ({})).key).toBe(changed.key);
});

it("a send that was stopped on another device is not repeated: the next press is a new one", () => {
	const attempts = new SendAttempts<object>();
	const first = attempts.begin("a", words, () => ({}));
	attempts.end("a", first.key, new ApiError(409, { error: "stopped", code: "send_cancelled" }));
	expect(attempts.begin("a", words, () => ({})).key).not.toBe(first.key);
});

it("a refused message that was moved on from Drafts is not reported as sent", () => {
	for (const delivery_status of ["failed", "bounced"] as const) {
		expect(repeatedSendNotice({ folder_id: "trash", delivery_status, delivery_error: "Mailbox full" } as never)).toMatchObject({ kind: "error", message: "The message did not arrive. Mailbox full" });
	}
	expect(repeatedSendNotice({ folder_id: "sent", delivery_status: "delivered", delivery_error: null } as never)).toMatchObject({ kind: "success" });
});

import { expect, it } from "vitest";
import { settleWithLimit } from "../app/lib/concurrency";

it("keeps at most `limit` calls in flight and settles every item in order", async () => {
	let inFlight = 0;
	let peak = 0;
	const results = await settleWithLimit([1, 2, 3, 4, 5, 6, 7], 3, async (n) => {
		inFlight++;
		peak = Math.max(peak, inFlight);
		await new Promise((r) => setTimeout(r, 5));
		inFlight--;
		if (n === 4) throw new Error("four");
		return n * 10;
	});
	expect(peak).toBe(3);
	expect(results.map((r) => (r.status === "fulfilled" ? r.value : "x"))).toEqual([10, 20, 30, "x", 50, 60, 70]);
});

it("handles an empty list", async () => {
	expect(await settleWithLimit([], 4, async () => 1)).toEqual([]);
});

it("starts nothing new once a call is rate limited", async () => {
	const started: number[] = [];
	const results = await settleWithLimit([1, 2, 3, 4, 5], 1, async (n) => {
		started.push(n);
		if (n === 2) throw Object.assign(new Error("slow down"), { status: 429 });
		return n;
	});
	expect(started).toEqual([1, 2]);
	expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected", "rejected", "rejected", "rejected"]);
});

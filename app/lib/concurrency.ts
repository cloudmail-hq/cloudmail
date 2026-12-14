/**
 * Run `fn` over `items` with at most `limit` calls in flight, settling every
 * one. For client bulk actions that have no bulk route: firing them all at
 * once can spend the API's per-minute budget in one burst (600 requests a
 * minute per identity), which then refuses the tab's own polling too.
 *
 * Once a call is refused for the rate limit (HTTP 429), nothing new starts:
 * the items not yet begun settle as rejected with that same error instead of
 * draining into the limiter and keeping the tab locked out.
 */
export async function settleWithLimit<T, R>(
	items: readonly T[],
	limit: number,
	fn: (item: T) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
	const results: PromiseSettledResult<R>[] = new Array(items.length);
	let next = 0;
	let limited: unknown = null;
	const worker = async () => {
		while (next < items.length) {
			const i = next++;
			if (limited) {
				results[i] = { status: "rejected", reason: limited };
				continue;
			}
			try {
				results[i] = { status: "fulfilled", value: await fn(items[i]) };
			} catch (reason) {
				results[i] = { status: "rejected", reason };
				if (isRateLimited(reason)) limited = reason;
			}
		}
	};
	await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker));
	return results;
}

function isRateLimited(reason: unknown): boolean {
	return typeof reason === "object" && reason !== null && (reason as { status?: unknown }).status === 429;
}

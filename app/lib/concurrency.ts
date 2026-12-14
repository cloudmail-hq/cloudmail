/**
 * Run `fn` over `items` with at most `limit` calls in flight, settling every
 * one. For client bulk actions that have no bulk route: firing them all at
 * once can spend the API's per-minute budget in one burst (600 requests a
 * minute per identity), which then refuses the tab's own polling too.
 */
export async function settleWithLimit<T, R>(
	items: readonly T[],
	limit: number,
	fn: (item: T) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
	const results: PromiseSettledResult<R>[] = new Array(items.length);
	let next = 0;
	const worker = async () => {
		while (next < items.length) {
			const i = next++;
			try {
				results[i] = { status: "fulfilled", value: await fn(items[i]) };
			} catch (reason) {
				results[i] = { status: "rejected", reason };
			}
		}
	};
	await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker));
	return results;
}

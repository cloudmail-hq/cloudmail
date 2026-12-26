import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { productsApi, type ProductPatch, type ProductView } from "~/services/products-api";
import { resolveProduct } from "shared/products";

export const productKeys = {
	all: ["products"] as const,
	unified: (params: Record<string, string>) => ["unified-inbox", params] as const,
	unifiedAll: ["unified-inbox"] as const,
	/** Under `unifiedAll` for the same reason: the Mail badge. */
	inboxUnread: ["unified-inbox", "unread"] as const,
};

/** Addresses named in one follow-up request; they travel in the URL. */
const UNREAD_BATCH = 40;

/**
 * Unread per mailbox for every readable mailbox.
 *
 * One request covers `UNIFIED_MAILBOX_CAP` mailboxes and names the rest in
 * `truncated`; those are asked for by name. Without that the total silently
 * left out every mailbox past the cap.
 *
 * A mailbox that didn't answer keeps its count from the last time, in
 * `previous`, and has no entry when there was none: one failure must not
 * empty every badge, and the next poll asks again.
 */
export async function collectUnread(
	fetchPage: (
		params: Record<string, string>,
	) => Promise<{ unreadByMailbox: Record<string, number>; truncated: string[]; degraded: string[] }>,
	previous: Record<string, number> = {},
): Promise<Record<string, number>> {
	const first = await fetchPage({});
	const batches: string[][] = [];
	for (let i = 0; i < first.truncated.length; i += UNREAD_BATCH) batches.push(first.truncated.slice(i, i + UNREAD_BATCH));
	const rest = await Promise.allSettled(batches.map((b) => fetchPage({ mailboxes: b.join(",") })));
	const counts = { ...first.unreadByMailbox };
	const unanswered = [...first.degraded];
	rest.forEach((r, i) => {
		if (r.status === "fulfilled") {
			Object.assign(counts, r.value.unreadByMailbox);
			unanswered.push(...r.value.degraded);
		} else unanswered.push(...batches[i]);
	});
	for (const m of unanswered) if (previous[m] !== undefined) counts[m] ??= previous[m];
	return counts;
}

/**
 * Unread Inbox mail per readable mailbox, for the Mail badge in the top bar and tab bar.
 *
 * Asks each mailbox for a single row and its unread count.
 * Polled, and refreshed whenever the unified list is invalidated.
 */
export function useInboxUnread(enabled = true) {
	const qc = useQueryClient();
	return useQuery({
		queryKey: productKeys.inboxUnread,
		queryFn: ({ signal }) =>
			collectUnread(
				(params) => productsApi.unifiedInbox({ folder: "inbox", limit: "1", ...params }, { signal }),
				qc.getQueryData<Record<string, number>>(productKeys.inboxUnread),
			),
		enabled,
		staleTime: 20_000,
		refetchInterval: 60_000,
	});
}

/** Every product. Changes only from settings, which invalidate it. */
export function useProducts() {
	return useQuery({
		queryKey: productKeys.all,
		queryFn: async ({ signal }) => (await productsApi.list({ signal })).products,
		staleTime: 60_000,
	});
}

/** The product a From address resolves to, from the cached list. */
export function useProductFor(from: string | null | undefined): ProductView | null {
	const { data: products = [] } = useProducts();
	return from ? resolveProduct(products, from) : null;
}

function useInvalidateProducts() {
	const qc = useQueryClient();
	return () => {
		void qc.invalidateQueries({ queryKey: productKeys.all });
		void qc.invalidateQueries({ queryKey: productKeys.unifiedAll });
	};
}

export function useCreateProduct() {
	const invalidate = useInvalidateProducts();
	return useMutation({
		mutationFn: (input: ProductPatch & { name: string }) => productsApi.create(input),
		onSuccess: invalidate,
	});
}

export function useUpdateProduct() {
	const invalidate = useInvalidateProducts();
	return useMutation({
		mutationFn: ({ id, patch }: { id: string; patch: ProductPatch }) => productsApi.update(id, patch),
		onSuccess: invalidate,
	});
}

export function useDeleteProduct() {
	const invalidate = useInvalidateProducts();
	return useMutation({ mutationFn: (id: string) => productsApi.remove(id), onSuccess: invalidate });
}

export function useUploadProductLogo() {
	const invalidate = useInvalidateProducts();
	return useMutation({
		mutationFn: ({ id, logo }: { id: string; logo: { content: string; filename: string; type: string } }) =>
			productsApi.uploadLogo(id, logo),
		onSuccess: invalidate,
	});
}

export function useDeleteProductLogo() {
	const invalidate = useInvalidateProducts();
	return useMutation({ mutationFn: (id: string) => productsApi.deleteLogo(id), onSuccess: invalidate });
}

export function useRefreshProductKnowledge() {
	const invalidate = useInvalidateProducts();
	return useMutation({ mutationFn: (id: string) => productsApi.refreshKnowledge(id), onSuccess: invalidate });
}

/** The unified inbox, cursor-paged. */
export function useUnifiedInbox(params: Record<string, string>) {
	return useInfiniteQuery({
		queryKey: productKeys.unified(params),
		initialPageParam: null as string | null,
		queryFn: ({ pageParam, signal }) =>
			productsApi.unifiedInbox(pageParam ? { ...params, cursor: pageParam } : params, { signal }),
		getNextPageParam: (last) => last.nextCursor,
		refetchInterval: 30_000,
	});
}

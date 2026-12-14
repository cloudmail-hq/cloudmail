// Copyright (c) 2026 Cloudflare, Inc. Licensed under the Apache License 2.0 (LICENSES/Apache-2.0.txt).
// This file has been modified. This file as a whole is licensed under the Fair Core License (LICENSE).

import { type QueryClient, type QueryKey, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo } from "react";
import api from "~/services/api";
import type { DeliveryEvent, Email, EmailPriority } from "~/types";
import { awaitingTerminalEvent } from "~/lib/delivery-timeline";
import { queryKeys } from "./keys";

/**
 * How often the reading pane re-asks for a message's delivery events while its
 * outcome is still unknown.
 *
 * Cloudflare's reconciler runs on a 5-minute cron, so this is deliberately much
 * shorter than the thing it is watching: the verdict can land at any point inside
 * that window, and 30s bounds how long a reader stares at a stale "Sent".
 */
const DELIVERY_POLL_MS = 30_000;

// ---------- Types ----------

interface EmailListResponse {
	emails: Email[];
	totalCount: number;
}

// ---------- Queries ----------

/**
 * The query for one page of a folder listing, keyed exactly as `useEmails`
 * keys it, so the phone's accumulating list (`usePagedList`) and the desktop
 * pager read and write the same cache entries.
 */
export function emailListQuery(mailboxId: string, params: Record<string, string>) {
	const queryParams = params.folder
		? { ...params, threaded: "true" }
		: params;
	return {
		queryKey: queryKeys.emails.list(mailboxId, queryParams),
		queryFn: async (): Promise<EmailListResponse> => {
			const data = await api.listEmails(mailboxId, queryParams) as
				| EmailListResponse
				| Email[];
			if (data && typeof data === "object" && "emails" in data) {
				return {
					emails: (data as EmailListResponse).emails ?? [],
					totalCount: (data as EmailListResponse).totalCount ?? 0,
				};
			}
			const arr = Array.isArray(data) ? data : [];
			return { emails: arr, totalCount: arr.length };
		},
	};
}

export function useEmails(
	mailboxId: string | undefined,
	params: Record<string, string>,
	options?: { enabled?: boolean; refetchInterval?: number },
) {
	const queryParams = params.folder
		? { ...params, threaded: "true" }
		: params;

	return useQuery<EmailListResponse>({
		queryKey: mailboxId
			? queryKeys.emails.list(mailboxId, queryParams)
			: ["emails", "_disabled"],
		queryFn: async () => {
			const data = await api.listEmails(mailboxId!, queryParams) as
				| EmailListResponse
				| Email[];
			if (data && typeof data === "object" && "emails" in data) {
				return {
					emails: (data as EmailListResponse).emails ?? [],
					totalCount: (data as EmailListResponse).totalCount ?? 0,
				};
			}
			const arr = Array.isArray(data) ? data : [];
			return { emails: arr, totalCount: arr.length };
		},
		enabled: !!mailboxId && (options?.enabled ?? true),
		refetchInterval: options?.refetchInterval,
	});
}

export function useEmail(
	mailboxId: string | undefined,
	emailId: string | undefined,
) {
	return useQuery<Email>({
		queryKey: mailboxId && emailId
			? queryKeys.emails.detail(mailboxId, emailId)
			: ["emails", "_disabled_detail"],
		queryFn: () => api.getEmail(mailboxId!, emailId!) as Promise<Email>,
		enabled: !!mailboxId && !!emailId,
	});
}

/**
 * Account-level Sent analytics across every accessible mailbox.
 *
 * `days` is part of the key so switching the window refetches. A five-minute
 * stale time keeps the panel snappy without hammering the fan-out (one DO round
 * trip per visible mailbox) on every focus.
 */
export function useSentAnalytics(days: number) {
	return useQuery({
		queryKey: ["analytics", "sent", days],
		queryFn: () => api.getSentAnalytics(days),
		staleTime: 5 * 60 * 1000,
	});
}

/**
 * The delivery timeline for a sent message.
 *
 * Loaded lazily — `enabled` is the caller's responsibility, so the reading pane
 * fetches it only when the "delivery details" section is expanded, not for every
 * message opened. Inbound mail has no timeline, so the caller gates on the
 * message being one this mailbox sent.
 */
export function useDeliveryEvents(
	mailboxId: string | undefined,
	emailId: string | undefined,
	options?: { enabled?: boolean },
) {
	return useQuery<DeliveryEvent[]>({
		queryKey:
			mailboxId && emailId
				? queryKeys.emails.deliveryEvents(mailboxId, emailId)
				: ["emails", "_disabled_delivery_events"],
		queryFn: async () => {
			const data = await api.getDeliveryEvents(mailboxId!, emailId!);
			return data.events ?? [];
		},
		enabled: !!mailboxId && !!emailId && (options?.enabled ?? true),
		/*
		 * Poll only while the outcome is still unknown.
		 *
		 * Delivery truth comes from Cloudflare's analytics dataset via a 5-minute
		 * cron, so a fresh send genuinely has no verdict for a few minutes. With the
		 * app-wide defaults (`staleTime: 30s`, `refetchOnWindowFocus: false`) and no
		 * interval, a reader sitting on the message they just sent never saw it
		 * advance past "Sent" — the reconciler wrote `delivered` and the pane simply
		 * never asked again.
		 *
		 * The interval is a function of the data rather than a constant so it turns
		 * itself off: once a delivered/bounced event exists the answer cannot change,
		 * and polling a settled message forever would be a request per open tab per
		 * half-minute for no new information. `false` is react-query's "stop".
		 */
		refetchInterval: (query) =>
			awaitingTerminalEvent(query.state.data ?? []) ? DELIVERY_POLL_MS : false,
	});
}

/**
 * Warm a conversation's caches before it is opened, as Zero does on hover.
 *
 * Fills the two queries the reader asks for first: the message detail
 * (`useEmail`) and, for a thread, the whole conversation (`useThreadReplies`,
 * same key and same per-message detail fan-out). Both GETs are read-only on
 * the Worker, so warming them marks nothing read. `prefetchQuery` skips a key
 * that is still fresh, so moving the pointer back and forth costs nothing.
 */
export function usePrefetchConversation() {
	const qc = useQueryClient();
	return (
		mailboxId: string,
		email: PrefetchTarget,
		folder?: string,
	) => prefetchConversation(qc, mailboxId, email, folder);
}

type PrefetchTarget = { id: string; thread_id?: string | null; thread_count?: number | null };

/**
 * A count of everything that can make a prefetched answer out of date: each
 * mutation that starts or settles, and each invalidation of a mail query (the
 * live-update poll and Refresh invalidate without any mutation). A prefetch
 * reads it before and after its GET; a change means mail may have moved on.
 */
const changeCounters = new WeakMap<QueryClient, { n: number }>();
function changeTick(qc: QueryClient): number {
	let counter = changeCounters.get(qc);
	if (!counter) {
		const c = { n: 0 };
		counter = c;
		changeCounters.set(qc, c);
		qc.getMutationCache().subscribe((event) => {
			if (event.type === "added") c.n += 1;
			else if (
				event.type === "updated" &&
				(event.action.type === "success" || event.action.type === "error")
			)
				c.n += 1;
		});
		qc.getQueryCache().subscribe((event) => {
			if (
				event.type === "updated" &&
				event.action.type === "invalidate" &&
				event.query.queryKey[0] === "emails"
			)
				c.n += 1;
		});
	}
	return counter.n;
}

/**
 * Like `changeTick`, but counting only what can make a mark-read's in-flight
 * answers newer than the write: an invalidation of a mail query (the live
 * poll, Refresh), or another mutation starting. The mark-read's own
 * lifecycle events (it settles after its `onSuccess` runs) are not counted,
 * so the deferred repair is not cancelled by the write it repairs for.
 */
const laterChangeCounters = new WeakMap<QueryClient, { n: number }>();
function laterChangeTick(qc: QueryClient): number {
	let counter = laterChangeCounters.get(qc);
	if (!counter) {
		const c = { n: 0 };
		counter = c;
		laterChangeCounters.set(qc, c);
		qc.getMutationCache().subscribe((event) => {
			if (event.type === "added") c.n += 1;
		});
		qc.getQueryCache().subscribe((event) => {
			if (
				event.type === "updated" &&
				event.action.type === "invalidate" &&
				event.query.queryKey[0] === "emails"
			)
				c.n += 1;
		});
	}
	return counter.n;
}

/**
 * Runs `fetch` and reports whether it raced a change: a mutation running when
 * it began, or one that started or settled, or a mail query invalidated,
 * before it returned. Such an answer may predate the change.
 */
async function guardedFetch<T>(qc: QueryClient, fetch: () => Promise<T>) {
	const before = changeTick(qc);
	const busy = qc.isMutating() > 0;
	const data = await fetch();
	const raced = busy || qc.isMutating() > 0 || changeTick(qc) !== before;
	return { data, raced };
}

/** The body of `usePrefetchConversation`, apart from React so a test can call it. */
export function prefetchConversation(
	qc: QueryClient,
	mailboxId: string,
	email: PrefetchTarget,
	folder?: string,
): void {
	// A prefetch that raced a mutation still caches its answer (prefetchQuery
	// always does), so the key is marked stale straight after: the reader then
	// refetches instead of trusting it.
	const detailKey = queryKeys.emails.detail(mailboxId, email.id);
	let detailRaced = false;
	void qc
		.prefetchQuery({
			queryKey: detailKey,
			queryFn: async ({ signal }) => {
				const { data, raced } = await guardedFetch(
					qc,
					() => api.getEmail(mailboxId, email.id, { signal }) as Promise<Email>,
				);
				detailRaced = raced;
				return data;
			},
			staleTime: 30_000,
		})
		.then(() => {
			if (detailRaced) void qc.invalidateQueries({ queryKey: detailKey, exact: true });
		});

	const threadId = email.thread_id;
	if (!threadId || (email.thread_count ?? 1) < 2) return;
	const threadKey = queryKeys.emails.thread(mailboxId, threadId, folder);
	let threadRaced = false;
	void qc
		.prefetchQuery({
			queryKey: threadKey,
			queryFn: async ({ signal }) => {
				const { data: emails, raced } = await guardedFetch(
					qc,
					async () =>
						(await api.getThread(mailboxId, threadId, {
							signal,
							...(folder ? { folder } : {}),
						})) as Email[],
				);
				threadRaced = raced;
				// Cancelled, or a mutation overlapped the GET: leave each message's
				// detail to the mutation and its refetch.
				if (signal.aborted || raced) return emails;
				for (const e of emails) {
					qc.setQueryData(queryKeys.emails.detail(mailboxId, e.id), e);
				}
				return emails;
			},
			staleTime: 30_000,
		})
		.then(() => {
			if (threadRaced) void qc.invalidateQueries({ queryKey: threadKey, exact: true });
		});
}

/**
 * The thread id of `emailId`, read from what the cache already holds, so the
 * reader can start the thread GET together with the detail GET instead of
 * after it.
 *
 * The message was almost always opened from a list row, and every list page
 * carries `thread_id`; without this the reader waited a full round trip for
 * `useEmail` before `useThreadReplies` could even be keyed. Looks in the
 * cached detail first, then in any cached page that holds the row for this
 * mailbox: folder pages, inbox tabs, label pages, search pages and threads
 * (all hold `Email` rows as `emails`, `results` or a plain array).
 *
 * Read once per open (memoised on the ids). A list refetched while the reader
 * is open does not change a message's thread, and the caller prefers the
 * resolved detail's own `thread_id` the moment it lands, so a row that was
 * wrong or missing costs at most the old serial request, never a wrong
 * conversation on screen.
 */
export function useListedThreadId(
	mailboxId: string | undefined,
	emailId: string | undefined,
): string | null | undefined {
	const qc = useQueryClient();
	return useMemo(
		() => (mailboxId && emailId ? listedThreadId(qc, mailboxId, emailId) : undefined),
		[qc, mailboxId, emailId],
	);
}

/** The body of `useListedThreadId`, apart from React so a test can call it. */
export function listedThreadId(
	qc: QueryClient,
	mailboxId: string,
	emailId: string,
): string | null | undefined {
	const detail = qc.getQueryData<Email>(queryKeys.emails.detail(mailboxId, emailId));
	if (detail && detail.id === emailId) return detail.thread_id ?? null;

	for (const query of qc.getQueryCache().getAll()) {
		const key = query.queryKey;
		// Mail queries for this mailbox only: `["emails" | "labels" | "search", mailboxId, …]`.
		if (key[1] !== mailboxId || (key[0] !== "emails" && key[0] !== "labels" && key[0] !== "search")) continue;
		const data = query.state.data as unknown;
		const rows: unknown = Array.isArray(data)
			? data
			: (data as { emails?: unknown; results?: unknown } | undefined)?.emails ??
				(data as { results?: unknown } | undefined)?.results;
		if (!Array.isArray(rows)) continue;
		for (const row of rows as Partial<Email>[]) {
			if (row && row.id === emailId && typeof row.thread_id === "string" && row.thread_id) {
				return row.thread_id;
			}
		}
	}
	return undefined;
}

/**
 * The messages of a conversation, scoped to the folder being viewed.
 *
 * `folder` is part of the cache key as well as the request: Trash shows only the
 * conversation's trashed messages while Inbox shows everything else, so the two
 * views hold genuinely different answers for the same thread and must not share
 * an entry. Sharing one is what would make a trashed draft reappear as a whole
 * conversation after visiting Trash.
 */
export function useThreadReplies(
	mailboxId: string | undefined,
	threadId: string | undefined | null,
	folder?: string,
) {
	const qc = useQueryClient();

	return useQuery<Email[]>({
		queryKey: mailboxId && threadId
			? queryKeys.emails.thread(mailboxId, threadId, folder)
			: ["emails", "_disabled_thread"],
		queryFn: async ({ signal }) => {
			// Single request returns all thread emails with full bodies +
			// attachments. Eliminates the previous N+1 pattern that fired
			// a separate getEmail call per thread message.
			const emails = await api.getThread(mailboxId!, threadId!, {
				signal,
				...(folder ? { folder } : {}),
			}) as Email[];

			// Populate individual email detail caches so clicking a thread
			// message in the panel doesn't re-fetch.
			for (const email of emails) {
				qc.setQueryData(
					queryKeys.emails.detail(mailboxId!, email.id),
					email,
				);
			}

			return emails;
		},
		enabled: !!mailboxId && !!threadId,
	});
}

// ---------- Mutations ----------

/** Invalidate both the email list and folder counts after any email mutation. */
function useInvalidateEmailData() {
	const qc = useQueryClient();
	return (mailboxId: string) => {
		qc.invalidateQueries({ queryKey: ["emails", mailboxId] });
		qc.invalidateQueries({
			queryKey: queryKeys.folders.list(mailboxId),
		});
	};
}

export function useUpdateEmail() {
	const qc = useQueryClient();
	return useMutation({
		// Star and read toggles are optimistic and fire-and-forget; without this a
		// failure just snapped the row back with no word why.
		meta: { errorMessage: "Could not update that message." },
		mutationFn: ({
			mailboxId,
			id,
			data,
		}: { mailboxId: string; id: string; data: unknown }) =>
			api.updateEmail(mailboxId, id, data),
		onMutate: async ({ mailboxId, id, data }) => {
			// Only target list queries (3rd key element is an object = params),
			// NOT detail queries (string = emailId) or thread queries.
			const isListQuery = (query: { queryKey: readonly unknown[] }) =>
				query.queryKey[0] === "emails" &&
				query.queryKey[1] === mailboxId &&
				typeof query.queryKey[2] === "object" &&
				query.queryKey[2] !== null;

			// Cancel in-flight list queries so they don't overwrite our optimistic update
			await qc.cancelQueries({
				queryKey: ["emails", mailboxId],
				predicate: isListQuery,
			});
			// And any in-flight GET of this message or a conversation, such as a
			// hover prefetch: one that resolved after this write would cache the
			// old read/starred state as fresh. A cancelled query keeps what the
			// cache held and drops the late answer.
			// Only queries nothing is watching, which is what a prefetch is: the
			// reader's own detail and thread loads have an observer and keep going,
			// so toggling a star never blanks the open conversation.
			const unwatched = (query: { getObserversCount: () => number }) =>
				query.getObserversCount() === 0;
			await qc.cancelQueries({
				queryKey: queryKeys.emails.detail(mailboxId, id),
				exact: true,
				predicate: unwatched,
			});
			await qc.cancelQueries({
				queryKey: ["emails", mailboxId, "thread"],
				predicate: unwatched,
			});

			// Snapshot current email list caches for rollback
			const listQueries = qc.getQueriesData<{ emails: Email[]; totalCount: number }>({
				queryKey: ["emails", mailboxId],
				predicate: isListQuery,
			});

			// Optimistically patch every cached email list that contains this email
			for (const [key, cached] of listQueries) {
				if (!cached?.emails) continue;
				qc.setQueryData(key, {
					...cached,
					emails: cached.emails.map((e) =>
						e.id === id ? { ...e, ...(data as Partial<Email>) } : e,
					),
				});
			}

			// Also patch the detail cache
			const detailKey = queryKeys.emails.detail(mailboxId, id);
			const prevDetail = qc.getQueryData<Email>(detailKey);
			if (prevDetail) {
				qc.setQueryData(detailKey, { ...prevDetail, ...(data as Partial<Email>) });
			}

			return { listQueries, prevDetail, detailKey };
		},
		onError: (_err, _vars, context) => {
			// Roll back optimistic updates on failure
			if (context?.listQueries) {
				for (const [key, cached] of context.listQueries) {
					qc.setQueryData(key, cached);
				}
			}
			if (context?.prevDetail) {
				qc.setQueryData(context.detailKey, context.prevDetail);
			}
		},
		onSettled: (_data, _err, { mailboxId }) => {
			// Always refetch to ensure server truth
			qc.invalidateQueries({ queryKey: ["emails", mailboxId] });
			qc.invalidateQueries({
				queryKey: queryKeys.folders.list(mailboxId),
			});
		},
	});
}

export function useMarkThreadRead() {
	const qc = useQueryClient();
	return useMutation({
		meta: { errorMessage: "Could not mark the conversation as read." },
		mutationFn: ({
			mailboxId,
			threadId,
		}: { mailboxId: string; threadId: string }) =>
			api.markThreadRead(mailboxId, threadId),
		onSuccess: (_data, { mailboxId, threadId }) => {
			markThreadReadInCache(qc, mailboxId, threadId);
			qc.invalidateQueries({
				queryKey: queryKeys.folders.list(mailboxId),
			});
		},
	});
}

/**
 * After a conversation was marked read: patch the read flag into the cached
 * thread and message details, and refetch only what aggregates many messages
 * (list pages, inbox tabs, triage) plus the counts.
 *
 * This used to invalidate the whole `["emails", mailboxId]` prefix, which
 * refetched the open conversation's own detail, thread and summary straight
 * after they loaded: a duplicate GET on every open of an unread thread, for
 * an answer that only differs in `read`.
 *
 * Ordering. The reader's GETs and this POST usually leave together on open.
 * A GET that is still in flight when the POST succeeds may have been answered
 * before the write and would land on top of the patch with `read: false`, so
 * those queries are invalidated instead (react-query cancels and refetches an
 * observed one, and only marks an unobserved one stale). That costs the
 * refetch only when the race actually happened.
 *
 * Patches keep the entry's `dataUpdatedAt` and `isInvalidated`: a detail
 * cached long ago must not look fresh because one flag in it was touched.
 *
 * The hover-prefetch race guard (`changeTick` in `prefetchConversation`) still
 * sees this mutation start and settle, so a prefetch overlapping it still
 * discards its answer. The live-update poll still invalidates the whole prefix
 * when the mailbox version moves; that is unchanged and independent.
 */
export function markThreadReadInCache(qc: QueryClient, mailboxId: string, threadId: string): void {
	const cache = qc.getQueryCache();
	const markRead = (e: Email): Email => (e.thread_id === threadId && !e.read ? { ...e, read: true } : e);

	/** Patch every settled entry; return the promises of those still loading. */
	const apply = (): Promise<unknown>[] => {
		const pending: Promise<unknown>[] = [];
		const patch = <T,>(query: ReturnType<typeof cache.findAll>[number], update: (old: T) => T) => {
			// Checked before the data: a first load in flight has nothing to patch
			// yet, and its answer may predate the write just the same.
			if (query.state.fetchStatus === "fetching") {
				if (query.promise) pending.push(query.promise);
				return;
			}
			if (query.state.data === undefined) return;
			// `setState` rather than `setQueryData`, which would also reset the
			// entry's age and clear `isInvalidated`: an old detail must not look
			// fresh, and a prefetch the race guard marked stale must stay stale.
			query.setState({ data: update(query.state.data as T) });
		};
		const ids = new Set<string>();
		for (const query of cache.findAll({ queryKey: ["emails", mailboxId, "thread", threadId] })) {
			for (const e of (query.state.data as Email[] | undefined) ?? []) ids.add(e.id);
			patch<Email[]>(query, (old) => old.map(markRead));
		}
		// Details of the thread's messages: those the thread lists, and any other
		// cached detail that names this thread (the thread query may not exist yet).
		for (const query of cache.findAll({ queryKey: ["emails", mailboxId] })) {
			if (!isDetailKey(query.queryKey)) continue;
			const e = query.state.data as Email | undefined;
			if (ids.has(query.queryKey[2] as string) || e?.thread_id === threadId || query.state.fetchStatus === "fetching") {
				patch<Email>(query, markRead);
			}
		}
		return pending;
	};

	/**
	 * A GET still in flight when the write succeeded may have been answered
	 * before it. Invalidating does not help a first load (react-query joins the
	 * running fetch rather than restarting it, and the stale answer then lands
	 * as fresh), and refetching would bring back the duplicate GET this exists
	 * to remove. So the patch is applied again once those loads settle: the
	 * write has succeeded, so every message of the thread they return is read.
	 * The one exception, a reply that arrived after the write, bumps the
	 * mailbox version, and the live-update poll then invalidates the whole
	 * prefix as before. The reader's own thread load also fans out into
	 * message details as it resolves, which is why details are patched again
	 * too. `markRead` is idempotent, so a second pass is harmless.
	 */
	const pending = apply();

	// Everything else under the prefix except per-message and per-thread
	// entries, which a read flag on this thread cannot change.
	void qc.invalidateQueries({
		queryKey: ["emails", mailboxId],
		predicate: (query) => {
			const part = query.queryKey[2];
			if (isDetailKey(query.queryKey)) return false;
			if (typeof part === "string" && query.queryKey.length > 3 && part !== "tab" && part !== "triage") {
				// `[id, "delivery-events"]`, `["thread", …]`, `["thread-summary", …]`.
				return false;
			}
			return true;
		},
	});

	// The deferred pass runs only while nothing has changed since this write
	// (the tick is read after the invalidation above, which is this write's
	// own): a later mutation starting (Mark unread, a move) or any mail-query
	// invalidation (the live poll seeing a new reply, Refresh) means those
	// loads may carry state newer than the write, and patching them would
	// overwrite it. They are then left as they land. This mutation settling
	// after its onSuccess is not counted (see `laterChangeTick`).
	if (pending.length > 0) {
		const tick = laterChangeTick(qc);
		void Promise.allSettled(pending).then(() => {
			if (laterChangeTick(qc) === tick) apply();
		});
	}
}

/** `["emails", mailboxId, emailId]`: one message's detail. */
function isDetailKey(key: QueryKey): boolean {
	return key.length === 3 && typeof key[2] === "string" && key[2] !== "triage";
}

/**
 * Delete a message.
 *
 * Resolves to `{ status: "trashed" }` when the message was binned rather than
 * destroyed, so callers can offer Undo only when there is something to undo.
 * Pass `permanent` to skip the bin; see api.deleteEmail.
 */
export function useDeleteEmail() {
	const invalidate = useInvalidateEmailData();
	return useMutation({
		mutationFn: ({
			mailboxId,
			id,
			permanent,
		}: { mailboxId: string; id: string; permanent?: boolean }) =>
			api.deleteEmail(mailboxId, id, { permanent }),
		onSuccess: (_data, { mailboxId }) => invalidate(mailboxId),
	});
}

/** Put a binned message back in the folder it was deleted from. */
export function useRestoreEmail() {
	const invalidate = useInvalidateEmailData();
	return useMutation({
		mutationFn: ({ mailboxId, id }: { mailboxId: string; id: string }) =>
			api.restoreEmail(mailboxId, id),
		onSuccess: (_data, { mailboxId }) => invalidate(mailboxId),
	});
}

/** Destroy everything in Trash. Not reversible. */
export function useEmptyTrash() {
	const invalidate = useInvalidateEmailData();
	return useMutation({
		mutationFn: ({ mailboxId }: { mailboxId: string }) =>
			api.emptyTrash(mailboxId),
		onSuccess: (_data, { mailboxId }) => invalidate(mailboxId),
	});
}

export function useMoveEmail() {
	const invalidate = useInvalidateEmailData();
	return useMutation({
		mutationFn: ({
			mailboxId,
			id,
			folderId,
		}: { mailboxId: string; id: string; folderId: string }) =>
			api.moveEmail(mailboxId, id, folderId),
		onSuccess: (_data, { mailboxId }) => invalidate(mailboxId),
	});
}

/**
 * Rescue a message from Spam.
 *
 * Distinct from `useMoveEmail` because the move is only a third of the job: the
 * server also clears any block rule matching the sender and allowlists them.
 * Marking something not-spam used to be a plain move, which left the sender
 * blocked and still scoring as spam, so their next message went straight back
 * into Spam and the action looked like it had done nothing.
 */
export function useMarkNotSpam() {
	const qc = useQueryClient();
	const invalidate = useInvalidateEmailData();
	return useMutation({
		mutationFn: ({ mailboxId, id }: { mailboxId: string; id: string }) =>
			api.markNotSpam(mailboxId, id),
		onSuccess: (_data, { mailboxId }) => {
			invalidate(mailboxId);
			// Both sender lists can have changed.
			qc.invalidateQueries({
				queryKey: queryKeys.blockedSenders.list(mailboxId),
			});
			qc.invalidateQueries({
				queryKey: queryKeys.allowedSenders.list(mailboxId),
			});
		},
	});
}

export function useSaveDraft() {
	const invalidate = useInvalidateEmailData();
	return useMutation({
		mutationFn: ({
			mailboxId,
			draft,
		}: {
			mailboxId: string;
			draft: Parameters<typeof api.saveDraft>[1];
		}) => api.saveDraft(mailboxId, draft),
		onSuccess: (_data, { mailboxId }) => invalidate(mailboxId),
	});
}

/*
 * There are deliberately no reply/forward mutation hooks here.
 *
 * Every send from the UI goes through `useSendWithUndo` → the scheduled-send
 * route, so it gets an undo window; threading is handed to the server as
 * `replyToEmailId`. The `POST …/emails/:id/reply` and `…/forward` routes remain
 * for API and MCP callers, which is why they are covered by
 * test/reply-forward.test.ts, but nothing in the app calls them and hooks that
 * bypassed the undo window would be a trap for the next person to wire up a
 * Reply button.
 */

// ---------- Snooze ----------

/**
 * Snoozing moves a message into the Snoozed folder and arms a Durable Object
 * alarm to return it, so these are ordinary email mutations rather than a
 * separate subsystem — they just also touch the snoozed list.
 */
function useInvalidateSnoozeData() {
	const qc = useQueryClient();
	const invalidateEmails = useInvalidateEmailData();
	return (mailboxId: string) => {
		invalidateEmails(mailboxId);
		qc.invalidateQueries({ queryKey: queryKeys.snoozed.list(mailboxId) });
	};
}

/*
 * The Snoozed folder is listed through `useEmails(mailboxId, { folder:
 * "snoozed" })` like any other, so there is no separate list hook here — only
 * the mutations, plus the cache invalidation the snoozed list needs.
 */

/** Pass either an absolute `until` (ISO) or a relative `delay_seconds`. */
export function useSnoozeEmail() {
	const invalidate = useInvalidateSnoozeData();
	return useMutation({
		mutationFn: ({
			mailboxId,
			id,
			when,
		}: {
			mailboxId: string;
			id: string;
			when: { until: string } | { delay_seconds: number };
		}) => api.snoozeEmail(mailboxId, id, when),
		onSuccess: (_data, { mailboxId }) => invalidate(mailboxId),
	});
}

export function useUnsnoozeEmail() {
	const invalidate = useInvalidateSnoozeData();
	return useMutation({
		meta: { errorMessage: "Could not unsnooze that message." },
		mutationFn: ({ mailboxId, id }: { mailboxId: string; id: string }) =>
			api.unsnoozeEmail(mailboxId, id),
		onSuccess: (_data, { mailboxId }) => invalidate(mailboxId),
	});
}

// ---------- Priority ----------

/** `null` resets the message to normal priority. */
export function useSetEmailPriority() {
	const qc = useQueryClient();
	const invalidate = useInvalidateEmailData();
	return useMutation({
		mutationFn: ({
			mailboxId,
			id,
			priority,
		}: { mailboxId: string; id: string; priority: EmailPriority }) =>
			api.setEmailPriority(mailboxId, id, priority),
		onSuccess: (email, { mailboxId, id }) => {
			qc.setQueryData(queryKeys.emails.detail(mailboxId, id), email);
			invalidate(mailboxId);
		},
	});
}

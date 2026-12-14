/**
 * Calendar and contacts queries. Both live per mailbox; the pages pick the
 * mailbox (the last one opened, or the first readable one).
 */

import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { settleWithLimit } from "~/lib/concurrency";
import api from "~/services/api";
import type { ContactInputBody, EventInputBody } from "../../shared/calendar-api";

export const calendarKeys = {
	calendars: (mailboxId: string) => ["calendar", mailboxId, "calendars"] as const,
	occurrences: (mailboxId: string, from: string, to: string) => ["calendar", mailboxId, "occurrences", from, to] as const,
	event: (mailboxId: string, id: string) => ["calendar", mailboxId, "event", id] as const,
	all: (mailboxId: string) => ["calendar", mailboxId] as const,
	contacts: (mailboxId: string, q: string) => ["contacts", mailboxId, q] as const,
	contactsAll: (mailboxId: string) => ["contacts", mailboxId] as const,
	suggestions: (mailboxId: string, q: string) => ["recipient-suggestions", mailboxId, q] as const,
	answer: (mailboxId: string, emailId: string) => ["calendar", mailboxId, "answer", emailId] as const,
};

/** The answer this mailbox gave the invitation in a message, from its calendar copy. */
export function useInvitationAnswer(mailboxId: string, emailId: string, enabled: boolean) {
	return useQuery({
		queryKey: calendarKeys.answer(mailboxId, emailId),
		queryFn: () => api.getInvitationAnswer(mailboxId, emailId),
		enabled,
		staleTime: 60_000,
		retry: false,
	});
}

export function useCalendars(mailboxId: string | undefined) {
	return useQuery({
		queryKey: calendarKeys.calendars(mailboxId ?? ""),
		queryFn: () => api.listCalendars(mailboxId!),
		enabled: !!mailboxId,
		select: (d) => d.calendars,
	});
}

export function useOccurrences(mailboxId: string | undefined, from: Date, to: Date) {
	const f = from.toISOString();
	const t = to.toISOString();
	return useQuery({
		queryKey: calendarKeys.occurrences(mailboxId ?? "", f, t),
		queryFn: ({ signal }) => api.listOccurrences(mailboxId!, f, t, { signal }),
		enabled: !!mailboxId,
		// The last page stays up while the next loads, but never another mailbox's.
		placeholderData: (prev, prevQuery) => (prevQuery?.queryKey[1] === mailboxId ? prev : undefined),
	});
}

export function useEvent(mailboxId: string | undefined, id: string | null) {
	return useQuery({
		queryKey: calendarKeys.event(mailboxId ?? "", id ?? ""),
		queryFn: () => api.getEvent(mailboxId!, id!),
		enabled: !!mailboxId && !!id,
	});
}

function useInvalidateCalendar() {
	const qc = useQueryClient();
	return (mailboxId: string) => qc.invalidateQueries({ queryKey: calendarKeys.all(mailboxId) });
}

export function useSaveEvent() {
	const invalidate = useInvalidateCalendar();
	return useMutation({
		mutationFn: ({ mailboxId, id, body }: { mailboxId: string; id: string | null; body: EventInputBody }) =>
			id ? api.updateEvent(mailboxId, id, body) : api.createEvent(mailboxId, body),
		onSuccess: (_d, v) => invalidate(v.mailboxId),
	});
}

export function useDeleteEvent() {
	const invalidate = useInvalidateCalendar();
	return useMutation({
		mutationFn: ({ mailboxId, id }: { mailboxId: string; id: string }) => api.deleteEvent(mailboxId, id),
		onSuccess: (_d, v) => invalidate(v.mailboxId),
	});
}

export function useSendInvitations() {
	const qc = useQueryClient();
	return useMutation({
		mutationFn: ({ mailboxId, id, cancel, attendees }: { mailboxId: string; id: string; cancel?: boolean; attendees?: string[] }) =>
			api.sendInvitations(mailboxId, id, { cancel, ...(attendees?.length ? { attendees } : {}) }),
		onSuccess: (_d, v) => qc.invalidateQueries({ queryKey: ["emails", v.mailboxId] }),
	});
}

export function useCreateCalendar() {
	const invalidate = useInvalidateCalendar();
	return useMutation({
		mutationFn: ({ mailboxId, name, color }: { mailboxId: string; name: string; color?: string | null }) =>
			api.createCalendar(mailboxId, { name, color, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }),
		onSuccess: (_d, v) => invalidate(v.mailboxId),
	});
}

export function useRsvp() {
	const qc = useQueryClient();
	return useMutation({
		mutationFn: ({ mailboxId, emailId, status }: { mailboxId: string; emailId: string; status: "ACCEPTED" | "TENTATIVE" | "DECLINED" }) =>
			api.rsvp(mailboxId, emailId, { status }),
		onSuccess: (_d, v) => {
			qc.invalidateQueries({ queryKey: calendarKeys.all(v.mailboxId) });
			qc.invalidateQueries({ queryKey: ["emails", v.mailboxId] });
		},
	});
}

const CONTACT_PAGE = 500;

/** Contacts in pages of 500; `fetchNextPage` loads the next one. */
export function useContacts(mailboxId: string | undefined, q: string) {
	return useInfiniteQuery({
		queryKey: calendarKeys.contacts(mailboxId ?? "", q),
		queryFn: ({ signal, pageParam }) => api.listContacts(mailboxId!, { q, limit: CONTACT_PAGE, offset: pageParam }, { signal }),
		initialPageParam: 0,
		getNextPageParam: (last, pages) => {
			const loaded = pages.reduce((n, p) => n + p.contacts.length, 0);
			return last.contacts.length > 0 && loaded < last.total ? loaded : undefined;
		},
		enabled: !!mailboxId,
		// The last list stays up while the next loads, but never another mailbox's.
		placeholderData: (prev, prevQuery) => (prevQuery?.queryKey[1] === mailboxId ? prev : undefined),
	});
}

export function useSaveContact() {
	const qc = useQueryClient();
	return useMutation({
		mutationFn: ({ mailboxId, id, body }: { mailboxId: string; id: string | null; body: ContactInputBody }) =>
			id ? api.updateContact(mailboxId, id, body) : api.createContact(mailboxId, body),
		onSuccess: (_d, v) => {
			qc.invalidateQueries({ queryKey: calendarKeys.contactsAll(v.mailboxId) });
			qc.invalidateQueries({ queryKey: ["recipient-suggestions", v.mailboxId] });
		},
	});
}

export function useDeleteContact() {
	const qc = useQueryClient();
	return useMutation({
		mutationFn: ({ mailboxId, id }: { mailboxId: string; id: string }) => api.deleteContact(mailboxId, id),
		onSuccess: (_d, v) => {
			qc.invalidateQueries({ queryKey: calendarKeys.contactsAll(v.mailboxId) });
			qc.invalidateQueries({ queryKey: ["recipient-suggestions", v.mailboxId] });
		},
	});
}

/** Most contacts one "Delete selected" removes; see `useDeleteContacts`. */
export const BULK_CONTACT_DELETE_MAX = 100;

/**
 * Delete several contacts, one request each (there is no bulk route), four at
 * a time and at most `BULK_CONTACT_DELETE_MAX` per call, so a select-all on a
 * 500-contact page cannot spend the API's per-minute budget in one burst.
 * Settles every request before reporting, so a failure part way still
 * refreshes the list; resolves to the ids deleted and how many failed. A
 * rate-limit refusal stops the rest (see `settleWithLimit`).
 */
export function useDeleteContacts() {
	const qc = useQueryClient();
	return useMutation({
		mutationFn: async ({ mailboxId, ids }: { mailboxId: string; ids: string[] }) => {
			const batch = ids.slice(0, BULK_CONTACT_DELETE_MAX);
			const results = await settleWithLimit(batch, 4, (id) => api.deleteContact(mailboxId, id));
			return { deleted: batch.filter((_, i) => results[i].status === "fulfilled"), failed: results.filter((r) => r.status === "rejected").length };
		},
		onSettled: (_d, _e, v) => {
			qc.invalidateQueries({ queryKey: calendarKeys.contactsAll(v.mailboxId) });
			qc.invalidateQueries({ queryKey: ["recipient-suggestions", v.mailboxId] });
		},
	});
}

/** Contacts and directory entries matching what is typed, for address fields. */
export function useRecipientSuggestions(mailboxId: string | undefined, q: string | undefined) {
	return useQuery({
		queryKey: calendarKeys.suggestions(mailboxId ?? "", q ?? ""),
		queryFn: ({ signal }) => api.recipientSuggestions(mailboxId!, q!, { signal }),
		enabled: !!mailboxId && !!q,
		select: (d) => d.suggestions,
		staleTime: 30_000,
	});
}

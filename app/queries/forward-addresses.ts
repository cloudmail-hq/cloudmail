/**
 * Forward addresses: the outside addresses a mailbox may forward mail to.
 *
 * Each one confirms from its own inbox before anything is sent there, so the
 * list holds addresses that are waiting as well as confirmed ones. Mailbox
 * forwarding and the rule "Forward to" action both draw on it.
 */

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ForwardAddress } from "shared/forward-addresses";
import api from "~/services/api";
import { queryKeys } from "./keys";

export function useForwardAddresses(mailboxId: string | undefined) {
	return useQuery<ForwardAddress[]>({
		queryKey: mailboxId
			? queryKeys.forwardAddresses.list(mailboxId)
			: ["forward-addresses", "_disabled"],
		queryFn: ({ signal }) => api.listForwardAddresses(mailboxId!, { signal }),
		enabled: !!mailboxId,
	});
}

function useInvalidateForwardAddresses() {
	const qc = useQueryClient();
	return (mailboxId: string) =>
		qc.invalidateQueries({ queryKey: queryKeys.forwardAddresses.list(mailboxId) });
}

/** Answers `status: "pending"` until the address confirms, `"verified"` when it already had. */
export function useAddForwardAddress() {
	const invalidate = useInvalidateForwardAddresses();
	return useMutation({
		mutationFn: ({ mailboxId, address }: { mailboxId: string; address: string }) =>
			api.addForwardAddress(mailboxId, address),
		onSuccess: (_data, { mailboxId }) => invalidate(mailboxId),
	});
}

export function useRemoveForwardAddress() {
	const invalidate = useInvalidateForwardAddresses();
	return useMutation({
		mutationFn: ({ mailboxId, address }: { mailboxId: string; address: string }) =>
			api.removeForwardAddress(mailboxId, address),
		onSuccess: (_data, { mailboxId }) => invalidate(mailboxId),
	});
}

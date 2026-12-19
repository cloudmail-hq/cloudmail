/**
 * Integrations: installable adapters (Discord, …) and their connections.
 *
 * Same permission as webhooks: a person who cannot manage integrations gets a
 * 403, so these queries do not retry.
 */

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { integrationsApi, type ConnectionInput } from "~/services/integrations-api";

const keys = {
	adapters: ["integrations", "adapters"] as const,
	connections: ["integrations", "connections"] as const,
	forMailbox: (mailboxId: string) => ["integrations", "connections", "mailbox", mailboxId] as const,
	deliveries: (connectionId: string) => ["integrations", "deliveries", connectionId] as const,
};

export function useAdapters() {
	return useQuery({ queryKey: keys.adapters, queryFn: integrationsApi.adapters, retry: false });
}

/** Every connection the viewer can manage, or only those covering `mailbox`. */
export function useConnections(mailbox?: string) {
	return useQuery({
		queryKey: mailbox ? keys.forMailbox(mailbox) : keys.connections,
		queryFn: () => integrationsApi.connections(mailbox ? { mailbox } : undefined),
		retry: false,
		// A background send can pause a connection; keep Active/Paused current.
		refetchInterval: mailbox ? false : 30_000,
	});
}

export function useConnectionDeliveries(connectionId: string | null) {
	return useQuery({
		queryKey: connectionId ? keys.deliveries(connectionId) : ["integrations", "deliveries", "_none"],
		queryFn: () => integrationsApi.deliveries(connectionId!),
		enabled: !!connectionId,
		// Retries land in the background; keep the open list roughly current.
		refetchInterval: 15_000,
	});
}

function useInvalidate() {
	const qc = useQueryClient();
	return () => qc.invalidateQueries({ queryKey: ["integrations"] });
}

export function useInstallAdapter() {
	const invalidate = useInvalidate();
	return useMutation({ mutationFn: integrationsApi.install, onSuccess: invalidate });
}

export function useCreateConnection() {
	const invalidate = useInvalidate();
	return useMutation({ mutationFn: (input: ConnectionInput) => integrationsApi.create(input), onSuccess: invalidate });
}

export function useUpdateConnection() {
	const invalidate = useInvalidate();
	return useMutation({
		mutationFn: ({ id, patch }: { id: string; patch: Partial<Omit<ConnectionInput, "adapter">> }) =>
			integrationsApi.update(id, patch),
		onSuccess: invalidate,
	});
}

export function useDeleteConnection() {
	const invalidate = useInvalidate();
	return useMutation({ mutationFn: integrationsApi.remove, onSuccess: invalidate });
}

export function useAdoptConnection() {
	const invalidate = useInvalidate();
	return useMutation({ mutationFn: integrationsApi.adopt, onSuccess: invalidate });
}

/** Sends a sample notification now. The delivery list refreshes after it. */
export function useTestConnection() {
	const invalidate = useInvalidate();
	// Also after a refusal: a 409 means it is paused, which the list should show.
	return useMutation({ mutationFn: integrationsApi.test, onSettled: invalidate });
}

export function useRetryConnectionDelivery() {
	const invalidate = useInvalidate();
	return useMutation({
		mutationFn: ({ connectionId, deliveryId }: { connectionId: string; deliveryId: string }) =>
			integrationsApi.retry(connectionId, deliveryId),
		onSuccess: invalidate,
	});
}

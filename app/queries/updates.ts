import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { request } from "~/services/api";
import type { UpdateStatus } from "../../shared/updates";
export type { ReleaseInfo, UpdateStatus } from "../../shared/updates";

export const UPDATES_PATH = "/api/v1/system/updates";
export const updatesKey = ["system-updates"] as const;

export function useUpdates(enabled = true) {
	return useQuery({
		queryKey: updatesKey,
		queryFn: ({ signal }) => request<UpdateStatus>(UPDATES_PATH, { signal }),
		enabled,
		staleTime: 30 * 60_000,
		// staleTime alone never checks again in an inbox that stays open.
		refetchInterval: (q) => q.state.error || q.state.data?.error ? 5 * 60_000 : 60 * 60_000,
		refetchOnWindowFocus: true,
		retry: false,
	});
}

export function useCheckForUpdates() {
	const qc = useQueryClient();
	return useMutation({
		mutationFn: async () => {
			await qc.cancelQueries({ queryKey: updatesKey });
			return request<UpdateStatus>(UPDATES_PATH + "?refresh=1");
		},
		onSuccess: (data) => { qc.setQueryData(updatesKey, data); },
		retry: false,
	});
}

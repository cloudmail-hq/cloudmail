/** Is a newer cloudmail release out? Server side in `workers/lib/updates.ts`. */

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { request } from "~/services/api";

export interface ReleaseInfo {
	version: string;
	published_at: string;
	security: boolean;
	manual: boolean;
	notes: string;
	url: string;
}

export interface UpdateStatus {
	current: string;
	latest: string | null;
	updateAvailable: boolean;
	security: boolean;
	manual: boolean;
	releases: ReleaseInfo[];
	checkedAt: number | null;
	error: string | null;
}

const PATH = "/api/v1/system/updates";
export const updatesKey = ["system-updates"] as const;

export function useUpdates(enabled = true) {
	return useQuery({
		queryKey: updatesKey,
		queryFn: ({ signal }) => request<UpdateStatus>(PATH, { method: "GET", signal }),
		enabled,
		// The server keeps the answer for an hour; asking it more often changes nothing.
		staleTime: 30 * 60_000,
		retry: false,
	});
}

/** "Check now": asks the release feed again and replaces the cached answer. */
export function useCheckForUpdates() {
	const qc = useQueryClient();
	const [busy, setBusy] = useState(false);
	const check = async () => {
		setBusy(true);
		try {
			qc.setQueryData(updatesKey, await request<UpdateStatus>(`${PATH}?refresh=1`, { method: "GET" }));
		} finally {
			setBusy(false);
		}
	};
	return { check, busy };
}

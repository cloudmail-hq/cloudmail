/** Settings → System status: the app version and the deployment checklist. */

import { useQuery } from "@tanstack/react-query";
import { CheckCircle2, CircleAlert, Loader2, TriangleAlert } from "lucide-react";
import { request } from "~/services/api";
import { InlineError, SettingsCard, SettingsPageHeader } from "./settings-ui";

interface StatusCheck {
	id: string;
	label: string;
	ok: boolean;
	detail: string | null;
	required: boolean;
}

export default function SystemStatusSettings() {
	const status = useQuery({
		queryKey: ["system-status"],
		queryFn: ({ signal }) =>
			request<{ version: string; ok: boolean; checks: StatusCheck[] }>("/api/v1/system/status", { method: "GET", signal }),
		staleTime: 30_000,
	});

	return (
		<div className="space-y-6">
			<SettingsPageHeader
				title="System status"
				description={
					status.data && !status.isError ? (
						<>
							Version <span className="font-mono font-medium text-text-primary">{status.data.version}</span>
							{" · "}
							{status.data.ok ? "Everything required is working." : "Something required is not working."}
						</>
					) : undefined
				}
				status={
					status.isFetching ? <Loader2 size={14} className="animate-spin text-text-tertiary" aria-label="Working" /> : null
				}
			/>
			<SettingsCard title="Checks">
				{status.isError ? (
					<InlineError message="Couldn't load the status." />
				) : !status.data ? (
					<p className="text-sm text-text-tertiary">Checking…</p>
				) : (
					<ul className="divide-y divide-border">
						{status.data.checks.map((c) => (
							<li key={c.id} className="flex items-start gap-3 py-3 text-sm first:pt-0 last:pb-0">
								{c.ok ? (
									<CheckCircle2 size={16} className="mt-0.5 shrink-0 text-success" aria-label="OK" />
								) : c.required ? (
									<CircleAlert size={16} className="mt-0.5 shrink-0 text-destructive" aria-label="Failing" />
								) : (
									<TriangleAlert size={16} className="mt-0.5 shrink-0 text-warning-text" aria-label="Recommended" />
								)}
								<div className="min-w-0">
									<p className="font-medium text-text-primary">{c.label}</p>
									{c.detail ? <p className="mt-0.5 break-words text-xs text-text-secondary">{c.detail}</p> : null}
								</div>
							</li>
						))}
					</ul>
				)}
			</SettingsCard>
			<SettingsCard
				title="Health check"
				description={
					<>
						<span className="font-mono">/api/v1/health</span> needs no sign-in and returns only the version.
					</>
				}
			/>
		</div>
	);
}

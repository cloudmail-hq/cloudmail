import { PrepareUpdate, VerifyUpdate } from "./UpdateActions";
import { CheckCircle2, CircleArrowUp, ExternalLink, ShieldAlert, TriangleAlert } from "lucide-react";
import SafeMarkdown from "~/components/SafeMarkdown";
import { useCheckForUpdates, useUpdates } from "~/queries/updates";
import { InlineError, Pill, SECONDARY_BUTTON_CLASS, SectionHeading } from "./settings-ui";



function dateOf(iso: string): string {
	const d = new Date(iso);
	return Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

export default function UpdatesSettings() {
	const updates = useUpdates();
	const check = useCheckForUpdates();
	const busy = updates.isFetching || check.isPending;
	const data = updates.data;

	return (
		<section className="space-y-3">
			<SectionHeading icon={CircleArrowUp} title="Your version" busy={busy}>
				<button type="button" className={SECONDARY_BUTTON_CLASS} onClick={() => check.mutate()} disabled={busy}>
					Check now
				</button>
			</SectionHeading>

			<div className="space-y-4 rounded-[8px] bg-card p-5 ring-1 ring-border">
				{(updates.isError || (check.isError && check.submittedAt >= updates.dataUpdatedAt)) && data && <InlineError message="Refresh failed. Showing the last result. Try again." />}
				{updates.isError && !data ? (
					<InlineError message="Couldn't load the update status." />
				) : !data ? (
					<p className="text-sm text-text-tertiary">Checking…</p>
				) : (
					<>
						<div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-text-secondary">
							{data.updateAvailable ? (
								data.security ? (
									<ShieldAlert size={16} className="shrink-0 text-destructive" aria-hidden />
								) : (
									<CircleArrowUp size={16} className="shrink-0 text-accent" aria-hidden />
								)
							) : data.error ? (
								<TriangleAlert size={16} className="shrink-0 text-warning-text" aria-hidden />
							) : (
								<CheckCircle2 size={16} className="shrink-0 text-success" aria-hidden />
							)}
							<span>
								You run <span className="font-mono font-medium text-text-primary">{data.current}</span>.{" "}
								{data.updateAvailable && data.latest ? (
									<>
										Version <span className="font-mono font-medium text-text-primary">{data.latest}</span> is available.
									</>
								) : data.error ? (
									data.error
								) : (
									data.latest === data.current ? "This is the newest release." : "No newer release was found."
								)}
							</span>
						</div>

						{data.updateAvailable && data.error && <InlineError message={data.error} />}
						{data.updateAvailable && data.latest && (
							<PrepareUpdate key={data.latest} data={data} target={data.latest} />
						)}
						<VerifyUpdate data={data} />

						{data.releases.length > 0 ? (
							<ul aria-label="Release notes" className="space-y-4 break-words">
								{data.releases.map((r) => (
									<li key={r.version} className="space-y-2 border-t border-border/60 pt-4 first:border-t-0 first:pt-0">
										<div className="flex flex-wrap items-center gap-2">
											<h3 className="font-mono text-sm font-semibold text-text-primary">{r.version}</h3>
											{r.published_at ? <span className="text-xs text-text-tertiary">{dateOf(r.published_at)}</span> : null}
											{r.security ? <Pill tone="warning">Security</Pill> : null}
											{r.manual ? <Pill tone="warning">Manual step</Pill> : null}
											{r.url ? (
												<a
													href={r.url}
													target="_blank"
													rel="noopener noreferrer"
													className="ml-auto inline-flex items-center gap-1 text-xs text-accent underline"
												>
													On GitHub <ExternalLink size={12} aria-hidden />
												</a>
											) : null}
										</div>
										{r.notes ? (
											<div className="prose prose-sm max-w-none text-sm text-text-secondary dark:prose-invert">
												<SafeMarkdown>{r.notes}</SafeMarkdown>
											</div>
										) : null}
									</li>
								))}
							</ul>
						) : null}

						<p className="text-xs text-text-tertiary">
							{data.checkedAt ? `Last checked ${new Date(data.checkedAt).toLocaleString()}. ` : ""}Open dashboards check hourly. Your licence covers every 1.x release.
						</p>
					</>
				)}
			</div>
		</section>
	);
}

/**
 * Settings → Updates: the version this deployment runs, newer releases with
 * their notes, and how to install them. The app never updates itself: the
 * customer's copy of the repository does (the cloudmail-update workflow opens
 * a pull request; merging it deploys through Workers Builds).
 */

import { CheckCircle2, CircleArrowUp, ExternalLink, ShieldAlert, TriangleAlert } from "lucide-react";
import SafeMarkdown from "~/components/SafeMarkdown";
import { useCheckForUpdates, useUpdates } from "~/queries/updates";
import { InlineError, Pill, SECONDARY_BUTTON_CLASS, SectionHeading } from "./settings-ui";

const UPGRADE_DOC = "https://github.com/cloudmail-hq/cloudmail/blob/main/docs/upgrade.md";

function dateOf(iso: string): string {
	const d = new Date(iso);
	return Number.isNaN(d.getTime()) ? "" : d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

export default function UpdatesSettings() {
	const updates = useUpdates();
	const { check, busy } = useCheckForUpdates();
	const data = updates.data;

	return (
		<section className="space-y-3">
			<SectionHeading icon={CircleArrowUp} title="Updates" busy={updates.isFetching || busy}>
				<button type="button" className={SECONDARY_BUTTON_CLASS} onClick={() => void check()} disabled={busy}>
					Check now
				</button>
			</SectionHeading>

			<div className="space-y-4 rounded-[8px] bg-card p-5 ring-1 ring-border">
				{updates.isError ? (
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
										<span className="font-mono font-medium text-text-primary">{data.latest}</span> is available.
									</>
								) : data.error ? (
									data.error
								) : (
									"This is the newest release."
								)}
							</span>
						</div>

						{data.updateAvailable ? (
							<div className="space-y-2 rounded-[6px] bg-bg-muted p-4 text-sm text-text-secondary">
								{data.security ? (
									<p className="font-medium text-destructive">A newer release fixes a security problem. Update soon.</p>
								) : null}
								{data.manual ? (
									<p className="font-medium text-warning-text">A newer release has a step to do by hand. Read its notes before you update.</p>
								) : null}
								<p className="font-medium text-text-primary">How to update</p>
								<ol className="list-decimal space-y-1 pl-5">
									<li>
										Back up first: <span className="text-text-primary">Account &amp; security → Your data → Export</span>.
									</li>
									<li>
										In your copy of the cloudmail repository on GitHub, open the pull request{" "}
										<span className="text-text-primary">“Update cloudmail to {data.latest}”</span>. The{" "}
										<span className="font-mono">cloudmail update</span> workflow opens it within a day of a release; to
										get it now, run that workflow from the repository's Actions tab.
									</li>
									<li>Merge it. Workers Builds deploys the release in a few minutes.</li>
								</ol>
								<p>
									On GitLab or deploying from your own computer? Run <span className="font-mono">npm run update</span> in
									your copy, then merge the branch it makes.{" "}
									<a href={UPGRADE_DOC} target="_blank" rel="noopener noreferrer" className="text-accent underline">
										Upgrade guide
									</a>
								</p>
							</div>
						) : null}

						{data.releases.length > 0 ? (
							<ul className="space-y-4">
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
							Checked against cloudmail's release feed once an hour. Your licence covers every 1.x release.
						</p>
					</>
				)}
			</div>
		</section>
	);
}

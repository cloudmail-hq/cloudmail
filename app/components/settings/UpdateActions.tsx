import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";
import { ApiError, request } from "~/services/api";
import { useCurrentUser } from "~/queries/people";
import { UPDATES_PATH, updatesKey, type UpdateStatus } from "~/queries/updates";
import { compareVersions, isVersion, updateRepository, type MigrationPage } from "../../../shared/updates";
import { InlineError, PRIMARY_BUTTON_CLASS, SECONDARY_BUTTON_CLASS, SETTINGS_INPUT_CLASS } from "./settings-ui";

const GUIDE = "https://github.com/cloudmail-hq/cloudmail/blob/main/docs/upgrade.md";
const LINK = "font-medium text-accent underline underline-offset-2";
const WATCH = "cloudmail-update-target";

function savedTarget() {
	try {
		const value = sessionStorage.getItem(WATCH);
		return isVersion(value) ? value : null;
	} catch { return null; }
}

function remember(version: string | null) {
	try {
		if (version) sessionStorage.setItem(WATCH, version);
		else sessionStorage.removeItem(WATCH);
	} catch { /* This tab can still check until it closes. */ }
}

export function PrepareUpdate({ data, target }: { data: UpdateStatus; target: string }) {
	const { data: me } = useCurrentUser();
	const [confirmed, setConfirmed] = useState(false);
	const [input, setInput] = useState("");
	const repo = updateRepository(data.repository ?? input);
	const base = repo ? "https://github.com/" + repo : null;
	const prepare = useMutation({
		mutationFn: () => request<{ version: string; runId: number | null }>(UPDATES_PATH + "/prepare", {
			method: "POST", body: JSON.stringify({ version: target, confirmed }),
		}),
		onSuccess: () => remember(target),
		retry: false,
	});
	const runId = prepare.data?.runId;
	const manual = data.manual || data.incomplete || target.split(".")[0] !== data.current.split(".")[0];
	return (
		<div className="space-y-3 rounded-[6px] bg-bg-muted p-4 text-sm text-text-secondary">
			{data.security && <p className="font-medium text-destructive">This update includes a security fix. Update soon.</p>}
			{data.manual && <p className="font-medium text-warning-text">Review the manual steps below before you merge.</p>}
			{data.incomplete && <p>Some notes are missing or shortened. Read the <a className={LINK} href={`https://github.com/cloudmail-hq/cloudmail/blob/v${target}/CHANGELOG.md`} target="_blank" rel="noreferrer">full changelog</a> first.</p>}
			{target.split(".")[0] !== data.current.split(".")[0] && <p>Major release. Check licence coverage and compatibility first.</p>}
			<h3 className="font-semibold text-text-primary">Upgrade to {target}</h3>
			<p>1. Back up your mail. {me?.authMethod === "session" && <Link className={LINK} to="/settings/account">Open Account &amp; security → Your data → Export</Link>}</p>
			<p>2. Review the changes below. Merge the update pull request after checks pass. Workers Builds deploys it when connected to your production branch.</p>
			<p>Turned on automatic merging and this release is still waiting? Merge its pull request once. Later releases merge by themselves again.</p>
			{!data.repository && <label className="block space-y-1">
				<span>Your GitHub repository (optional)</span>
				<input className={SETTINGS_INPUT_CLASS} placeholder="owner/repository" value={input} onChange={(e) => setInput(e.target.value)} autoComplete="off" />
				{input && !repo && <span className="block text-xs text-warning-text">Enter your own GitHub copy as owner/repository.</span>}
			</label>}
			{base && <div className="flex flex-wrap gap-x-4 gap-y-2">
				<a className={LINK} target="_blank" rel="noreferrer" href={base + "/pulls?q=is%3Apr+is%3Aopen+head%3Acloudmail-update%2Fv" + target}>Find update PR</a>
				<a className={LINK} target="_blank" rel="noreferrer" href={base + (runId ? "/actions/runs/" + runId : "/actions/workflows/cloudmail-update.yml")}>{runId ? "View update run" : "Open workflow"}</a>
				<a className={LINK} target="_blank" rel="noreferrer" href={base + "/issues?q=is%3Aissue+is%3Aopen+in%3Atitle+cloudmail"}>Check issues</a>
			</div>}
			{data.canPrepare && base && !data.error ? <>
				<label className="flex items-start gap-2">
					<input className="mt-1" type="checkbox" checked={confirmed} disabled={prepare.isPending} onChange={(e) => setConfirmed(e.target.checked)} />
					<span>I have a backup and reviewed {manual ? "the upgrade requirements and " : ""}the release notes. Repository auto-merge may deploy eligible updates after CI passes.</span>
				</label>
				<button type="button" className={PRIMARY_BUTTON_CLASS} disabled={!confirmed || prepare.isPending || prepare.isSuccess} onClick={() => prepare.mutate()}>
					{prepare.isPending ? "Requesting…" : prepare.isSuccess ? "Update requested" : "Prepare update on GitHub"}
				</button>
				{prepare.isSuccess && <p role="status">GitHub accepted the request. Follow the run, then check for a pull request or an issue. The live version is checked here.</p>}
				{prepare.error && <InlineError message={prepare.error instanceof ApiError ? prepare.error.message : "Check GitHub Actions before retrying. The request may have reached GitHub."} />}
			</> : <p>In your GitHub copy, open “Update cloudmail to {target}” or run Actions → cloudmail update. If no PR appears, check Issues and confirm the workflow is enabled.</p>}
			<p>Using GitLab or the command line? Run <code className="break-all">npm run update -- --to {target}</code>, review and merge its branch, then deploy. <a href={GUIDE} className={LINK} target="_blank" rel="noreferrer">Upgrade guide</a></p>
			<p>3. Mailboxes migrate when opened. Keep this page open to check the new deployment, or return and verify it below.</p>
		</div>
	);
}

export function VerifyUpdate({ data }: { data: UpdateStatus }) {
	const { data: me } = useCurrentUser();
	const qc = useQueryClient();
	const [target, setTarget] = useState(() => savedTarget() ?? (data.updateAvailable ? data.latest : null));
	const [attempt, setAttempt] = useState(0);
	const [progress, setProgress] = useState("");
	const [error, setError] = useState("");
	// The running version whose migration check has finished (passed or not).
	const [checkedVersion, setCheckedVersion] = useState<string | null>(null);
	const version = data.current;
	const supported = me?.authMethod === "session" || me?.authMethod === "access";
	const installed = !!target && compareVersions(version, target) >= 0;
	const health = useQuery({
		queryKey: ["update-health", version],
		queryFn: ({ signal }) => request<{ version: string }>("/api/v1/health", { signal, cache: "no-store" }),
		enabled: supported && !!target && !installed,
		refetchInterval: 30_000,
		refetchOnWindowFocus: "always",
		retry: false,
	});
	useEffect(() => {
		if (health.data?.version && health.data.version !== version) void qc.invalidateQueries({ queryKey: updatesKey });
	}, [health.data, version, qc]);
	// A pending target stays until it is installed and the check for that
	// version has finished; only then does a newer release take its place.
	const checking = progress.endsWith("…");
	useEffect(() => {
		if (!data.updateAvailable || !data.latest) return;
		const done = installed && checkedVersion === version;
		if (!target || (done && compareVersions(data.latest, target) > 0)) setTarget(data.latest);
	}, [target, installed, checkedVersion, version, data.latest, data.updateAvailable]);
	useEffect(() => {
		// An aborted earlier run must not leave "Checking…" behind.
		if (!supported || (!installed && !attempt)) { setProgress(""); return; }
		const controller = new AbortController();
		const { signal } = controller;
		async function verify() {
			setProgress("Checking account and mailbox migrations…");
			setError("");
			let checked = 0;
			const failed: string[] = [];
			let cursor: string | null = null;
			do {
				const page: MigrationPage = await request(UPDATES_PATH + "/verify", {
					method: "POST", body: JSON.stringify({ version, cursor }), signal,
				});
				if (signal.aborted) return;
				if (page.version !== version || (cursor && page.cursor === cursor)) throw new Error();
				checked += page.checked;
				failed.push(...page.failed);
				cursor = page.cursor;
				setProgress(`Checked ${checked} mailboxes…`);
			} while (cursor);
			setCheckedVersion(version);
			// The watch is over for an installed target, pass or fail.
			if (installed) remember(null);
			if (failed.length) {
				setProgress("");
				setError(`Could not verify ${failed.length} of ${checked} mailboxes (${failed.slice(0, 5).join(", ")}). Check Worker logs and retry.`);
			} else {
				setProgress(`Verified ${version}. The account schema and all ${checked} mailbox schemas are current.`);
			}
		}
		void verify().catch((err) => {
			if (signal.aborted) return;
			setCheckedVersion(version);
			// Done watching an installed target even when the check could not run.
			if (installed) remember(null);
			setProgress("");
			setError(err instanceof ApiError ? err.message : "Verification stopped. Check the deployment and retry.");
		});
		return () => {
			controller.abort();
			// An aborted run must not leave "Checking…" behind.
			setProgress((p) => (p.endsWith("…") ? "" : p));
		};
	}, [version, attempt, installed, supported]);
	if (!supported) return null;
	return <div className="space-y-2 text-sm text-text-secondary">
		{target && !installed && <p>{health.isError ? "Can't reach the deployment. Retrying…" : `Watching for ${target}. Still running ${version}.`} If this continues after merging, check Workers Builds.</p>}
		{progress && <p role="status">{progress}</p>}
		{error && <InlineError message={error} />}
		<div className="flex flex-wrap items-center gap-3">
			<button type="button" className={SECONDARY_BUTTON_CLASS} disabled={checking} onClick={() => setAttempt((v) => v + 1)}>Verify migrations on {version}</button>
			<Link className={LINK} to="/settings/status">System status</Link>
			{installed && <button type="button" className={LINK} onClick={() => window.location.reload()}>Reload app</button>}
		</div>
	</div>;
}

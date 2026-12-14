/** Only the operator can choose the repository. The browser supplies a version, never a URL or git ref. */
export async function dispatchUpdate(repository: string, token: string, version: string, send = fetch) {
	const base = "https://api.github.com/repos/" + repository;
	const headers = {
		accept: "application/vnd.github+json",
		authorization: "Bearer " + token,
		"user-agent": "cloudmail-updater",
		"x-github-api-version": "2026-03-10",
		"content-type": "application/json",
	};
	const options = { headers, redirect: "error" as const, signal: AbortSignal.timeout(8_000) };
	const metadata = await send(base, options);
	if (!metadata.ok) throw new Error("Repository unavailable");
	const { default_branch, full_name } = await metadata.json() as { default_branch?: string; full_name?: string };
	if (!default_branch || full_name?.toLowerCase() !== repository.toLowerCase()) throw new Error("Unexpected repository");
	const res = await send(base + "/actions/workflows/cloudmail-update.yml/dispatches", {
		...options,
		method: "POST",
		// Without return_run_details GitHub answers 204 and no run id.
		body: JSON.stringify({ ref: default_branch, inputs: { version }, return_run_details: true }),
	});
	if (res.status === 204) return null;
	if (res.status !== 200) throw new Error("Workflow unavailable");
	const { workflow_run_id: id } = await res.json() as { workflow_run_id?: number };
	return id && Number.isSafeInteger(id) && id > 0 ? id : null;
}

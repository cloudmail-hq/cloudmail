/**
 * Notices when the Worker behind this tab was replaced by a newer release.
 *
 * Every `/api` response carries the deployed version (`X-Cloudmail-Version`,
 * set in workers/index.ts). When it differs from the version this page was
 * built from, the tab is running old JavaScript against a new Worker: show
 * one toast offering a reload. Nobody is reloaded without asking, because a
 * reload would drop a draft that has not saved yet.
 *
 * A lazy chunk that fails to load (`vite:preloadError`) may mean a deploy
 * removed the old file, or only that the network dropped. Ask the Worker
 * which version it runs and offer the same reload when it changed; otherwise
 * leave the error to the code that asked for the chunk.
 */

import { APP_VERSION } from "../../shared/app-version";
import { APP_VERSION_HEADER, isVersion } from "../../shared/updates";
import { showToast } from "~/lib/toast";

let announced: string | null = null;

/** Called with each API response's header value. Cheap: one string compare. */
export function noticeDeployedVersion(value: string | null): void {
	if (typeof window === "undefined" || !value || value === APP_VERSION || value === announced) return;
	if (!isVersion(value)) return;
	announced = value;
	showToast({
		id: "cloudmail-new-version",
		kind: "info",
		message: `cloudmail ${value} is live.`,
		description: "Reload to use it. Save anything you are writing first.",
		durationMs: 0,
		action: { label: "Reload", onClick: () => window.location.reload() },
	});
}

/** Tests. */
export function resetDeployedVersion(): void {
	announced = null;
}

export function installChunkRecovery(fetcher: typeof fetch = (input, init) => fetch(input, init)): () => void {
	if (typeof window === "undefined") return () => {};
	const onError = () => {
		void fetcher("/api/v1/health", { cache: "no-store" })
			.then((res) => noticeDeployedVersion(res.headers.get(APP_VERSION_HEADER)))
			.catch(() => { /* offline: nothing changed that a reload would fix */ });
	};
	window.addEventListener("vite:preloadError", onError);
	return () => window.removeEventListener("vite:preloadError", onError);
}

export { APP_VERSION_HEADER };

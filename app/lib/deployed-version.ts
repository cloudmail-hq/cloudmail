/**
 * Notices when the Worker behind this tab was replaced by a newer release.
 *
 * Every `/api` response carries the deployed version (`X-Cloudmail-Version`,
 * set in workers/index.ts). When it differs from the version this page was
 * built from, the tab is running old JavaScript against a new Worker: show
 * one toast offering a reload. Nobody is reloaded without asking, because a
 * reload would drop an open draft.
 *
 * A lazy chunk that fails to load (`vite:preloadError`) after a deploy means
 * the old file is gone. Reload once to pick up the new build; a second
 * failure within a minute is left to the error screen, so a broken deploy
 * never loops.
 */

import { APP_VERSION } from "../../shared/app-version";
import { APP_VERSION_HEADER, isVersion } from "../../shared/updates";
import { showToast } from "~/lib/toast";

const RELOAD_KEY = "cloudmail-chunk-reload";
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

export function installChunkRecovery(): void {
	if (typeof window === "undefined") return;
	window.addEventListener("vite:preloadError", (event) => {
		let last = 0;
		try {
			last = Number(sessionStorage.getItem(RELOAD_KEY)) || 0;
		} catch { /* private mode: still try once per page */ }
		if (Date.now() - last < 60_000) return;
		try {
			sessionStorage.setItem(RELOAD_KEY, String(Date.now()));
		} catch { /* see above */ }
		event.preventDefault();
		window.location.reload();
	});
}

export { APP_VERSION_HEADER };

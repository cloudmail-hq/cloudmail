/**
 * Is a newer release out? Settings → Updates and the admin banner.
 *
 * Asks the licence server's release feed (`GET /v1/releases?current=…`),
 * which caches cloudmail's GitHub Releases, so a deployment never calls
 * GitHub. The answer is kept per isolate for an hour; a failure is kept for
 * five minutes, so a down feed costs one request per isolate per five minutes
 * and the page shows "couldn't check" instead of hanging.
 *
 * Nothing here changes the deployment. Updating happens in the customer's
 * copy of the repository (scripts/update.mjs, the cloudmail-update workflow),
 * and Workers Builds deploys it.
 */

import { APP_VERSION } from "../../shared/app-version";
import type { Env } from "../types";
import { licenceServerUrl } from "./licence";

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
	/** Any newer release is a security release. */
	security: boolean;
	/** Any newer release has a manual step (or the feed can't see every release in between). */
	manual: boolean;
	/** Newer releases, newest first. */
	releases: ReleaseInfo[];
	/** Unix ms of the answer; null when the feed could not be reached. */
	checkedAt: number | null;
	error: string | null;
}

const OK_TTL_MS = 60 * 60 * 1000;
const FAIL_TTL_MS = 5 * 60 * 1000;
const TIMEOUT_MS = 5_000;
const MAX_RELEASES = 20;
const MAX_NOTES = 20_000;

let cache: { at: number; ttl: number; key: string; status: UpdateStatus } | null = null;

/** Tests. */
export function resetUpdateCache(): void {
	cache = null;
}

const VERSION = /^\d+\.\d+\.\d+$/;
const str = (v: unknown, max = 200) => (typeof v === "string" ? v.slice(0, max) : "");

/** The feed's answer, checked field by field: it comes from the network. */
export function parseFeed(body: unknown, current: string, now: number): UpdateStatus {
	const b = (body ?? {}) as Record<string, unknown>;
	const releases: ReleaseInfo[] = (Array.isArray(b.releases) ? b.releases : [])
		.slice(0, MAX_RELEASES)
		.map((r) => (r ?? {}) as Record<string, unknown>)
		.filter((r) => typeof r.version === "string" && VERSION.test(r.version))
		.map((r) => ({
			version: r.version as string,
			published_at: str(r.published_at, 40),
			security: r.security === true,
			manual: r.manual === true,
			notes: str(r.notes, MAX_NOTES),
			url: /^https:\/\/github\.com\//.test(str(r.url, 500)) ? str(r.url, 500) : "",
		}));
	const latest = typeof b.latest === "string" && VERSION.test(b.latest) ? b.latest : null;
	return {
		current,
		latest,
		updateAvailable: b.update_available === true,
		// The feed's own flags cover releases it doesn't list (or we trimmed).
		security: b.security === true || releases.some((r) => r.security),
		manual: b.manual === true || releases.some((r) => r.manual),
		releases,
		checkedAt: now,
		error: null,
	};
}

export async function updateStatus(
	env: Pick<Env, "LICENCE_SERVER_URL" | "APP_URL">,
	deps: { fetch?: typeof fetch; now?: () => number; force?: boolean } = {},
): Promise<UpdateStatus> {
	const now = deps.now?.() ?? Date.now();
	const base = licenceServerUrl(env);
	const key = `${base} ${APP_VERSION}`;
	if (!deps.force && cache && cache.key === key && now - cache.at < cache.ttl) return cache.status;
	const f = deps.fetch ?? fetch;
	let status: UpdateStatus;
	try {
		const res = await f(`${base}/v1/releases?current=${encodeURIComponent(APP_VERSION)}`, {
			headers: { accept: "application/json" },
			signal: AbortSignal.timeout(TIMEOUT_MS),
		});
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		status = parseFeed(await res.json(), APP_VERSION, now);
	} catch (err) {
		status = {
			current: APP_VERSION,
			latest: null,
			updateAvailable: false,
			security: false,
			manual: false,
			releases: [],
			checkedAt: null,
			error: "Couldn't reach the release feed. Try again later.",
		};
		console.warn("update check failed:", (err as Error).message);
	}
	cache = { at: now, ttl: status.error ? FAIL_TTL_MS : OK_TTL_MS, key, status };
	return status;
}

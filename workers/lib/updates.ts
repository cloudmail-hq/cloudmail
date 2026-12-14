/**
 * Is a newer release out? The Updates page and the admin banner.
 *
 * Asks the licence server's release feed (`GET /v1/releases?current=…`),
 * which caches the tagged changelog. The answer is kept per isolate for an hour; a failure is kept for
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

import { compareVersions, isVersion, type ReleaseInfo, type UpdateStatus } from "../../shared/updates";
export type { ReleaseInfo, UpdateStatus } from "../../shared/updates";

const OK_TTL_MS = 60 * 60 * 1000;
const FAIL_TTL_MS = 5 * 60 * 1000;
const TIMEOUT_MS = 10_000;
const MAX_RELEASES = 100;
const MAX_NOTES = 20_000;

let cache: { at: number; ttl: number; key: string; status: UpdateStatus } | null = null;

/** Tests. */
export function resetUpdateCache(): void {
	cache = null;
}

const str = (v: unknown, max = 200) => (typeof v === "string" ? v.slice(0, max) : "");

/** The feed's answer, checked field by field: it comes from the network. */
export function parseFeed(body: unknown, current: string, now: number): UpdateStatus {
	const b = (body ?? {}) as Record<string, unknown>;
	const latest = b.latest;
	if (!isVersion(latest) || !Array.isArray(b.releases) || (b.current !== undefined && b.current !== current)) {
		throw new Error("Invalid release feed");
	}
	const updateAvailable = compareVersions(latest, current) > 0;
	if (b.update_available !== updateAvailable) throw new Error("Inconsistent release feed");
	const seen = new Set<string>();
	const releases: ReleaseInfo[] = b.releases
		.slice(0, MAX_RELEASES)
		.map((r) => (r ?? {}) as Record<string, unknown>)
		.filter(({ version }) => {
			if (!isVersion(version) || seen.has(version) || compareVersions(version, current) <= 0 || compareVersions(version, latest) > 0) return false;
			seen.add(version);
			return true;
		})
		.map((r) => ({
			version: r.version as string,
			published_at: str(r.published_at, 40),
			security: r.security === true,
			manual: r.manual === true,
			notes: str(r.notes, MAX_NOTES),
			url: /^https:\/\/github\.com\//.test(str(r.url, 500)) ? str(r.url, 500) : "",
		}))
		.sort((a, b) => compareVersions(b.version, a.version));
	if (updateAvailable && !seen.has(latest)) throw new Error("Missing release");
	const incomplete = b.incomplete === true || releases.length !== b.releases.length || releases.some((r) => !r.notes || r.notes.length >= MAX_NOTES);
	const stale = b.fetched_at === null || (typeof b.fetched_at === "number" && now - b.fetched_at * 1000 > OK_TTL_MS);
	return {
		current,
		latest,
		updateAvailable,
		security: updateAvailable && (b.security === true || releases.some((r) => r.security)),
		manual: updateAvailable && (b.manual === true || releases.some((r) => r.manual)),
		incomplete,
		releases,
		checkedAt: now,
		error: stale ? "The release feed is out of date. Check again before upgrading." : null,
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
		const previous = cache?.key === key ? cache.status : null;
		status = previous?.updateAvailable ? {
			...previous, error: "Couldn't refresh. Showing the last known update.",
		} : {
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
	// A check that started earlier but finished later never replaces a newer
	// answer, and a failure never replaces a success; either way this caller
	// gets its own result.
	const newer = cache?.key === key && cache.at > now;
	const downgrade = cache?.key === key && !cache.status.error && !!status.error && now - cache.at < cache.ttl;
	if (!newer && !downgrade) cache = { at: now, ttl: status.error ? FAIL_TTL_MS : OK_TTL_MS, key, status };
	return status;
}

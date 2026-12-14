import { afterEach, describe, expect, it } from "vitest";
import { APP_VERSION } from "../shared/app-version";
import { parseFeed, resetUpdateCache, updateStatus } from "../workers/lib/updates";
// @ts-expect-error: plain JavaScript module
import { parseChangelog } from "../scripts/release-notes.mjs";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const env = { APP_URL: "https://mail.example.com", LICENCE_SERVER_URL: "https://licence.example" } as never;

const feed = {
	current: APP_VERSION,
	latest: "9.1.0",
	update_available: true,
	security: true,
	manual: false,
	releases: [
		{ version: "9.1.0", published_at: "2026-12-10T00:00:00Z", security: true, manual: false, notes: "Fix.", url: "https://github.com/cloudmail-hq/cloudmail/releases/tag/v9.1.0" },
		{ version: "9.0.0", published_at: "", security: false, manual: false, notes: "x", url: "javascript:alert(1)" },
		{ version: "not-a-version", notes: "dropped" },
	],
};

function fakeFetch(body: unknown, status = 200) {
	const calls: string[] = [];
	const f = (async (url: string) => {
		calls.push(url);
		return new Response(JSON.stringify(body), { status });
	}) as unknown as typeof fetch;
	return { f, calls };
}

afterEach(() => resetUpdateCache());

describe("update check", () => {
	it("APP_VERSION is package.json's version", () => {
		expect(APP_VERSION).toBe(JSON.parse(readFileSync(join(__dirname, "../package.json"), "utf8")).version);
	});

	it("asks the licence server's feed with this build's version, and caches the answer", async () => {
		const { f, calls } = fakeFetch(feed);
		const a = await updateStatus(env, { fetch: f, now: () => 1000 });
		expect(calls).toEqual([`https://licence.example/v1/releases?current=${APP_VERSION}`]);
		expect(a).toMatchObject({ current: APP_VERSION, latest: "9.1.0", updateAvailable: true, security: true, error: null });
		await updateStatus(env, { fetch: f, now: () => 1000 + 30 * 60_000 });
		expect(calls).toHaveLength(1);
		await updateStatus(env, { fetch: f, now: () => 1000 + 30 * 60_000, force: true });
		expect(calls).toHaveLength(2);
	});

	it("keeps only well-formed releases and GitHub links", () => {
		const s = parseFeed(feed, APP_VERSION, 1);
		expect(s.releases.map((r) => r.version)).toEqual(["9.1.0", "9.0.0"]);
		expect(s.releases[1]?.url).toBe("");
	});

	it("orders and deduplicates the complete intervening history, even past 20 releases", () => {
		const releases = Array.from({ length: 36 }, (_, i) => ({ ...feed.releases[1], version: "1.0." + (i + 1), security: !i }));
		const status = parseFeed({ ...feed, current: "1.0.0", latest: "1.0.36", security: false, releases: [...releases, releases[0]] }, "1.0.0", 1);
		expect(status.releases).toHaveLength(36);
		expect(status.releases[0].version).toBe("1.0.36");
		expect(status.security).toBe(true);
		expect(status.incomplete).toBe(true);
	});

	it.each([{}, { ...feed, update_available: false }, { ...feed, releases: [] }, { ...feed, current: "0.0.0" }])("never calls a malformed response current", async (body) => {
		const status = await updateStatus(env, { fetch: fakeFetch(body).f });
		expect(status.error).toBeTruthy();
		expect(status.checkedAt).toBeNull();
	});

	it("preserves a known security warning through an outage and flags stale feeds", async () => {
		await updateStatus(env, { fetch: fakeFetch(feed).f });
		const status = await updateStatus(env, { fetch: fakeFetch({}, 503).f, force: true });
		expect(status).toMatchObject({ security: true, updateAvailable: true, latest: feed.latest });
		expect(status.error).toBeTruthy();
		expect(parseFeed({ ...feed, fetched_at: 10 }, APP_VERSION, 4_000_000).error).toBeTruthy();
	});

	it("never lets an overlapping failure replace a fresh success", async () => {
		const ok = await updateStatus(env, { fetch: fakeFetch(feed).f, now: () => 1_000, force: true });
		expect(ok.error).toBeNull();
		const failed = await updateStatus(env, { fetch: fakeFetch({}, 503).f, now: () => 1_001, force: true });
		expect(failed.error).toBeTruthy();
		const cached = await updateStatus(env, { fetch: fakeFetch({}, 503).f, now: () => 1_002 });
		expect(cached).toMatchObject({ latest: feed.latest, error: null });
	});

	it("answers 'couldn't check' when the feed is down, and asks again after five minutes", async () => {
		const down = fakeFetch({}, 503);
		const a = await updateStatus(env, { fetch: down.f, now: () => 0 });
		expect(a).toMatchObject({ updateAvailable: false, checkedAt: null });
		expect(a.error).toMatch(/Couldn't reach/);
		await updateStatus(env, { fetch: down.f, now: () => 4 * 60_000 });
		expect(down.calls).toHaveLength(1);
		await updateStatus(env, { fetch: down.f, now: () => 6 * 60_000 });
		expect(down.calls).toHaveLength(2);
	});
});

describe("CHANGELOG.md", () => {
	const text = readFileSync(join(__dirname, "../CHANGELOG.md"), "utf8");

	it("has an entry for package.json's version, newest first", () => {
		const releases = parseChangelog(text);
		expect(releases[0].version).toBe(APP_VERSION);
		expect(releases[0].notes.length).toBeGreaterThan(0);
	});

	it("reads the flags and rejects a malformed heading", () => {
		const r = parseChangelog("# C\n\n## Unreleased\nx\n\n## 1.2.0 - 2026-12-10 [security] [manual]\nnotes\n\n## 1.1.0 - 2026-12-01\nold\n");
		expect(r).toEqual([
			{ version: "1.2.0", date: "2026-12-10", security: true, manual: true, notes: "notes" },
			{ version: "1.1.0", date: "2026-12-01", security: false, manual: false, notes: "old" },
		]);
		expect(() => parseChangelog("## 1.2 - 2026-12-10\n")).toThrow(/bad release heading/);
	});
});

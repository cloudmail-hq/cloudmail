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
		const s = parseFeed(feed, "1.0.0", 1);
		expect(s.releases.map((r) => r.version)).toEqual(["9.1.0", "9.0.0"]);
		expect(s.releases[1]?.url).toBe("");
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

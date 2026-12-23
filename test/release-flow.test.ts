/**
 * The release flow (docs/releasing.md): `main` takes a version bump only from
 * a release pull request, after mailer has run the code. Feature pull
 * requests add their changelog lines under `## Unreleased` instead.
 *
 * Checked only for pull requests in cloudmail-hq/cloudmail (GITHUB_HEAD_REF is
 * set on `pull_request` runs). A deployment's own copy runs CI through
 * workflow_dispatch, where none of this applies.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseChangelog } from "../scripts/release-notes.mjs";
import { SEAL_FILE, changelogSeal, releaseFlowProblems, sealProblem } from "../scripts/release-check.mjs";

const changelog = readFileSync(join(__dirname, "../CHANGELOG.md"), "utf8");
const version = JSON.parse(readFileSync(join(__dirname, "../package.json"), "utf8")).version as string;
const head = process.env.GITHUB_HEAD_REF ?? "";
const ours = process.env.GITHUB_REPOSITORY === "cloudmail-hq/cloudmail";
/** Another repository's CI: a deployment's own copy, whose changelog is its own business. */
const copy = !!process.env.GITHUB_REPOSITORY && !ours;

describe("release flow", () => {
	it.runIf(ours && head !== "")(`this pull request (${head}) follows it`, () => {
		expect(releaseFlowProblems({ branch: head, changelog, version })).toEqual([]);
	});

	it("an Unreleased section, when present, is the first heading", () => {
		const headings = changelog.split(/\r?\n/).filter((l) => l.startsWith("## "));
		const at = headings.indexOf("## Unreleased");
		expect(at === -1 || at === 0).toBe(true);
		// The parser skips it; the newest release still matches package.json.
		expect(parseChangelog(changelog)[0].version).toBe(version);
	});

	it.skipIf(copy)("the released entries are the recorded ones, so no unreleased line slipped into them", () => {
		expect(sealProblem(changelog, JSON.parse(readFileSync(join(__dirname, "..", SEAL_FILE), "utf8")))).toBeNull();
	});

	const released = "# Changelog\n\n## 1.2.0 - 2026-12-10\n\n- x\n";
	const pending = "# Changelog\n\n## Unreleased\n\n- y\n\n## 1.2.0 - 2026-12-10\n\n- x\n";
	const cut = "# Changelog\n\n## Unreleased\n\n## 1.3.0 - 2026-12-20\n\n- y\n\n## 1.2.0 - 2026-12-10\n\n- x\n";

	it("catches lines that a merge moved from Unreleased into a released entry", () => {
		const seal = changelogSeal(cut);
		expect(seal.through).toBe("1.3.0");
		expect(sealProblem(cut, seal)).toBeNull();
		// Unreleased lines, Windows line ends and trailing spaces are not the released part.
		expect(sealProblem(cut.replace("## Unreleased\n", "## Unreleased\n\n- z\n"), seal)).toBeNull();
		expect(sealProblem(`${cut.replace(/\n/g, " \r\n")}\r\n`, seal)).toBeNull();
		// What the merge leaves: the feature's line under 1.3.0, and nothing under Unreleased.
		const trapped = cut.replace("- y\n", "- y\n- my feature\n");
		expect(releaseFlowProblems({ branch: "fix-thing", changelog: trapped, version: "1.3.0" })).toEqual([]);
		expect(sealProblem(trapped, seal)).toMatch(/put them back under/);
		// A release that was not recorded, and an old entry that changed.
		expect(sealProblem(cut, changelogSeal(released))).toMatch(/--seal/);
		expect(sealProblem(cut.replace("- x\n", ""), seal)).toMatch(/released part/);
	});

	it("lets a feature branch through only with Unreleased first", () => {
		expect(releaseFlowProblems({ branch: "fix-thing", changelog: pending, version: "1.2.0" })).toEqual([]);
		expect(releaseFlowProblems({ branch: "fix-thing", changelog: released, version: "1.2.0" })).toEqual([
			expect.stringMatching(/Unreleased/),
		]);
	});

	it("lets Dependabot through, which never touches the version or the changelog", () => {
		expect(releaseFlowProblems({ branch: "dependabot/npm_and_yarn/x-1.0.1", changelog: released, version: "1.2.0" })).toEqual([]);
	});

	it("holds a release branch to its version, with nothing left unreleased", () => {
		expect(releaseFlowProblems({ branch: "release/1.3.0", changelog: cut, version: "1.3.0" })).toEqual([]);
		expect(releaseFlowProblems({ branch: "release/1.3.0", changelog: released, version: "1.3.0" })).not.toEqual([]);
		expect(releaseFlowProblems({ branch: "release/1.3.1", changelog: cut, version: "1.3.0" })).toEqual(
			expect.arrayContaining([expect.stringMatching(/package\.json says 1\.3\.0, but the branch releases 1\.3\.1/)]),
		);
		expect(releaseFlowProblems({ branch: "release/1.3.0", changelog: cut.replace("## Unreleased\n", "## Unreleased\n\n- z\n"), version: "1.3.0" })).toEqual([
			expect.stringMatching(/empty/),
		]);
	});

	it("refuses a release entry release.yml could not publish, or one not right below Unreleased", () => {
		const problems = (changelog: string) => releaseFlowProblems({ branch: "release/1.3.0", changelog, version: "1.3.0" });
		expect(problems(cut.replace("2026-12-20", "not-a-date"))).toEqual(expect.arrayContaining([expect.stringMatching(/bad release heading/)]));
		expect(problems(cut.replace("2026-12-20", "2026-12-20 [urgent]"))).toEqual(expect.arrayContaining([expect.stringMatching(/bad release heading/)]));
		expect(problems(cut.replace("## Unreleased\n\n", ""))).toEqual([expect.stringMatching(/start with an empty `## Unreleased`/)]);
		const buried = "# C\n\n## Unreleased\n\n## 1.2.0 - 2026-12-10\n\n- x\n\n## 1.3.0 - 2026-12-20\n\n- y\n";
		expect(problems(buried)).not.toEqual([]);
	});
});

it.skipIf(copy)("the changelog keeps its instructions whole, and its headings come after them", () => {
	// An edit that looks for "## Unreleased" finds the mention in the instructions first.
	expect(changelog).toContain('go under "## Unreleased", always\nthe first heading.');
	const [instructions, ...lists] = changelog.replaceAll("\r\n", "\n").split("\n-->\n");
	expect(instructions).toContain("<!--");
	expect(lists).toHaveLength(1);
	expect(lists[0]!.trimStart()).toMatch(/^## /);
});

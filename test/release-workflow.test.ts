/**
 * .github/workflows/release.yml tags and releases this repository on merge.
 * These checks pin the parts that customers' updates and the CLI builds rely on.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const read = (rel: string) => readFileSync(join(__dirname, "..", rel), "utf8");

describe("release.yml", () => {
	const wf = read(".github/workflows/release.yml");

	it("runs on main when the version or changelog changes, only in this repository", () => {
		expect(wf).toMatch(/push:\n {4}branches: \[main\]\n {4}paths:\n {6}- package\.json\n {6}- CHANGELOG\.md/);
		expect(wf).toContain("if: github.repository == 'cloudmail-hq/cloudmail'");
		expect(wf).toMatch(/concurrency:\n {2}group: release\n {2}cancel-in-progress: false/);
	});

	it("makes annotated tags, never moves one, and refuses a version without its changelog entry", () => {
		expect(wf).toContain('git tag -a "$tag"');
		expect(wf).not.toMatch(/push[^\n]*(--force|-f )/);
		expect(wf).not.toMatch(/git tag -f|git tag -d|--delete/);
		expect(wf).toContain('git ls-remote --exit-code --tags origin "refs/tags/${tag}"');
		expect(wf).toContain('node scripts/release-notes.mjs "$version"');
	});

	it("starts the CLI build on the tag, since a tag pushed with the workflow token starts nothing", () => {
		expect(wf).toContain('gh workflow run release-cli.yml --ref "$tag"');
		expect(wf).toMatch(/permissions:\n {2}contents: write\n {2}actions: write/);
		const cli = read(".github/workflows/release-cli.yml");
		expect(cli).toMatch(/\n {2}workflow_dispatch:\n/);
		expect(cli).toContain("if: startsWith(github.ref, 'refs/tags/v')");
	});
});

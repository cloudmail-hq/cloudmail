/**
 * The workflow files of this repository: .github/workflows/release.yml tags
 * and releases it on merge, and all five ship into every customer's copy.
 * These checks pin the parts that customers' updates and the CLI builds rely on.
 *
 * They run in this repository's CI only. A customer's copy keeps the workflow
 * files it was made with (the update workflow's token can't change them, and
 * scripts/update.mjs leaves the release workflows alone), so there they would
 * fail, and a failing check stops that copy's automatic merging.
 */

import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const read = (rel: string) => readFileSync(join(__dirname, "..", rel), "utf8");
const here = process.env.GITHUB_REPOSITORY === "cloudmail-hq/cloudmail";

describe.runIf(here)("workflow files", () => {
	/**
	 * Before changing a workflow file, know what it costs. A copy runs the
	 * updater of the release it is on. Updaters before 1.26.1 stop automatic
	 * merging when the release changes ANY file under .github/workflows, and
	 * stay stopped until the owner merges one update by hand. So a change here
	 * pauses every copy that turned automatic merging on and has not reached
	 * 1.26.1 yet (the versions deployments report are in the admin panel).
	 * From 1.26.1 on, a copy keeps its own workflow files and merges anyway, so a
	 * change to ci.yml or cloudmail-update.yml reaches it only when its owner
	 * runs `npm run update` locally: scripts must keep working with the
	 * workflow files of every release since 1.0.0.
	 *
	 * If the change is still worth it, update the hash in the same commit.
	 */
	const PINNED: Record<string, string> = {
		"ci.yml": "d416e46adee779f3a277704f21cf6351ed8408f0778d8c3a1b120e4f33327a5e",
		"cloudmail-update.yml": "cfbc2bb74095f485e9dd78f1bc0bfd2602462fae8069222d9e5a24bb1b45f7ee",
		"release.yml": "65697f51abf57c956784546a942ccb77d4f9d6cba89a55c2c008ce3b62a9b7fd",
		"release-sdks.yml": "8a0a599485a83cf838c09936a3d71af2fda8a2824bab38318e55dd2165cb5e37",
		"release-cli.yml": "9717034c52106340935f33fd941596d8ee42bc43b352a5c0dcf75b2fc7bdd92e",
	};

	it("no workflow file is added or removed without the same thought", () => {
		expect(readdirSync(join(__dirname, "..", ".github/workflows")).sort()).toEqual(Object.keys(PINNED).sort());
	});

	it.each(Object.keys(PINNED))("%s changes only on purpose", (name) => {
		expect(createHash("sha256").update(read(`.github/workflows/${name}`)).digest("hex")).toBe(PINNED[name]);
	});
});

describe.runIf(here)("release.yml", () => {
	const wf = here ? read(".github/workflows/release.yml") : "";

	it("runs on main when the version or changelog changes, only in this repository", () => {
		expect(wf).toMatch(/push:\n {4}branches: \[main\]\n {4}paths:\n {6}- package\.json\n {6}- CHANGELOG\.md/);
		// main only, manual runs included: a release is merged code.
		expect(wf).toContain("if: github.repository == 'cloudmail-hq/cloudmail' && github.ref == 'refs/heads/main'");
		// Every pending release run is kept, not just the newest.
		expect(wf).toMatch(/concurrency:\n {2}group: release\n {2}cancel-in-progress: false\n {2}queue: max/);
	});

	it("makes annotated tags, never moves one, and refuses a version without its changelog entry", () => {
		expect(wf).toContain('git tag -a "$tag"');
		expect(wf).not.toMatch(/push[^\n]*(--force|-f )/);
		expect(wf).not.toMatch(/git tag -f|git tag -d|--delete/);
		expect(wf).toContain('git ls-remote --exit-code --tags origin "refs/tags/${tag}"');
		expect(wf).toContain('node scripts/release-notes.mjs "$version"');
	});

	it("starts the CLI build on the tag, since a tag pushed with the workflow token starts nothing", () => {
		// Both on a new release and on a re-run that finds the CLI archives missing.
		expect(wf.match(/gh workflow run release-cli\.yml --ref "\$tag"/g)).toHaveLength(2);
		expect(wf).toContain('grep -qx SHA256SUMS <<<"$assets"');
		expect(wf).toMatch(/permissions:\n {2}contents: write\n {2}actions: write/);
		const cli = read(".github/workflows/release-cli.yml");
		expect(cli).toMatch(/\n {2}workflow_dispatch:\n/);
		expect(cli).toContain("if: startsWith(github.ref, 'refs/tags/v')");
	});
});

#!/usr/bin/env node
/**
 * Release flow checks (docs/releasing.md).
 *
 *   node scripts/release-check.mjs     on a release/X.Y.Z branch, before
 *                                      running it on mailer
 *   node scripts/release-check.mjs --seal
 *                                      record the released entries, after
 *                                      renaming Unreleased (or on purpose
 *                                      correcting an old entry)
 *
 * `releaseFlowProblems` is also what test/release-flow.test.ts runs on every
 * pull request in cloudmail-hq/cloudmail.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseChangelog } from "./release-notes.mjs";

const RELEASE_BRANCH = /^release\/(\d+\.\d+\.\d+)$/;

/** The problems with a branch's CHANGELOG.md and version, or [] if none. */
export function releaseFlowProblems({ branch, changelog, version }) {
	const lines = changelog.split(/\r?\n/);
	const headings = lines.map((l, i) => [l, i]).filter(([l]) => l.startsWith("## "));
	const first = headings[0]?.[0] ?? "";
	if (branch.startsWith("dependabot/")) return [];

	const release = RELEASE_BRANCH.exec(branch);
	if (!release) {
		return first === "## Unreleased"
			? []
			: ["CHANGELOG.md must start with `## Unreleased`: add your lines there and leave the version alone (docs/releasing.md)."];
	}

	const problems = [];
	const want = release[1];
	if (version !== want) problems.push(`package.json says ${version}, but the branch releases ${want}.`);
	// The same parser release.yml uses, so a heading it would refuse is caught here.
	let newest;
	try {
		newest = parseChangelog(changelog)[0];
	} catch (e) {
		problems.push(e.message);
	}
	if (newest !== undefined && newest?.version !== want) {
		problems.push(`The newest CHANGELOG.md entry must be \`## ${want} - YYYY-MM-DD\`${newest ? `, not ${newest.version}` : ""}.`);
	}
	if (first !== "## Unreleased") {
		problems.push("CHANGELOG.md must start with an empty `## Unreleased`, with the release entry right below it.");
	} else {
		const next = headings[1];
		const body = lines.slice(headings[0][1] + 1, next?.[1] ?? lines.length).join("\n").trim();
		if (body) problems.push("`## Unreleased` must be empty on a release branch: move its lines into the release entry.");
		if (!next || !next[0].startsWith(`## ${want} - `)) problems.push(`The heading right below \`## Unreleased\` must be the ${want} entry.`);
	}
	return problems;
}

/** Where the released part of CHANGELOG.md is recorded. */
export const SEAL_FILE = "scripts/released-changelog.json";

/** The released entries' fingerprint: everything from the newest `## X.Y.Z` heading down. */
export function changelogSeal(changelog) {
	const lines = changelog.split(/\r?\n/);
	const at = lines.findIndex((l) => /^## \d+\.\d+\.\d+ /.test(l));
	const released = at === -1 ? "" : lines.slice(at).map((l) => l.trimEnd()).join("\n").trim();
	return {
		through: /^## (\d+\.\d+\.\d+) /.exec(released)?.[1] ?? null,
		sha256: createHash("sha256").update(released).digest("hex"),
	};
}

/**
 * The problem when the released entries are not the recorded ones, or null.
 *
 * It catches a merge that nobody sees go wrong: a release renames
 * `## Unreleased`, and merging it into a branch that added lines there moves
 * those lines into the released entry, with no conflict. The feature would then
 * ship in a later release with no notes, and be announced in one without it.
 */
export function sealProblem(changelog, sealed) {
	const now = changelogSeal(changelog);
	if (now.through === sealed?.through && now.sha256 === sealed?.sha256) return null;
	if (now.through !== sealed?.through) {
		return `CHANGELOG.md's newest release is ${now.through}, but ${SEAL_FILE} records ${sealed?.through ?? "none"}. On a release branch, run \`node scripts/release-check.mjs --seal\`. Elsewhere, take both files' released parts from main.`;
	}
	return `The released part of CHANGELOG.md (${now.through} and older) changed. If you merged or rebased after a release, your lines moved into it: put them back under \`## Unreleased\`. To correct an old entry on purpose, run \`node scripts/release-check.mjs --seal\`.`;
}

/** Compare vX.Y.Z tags numerically. */
function compare(a, b) {
	const pa = a.slice(1).split(".").map(Number);
	const pb = b.slice(1).split(".").map(Number);
	for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
	return 0;
}

function git(args) {
	return execFileSync("git", args, { encoding: "utf8" }).trim();
}

function main() {
	if (process.argv.includes("--seal")) {
		const seal = changelogSeal(readFileSync("CHANGELOG.md", "utf8"));
		writeFileSync(SEAL_FILE, `${JSON.stringify(seal, null, "\t")}\n`);
		console.log(`Recorded the released changelog through ${seal.through}.`);
		return;
	}
	const branch = git(["rev-parse", "--abbrev-ref", "HEAD"]);
	const problems = releaseFlowProblems({
		branch,
		changelog: readFileSync("CHANGELOG.md", "utf8"),
		version: JSON.parse(readFileSync("package.json", "utf8")).version,
	});
	const sealed = sealProblem(readFileSync("CHANGELOG.md", "utf8"), JSON.parse(readFileSync(SEAL_FILE, "utf8")));
	if (sealed) problems.push(sealed);
	if (!RELEASE_BRANCH.test(branch)) problems.push(`Run this on a release/X.Y.Z branch, not ${branch}.`);

	// Into origin/main explicitly: a clone that tracks only some branches would
	// otherwise leave a stale origin/main and call a stale branch ready.
	git(["fetch", "--quiet", "origin", "+refs/heads/main:refs/remotes/origin/main"]);
	const ahead = Number(git(["rev-list", "--count", "origin/main..HEAD"]));
	const behind = Number(git(["rev-list", "--count", "HEAD..origin/main"]));
	if (behind > 0) problems.push(`The branch is ${behind} commit(s) behind origin/main: rebase it, then run it on mailer again.`);
	if (ahead !== 1) problems.push(`The branch should be one commit on origin/main; it is ${ahead}.`);

	// The last published release, from the tags origin advertises: a local
	// candidate tag (docs/releasing.md, step 3) must not count as one.
	const published = git(["ls-remote", "--tags", "--refs", "origin", "refs/tags/v*"])
		.split("\n")
		.map((l) => l.split("\t"))
		.filter(([, ref]) => /^refs\/tags\/v\d+\.\d+\.\d+$/.test(ref ?? ""))
		.map(([sha, ref]) => ({ sha, tag: ref.slice("refs/tags/".length) }))
		.sort((a, b) => compare(b.tag, a.tag));
	const last = published[0]?.tag;
	if (last) {
		git(["fetch", "--quiet", "origin", `+refs/tags/${last}:refs/release-check/${last}`]);
		const touched = git(["diff", "--name-only", `refs/release-check/${last}`, "HEAD", "--", ".github/workflows"]);
		if (touched) problems.push(`Files under .github/workflows changed since ${last}; updaters older than 1.26.1 would stop merging automatically:\n  ${touched.split("\n").join("\n  ")}`);
	}

	if (problems.length) {
		console.error(problems.map((p) => `- ${p}`).join("\n"));
		process.exit(1);
	}
	console.log(`${branch} is ready to run on mailer (last release ${last ?? "none"}).`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();

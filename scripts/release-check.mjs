#!/usr/bin/env node
/**
 * Release flow checks (docs/releasing.md).
 *
 *   node scripts/release-check.mjs     on a release/X.Y.Z branch, before
 *                                      running it on mailer
 *
 * `releaseFlowProblems` is also what test/release-flow.test.ts runs on every
 * pull request in cloudmail-hq/cloudmail.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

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
	const versioned = headings.find(([l]) => /^## \d/.test(l));
	if (!versioned || !versioned[0].startsWith(`## ${want} - `)) {
		problems.push(`The newest CHANGELOG.md entry must be \`## ${want} - YYYY-MM-DD\`.`);
	}
	if (first === "## Unreleased") {
		const end = headings[1]?.[1] ?? lines.length;
		const body = lines.slice(headings[0][1] + 1, end).join("\n").trim();
		if (body) problems.push("`## Unreleased` must be empty on a release branch: move its lines into the release entry.");
	}
	return problems;
}

function git(args) {
	return execFileSync("git", args, { encoding: "utf8" }).trim();
}

function main() {
	const branch = git(["rev-parse", "--abbrev-ref", "HEAD"]);
	const problems = releaseFlowProblems({
		branch,
		changelog: readFileSync("CHANGELOG.md", "utf8"),
		version: JSON.parse(readFileSync("package.json", "utf8")).version,
	});
	if (!RELEASE_BRANCH.test(branch)) problems.push(`Run this on a release/X.Y.Z branch, not ${branch}.`);

	git(["fetch", "--quiet", "--tags", "origin", "main"]);
	const ahead = Number(git(["rev-list", "--count", "origin/main..HEAD"]));
	const behind = Number(git(["rev-list", "--count", "HEAD..origin/main"]));
	if (behind > 0) problems.push(`The branch is ${behind} commit(s) behind origin/main: rebase it, then run it on mailer again.`);
	if (ahead !== 1) problems.push(`The branch should be one commit on origin/main; it is ${ahead}.`);

	const last = git(["tag", "--list", "v[0-9]*", "--sort=-v:refname"]).split("\n").find((t) => /^v\d+\.\d+\.\d+$/.test(t));
	if (last) {
		const touched = git(["diff", "--name-only", `${last}..HEAD`, "--", ".github/workflows"]);
		if (touched) problems.push(`Files under .github/workflows changed since ${last}; updaters older than 1.26.1 would stop merging automatically:\n  ${touched.split("\n").join("\n  ")}`);
	}

	if (problems.length) {
		console.error(problems.map((p) => `- ${p}`).join("\n"));
		process.exit(1);
	}
	console.log(`${branch} is ready to run on mailer (last release ${last ?? "none"}).`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();

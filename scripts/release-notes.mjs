#!/usr/bin/env node
/**
 * CHANGELOG.md, read as data.
 *
 *   node scripts/release-notes.mjs 1.2.0     print that release's notes
 *   node scripts/release-notes.mjs --json    every release, as JSON
 *
 * Each release is a level-2 heading, newest first:
 *
 *   ## 1.2.0 - 2026-12-10 [security] [manual]
 *
 * `[security]` marks a release that fixes a security problem: the app tells
 * admins to update soon, and automatic updates never wait for it.
 * `[manual]` marks a release with a step to do by hand before or after
 * deploying (described under a "### Before you deploy" or "### After you
 * deploy" heading in its notes); automatic updates never merge it.
 *
 * Used by the template sync (tags), the release workflow (GitHub Release
 * text), scripts/update.mjs (pull request text) and the licence server's
 * release feed, which parses the same format. Keep them in step.
 */

import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

const HEADING = /^## (\d+\.\d+\.\d+) - (\d{4}-\d{2}-\d{2})((?: \[(?:security|manual)\])*)\s*$/;

/**
 * @returns {{ version: string, date: string, security: boolean, manual: boolean, notes: string }[]}
 */
export function parseChangelog(text) {
	const releases = [];
	let current = null;
	for (const line of text.replace(/\r\n/g, "\n").split("\n")) {
		if (line.startsWith("## ")) {
			if (current) releases.push(current);
			const m = HEADING.exec(line);
			if (!m) {
				// "## Unreleased" and other headings: not a release.
				current = null;
				if (/^## \d/.test(line)) throw new Error(`CHANGELOG.md: bad release heading: ${line}`);
				continue;
			}
			current = { version: m[1], date: m[2], security: m[3].includes("[security]"), manual: m[3].includes("[manual]"), lines: [] };
		} else if (current) current.lines.push(line);
	}
	if (current) releases.push(current);
	return releases.map(({ lines, ...r }) => ({ ...r, notes: lines.join("\n").trim() }));
}

export function releaseNotes(text, version) {
	return parseChangelog(text).find((r) => r.version === version) ?? null;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
	const arg = process.argv[2];
	const file = process.argv[3] ?? new URL("../CHANGELOG.md", import.meta.url);
	const releases = parseChangelog(readFileSync(file, "utf8"));
	if (arg === "--json") {
		console.log(JSON.stringify(releases, null, 2));
	} else {
		const r = releases.find((x) => x.version === arg?.replace(/^v/, ""));
		if (!r) {
			console.error(`CHANGELOG.md has no entry for ${arg}.`);
			process.exit(1);
		}
		const flags = [r.security ? "**Security release.** Update soon." : null, r.manual ? "**This release has a manual step.** Read it before you deploy." : null].filter(Boolean);
		console.log([...flags, r.notes].filter(Boolean).join("\n\n"));
	}
}

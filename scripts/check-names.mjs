#!/usr/bin/env node
/**
 * Names and wording this repository must not contain.
 *
 *   node scripts/check-names.mjs [dir]    scan a tree (default: the git checkout)
 *
 * Two checks, both on every text file:
 *
 *   - FORBIDDEN_WORDING: cloudmail is presented as its own project. The
 *     copyright headers and LICENSES/ carry the notices that are needed.
 *   - LEGACY_NAME: the name the product had before it was cloudmail. It may
 *     appear only where LEGACY_NAME_ALLOW says so, in a file's text or in a
 *     path. Stored data and mail from before the rename are read through
 *     shared/legacy-names.ts, the one source file that spells the old names.
 *
 * test/names.test.ts runs this on the whole checkout, so `npm test` and CI
 * catch a hit.
 */

import { execFileSync } from "node:child_process";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const FORBIDDEN_WORDING = [
	/agentic[- ]inbox/i,
	/\b(?:modified|this|the|a) fork\b|\bfork of\b|\bforked from\b/i,
	/\bsaas ?mail\b/i,
	/\bupstream project\b/i,
];

/** Paths not scanned for wording: binary assets and lockfiles. */
const SCAN_SKIP = /\.(?:png|jpe?g|gif|webp|ico|woff2?|ttf|otf|wasm|zip|gz|pdf|mp4|webm)$|(?:^|\/)package-lock\.json$/i;
/** Binary assets alone: the old-name scan reads lockfiles too. */
const BINARY = /\.(?:png|jpe?g|gif|webp|ico|woff2?|ttf|otf|wasm|zip|gz|pdf|mp4|webm)$/i;

/**
 * Matched without regard to case, as a substring. Built from parts so this
 * file does not contain the name it looks for.
 */
export const LEGACY_NAME = new RegExp(["tape", "tide"].join(""), "i");

/**
 * Where the old name may still appear, each with the reason. An entry allows
 * a hit when every field it has matches: `path` (a RegExp on the file's path)
 * and `line` (the whole line, trimmed). Keep entries as narrow as the reason.
 *
 * A test fails when an entry no longer matches anything, so an entry is
 * deleted in the change that removes its last mention.
 */
export const LEGACY_NAME_ALLOW = [
	{
		// Stored data and mail from before the rename are still read under
		// the old names. This file is the one place that spells them out;
		// each entry in it says what holds the old form.
		path: /^shared\/legacy-names\.ts$/,
		reason: "old names of stored and sent data, read for compatibility",
	},
	{
		// The licence token's issuer, audiences and types are fixed strings
		// inside every token the licence server has signed, and the file is
		// vendored from that server unchanged (a test pins its hash). They
		// change only together with the server.
		path: /^shared\/licence-token\.ts$/,
		reason: "signed licence-token fields, vendored from the licence server",
	},
];

const allowedBy = (entry, rel, line) => (!entry.path || entry.path.test(rel)) && (entry.line === undefined || entry.line === line.trim());

/** Directories a scan of a working tree leaves out: dependencies, build output and git's own. */
const SKIP_DIRS = new Set([".git", "node_modules", "build", "dist", ".react-router", ".wrangler"]);

/**
 * Every regular file under dir, as paths relative to it, sorted. Symlinks and
 * SKIP_DIRS are left out, so a checkout with dependencies installed scans
 * like the committed tree.
 */
export function listFiles(dir, prefix = "") {
	const out = [];
	for (const entry of readdirSync(join(dir, prefix), { withFileTypes: true })) {
		const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
		if (entry.isDirectory()) {
			if (!SKIP_DIRS.has(entry.name)) out.push(...listFiles(dir, rel));
		} else if (entry.isFile()) out.push(rel);
	}
	return out.sort();
}

/** Whether rel is a regular file under dir: not a symlink, a submodule or missing. */
function isRegularFile(dir, rel) {
	try {
		return lstatSync(join(dir, rel)).isFile();
	} catch {
		return false;
	}
}

/**
 * Every path git tracks in dir, so node_modules and build output are left
 * out. Symlinks and submodules are listed too: their names are checked like
 * any other path, and only their contents are skipped (see readText).
 */
export function trackedFiles(dir) {
	return execFileSync("git", ["-C", dir, "ls-files", "-z"], { encoding: "utf8", maxBuffer: 1 << 28 })
		.split("\0")
		.filter(Boolean)
		.sort();
}

/**
 * A file's lines, or none when it isn't a regular file: a tracked symlink
 * (to a folder, or to nothing) or a submodule holds no text of its own, and
 * reading it would fail.
 */
function readLines(dir, rel) {
	return isRegularFile(dir, rel) ? readFileSync(join(dir, rel), "utf8").split("\n") : [];
}

/**
 * Every use of the old name: `hits` are the ones no LEGACY_NAME_ALLOW entry
 * covers, as "path:line: text" (or "path: file name:" for a path), and
 * `unused` lists the reasons of entries that covered nothing.
 */
export function scanLegacyName(dir, files = listFiles(dir)) {
	const hits = [];
	const used = new Set();
	const check = (rel, text, where) => {
		const entry = LEGACY_NAME_ALLOW.find((e) => allowedBy(e, rel, text));
		if (entry) used.add(entry);
		else hits.push(`${rel}:${where} ${text.trim().slice(0, 120)}`);
	};
	for (const rel of files) {
		// A path is checked as a line of its own, so only a path-wide entry allows it.
		if (LEGACY_NAME.test(rel)) check(rel, rel, " file name:");
		if (BINARY.test(rel)) continue;
		readLines(dir, rel).forEach((line, i) => {
			if (LEGACY_NAME.test(line)) check(rel, line, `${i + 1}:`);
		});
	}
	return { hits, unused: LEGACY_NAME_ALLOW.filter((e) => !used.has(e)).map((e) => e.reason) };
}

/** Every forbidden-wording hit, as "path:line: text". */
export function findForbiddenWording(dir, files = listFiles(dir)) {
	const hits = [];
	for (const rel of files) {
		if (SCAN_SKIP.test(rel)) continue;
		readLines(dir, rel).forEach((line, i) => {
			if (FORBIDDEN_WORDING.some((re) => re.test(line))) hits.push(`${rel}:${i + 1}: ${line.trim().slice(0, 120)}`);
		});
	}
	return hits;
}

/** Both checks on dir. Returns the problems as lines, empty when it is clean. */
export function checkNames(dir, files = listFiles(dir)) {
	const problems = [];
	const wording = findForbiddenWording(dir, files);
	if (wording.length) problems.push("Wording this repository must not contain:", ...wording.map((h) => `  ${h}`));
	const legacy = scanLegacyName(dir, files);
	if (legacy.hits.length) {
		problems.push(
			"The product's old name (rename it, or for stored and sent data read it through shared/legacy-names.ts):",
			...legacy.hits.map((h) => `  ${h}`),
		);
	}
	if (legacy.unused.length) {
		problems.push("Allow-list entries in scripts/check-names.mjs that match nothing (delete them):", ...legacy.unused.map((r) => `  ${r}`));
	}
	return problems;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const dir = resolve(process.argv[2] ?? process.cwd());
	const problems = checkNames(dir, process.argv[2] ? listFiles(dir) : trackedFiles(dir));
	if (problems.length) {
		console.error(problems.join("\n"));
		process.exit(1);
	}
	console.log("No forbidden names or wording.");
}

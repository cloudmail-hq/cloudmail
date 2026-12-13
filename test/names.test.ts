/**
 * scripts/check-names.mjs: the old product name and fork wording stay out of
 * the repository. Runs on small samples, and in CI on the whole checkout.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain .mjs script without type declarations
import { checkNames, findForbiddenWording, LEGACY_NAME_ALLOW, scanLegacyName, trackedFiles } from "../scripts/check-names.mjs";

const root = join(__dirname, "..");

/** The old name, built from parts: this file ships, and the check would flag it spelled out. */
const OLD = ["tape", "tide"].join("");
const OLD_MIXED = "Tape" + "Tide"; // a case variant, flagged like any other
const OLD_TITLE = OLD[0].toUpperCase() + OLD.slice(1);
/** Wording samples, built from parts for the same reason. */
const FORK = ["fo", "rk"].join("");
const PREDECESSOR = ["agentic", "inbox"].join("-");
const OTHER = ["Saa", "SMail"].join("");

/**
 * The whole tree is checked in this repository's CI, pull requests from forks
 * included (GitHub sets GITHUB_REPOSITORY to the base repository for them).
 * Not in a customer's copy, whose own files may say anything, and not in a
 * tree that isn't a git checkout (the file list comes from git). Locally, run
 * `node scripts/check-names.mjs` for the same scan.
 */
const isThisRepoCi = process.env.GITHUB_REPOSITORY === "cloudmail-hq/cloudmail" && existsSync(join(root, ".git"));

describe("check-names on this repository", () => {
	it.runIf(isThisRepoCi)("finds no old name, no fork wording, and no stale allow-list entry", () => {
		// The same file list as `node scripts/check-names.mjs`: tracked regular files only.
		expect(checkNames(root, trackedFiles(root))).toEqual([]);
	});

	it("gives every allow-list entry a reason", () => {
		for (const entry of LEGACY_NAME_ALLOW) expect(entry.reason, String(entry.path ?? entry.line)).toMatch(/\S/);
	});
});

describe("findForbiddenWording", () => {
	it("flags fork attribution and predecessor names, the old resource name included", () => {
		const dir = mkdtempSync(join(tmpdir(), "tt-wording-"));
		try {
			writeFileSync(join(dir, "NOTES"), `cloudmail is a modified ${FORK} of something\n`);
			writeFileSync(join(dir, "a.ts"), `// ${OTHER} styling\nconst w = "${OLD}-${PREDECESSOR}";\n`);
			writeFileSync(join(dir, "b.md"), `Based on cloudflare/${PREDECESSOR}.\n`);
			writeFileSync(join(dir, "ok.ts"), 'const k = "cloudmail:session-binding";\nconst t = { WORKER_SCRIPT_NAME: "fork" };\n');
			expect(findForbiddenWording(dir).map((h: string) => h.split(":").slice(0, 2).join(":"))).toEqual([
				"NOTES:1",
				"a.ts:1",
				"a.ts:2",
				"b.md:1",
			]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("scanLegacyName", () => {
	function scan(files: Record<string, string>) {
		const dir = mkdtempSync(join(tmpdir(), "tt-legacy-"));
		try {
			for (const [rel, text] of Object.entries(files)) {
				mkdirSync(join(dir, rel, ".."), { recursive: true });
				writeFileSync(join(dir, rel), text);
			}
			return scanLegacyName(dir).hits as string[];
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}

	it("flags the name in any case, in code, docs, lockfiles and file names", () => {
		expect(
			scan({
				"app/a.ts": `const host = "mail.${OLD_MIXED}.com";\nconst ok = 1;\n`,
				"docs/b.md": `See owner@${OLD}.com.\n`,
				"package-lock.json": `{ "name": "${OLD}-mail" }\n`,
				[`src/${OLD}/x.py`]: "x = 1\n",
				"ok.ts": 'const k = "cloudmail";\n',
			}).map((h) => h.split(" ")[0]),
		).toEqual(["app/a.ts:1:", "docs/b.md:1:", "package-lock.json:1:", `src/${OLD}/x.py:`]);
	});

	it("allows no line by its text: the licence and the change notice name nobody by the old name", () => {
		// The licensor is cloudmail, so the old licensor line is flagged like any other use.
		const line = `Copyright 2026 ${OLD_TITLE}\n`;
		expect(scan({ LICENSE: line, "sdk/typescript/LICENSE": line, "sdk/python/LICENSE": line })).toHaveLength(3);
		expect(scan({ LICENSE: "Copyright 2026 cloudmail\n" })).toEqual([]);
		// The change notice on files that began as third-party code names nobody.
		expect(scan({ "workers/x.ts": `// Modified by ${OLD_TITLE}. This file as a whole is licensed under the Fair Core License (LICENSE).\n` })).toHaveLength(1);
		expect(LEGACY_NAME_ALLOW.filter((e: { line?: string }) => e.line !== undefined)).toEqual([]);
	});

	it("allows the two files that hold old names on purpose, by exact path", () => {
		const text = `export const X = "${OLD}-x";\n`;
		expect(scan({ "shared/legacy-names.ts": text, "shared/licence-token.ts": text })).toEqual([]);
		expect(scan({ "app/shared/legacy-names.ts": text, "shared/legacy-names.test.ts": text })).toHaveLength(2);
	});
});

describe("checkNames", () => {
	function check(files: Record<string, string>) {
		const dir = mkdtempSync(join(tmpdir(), "tt-names-"));
		try {
			for (const [rel, text] of Object.entries(files)) {
				mkdirSync(join(dir, rel, ".."), { recursive: true });
				writeFileSync(join(dir, rel), text);
			}
			return checkNames(dir) as string[];
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}
	const allowed = {
		"shared/legacy-names.ts": `export const X = "${OLD}-x";\n`,
		"shared/licence-token.ts": `export const ISS = "https://${OLD}.com";\n`,
	};

	it("passes a clean tree that uses every allow-list entry", () => {
		expect(check({ ...allowed, "app/a.ts": "const k = 1;\n" })).toEqual([]);
	});

	it("reports a hit, fork wording and a stale entry", () => {
		const out = check({ "shared/legacy-names.ts": allowed["shared/legacy-names.ts"], "app/a.ts": `// see ${OLD}.com, a ${FORK} of x\n` }).join("\n");
		expect(out).toContain("app/a.ts:1:");
		expect(out).toContain("Wording this repository must not contain");
		expect(out).toContain("signed licence-token fields");
	});

	it("leaves out symlinks and dependency folders when it walks a directory", () => {
		const dir = mkdtempSync(join(tmpdir(), "tt-names-"));
		try {
			mkdirSync(join(dir, "shared"));
			writeFileSync(join(dir, "shared/legacy-names.ts"), allowed["shared/legacy-names.ts"]);
			writeFileSync(join(dir, "shared/licence-token.ts"), allowed["shared/licence-token.ts"]);
			mkdirSync(join(dir, "node_modules/.bin"), { recursive: true });
			writeFileSync(join(dir, "node_modules/x.js"), `// ${OLD}\n`);
			symlinkSync("../x.js", join(dir, "node_modules/.bin/x"));
			symlinkSync("shared", join(dir, "link"));
			expect(checkNames(dir)).toEqual([]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("reads no tracked symlink, so a link to a folder or to nothing doesn't stop the scan, but checks its name", () => {
		const dir = mkdtempSync(join(tmpdir(), "tt-names-git-"));
		try {
			const git = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { stdio: "pipe" });
			git("init", "-q");
			mkdirSync(join(dir, "shared"));
			writeFileSync(join(dir, "shared/legacy-names.ts"), allowed["shared/legacy-names.ts"]);
			writeFileSync(join(dir, "shared/licence-token.ts"), allowed["shared/licence-token.ts"]);
			symlinkSync("shared", join(dir, "to-folder"));
			symlinkSync("missing.txt", join(dir, "to-nothing"));
			git("add", "-A");
			expect(checkNames(dir, trackedFiles(dir))).toEqual([]);
			// A link's own name is still checked; only its contents are skipped.
			symlinkSync("shared", join(dir, `${OLD}-link`));
			git("add", "-A");
			expect(checkNames(dir, trackedFiles(dir)).join("\n")).toContain(`${OLD}-link: file name:`);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

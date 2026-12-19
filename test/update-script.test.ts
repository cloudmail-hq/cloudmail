/**
 * scripts/update.mjs against throwaway git repositories: a "public"
 * repository with release tags, and customer copies made the two ways
 * customers get one (the Deploy button's one-commit copy, and a clone).
 */

import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
// @ts-expect-error: plain JavaScript module
import { compareVersions, mergeWrangler, newMigrationTags, parseJsonc, runUpdate, VENDOR_WORKFLOWS } from "../scripts/update.mjs";

const ROOT = join(__dirname, "..");
const SCRIPT = join(ROOT, "scripts/update.mjs");
const REAL_CONFIG = readFileSync(join(ROOT, "wrangler.jsonc"), "utf8");
/**
 * Where tests add a var: the opening of the vars block. Not after a given var,
 * because a deployment's wrangler.jsonc that the updater rewrote may drop the
 * comma after its last var, and these tests also run in deployments' copies.
 */
const VARS = '"vars": {';

const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: ENV }).trim();

function write(dir: string, files: Record<string, string | null>) {
	for (const [path, text] of Object.entries(files)) {
		const full = join(dir, path);
		if (text === null) rmSync(full, { force: true });
		else {
			mkdirSync(dirname(full), { recursive: true });
			writeFileSync(full, text);
		}
	}
}

const pkg = (version: string) => `${JSON.stringify({ name: "cloudmail", version }, null, "\t")}\n`;
const APP = "one\ntwo\nthree\nfour\nfive\nsix\n";

/** The release's config: the real file with one change applied. */
const config = (edit: (t: string) => string = (t) => t) => edit(REAL_CONFIG);

describe("scripts/update.mjs", () => {
	let tmp: string;
	let up: string;
	let copy: string;

	beforeEach(() => {
		tmp = mkdtempSync(join(tmpdir(), "cm-update-"));
		up = join(tmp, "public");
		copy = join(tmp, "copy");
		mkdirSync(up);
		git(up, "init", "-q", "-b", "main");
		release("1.0.0", { "wrangler.jsonc": config(), "app.ts": APP, "README.md": "readme\n" });
	});
	afterEach(() => rmSync(tmp, { recursive: true, force: true }));

	function release(version: string, files: Record<string, string | null>) {
		write(up, { ...files, "package.json": pkg(version) });
		git(up, "add", "-A");
		git(up, "commit", "-q", "-m", `release ${version}`);
		// Annotated, as release.yml makes them.
		git(up, "tag", "-a", `v${version}`, "-m", `cloudmail ${version}`);
	}

	/** A Deploy-button copy: one new commit holding the public files, with the deploy's config edits. */
	function deployCopy(edit: (cfg: string) => string, files: Record<string, string> = {}) {
		cpSync(up, copy, { recursive: true, filter: (p) => p !== join(up, ".git") && !p.startsWith(join(up, ".git") + "/") });
		git(copy, "init", "-q", "-b", "main");
		write(copy, { "wrangler.jsonc": edit(readFileSync(join(copy, "wrangler.jsonc"), "utf8")), ...files });
		git(copy, "add", "-A");
		git(copy, "commit", "-q", "-m", "Initial commit");
	}

	const named = (t: string) => t.replace(/"name": "[^"]+",/, '"name": "acme-mail",').replace('"binding": "OAUTH_KV"', '"binding": "OAUTH_KV",\n\t\t\t"id": "kv-0123"');

	const run = (opts: Record<string, unknown> = {}) => runUpdate({ cwd: copy, upstream: up, ...opts });

	it("prepares the newest release on a branch, keeping the deploy's config and the customer's edits", () => {
		deployCopy(named);
		write(copy, { "app.ts": APP.replace("one", "ONE (mine)") });
		git(copy, "commit", "-q", "-am", "my change");
		release("1.1.0", {
			"app.ts": APP.replace("six", "SIX (release)"),
			"new.ts": "export {};\n",
			"wrangler.jsonc": config((t) => t.replace(VARS, `${VARS}\n\t\t"NEW_VAR": "on",`)),
		});

		const r = run();
		expect(r.status).toBe("updated");
		expect(r).toMatchObject({ current: "1.0.0", target: "1.1.0", branch: "cloudmail-update/v1.1.0", carried: ["app.ts"] });
		// The current branch is untouched until the customer merges.
		expect(readFileSync(join(copy, "package.json"), "utf8")).toBe(pkg("1.0.0"));
		git(copy, "merge", "-q", "--ff-only", r.branch);
		expect(readFileSync(join(copy, "app.ts"), "utf8")).toBe(APP.replace("one", "ONE (mine)").replace("six", "SIX (release)"));
		expect(readFileSync(join(copy, "new.ts"), "utf8")).toBe("export {};\n");
		expect(readFileSync(join(copy, "package.json"), "utf8")).toBe(pkg("1.1.0"));
		const cfg = parseJsonc(readFileSync(join(copy, "wrangler.jsonc"), "utf8"));
		expect(cfg.name).toBe("acme-mail");
		expect(cfg.kv_namespaces).toEqual([{ binding: "OAUTH_KV", id: "kv-0123" }]);
		expect(cfg.vars.NEW_VAR).toBe("on");
		// The merge commit has the release as a parent, so the next update has a base.
		expect(git(copy, "rev-list", "--parents", "-n1", "HEAD").split(" ")).toHaveLength(3);
		expect(run().status).toBe("up_to_date");
	});

	it("a copy made from a sync after the tag takes that sync as its base, not the tag", () => {
		// A merge to main that is not a release: same version, new code.
		write(up, { "app.ts": APP.replace("two", "TWO (fix 1)") });
		git(up, "commit", "-q", "-am", "Sync from 1111");
		deployCopy(named);
		release("1.1.0", { "app.ts": APP.replace("two", "TWO (fix 2)") });
		const r = run();
		expect(r).toMatchObject({ status: "updated", carried: [] });
		git(copy, "merge", "-q", r.branch);
		expect(readFileSync(join(copy, "app.ts"), "utf8")).toBe(APP.replace("two", "TWO (fix 2)"));
	});

	it("a squash-merged update still merges the next release cleanly", () => {
		deployCopy(named);
		release("1.1.0", { "app.ts": APP.replace("two", "TWO (1.1)") });
		const first = run();
		expect(first.status).toBe("updated");
		// "Squash and merge": the release parent is gone.
		git(copy, "merge", "-q", "--squash", first.branch);
		git(copy, "commit", "-q", "-m", "Update cloudmail to 1.1.0 (#1)");
		expect(git(copy, "rev-list", "--parents", "-n1", "HEAD").split(" ")).toHaveLength(2);
		release("1.2.0", { "app.ts": APP.replace("two", "TWO (1.2)") });
		const second = run();
		expect(second).toMatchObject({ status: "updated", carried: [] });
		git(copy, "merge", "-q", second.branch);
		expect(readFileSync(join(copy, "app.ts"), "utf8")).toBe(APP.replace("two", "TWO (1.2)"));
	});

	it("a config-only sync after the copy is not taken as its base", () => {
		deployCopy(named);
		// A merge to main that only changes wrangler.jsonc: ties with the copy's
		// real starting point on every other file.
		write(up, { "wrangler.jsonc": config((t) => t.replace(VARS, `${VARS}\n\t\t"SYNC_ONLY": "yes",`)) });
		git(up, "commit", "-q", "-am", "Sync from 2222");
		release("1.1.0", { "app.ts": APP + "z\n" });
		const r = run();
		expect(r.status).toBe("updated");
		git(copy, "merge", "-q", r.branch);
		expect(parseJsonc(readFileSync(join(copy, "wrangler.jsonc"), "utf8")).vars.SYNC_ONLY).toBe("yes");
	});

	it("a copy made from a sync that changed only wrangler.jsonc takes that sync as its base", () => {
		const withVar = (value: string) => config((t) => t.replace(VARS, `${VARS}\n\t\t"SYNC_ONLY": "${value}",`));
		write(up, { "wrangler.jsonc": withVar("yes") });
		git(up, "commit", "-q", "-am", "Sync from 3333");
		deployCopy(named);
		release("1.1.0", { "wrangler.jsonc": withVar("no") });
		const r = run();
		// With 1.0.0 as the base, the sync's value would read as the customer's own and be kept.
		expect(r).toMatchObject({ status: "updated", configConflicts: [] });
		git(copy, "merge", "-q", r.branch);
		expect(parseJsonc(readFileSync(join(copy, "wrangler.jsonc"), "utf8")).vars.SYNC_ONLY).toBe("no");
	});

	it("a copy made from a sync that changed only README.md takes that sync as its base", () => {
		// The public repository before 1.0.0, as the first customers copied it.
		rmSync(up, { recursive: true, force: true });
		mkdirSync(up);
		git(up, "init", "-q", "-b", "main");
		const readme = (intro: string) => `# cloudmail\n\n${intro}\n\nMore.\n`;
		write(up, { "wrangler.jsonc": config(), "app.ts": APP, "README.md": readme("Intro."), "package.json": `${JSON.stringify({ name: "cloudmail" })}\n` });
		git(up, "add", "-A");
		git(up, "commit", "-q", "-m", "Sync from A");
		write(up, { "README.md": readme("Intro, reworded.") });
		git(up, "commit", "-q", "-am", "Sync from B");
		deployCopy(named);
		release("1.0.0", { "README.md": readme("Intro for 1.0."), "app.ts": APP + "seven\n" });

		// With the first sync as the base, the second one's README would read as
		// the customer's own edit and overlap the release's.
		const r = run();
		expect(r).toMatchObject({ status: "updated", current: "0.0.0", target: "1.0.0", carried: [] });
		git(copy, "merge", "-q", r.branch);
		expect(readFileSync(join(copy, "README.md"), "utf8")).toBe(readme("Intro for 1.0."));
		expect(parseJsonc(readFileSync(join(copy, "wrangler.jsonc"), "utf8")).name).toBe("acme-mail");
	});

	it("a copy given another name in the deploy form keeps that name in package.json", () => {
		// The deploy writes the project's name into package.json, on the line beside the version.
		deployCopy(named, { "package.json": pkg("1.0.0").replace('"cloudmail"', '"acme-mail"') });
		release("1.1.0", { "app.ts": APP + "1\n" });
		const first = run();
		expect(first).toMatchObject({ status: "updated", conflicts: [], carried: [] });
		git(copy, "merge", "-q", first.branch);
		expect(JSON.parse(readFileSync(join(copy, "package.json"), "utf8"))).toEqual({ name: "acme-mail", version: "1.1.0" });
		// And again from the merged update.
		release("1.2.0", { "app.ts": APP + "1\n2\n" });
		const second = run();
		expect(second).toMatchObject({ status: "updated", current: "1.1.0", target: "1.2.0" });
		git(copy, "merge", "-q", second.branch);
		expect(JSON.parse(readFileSync(join(copy, "package.json"), "utf8"))).toEqual({ name: "acme-mail", version: "1.2.0" });
		expect(readFileSync(join(copy, "package.json"), "utf8")).toBe(pkg("1.2.0").replace('"cloudmail"', '"acme-mail"'));
	});

	it("a package.json value changed by both the customer and the release still stops the update", () => {
		const withNode = (version: string, node: string) => `${JSON.stringify({ name: "cloudmail", version, engines: { node } }, null, "\t")}\n`;
		deployCopy(named);
		write(copy, { "package.json": withNode("1.0.0", ">=20") });
		git(copy, "commit", "-q", "-am", "mine");
		write(up, { "package.json": withNode("1.1.0", ">=22") });
		git(up, "commit", "-q", "-am", "release 1.1.0");
		git(up, "tag", "-a", "v1.1.0", "-m", "cloudmail 1.1.0");
		expect(run()).toMatchObject({ status: "conflicts", conflicts: ["package.json"] });
		expect(git(copy, "branch", "--list", "cloudmail-update/*")).toBe("");
	});

	it("successive workflow changes don't block updates when workflows are kept", () => {
		release("1.0.1", { ".github/workflows/ci.yml": "name: ci\nrun: a\n" });
		deployCopy(named);
		release("1.1.0", { ".github/workflows/ci.yml": "name: ci\nrun: b\n", "app.ts": APP + "1\n" });
		const first = run({ keepWorkflows: true });
		git(copy, "merge", "-q", first.branch);
		release("1.2.0", { ".github/workflows/ci.yml": "name: ci\nrun: c\n", "app.ts": APP + "1\n2\n" });
		const second = run({ keepWorkflows: true });
		expect(second).toMatchObject({ status: "updated", workflowsKept: [], workflowsLeft: [".github/workflows/ci.yml"] });
		git(copy, "merge", "-q", second.branch);
		expect(readFileSync(join(copy, ".github/workflows/ci.yml"), "utf8")).toBe("name: ci\nrun: a\n");
		expect(readFileSync(join(copy, "app.ts"), "utf8")).toBe(APP + "1\n2\n");
	});

	it("runs through a symlinked path", () => {
		deployCopy(named);
		const link = join(tmp, "link");
		execFileSync("ln", ["-s", join(ROOT, "scripts"), link]);
		const res = spawnSync("node", [join(link, "update.mjs"), "--help"], { cwd: copy, encoding: "utf8", env: ENV });
		expect(res.stdout).toContain("usage: npm run update");
	});

	it("--check only reports, and the command line exits 10", () => {
		deployCopy(named);
		release("1.1.0", { "app.ts": APP + "seven\n" });
		expect(run({ check: true })).toMatchObject({ status: "available", latest: "1.1.0" });
		const res = spawnSync("node", [SCRIPT, "--check", "--upstream", up], { cwd: copy, encoding: "utf8", env: ENV });
		expect(res.status).toBe(10);
		expect(res.stdout).toContain("1.1.0 is available");
		expect(git(copy, "branch", "--list", "cloudmail-update/*")).toBe("");
	});

	it("stops with the file list when the customer's edit overlaps the release's", () => {
		deployCopy(named);
		write(copy, { "app.ts": APP.replace("three", "THREE (mine)") });
		git(copy, "commit", "-q", "-am", "mine");
		release("1.1.0", { "app.ts": APP.replace("three", "THREE (release)") });
		expect(run()).toMatchObject({ status: "conflicts", conflicts: ["app.ts"] });
		expect(git(copy, "branch", "--list", "cloudmail-update/*")).toBe("");
	});

	it("refuses a release that would drop a Durable Object migration the deployment has", () => {
		deployCopy(named);
		const last = /,\s*\{\s*"tag": "v\d+",\s*"new_sqlite_classes": \[\s*"EventsDO"\s*\]\s*\}/;
		expect(REAL_CONFIG).toMatch(last);
		release("1.1.0", { "wrangler.jsonc": config((t) => t.replace(last, "")) });
		const r = run();
		expect(r.status).toBe("unsafe");
		expect(r.problems.join(" ")).toMatch(/migration "v\d+" would be removed/);
	});

	it("finds the starting point of a copy made before releases had numbers", () => {
		// The public repository before 1.0.0: no version in package.json.
		rmSync(up, { recursive: true, force: true });
		mkdirSync(up);
		git(up, "init", "-q", "-b", "main");
		write(up, { "wrangler.jsonc": config(), "app.ts": APP, "package.json": `${JSON.stringify({ name: "cloudmail" })}\n` });
		git(up, "add", "-A");
		git(up, "commit", "-q", "-m", "Sync from 0000");
		deployCopy(named);
		write(copy, { "app.ts": APP.replace("one", "ONE (mine)") });
		git(copy, "commit", "-q", "-am", "mine");
		release("1.0.0", { "app.ts": APP.replace("six", "SIX (release)") });

		const r = run();
		expect(r).toMatchObject({ status: "updated", current: "0.0.0", target: "1.0.0", carried: ["app.ts"] });
		git(copy, "merge", "-q", r.branch);
		expect(readFileSync(join(copy, "app.ts"), "utf8")).toBe(APP.replace("one", "ONE (mine)").replace("six", "SIX (release)"));
		expect(parseJsonc(readFileSync(join(copy, "wrangler.jsonc"), "utf8")).name).toBe("acme-mail");
	});

	it("a clone updates from the shared history", () => {
		git(tmp, "clone", "-q", up, copy);
		write(copy, { "wrangler.jsonc": named(readFileSync(join(copy, "wrangler.jsonc"), "utf8")) });
		git(copy, "commit", "-q", "-am", "deploy");
		release("1.1.0", { "app.ts": APP + "seven\n" });
		const r = run();
		expect(r.status).toBe("updated");
		git(copy, "merge", "-q", r.branch);
		expect(readFileSync(join(copy, "app.ts"), "utf8")).toBe(APP + "seven\n");
	});

	it("--keep-workflows leaves the copy's workflow files alone", () => {
		release("1.0.1", { ".github/workflows/ci.yml": "name: ci\n" });
		deployCopy(named);
		release("1.1.0", { ".github/workflows/ci.yml": "name: ci v2\n", "app.ts": APP + "x\n" });
		const r = run({ keepWorkflows: true });
		expect(r).toMatchObject({ status: "updated", workflowsKept: [], workflowsLeft: [".github/workflows/ci.yml"] });
		// Said in the notes, with the record a squash merge keeps.
		expect(r.notes.join("\n")).toMatch(/`\.github\/workflows\/ci\.yml` stays as it is[^]*Nothing stops working[^]*\nKept-workflow: \.github\/workflows\/ci\.yml$/);
		git(copy, "merge", "-q", r.branch);
		expect(readFileSync(join(copy, ".github/workflows/ci.yml"), "utf8")).toBe("name: ci\n");
		expect(readFileSync(join(copy, "app.ts"), "utf8")).toBe(APP + "x\n");
	});

	it("--keep-workflows keeps a workflow the release deletes", () => {
		release("1.0.1", { ".github/workflows/old.yml": "name: old\n" });
		deployCopy(named);
		release("1.1.0", { ".github/workflows/old.yml": null, "app.ts": APP + "y\n" });
		const r = run({ keepWorkflows: true });
		expect(r).toMatchObject({ status: "updated", workflowsKept: [], workflowsLeft: [".github/workflows/old.yml"] });
		git(copy, "merge", "-q", r.branch);
		expect(readFileSync(join(copy, ".github/workflows/old.yml"), "utf8")).toBe("name: old\n");
	});

	it("--skip keeps a rolled-back release out and still offers later ones", () => {
		deployCopy(named);
		release("1.1.0", { "app.ts": APP + "1\n" });
		expect(run({ skip: ["1.1.0"] }).status).toBe("up_to_date");
		release("1.2.0", { "app.ts": APP + "1\n2\n" });
		const r = run({ skip: ["1.1.0"] });
		expect(r).toMatchObject({ status: "updated", target: "1.2.0" });
		const cli = spawnSync("node", [SCRIPT, "--check", "--upstream", up], { cwd: copy, encoding: "utf8", env: { ...ENV, CLOUDMAIL_SKIP_VERSIONS: "1.2.0" } });
		expect(cli.stdout).toContain("1.1.0 is available");
	});

	it("a workflow file kept by one update is brought in by the next one that can", () => {
		release("1.0.1", { ".github/workflows/ci.yml": "name: ci\nrun: a\n" });
		deployCopy(named);
		release("1.1.0", { ".github/workflows/ci.yml": "name: ci\nrun: b\n", "app.ts": APP + "1\n" });
		const kept = run({ keepWorkflows: true });
		expect(kept.workflowsLeft).toEqual([".github/workflows/ci.yml"]);
		git(copy, "merge", "-q", kept.branch);
		expect(readFileSync(join(copy, ".github/workflows/ci.yml"), "utf8")).toBe("name: ci\nrun: a\n");
		// 1.2.0 doesn't touch ci.yml; a local run (no --keep-workflows) takes 1.1.0's.
		release("1.2.0", { "app.ts": APP + "1\n2\n" });
		const next = run();
		expect(next.status).toBe("updated");
		expect(next.carried).not.toContain(".github/workflows/ci.yml");
		git(copy, "merge", "-q", next.branch);
		expect(readFileSync(join(copy, ".github/workflows/ci.yml"), "utf8")).toBe("name: ci\nrun: b\n");
	});

	it("a pre-1.0 copy upgraded by hand takes its current public tree as base", () => {
		rmSync(up, { recursive: true, force: true });
		mkdirSync(up);
		git(up, "init", "-q", "-b", "main");
		const unversioned = `${JSON.stringify({ name: "cloudmail" })}\n`;
		write(up, { "wrangler.jsonc": config(), "app.ts": APP, "package.json": unversioned });
		git(up, "add", "-A");
		git(up, "commit", "-q", "-m", "Sync from A");
		deployCopy(named);
		write(up, { "old.ts": "old\n" });
		git(up, "add", "-A");
		git(up, "commit", "-q", "-m", "Sync from B");
		// The old documented upgrade: take the public tree, keep wrangler.jsonc.
		write(copy, { "old.ts": "old\n" });
		git(copy, "add", "-A");
		git(copy, "commit", "-q", "-m", "Upgrade by hand");
		release("1.0.0", { "old.ts": null, "app.ts": APP + "1\n" });
		const r = run();
		expect(r).toMatchObject({ status: "updated", carried: [] });
		git(copy, "merge", "-q", r.branch);
		expect(existsSync(join(copy, "old.ts"))).toBe(false);
	});

	it("a Deploy-button copy edited where recent syncs changed takes its real starting point", () => {
		rmSync(up, { recursive: true, force: true });
		mkdirSync(up);
		git(up, "init", "-q", "-b", "main");
		const unversioned = `${JSON.stringify({ name: "cloudmail" })}\n`;
		write(up, { "wrangler.jsonc": config(), "app.ts": APP, "package.json": unversioned });
		git(up, "add", "-A");
		git(up, "commit", "-q", "-m", "Sync from Z");
		write(up, { "app.ts": APP.replace("two", "TWO (A)") });
		git(up, "commit", "-q", "-am", "Sync from A");
		deployCopy(named);
		write(copy, { "app.ts": APP.replace("two", "TWO (A)").replace("six", "SIX (mine)") });
		git(copy, "commit", "-q", "-am", "mine");
		release("1.0.0", { "app.ts": APP.replace("two", "TWO (1.0)") });
		const r = run();
		expect(r).toMatchObject({ status: "updated", carried: ["app.ts"] });
		git(copy, "merge", "-q", r.branch);
		expect(readFileSync(join(copy, "app.ts"), "utf8")).toBe(APP.replace("two", "TWO (1.0)").replace("six", "SIX (mine)"));
	});

	it("keeps the customer's Worker name even when the release renames the default", () => {
		deployCopy((t) => t); // the template's default name, untouched
		release("1.1.0", { "wrangler.jsonc": config((t) => t.replace(/"name": "[^"]+",/, '"name": "renamed-default",')) });
		const r = run();
		expect(r.status).toBe("updated");
		git(copy, "merge", "-q", r.branch);
		expect(parseJsonc(readFileSync(join(copy, "wrangler.jsonc"), "utf8")).name).toBe(parseJsonc(REAL_CONFIG).name);
		expect(r.configConflicts.map((c: { path: string }) => c.path)).toContain("$.name");
	});

	it("after merging an update that kept workflow files, a local run brings them in", () => {
		release("1.0.1", { ".github/workflows/ci.yml": "name: ci\nrun: a\n" });
		deployCopy(named);
		release("1.1.0", { ".github/workflows/ci.yml": "name: ci\nrun: b\n" });
		const kept = run({ keepWorkflows: true });
		git(copy, "merge", "-q", kept.branch);
		expect(run({ keepWorkflows: true }).status).toBe("up_to_date");
		// As on a machine where git has no user configured.
		const saved = { ...process.env };
		for (const k of ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"]) delete process.env[k];
		let local;
		try {
			local = run();
		} finally {
			Object.assign(process.env, saved);
		}
		expect(local).toMatchObject({ status: "updated", workflowsBrought: [".github/workflows/ci.yml"] });
		git(copy, "merge", "-q", local.branch);
		expect(readFileSync(join(copy, ".github/workflows/ci.yml"), "utf8")).toBe("name: ci\nrun: b\n");
		expect(run().status).toBe("up_to_date");
	});

	describe("workflow files never stop automatic merging", () => {
		const CI = ".github/workflows/ci.yml";
		const UPDATE = ".github/workflows/cloudmail-update.yml";
		const [RELEASE, SDKS, CLI] = VENDOR_WORKFLOWS;
		const here = (path: string) => (existsSync(join(copy, path)) ? readFileSync(join(copy, path), "utf8") : null);
		const merge = (branch: string) => git(copy, "merge", "-q", "--no-ff", "-m", "merge", branch);

		it("leaves the release workflows as the copy has them and never mentions them", () => {
			release("1.0.1", { [CLI]: "name: cli\n", [RELEASE]: "name: release\n" });
			deployCopy(named);
			// Changed, added and deleted by releases; the copy's own stay.
			release("1.1.0", { [CLI]: "name: cli v2\n", [SDKS]: "name: sdks\n", [RELEASE]: null, "app.ts": APP + "1\n" });
			for (const keepWorkflows of [true, false]) {
				const r = run({ keepWorkflows });
				expect(r).toMatchObject({ status: "updated", workflowsKept: [], workflowsLeft: [], notes: [], carried: [] });
				expect(git(copy, "log", "-1", "--format=%B", r.branch)).not.toContain("Kept-workflow");
				expect(git(copy, "diff", "--name-only", "HEAD", r.branch, "--", ".github")).toBe("");
			}
			merge(run({ keepWorkflows: true }).branch);
			expect([here(CLI), here(SDKS), here(RELEASE)]).toEqual(["name: cli\n", null, "name: release\n"]);
			// And on every release after: nothing to keep, nothing to bring in.
			release("1.2.0", { [CLI]: "name: cli v3\n", [SDKS]: "name: sdks v2\n", "app.ts": APP + "1\n2\n" });
			expect(run({ keepWorkflows: true })).toMatchObject({ status: "updated", workflowsKept: [], workflowsLeft: [], notes: [], carried: [] });
			const local = run();
			expect(local).toMatchObject({ status: "updated", workflowsLeft: [], notes: [], carried: [] });
			merge(local.branch);
			expect([here(CLI), here(SDKS), here(RELEASE)]).toEqual(["name: cli\n", null, "name: release\n"]);
			expect(run()).toMatchObject({ status: "up_to_date", notes: [] });
		});

		it("a release workflow the customer deleted or edited never conflicts", () => {
			release("1.0.1", { [CLI]: "name: cli\n", [SDKS]: "name: sdks\n" });
			deployCopy(named);
			write(copy, { [CLI]: null, [SDKS]: "name: mine\n" });
			git(copy, "add", "-A");
			git(copy, "commit", "-q", "-m", "tidy");
			release("1.1.0", { [CLI]: "name: cli v2\n", [SDKS]: "name: sdks v2\n", "app.ts": APP + "1\n" });
			const r = run();
			expect(r).toMatchObject({ status: "updated", conflicts: [], carried: [] });
			merge(r.branch);
			expect([here(CLI), here(SDKS), here("app.ts")]).toEqual([null, "name: mine\n", APP + "1\n"]);
		});

		/**
		 * A copy as older updaters left it: every changed workflow file
		 * kept and recorded, the release workflows included, and each later
		 * update keeping them again.
		 */
		function pausedCopy() {
			release("1.0.1", { [CI]: "name: ci\n", [UPDATE]: "name: update\n", [CLI]: "name: cli\n" });
			deployCopy(named);
			release("1.1.0", { [CI]: "name: ci v2\n", [UPDATE]: "name: update v2\n", [CLI]: "name: cli v2\n", [SDKS]: "name: sdks\n", [RELEASE]: "name: release\n", "app.ts": APP + "1\n" });
			// What the old updater committed: the release, minus its workflow changes.
			git(copy, "fetch", "-q", up, "refs/tags/v1.1.0");
			const theirs = git(copy, "rev-parse", "FETCH_HEAD^{commit}");
			git(copy, "merge", "-q", "--no-commit", "--allow-unrelated-histories", "-X", "theirs", theirs);
			git(copy, "checkout", "-q", "HEAD", "--", "wrangler.jsonc", CI, UPDATE, CLI);
			git(copy, "rm", "-q", "-f", SDKS, RELEASE);
			git(copy, "commit", "-q", "-m", `Update cloudmail to 1.1.0\n\n${[CI, UPDATE, CLI, SDKS, RELEASE].map((p) => `Kept-workflow: ${p}`).join("\n")}`);
		}

		it("a copy an older updater paused merges by itself from the next release on", () => {
			pausedCopy();
			release("1.2.0", { "app.ts": APP + "1\n2\n" });
			const next = run({ keepWorkflows: true });
			// The older workflow file in the copy merges when workflowsKept is empty.
			expect(next).toMatchObject({ status: "updated", workflowsKept: [], workflowsLeft: [CI, UPDATE], conflicts: [], carried: [] });
			merge(next.branch);
			expect([here(CI), here(UPDATE), here(CLI), here(SDKS), here(RELEASE)]).toEqual(["name: ci\n", "name: update\n", "name: cli\n", null, null]);
			// A release that changes workflow files again doesn't bring the pause back.
			release("1.3.0", { [CI]: "name: ci v3\n", [RELEASE]: "name: release v2\n", "app.ts": APP + "1\n2\n3\n" });
			const later = run({ keepWorkflows: true });
			expect(later).toMatchObject({ status: "updated", workflowsKept: [], workflowsLeft: [CI, UPDATE], conflicts: [] });
			merge(later.branch);
			// On the customer's computer the two that run in a copy come in, in one step.
			const local = run();
			expect(local).toMatchObject({ status: "updated", workflowsBrought: [CI, UPDATE] });
			merge(local.branch);
			expect([here(CI), here(UPDATE), here(CLI), here(SDKS), here(RELEASE)]).toEqual(["name: ci v3\n", "name: update v2\n", "name: cli\n", null, null]);
			release("1.4.0", { "app.ts": APP + "1\n2\n3\n4\n" });
			expect(run({ keepWorkflows: true })).toMatchObject({ status: "updated", workflowsKept: [], workflowsLeft: [], notes: [] });
		});

		it("a paused copy merged by squash is read the same way", () => {
			pausedCopy();
			// A squash keeps the message and drops the release parent.
			git(copy, "reset", "-q", "--soft", "HEAD~1");
			git(copy, "commit", "-q", "-m", `Update cloudmail to 1.1.0 (#1)\n\n${[CI, UPDATE, CLI, SDKS, RELEASE].map((p) => `Kept-workflow: ${p}`).join("\n")}`);
			release("1.2.0", { "app.ts": APP + "1\n2\n" });
			expect(run({ keepWorkflows: true })).toMatchObject({ status: "updated", workflowsKept: [], workflowsLeft: [CI, UPDATE], conflicts: [], carried: [] });
		});

		it("a workflow file a release added and an update left out is brought in later", () => {
			deployCopy(named);
			release("1.1.0", { ".github/workflows/nightly.yml": "name: nightly\n", "app.ts": APP + "1\n" });
			const kept = run({ keepWorkflows: true });
			expect(kept.workflowsLeft).toEqual([".github/workflows/nightly.yml"]);
			merge(kept.branch);
			expect(here(".github/workflows/nightly.yml")).toBeNull();
			const local = run();
			expect(local).toMatchObject({ status: "updated", workflowsBrought: [".github/workflows/nightly.yml"] });
			merge(local.branch);
			expect(here(".github/workflows/nightly.yml")).toBe("name: nightly\n");
		});

		it("prints what the workflow files in older copies read", () => {
			// Copies keep the workflow file they were made with: 1.0.0's reads
			// these fields from --json, and pauses on any entry in workflowsKept.
			release("1.0.1", { [CI]: "name: ci\n" });
			deployCopy(named);
			release("1.1.0", { [CI]: "name: ci v2\n", "app.ts": APP + "1\n" });
			const cli = spawnSync("node", [SCRIPT, "--json", "--keep-workflows", "--upstream", up], { cwd: copy, encoding: "utf8", env: ENV });
			expect(cli.status).toBe(0);
			const r = JSON.parse(cli.stdout);
			expect(r).toMatchObject({ status: "updated", branch: "cloudmail-update/v1.1.0", current: "1.0.1", target: "1.1.0", carried: [], configConflicts: [], workflowsKept: [] });
			expect(r.notes).toHaveLength(1);
		});
	});

	it("won't move an update branch that holds someone's commits", () => {
		deployCopy(named);
		release("1.1.0", { "app.ts": APP + "1\n" });
		const first = run();
		git(copy, "checkout", "-q", first.branch);
		write(copy, { "fix.ts": "fix\n" });
		git(copy, "add", "-A");
		git(copy, "commit", "-q", "-m", "my fix on the update branch");
		git(copy, "checkout", "-q", "main");
		write(copy, { "other.ts": "x\n" });
		git(copy, "add", "-A");
		git(copy, "commit", "-q", "-m", "unrelated");
		expect(() => run()).toThrow(/already exists with commits/);
		// Without someone's commits, a rerun after main moved replaces the branch.
		git(copy, "branch", "-q", "-D", first.branch);
		expect(run().status).toBe("updated");
		write(copy, { "more.ts": "y\n" });
		git(copy, "add", "-A");
		git(copy, "commit", "-q", "-m", "more");
		expect(run().status).toBe("updated");
	});

	it("never replaces an amended update commit even when its subject is unchanged", () => {
		deployCopy(named);
		release("1.1.0", { "app.ts": APP + "new" });
		const first = run();
		git(copy, "checkout", "-q", first.branch);
		write(copy, { "app.ts": APP + "custom" });
		git(copy, "commit", "-qam", "Update cloudmail to 1.1.0", "--amend");
		const tip = git(copy, "rev-parse", "HEAD");
		git(copy, "checkout", "-q", "main");
		expect(() => run()).toThrow(/already exists/);
		expect(git(copy, "rev-parse", first.branch)).toBe(tip);
	});

	it("refuses an unknown base instead of replacing local files", () => {
		deployCopy(named, { "package.json": pkg("1.0.2"), ...Object.fromEntries(Array.from({ length: 8 }, (_, i) => ["custom" + i, "local"])) });
		release("1.1.0", { "app.ts": APP + "new" });
		expect(run()).toMatchObject({ status: "unsafe", branch: null });
		expect(git(copy, "branch", "--list", "cloudmail-update/*")).toBe("");
	});

	it("stops on a tag with the wrong package version", () => {
		deployCopy(named);
		git(up, "tag", "-a", "v2.0.0", "-m", "wrong");
		expect(run()).toMatchObject({ status: "unsafe", branch: null });
	});

	it("refuses to run with uncommitted changes", () => {
		deployCopy(named);
		release("1.1.0", { "app.ts": APP + "x\n" });
		write(copy, { "app.ts": "dirty\n" });
		expect(() => run()).toThrow(/uncommitted changes/);
	});
});

describe("wrangler.jsonc merge", () => {
	const base = REAL_CONFIG;

	it("keeps the release's comments and only edits the values that differ", () => {
		const ours = JSON.stringify({ ...parseJsonc(base), name: "acme-mail", routes: [{ pattern: "mail.acme.com", custom_domain: true }] }, null, 2);
		const theirs = base.replace('"compatibility_date": "', '// a new comment\n\t"compatibility_date": "');
		const r = mergeWrangler({ base, ours, theirs });
		expect(r.conflicts).toEqual([]);
		expect(r.problems).toEqual([]);
		expect(r.text).toContain("// a new comment");
		expect(r.value.name).toBe("acme-mail");
		expect(r.value.routes).toEqual([{ pattern: "mail.acme.com", custom_domain: true }]);
		// Every comment of the release survives.
		const comments = (t: string) => t.split("\n").filter((l) => l.trim().startsWith("//")).length;
		expect(comments(r.text)).toBe(comments(theirs));
	});

	it("names the Durable Object migrations an update adds, for the pull request's note", () => {
		const ours = JSON.stringify({ ...parseJsonc(base), migrations: (parseJsonc(base).migrations as unknown[]).slice(0, -1) });
		const added = (parseJsonc(base).migrations as { tag: string }[]).at(-1)!.tag;
		expect(newMigrationTags(ours, base)).toEqual([added]);
		expect(newMigrationTags(base, base)).toEqual([]);
		expect(newMigrationTags("not json", base).length).toBeGreaterThan(0);
	});

	it("adds a release's new Durable Object and migration beside the customer's own", () => {
		const cfg = parseJsonc(base);
		const ours = JSON.stringify({ ...cfg, migrations: [...cfg.migrations] }, null, "\t");
		const theirsCfg = parseJsonc(base);
		theirsCfg.durable_objects.bindings.push({ name: "SYNC", class_name: "SyncDO" });
		theirsCfg.migrations.push({ tag: "v99", new_sqlite_classes: ["SyncDO"] });
		const r = mergeWrangler({ base, ours, theirs: JSON.stringify(theirsCfg, null, "\t") });
		expect(r.problems).toEqual([]);
		expect(r.value.migrations.at(-1)).toEqual({ tag: "v99", new_sqlite_classes: ["SyncDO"] });
		expect(r.value.durable_objects.bindings.at(-1)).toEqual({ name: "SYNC", class_name: "SyncDO" });
	});

	it("detects a new tag that already means something different locally", () => {
		const withTag = (name: string) => {
			const cfg = parseJsonc(base);
			cfg.migrations.push({ tag: "v99", new_sqlite_classes: [name] });
			return JSON.stringify(cfg, null, 2);
		};
		const result = mergeWrangler({ base, ours: withTag("Local"), theirs: withTag("Remote") });
		expect(result.problems.join(" ")).toMatch(/v99/);
	});

	it.each([
		(cfg: any) => cfg.migrations.push({ tag: "v99", deleted_classes: ["MailboxDO"] }),
		(cfg: any) => cfg.migrations.push(cfg.migrations[0]),
		(cfg: any) => { cfg.durable_objects.bindings[0].script_name = "other"; },
		(cfg: any) => { cfg.r2_buckets[0].bucket_name = "other"; },
		(cfg: any) => { cfg.kv_namespaces[0].id = "other"; },
		(cfg: any) => { cfg.vectorize[0].index_name = "other"; },
	])("blocks destructive changes and storage redirects (%#)", (change) => {
		const cfg = parseJsonc(base);
		change(cfg);
		expect(mergeWrangler({ base, ours: base, theirs: JSON.stringify(cfg) }).problems.length).toBeGreaterThan(0);
	});

	it("reports a value both changed and keeps the customer's", () => {
		const ours = base.replace('"limit": 600', '"limit": 900');
		const theirs = base.replace('"limit": 600', '"limit": 700');
		const r = mergeWrangler({ base, ours, theirs });
		expect(r.value.ratelimits[0].simple.limit).toBe(900);
		expect(r.conflicts).toHaveLength(1);
		expect(r.conflicts[0]).toMatchObject({ ours: 900, theirs: 700 });
	});

	it("a cron schedule both changed is one value: the customer's, reported", () => {
		const ours = base.replace('"*/5 * * * *"', '"*/10 * * * *"');
		const theirs = base.replace('"*/5 * * * *"', '"*/2 * * * *"');
		const r = mergeWrangler({ base, ours, theirs });
		expect(r.value.triggers.crons).toEqual(["*/10 * * * *"]);
		expect(r.conflicts.map((c: { path: string }) => c.path)).toEqual(["$.triggers.crons"]);
	});

	it("writes valid JSONC when values are removed or a single-item list is replaced", () => {
		// The customer replaced the only cron and dropped both compatibility flags; the release kept them.
		const cfg = parseJsonc(base);
		const ours = JSON.stringify({ ...cfg, triggers: { crons: ["*/10 * * * *"] }, compatibility_flags: [] }, null, "\t");
		const r = mergeWrangler({ base, ours, theirs: base });
		expect(r.value.triggers.crons).toEqual(["*/10 * * * *"]);
		expect(r.value.compatibility_flags).toEqual([]);
		expect(parseJsonc(r.text)).toEqual(r.value);
		// The customer removed the last two keys of an object.
		const two = { ...cfg, ratelimits: cfg.ratelimits.slice(0, 1) };
		const r2 = mergeWrangler({ base, ours: JSON.stringify(two, null, "\t"), theirs: base });
		expect(parseJsonc(r2.text).ratelimits).toHaveLength(1);
	});

	it("without a base keeps every customer value and adds the release's new ones", () => {
		const ours = base.replace('"limit": 600', '"limit": 900');
		const theirs = base.replace(VARS, `${VARS}\n\t\t"NEW_VAR": "x",`);
		const r = mergeWrangler({ base: null, ours, theirs });
		expect(r.value.ratelimits[0].simple.limit).toBe(900);
		expect(r.value.vars.NEW_VAR).toBe("x");
	});

	it("puts a release's new migration after the customer's own, with or without a base", () => {
		const cfg = parseJsonc(base);
		const mine = { tag: "custom1", new_sqlite_classes: ["MineDO"] };
		const ours = JSON.stringify({ ...cfg, migrations: [...cfg.migrations, mine] }, null, "\t");
		const theirsCfg = parseJsonc(base);
		theirsCfg.migrations.push({ tag: "v99", new_sqlite_classes: ["SyncDO"] });
		const theirs = JSON.stringify(theirsCfg, null, "\t");
		for (const b of [base, null]) {
			const r = mergeWrangler({ base: b, ours, theirs });
			expect(r.value.migrations.slice(-2).map((m: { tag: string }) => m.tag)).toEqual(["custom1", "v99"]);
			expect(r.problems).toEqual([]);
		}
	});

	it("refuses a result with a new migration before one the deployment ran", async () => {
		// @ts-expect-error: plain JavaScript module
		const { checkSafe } = await import("../scripts/update.mjs");
		const ours = { migrations: [{ tag: "v1" }, { tag: "custom1" }] };
		const result = { migrations: [{ tag: "v1" }, { tag: "v2" }, { tag: "custom1" }] };
		expect(checkSafe(ours, result).join(" ")).toMatch(/"v2" would come before/);
	});

	it("without a base lists every value it kept that differs from the release", () => {
		const ours = base.replace('"*/5 * * * *"', '"*/10 * * * *"').replace(/"compatibility_date": "[^"]+"/, '"compatibility_date": "2024-01-01"');
		const r = mergeWrangler({ base: null, ours, theirs: base });
		expect(r.value.triggers.crons).toEqual(["*/10 * * * *"]);
		expect(r.value.compatibility_date).toBe(parseJsonc(base).compatibility_date);
		const paths = r.conflicts.map((c: { path: string; kept?: string }) => `${c.path}${c.kept ? `:${c.kept}` : ""}`);
		expect(paths).toEqual(expect.arrayContaining(["$.triggers.crons", "$.compatibility_date:release"]));
	});
});

describe("versions", () => {
	it("compares numerically", () => {
		expect(compareVersions("1.10.0", "1.9.9")).toBeGreaterThan(0);
		expect(compareVersions("v1.2.3", "1.2.3")).toBe(0);
		expect(() => compareVersions("1.2", "1.2.3")).toThrow();
	});
});

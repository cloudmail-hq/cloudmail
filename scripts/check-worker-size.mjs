#!/usr/bin/env node
/**
 * Fail when the Worker upload grows past its budget.
 *
 * Cloudflare limits a Worker to 64 MiB uncompressed, on the Free plan as well
 * as Paid, with no compressed limit. The budget sits well under that so there
 * is room left for a release that needs it, and so growth is noticed in the
 * pull request that causes it rather than at a customer's deploy.
 *
 * Runs after `npm run build` (the `postbuild` script in package.json). Uses
 * `wrangler deploy --dry-run --outdir`, which bundles exactly what a deploy
 * uploads and needs no Cloudflare account.
 *
 *   node scripts/check-worker-size.mjs [--budget-mib 40] [--only-in owner/repo]
 *
 * `--only-in` makes it do nothing outside that repository's GitHub Actions
 * runs. `postbuild` passes the public repository, so the check runs in its CI
 * and never in a customer's build or deploy. It is not a step in
 * .github/workflows/ci.yml because a release that changes a workflow file
 * stops automatic merging in copies on older releases
 * (test/release-workflow.test.ts).
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const onlyIn = process.argv.indexOf("--only-in");
if (onlyIn !== -1 && !(process.env.GITHUB_ACTIONS === "true" && process.env.GITHUB_REPOSITORY === process.argv[onlyIn + 1])) process.exit(0);

const MIB = 1024 * 1024;
const LIMIT_MIB = 64;

const budgetFlag = process.argv.indexOf("--budget-mib");
const budgetMib = budgetFlag === -1 ? 40 : Number(process.argv[budgetFlag + 1]);
if (!Number.isFinite(budgetMib) || budgetMib <= 0 || budgetMib > LIMIT_MIB) {
	console.error(`--budget-mib must be a number between 0 and ${LIMIT_MIB}`);
	process.exit(2);
}

/** Every file under `dir`, with its size. */
function files(dir) {
	const out = [];
	for (const name of readdirSync(dir)) {
		const path = join(dir, name);
		const info = statSync(path);
		if (info.isDirectory()) out.push(...files(path));
		else out.push({ path, size: info.size });
	}
	return out;
}

const outdir = mkdtempSync(join(tmpdir(), "worker-size-"));
try {
	execFileSync("npx", ["wrangler", "deploy", "--dry-run", "--outdir", outdir], {
		stdio: ["ignore", "ignore", "inherit"],
	});
	// The upload is the modules wrangler wrote; its notes are not.
	const modules = files(outdir).filter((f) => /\.(m?js|wasm|bin|txt|json|html|sql)$/i.test(f.path) && !/README\.md$/.test(f.path));
	const total = modules.reduce((sum, f) => sum + f.size, 0);
	const largest = [...modules].sort((a, b) => b.size - a.size).slice(0, 5);

	console.log(`Worker upload: ${(total / MIB).toFixed(2)} MiB uncompressed (budget ${budgetMib} MiB, Cloudflare limit ${LIMIT_MIB} MiB)`);
	for (const f of largest) console.log(`  ${(f.size / MIB).toFixed(2)} MiB  ${f.path.slice(outdir.length + 1)}`);

	if (total > budgetMib * MIB) {
		console.error(
			`The Worker upload is over its ${budgetMib} MiB budget. Split rarely used code into a lazily imported module, ` +
				"or raise the budget where this check is run from (postbuild in package.json) with a reason in the pull request.",
		);
		process.exit(1);
	}
} finally {
	rmSync(outdir, { recursive: true, force: true });
}

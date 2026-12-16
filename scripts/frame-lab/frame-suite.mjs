#!/usr/bin/env node
/**
 * Headless Chromium suite for the auto-sized message frame.
 *
 *   node scripts/frame-lab/frame-suite.mjs [out-dir] [--only a,b] [--baseline dir] [--scale 0.833]
 *
 * Bundles `entry.tsx` (the real `prepareEmailHtml`, the real `EmailIframe`
 * with its DOMPurify options, the real `buildEmailDocument`), serves it with a
 * slow image endpoint, and renders every case in `cases.mjs` into an
 * auto-sized frame. `--baseline dir` swaps in another `email-document.ts` and
 * `EmailIframe.tsx` from `dir`, which is how the same cases run against main:
 *
 *   mkdir -p /tmp/base && git show main:app/lib/email-document.ts > /tmp/base/email-document.ts \
 *     && git show main:app/components/EmailIframe.tsx > /tmp/base/EmailIframe.tsx
 *
 * Needs `playwright-core` (`npm i --no-save playwright-core`) and a Chromium
 * at CHROMIUM_PATH or /usr/bin/chromium. Run it on a Linux box, not a laptop.
 *
 * A case passes when, at a 640px column and again after narrowing to 420px:
 * - the frame's height stops changing and is under MAX_FRAME_HEIGHT;
 * - the end of the message can be scrolled into view;
 * - ordinary mail keeps its full height: the frame is exactly as tall as the
 *   message and nothing scrolls inside it.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { FOLLOWS, ORDINARY } from "./cases.mjs";

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "../..");
const args = process.argv.slice(2);
const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const OUT = resolve(args.find((a, i) => !a.startsWith("--") && !args[i - 1]?.startsWith("--")) ?? "frame-lab-out");
const ONLY = (flag("--only") ?? "").split(",").filter(Boolean);
const BASELINE = flag("--baseline");
// Device scale, as a browser zoom below 100% sets it: `innerHeight` inside the
// frame then often comes back a pixel short of the height that was posted.
const SCALE = Number(flag("--scale") ?? 1);
mkdirSync(OUT, { recursive: true });

const MAX_FRAME_HEIGHT = 20000;
/** Follow the frame at a slope below 1, so a height fits and must be found. */
const SHALLOW = new Set(["60vh", "80vh", "min-50vh-short"]);
/**
 * In FOLLOWS, but a height fits and must be found: vw/vi follow the width,
 * not the height, and the rest stop following at a cap.
 */
const FITS = new Set(["vmin", "vw", "vi", "min-vh-px", "max-height-vh"]);
/** The controller's floor for a held frame (HOLD_FLOOR in email-document.ts). */
const HOLD_FLOOR = 640;

// ── bundle ─────────────────────────────────────────────────────────────

const esbuild = require("esbuild");
const swapDoc = {
	name: "swap-frame-files",
	setup(build) {
		if (!BASELINE) return;
		build.onResolve({ filter: /^~\/lib\/email-document$/ }, () => ({ path: resolve(BASELINE, "email-document.ts") }));
		build.onResolve({ filter: /^~\/components\/EmailIframe$/ }, () => ({ path: resolve(BASELINE, "EmailIframe.tsx") }));
	},
};
const bundle = await esbuild.build({
	entryPoints: [join(here, "entry.tsx")],
	bundle: true,
	write: false,
	format: "iife",
	jsx: "automatic",
	tsconfig: join(repo, "tsconfig.cloudflare.json"),
	define: {
		"process.env.NODE_ENV": '"production"',
		"import.meta.env.MODE": '"production"',
		"import.meta.env": "{}",
	},
	// Baseline files live outside the repo; their imports still resolve here.
	nodePaths: [join(repo, "node_modules")],
	plugins: [swapDoc],
	logLevel: "error",
});
const js = bundle.outputFiles[0].text;

// ── server ─────────────────────────────────────────────────────────────

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0;font-family:sans-serif}#host{border:1px solid #ccc}iframe.block{display:block}iframe.w-full{width:100%}iframe.border-0{border:0}</style></head><body><div id="host"></div><script src="/bundle.js"></script></body></html>`;

/** A query number, clamped: the server is local, but its inputs stay bounded. */
const num = (url, key, fallback, max) => {
	const n = Math.trunc(Number(url.searchParams.get(key) ?? fallback));
	return Number.isFinite(n) ? Math.min(Math.max(n, 0), max) : fallback;
};

/** How late an image arrives, by `d` step: a fixed table, never a raw number. */
const DELAYS = [0, 300, 600, 950, 1300, 1650, 2000];

/** `/img/N?d=step&w=W&h=H`: an image with no size in the markup, sent late. */
function image(url, res) {
	const d = DELAYS[num(url, "d", 0, DELAYS.length - 1)];
	const w = num(url, "w", 600, 4000);
	const h = num(url, "h", 300, 4000);
	setTimeout(() => {
		res.writeHead(200, { "content-type": "image/svg+xml", "cache-control": "no-store" });
		res.end(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="${w}" height="${h}" fill="#8ab"/></svg>`);
	}, d);
}

const server = createServer((req, res) => {
	const url = new URL(req.url, "http://x");
	if (url.pathname === "/") return res.writeHead(200, { "content-type": "text/html" }), res.end(PAGE);
	if (url.pathname === "/bundle.js") return res.writeHead(200, { "content-type": "text/javascript" }), res.end(js);
	if (url.pathname.startsWith("/img/")) return image(url, res);
	res.writeHead(404).end();
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const BASE = `http://127.0.0.1:${server.address().port}`;

// ── browser ────────────────────────────────────────────────────────────

const { chromium } = require("playwright-core");
const browser = await chromium.launch({
	executablePath: process.env.CHROMIUM_PATH || "/usr/bin/chromium",
	args: ["--no-sandbox", "--disable-dev-shm-usage"],
});
const page = await browser.newPage({ viewport: { width: 1200, height: 900 }, deviceScaleFactor: SCALE });
await page.goto(BASE);

const frameHeight = () => page.evaluate(() => parseFloat(document.querySelector("iframe")?.style.height || "0"));

/** Sample the frame height until it has not changed for `quiet` ms. */
async function settle({ quiet = 1500, limit = 9000 } = {}) {
	const seen = [];
	let last = -1;
	let since = Date.now();
	const start = Date.now();
	while (Date.now() - start < limit) {
		const h = await frameHeight();
		if (h !== last) {
			seen.push(h);
			last = h;
			since = Date.now();
		} else if (Date.now() - since >= quiet) {
			return { settled: true, height: h, changes: seen.length, ms: since - start };
		}
		await page.waitForTimeout(25);
	}
	return { settled: false, height: last, changes: seen.length, ms: limit };
}

/** Inside the frame: does it scroll, and can the end be brought into view? */
async function inspect() {
	const frame = page.frames().find((f) => f !== page.mainFrame());
	return frame.evaluate(() => {
		const se = document.scrollingElement;
		const scrolls = se.scrollHeight > innerHeight + 1;
		se.scrollTop = 1e9;
		const end = document.getElementById("end");
		const r = end ? end.getBoundingClientRect() : null;
		const reachable = !!r && r.height > 0 && r.top >= -1 && r.bottom <= innerHeight + 1;
		// Frame left empty below the message, with the message scrolled to its end.
		const body = document.getElementById("tt-mail-body");
		const pad = parseFloat(getComputedStyle(document.body).paddingBottom) || 0;
		const blank = body ? Math.max(0, Math.round(innerHeight - body.getBoundingClientRect().bottom - pad)) : 0;
		se.scrollTop = 0;
		return { scrolls, reachable, blank, scrollHeight: se.scrollHeight, viewport: innerHeight };
	});
}

/**
 * Scroll the frame the way a reader does: pointer over it, then the wheel.
 * Script scrolling works even under `overflow: hidden`, so it cannot tell
 * whether the reader can scroll; this can.
 */
async function wheelScrolls() {
	const box = await page.locator("iframe").boundingBox();
	if (!box) return false;
	const frame = page.frames().find((f) => f !== page.mainFrame());
	await frame.evaluate(() => { document.scrollingElement.scrollTop = 0; });
	await page.mouse.move(box.x + box.width / 2, box.y + Math.min(box.height / 2, 200));
	await page.mouse.wheel(0, 400);
	await page.waitForTimeout(250);
	const top = await frame.evaluate(() => document.scrollingElement.scrollTop);
	await frame.evaluate(() => { document.scrollingElement.scrollTop = 0; });
	return top > 0;
}

async function runCase(kind, name, html) {
	const out = { kind, name, steps: [] };
	const steps = [640, 420];
	// The details case gets a third step: open the second of the group, which
	// closes the tall first one, and the frame must come back to full height.
	if (name === "details-group") steps.push("open-two");
	// Steep followers get three srcdoc reassignments (what a theme settling or
	// "show images" does), each of which must leave the frame where it was.
	const steep = kind === "follows" && !SHALLOW.has(name) && !FITS.has(name);
	if (steep) steps.push("reassign", "reassign", "reassign");
	let held = 0;
	for (const step of steps) {
		if (step === 640) await page.evaluate(([h, w]) => window.renderCase(h, w), [html, step]);
		else if (step === 420) await page.evaluate((w) => { document.getElementById("host").style.width = `${w}px`; }, step);
		else if (step === "reassign") await page.evaluate(() => window.reassign());
		else await page.frames().find((f) => f !== page.mainFrame()).evaluate(() => { document.getElementById("two").open = true; });
		const s = await settle();
		const inside = await inspect();
		const problems = [];
		if (!s.settled) problems.push("frame height never settled");
		if (s.height > MAX_FRAME_HEIGHT) problems.push(`frame ${s.height}px is over the cap`);
		if (!inside.reachable) problems.push("end of message not reachable");
		if (steep) {
			// Held, with a scrollbar the reader can use, at the floor (or less when
			// the column is so narrow the message needs less), and never above it.
			if (step === 420) held = s.height;
			if (s.height > HOLD_FLOOR) problems.push(`held at ${s.height}px, above the ${HOLD_FLOOR}px floor`);
			if (step === "reassign" && s.height !== held) problems.push(`reassigning srcdoc moved the frame from ${held}px to ${s.height}px`);
			if (inside.scrolls && !(await wheelScrolls())) problems.push("the wheel does not scroll the held frame");
		}
		// Ordinary mail, mail that fits once a following block is closed, and a
		// shallow follower (a height fits) must all be shown whole, and without
		// more than a small margin of blank frame under them.
		const whole = kind === "ordinary" || step === "open-two" || SHALLOW.has(name) || FITS.has(name);
		if (whole && inside.scrolls) problems.push(`scrolls inside the frame (${inside.scrollHeight} > ${inside.viewport})`);
		if (whole && inside.blank > 0.04 * inside.viewport + 12) problems.push(`${inside.blank}px of blank frame under the message`);
		out.steps.push({ width: step, ...s, ...inside, problems });
	}
	out.pass = out.steps.every((s) => s.problems.length === 0);
	// Viewport only: a runaway page is too tall to capture whole.
	if (!out.pass) await page.screenshot({ path: join(OUT, `${name}.png`) }).catch(() => {});
	return out;
}

const all = [
	...FOLLOWS.map(([n, h]) => ["follows", n, h]),
	...ORDINARY.map(([n, h]) => ["ordinary", n, h]),
].filter(([, n]) => ONLY.length === 0 || ONLY.includes(n));

const results = [];
for (const [kind, name, html] of all) {
	const r = await runCase(kind, name, html);
	results.push(r);
	const steps = r.steps
		.map((s) => `${typeof s.width === "number" ? s.width + "px" : s.width}: ${s.settled ? "settled" : "RUNAWAY"} at ${s.height}px after ${s.changes} changes${s.scrolls ? ", scrolls" : ""}${s.reachable ? "" : ", END HIDDEN"}`)
		.join("; ");
	console.log(`${r.pass ? "PASS" : "FAIL"} ${kind.padEnd(8)} ${name.padEnd(18)} ${steps}`);
}

writeFileSync(join(OUT, "results.json"), JSON.stringify(results, null, "\t"));
const failed = results.filter((r) => !r.pass);
console.log(`\n${results.length - failed.length}/${results.length} passed${BASELINE ? ` (baseline: ${BASELINE})` : ""}${SCALE !== 1 ? ` at scale ${SCALE}` : ""}`);
await browser.close();
server.close();
process.exit(failed.length ? 1 : 0);

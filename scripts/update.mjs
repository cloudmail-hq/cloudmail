#!/usr/bin/env node
/**
 * Update this copy of cloudmail to a newer release.
 *
 *   npm run update                 newest release, on a new branch
 *   npm run update -- --check      only say whether an update is available
 *   npm run update -- --to 1.4.0   a given release
 *   npm run update -- --json       machine-readable result (the workflow uses it)
 *   npm run update -- --skip 1.1.0  never take these releases (comma-separated;
 *                                  also the CLOUDMAIL_SKIP_VERSIONS variable),
 *                                  e.g. one you rolled back from
 *   npm run update -- --keep-workflows
 *                                  keep this copy's .github/workflows files
 *                                  (the GitHub workflow's own token may not
 *                                  push changes to them). They are listed as
 *                                  `workflowsLeft`, and a run without this
 *                                  flag brings them in.
 *
 * What it does, with git only (no dependencies):
 *
 *   1. Reads the version this copy runs (`package.json`) and fetches the
 *      release tags of the public repository (`UPSTREAM`, default
 *      cloudmail-hq/cloudmail). A release is a tag `vX.Y.Z`.
 *   2. Builds the new tree: the release's files, with
 *        - wrangler.jsonc merged by value (mergeWrangler, below):
 *          your Worker name, resource ids, routes and vars stay, the
 *          release's new bindings, Durable Objects and migrations are added;
 *        - every other file you changed since your release carried over by a
 *          normal git three-way merge, so your own edits survive when they
 *          don't overlap the release's;
 *        - package.json merged by value too when that merge can't settle it
 *          (mergePackageJson): the name the deploy gave your project stays.
 *   3. Commits that tree on a new branch `cloudmail-update/vX.Y.Z` with the
 *      release as a second parent, so the next update has a merge base.
 *      Your current branch is not touched. Merge the branch (or the pull
 *      request the GitHub workflow opens) and Workers Builds deploys it.
 *
 * It stops without writing anything when the result would remove or change a
 * Durable Object migration your deployment already has (that deletes mailbox
 * data), or when your edits conflict with the release; it prints the files.
 *
 * Exit codes: 0 updated (or nothing to do), 1 error, 2 conflicts, 3 refused
 * as unsafe, 10 (`--check` only) an update is available.
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_UPSTREAM = "https://github.com/cloudmail-hq/cloudmail.git";
const TAG_RE = /^v(\d+)\.(\d+)\.(\d+)$/;
const CONFIG = "wrangler.jsonc";
const PACKAGE = "package.json";
const FIRST_RELEASE = "1.0.0";
const WORKFLOWS = ".github/workflows";

/**
 * Workflows that only do something in the public repository: they tag
 * releases and publish the SDKs and the CLI. In a copy they never run a job,
 * so an update leaves them exactly as the copy has them (changed, missing or
 * deleted) and never reports them: nothing about them needs anyone's
 * attention.
 */
export const VENDOR_WORKFLOWS = ["release.yml", "release-sdks.yml", "release-cli.yml"].map((f) => `${WORKFLOWS}/${f}`);
const vendorOnly = (path) => VENDOR_WORKFLOWS.includes(path);

/**
 * wrangler.jsonc: a three-way merge by value.
 *
 *   base    the release the customer's copy was made from
 *   ours    the customer's file (the deploy wrote their resource ids, Worker
 *           name and bucket names into it; they may have added routes or vars)
 *   theirs  the new release
 *
 * A text merge does not work here: the deploy may rewrite the whole file, and
 * every release edits comments beside the lines the deploy changed. So the
 * files are parsed and merged as values, then the result is written into the
 * new release's text, which keeps its comments and layout. Only the values
 * that differ from the release are edited in place.
 *
 * Rules, per value: unchanged by the customer → the release's value; unchanged
 * by the release → the customer's value; changed by both → the customer's
 * value, reported as a conflict. Arrays of objects are matched by an identity
 * key (`tag`, `binding`, `name`, `pattern`, `class_name`), so a release that
 * adds a Durable Object migration adds it beside the customer's own entries.
 *
 * Durable Object migrations are never removed: dropping or changing a
 * migration that already ran deletes or orphans mailbox data. `checkSafe`
 * refuses a result that would.
 */

// ── a JSONC parser that keeps positions ────────────────────────────

/**
 * @typedef {{ type: "object", start: number, end: number, props: Prop[] }} ObjectNode
 * @typedef {{ type: "array", start: number, end: number, items: Node[] }} ArrayNode
 * @typedef {{ type: "value", start: number, end: number, value: unknown }} ValueNode
 * @typedef {ObjectNode | ArrayNode | ValueNode} Node
 * @typedef {{ key: string, start: number, value: Node }} Prop
 */

/** Parse JSONC (comments, trailing commas) into a tree of nodes with source offsets. */
export function parseJsoncTree(text) {
	let i = 0;
	const fail = (msg) => {
		const line = text.slice(0, i).split("\n").length;
		throw new Error(`wrangler.jsonc line ${line}: ${msg}`);
	};
	const skip = () => {
		for (;;) {
			while (i < text.length && /\s/.test(text[i])) i++;
			if (text[i] === "/" && text[i + 1] === "/") {
				while (i < text.length && text[i] !== "\n") i++;
			} else if (text[i] === "/" && text[i + 1] === "*") {
				const end = text.indexOf("*/", i + 2);
				if (end === -1) fail("unterminated comment");
				i = end + 2;
			} else return;
		}
	};
	const string = () => {
		const start = i;
		i++;
		while (i < text.length && text[i] !== '"') {
			if (text[i] === "\n") fail("newline in string");
			i += text[i] === "\\" ? 2 : 1;
		}
		if (i >= text.length) fail("unterminated string");
		i++;
		return JSON.parse(text.slice(start, i));
	};
	/** @returns {Node} */
	const value = () => {
		skip();
		const start = i;
		const c = text[i];
		if (c === "{") {
			i++;
			/** @type {Prop[]} */
			const props = [];
			for (;;) {
				skip();
				if (text[i] === "}") break;
				if (text[i] !== '"') fail("expected a key");
				const keyStart = i;
				const key = string();
				skip();
				if (text[i] !== ":") fail(`expected ":" after "${key}"`);
				i++;
				props.push({ key, start: keyStart, value: value() });
				skip();
				if (text[i] === ",") i++;
				else if (text[i] !== "}") fail('expected "," or "}"');
			}
			i++;
			return { type: "object", start, end: i, props };
		}
		if (c === "[") {
			i++;
			/** @type {Node[]} */
			const items = [];
			for (;;) {
				skip();
				if (text[i] === "]") break;
				items.push(value());
				skip();
				if (text[i] === ",") i++;
				else if (text[i] !== "]") fail('expected "," or "]"');
			}
			i++;
			return { type: "array", start, end: i, items };
		}
		if (c === '"') {
			const v = string();
			return { type: "value", start, end: i, value: v };
		}
		const m = /^(?:true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(text.slice(i, i + 64));
		if (!m) fail("unexpected character");
		i += m[0].length;
		return { type: "value", start, end: i, value: JSON.parse(m[0]) };
	};
	const root = value();
	skip();
	if (i < text.length) fail("text after the end of the document");
	return root;
}

/** @param {Node} node */
export function toValue(node) {
	if (node.type === "value") return node.value;
	if (node.type === "array") return node.items.map(toValue);
	return Object.fromEntries(node.props.map((p) => [p.key, toValue(p.value)]));
}

export function parseJsonc(text) {
	return toValue(parseJsoncTree(text));
}

// ── merging values ─────────────────────────────────────────────────

const ID_KEYS = ["tag", "binding", "name", "pattern", "class_name"];
const MISSING = Symbol("missing");

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

function stable(v) {
	if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
	if (isObj(v)) return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(",")}}`;
	return v === MISSING ? "<missing>" : JSON.stringify(v);
}
const eq = (a, b) => stable(a) === stable(b);

/** The identity of an array element, or null when it has none (a plain value). */
function identity(item) {
	if (!isObj(item)) return null;
	for (const k of ID_KEYS) if (typeof item[k] === "string") return `${k}=${item[k]}`;
	return null;
}

function keyed(arr) {
	const map = new Map();
	for (const item of arr) {
		const id = identity(item) ?? `value=${stable(item)}`;
		if (!map.has(id)) map.set(id, item);
	}
	return map;
}

/**
 * Merge one value. `path` is for conflict reports. Returns MISSING when the
 * key should not be in the result.
 */
function merge3(base, ours, theirs, path, conflicts) {
	if (eq(ours, theirs)) return theirs;
	if (eq(base, ours)) return theirs;
	if (eq(base, theirs)) return ours;
	if (isObj(ours) && isObj(theirs)) {
		const b = isObj(base) ? base : {};
		const out = {};
		const keys = [...Object.keys(theirs), ...Object.keys(ours).filter((k) => !(k in theirs))];
		for (const k of keys) {
			const v = merge3(k in b ? b[k] : MISSING, k in ours ? ours[k] : MISSING, k in theirs ? theirs[k] : MISSING, `${path}.${k}`, conflicts);
			if (v !== MISSING) out[k] = v;
		}
		return out;
	}
	// Arrays of keyed objects (bindings, migrations) merge element by element.
	// Plain lists (cron schedules, flags) are one value: a union of two edited
	// cron lists would run jobs on both schedules.
	const allKeyed = (a) => Array.isArray(a) && a.every((v) => identity(v) !== null);
	if (Array.isArray(ours) && Array.isArray(theirs) && allKeyed(ours) && allKeyed(theirs) && (base === MISSING || allKeyed(base))) {
		const b = keyed(Array.isArray(base) ? base : []);
		const o = keyed(ours);
		const t = keyed(theirs);
		const out = [];
		// The customer's order first, then what only the release has. For
		// migrations this is required: wrangler applies only the entries after
		// the deployment's current tag, so a new one must come last.
		const ids = [...o.keys(), ...[...t.keys()].filter((id) => !o.has(id))];
		for (const id of ids) {
			const v = merge3(b.has(id) ? b.get(id) : MISSING, o.has(id) ? o.get(id) : MISSING, t.has(id) ? t.get(id) : MISSING, `${path}[${id}]`, conflicts);
			if (v !== MISSING) out.push(v);
		}
		return out;
	}
	// Both changed it to different things: the customer's value wins.
	conflicts.push({ path, ours: ours === MISSING ? undefined : ours, theirs: theirs === MISSING ? undefined : theirs });
	return ours;
}

// ── writing the result into the release's text ─────────────────────

function lineIndent(text, pos) {
	const lineStart = text.lastIndexOf("\n", pos - 1) + 1;
	return /^[ \t]*/.exec(text.slice(lineStart))[0];
}

/** One indentation step, from the file itself. */
function indentUnit(text) {
	const m = /\n([ \t]+)"/.exec(text);
	return m ? (m[1].startsWith("\t") ? "\t" : m[1]) : "\t";
}

/** JSON for `value`, laid out to sit at `indent`. */
function render(value, indent, unit) {
	const json = JSON.stringify(value, null, unit);
	return json.replace(/\n/g, `\n${indent}`);
}

/** Where the text after `node` continues: the offset just past a following comma, if any. */
function afterComma(text, end) {
	let j = end;
	for (;;) {
		while (j < text.length && /\s/.test(text[j])) j++;
		if (text[j] === "/" && text[j + 1] === "/") {
			while (j < text.length && text[j] !== "\n") j++;
		} else if (text[j] === "/" && text[j + 1] === "*") {
			const end = text.indexOf("*/", j + 2);
			if (end === -1) return null;
			j = end + 2;
		} else break;
	}
	return text[j] === "," ? j + 1 : null;
}

/**
 * Edits that turn the release's text (`node`, parsed from `text`) into one
 * holding `want`. Fine-grained where the structure allows, a whole-value
 * replacement elsewhere.
 */
function edits(text, node, want, unit, out) {
	if (eq(toValue(node), want)) return;
	if (node.type === "object" && isObj(want)) {
		const have = new Map(node.props.map((p) => [p.key, p]));
		// Removing keys rewrites the whole object (comments inside it go); the
		// release adds keys far more often than it drops them.
		if (node.props.some((p) => !(p.key in want))) {
			out.push({ start: node.start, end: node.end, text: render(want, lineIndent(text, node.start), unit) });
			return;
		}
		for (const p of node.props) edits(text, p.value, want[p.key], unit, out);
		const added = Object.keys(want).filter((k) => !have.has(k));
		if (added.length) {
			const last = node.props[node.props.length - 1];
			const indent = last ? lineIndent(text, last.start) : lineIndent(text, node.start) + unit;
			const body = added.map((k) => `${JSON.stringify(k)}: ${render(want[k], indent, unit)}`).join(`,\n${indent}`);
			if (last) {
				const comma = afterComma(text, last.value.end);
				if (comma !== null) out.push({ start: comma, end: comma, text: `\n${indent}${body},` });
				else out.push({ start: last.value.end, end: last.value.end, text: `,\n${indent}${body}` });
			} else {
				out.push({ start: node.start + 1, end: node.end - 1, text: `\n${indent}${body}\n${lineIndent(text, node.start)}` });
			}
		}
		return;
	}
	if (node.type === "array" && Array.isArray(want)) {
		// The release's elements, in order, then new ones at the end.
		const ids = node.items.map((n) => identity(toValue(n)) ?? `value=${stable(toValue(n))}`);
		const wantIds = want.map((v) => identity(v) ?? `value=${stable(v)}`);
		const kept = wantIds.filter((id) => ids.includes(id));
		const inOrder = kept.every((id, k) => k === 0 || ids.indexOf(id) > ids.indexOf(kept[k - 1]));
		const appended = wantIds.slice(kept.length);
		const keptFirst = wantIds.slice(0, kept.length).every((id) => ids.includes(id));
		const unique = new Set(ids).size === ids.length && new Set(wantIds).size === wantIds.length;
		// Kept as they are, in order, with new ones at the end; anything else rewrites the array.
		const noneRemoved = ids.every((id) => wantIds.includes(id));
		if (unique && inOrder && keptFirst && noneRemoved && appended.every((id) => !ids.includes(id)) && node.items.length > 0) {
			node.items.forEach((item, idx) => edits(text, item, want[wantIds.indexOf(ids[idx])], unit, out));
			if (appended.length) {
				const last = node.items[node.items.length - 1];
				const indent = lineIndent(text, last.start);
				const multiline = text.slice(node.start, node.end).includes("\n");
				const sep = multiline ? `,\n${indent}` : ", ";
				const body = want.slice(kept.length).map((v) => render(v, indent, unit)).join(sep);
				const comma = afterComma(text, last.end);
				if (comma !== null) out.push({ start: comma, end: comma, text: `${multiline ? `\n${indent}` : " "}${body},` });
				else out.push({ start: last.end, end: last.end, text: `${sep}${body}` });
			}
			return;
		}
	}
	out.push({ start: node.start, end: node.end, text: render(want, lineIndent(text, node.start), unit) });
}

function applyEdits(text, list) {
	const sorted = [...list].sort((a, b) => b.start - a.start || b.end - a.end);
	let out = text;
	let limit = Infinity;
	for (const e of sorted) {
		if (e.end > limit) throw new Error("wrangler.jsonc: overlapping edits");
		out = out.slice(0, e.start) + e.text + out.slice(e.end);
		limit = e.start;
	}
	return out;
}

// ── safety ─────────────────────────────────────────────────────────

/**
 * Problems that would lose data if deployed: a Durable Object migration the
 * customer's deployment already has, removed or changed; a Durable Object
 * binding's class gone. Returns messages; empty means safe.
 */
export function checkSafe(ours, result) {
	const problems = [];
	const migrations = (cfg) => new Map((Array.isArray(cfg?.migrations) ? cfg.migrations : []).map((m) => [m?.tag, m]));
	const before = migrations(ours);
	const after = migrations(result);
	for (const cfg of [ours, result]) {
		const tags = (cfg?.migrations ?? []).map((m) => m?.tag);
		if (tags.some((tag) => typeof tag !== "string" || !tag.trim()) || new Set(tags).size !== tags.length) {
			problems.push("Durable Object migration tags must be present and unique.");
			break;
		}
	}
	for (const [tag, m] of after) {
		if (!before.has(tag) && (m?.deleted_classes?.length || m?.renamed_classes?.length || m?.transferred_classes?.length)) {
			problems.push(`Durable Object migration "${tag}" deletes, renames or transfers a class. Review it by hand.`);
		}
	}
	for (const [tag, m] of before) {
		if (!after.has(tag)) problems.push(`Durable Object migration "${tag}" would be removed.`);
		else if (!eq(m, after.get(tag))) problems.push(`Durable Object migration "${tag}" would change.`);
	}
	const order = (cfg) => (Array.isArray(cfg?.migrations) ? cfg.migrations.map((m) => m?.tag) : []);
	const kept = order(result).filter((tag) => before.has(tag));
	if (stable(kept) !== stable(order(ours).filter((tag) => after.has(tag)))) problems.push("Durable Object migrations would be reordered.");
	// A new migration placed before one the deployment already ran is never applied.
	const all = order(result);
	const lastOld = all.reduce((at, tag, i) => (before.has(tag) ? i : at), -1);
	for (const tag of all.slice(0, lastOld + 1)) {
		if (!before.has(tag)) problems.push(`Durable Object migration "${tag}" would come before ones this deployment already ran, so it would never be applied.`);
	}
	for (const binding of ours?.durable_objects?.bindings ?? []) {
		const next = result?.durable_objects?.bindings?.filter((b) => b.name === binding.name) ?? [];
		if (next.length !== 1 || ["class_name", "script_name", "environment"].some((key) => next[0][key] !== binding[key])) {
			problems.push(`Durable Object binding "${binding.name}" would be removed or redirected.`);
		}
	}
	for (const [key, field] of [["r2_buckets", "bucket_name"], ["kv_namespaces", "id"], ["vectorize", "index_name"]]) {
		for (const binding of ours?.[key] ?? []) {
			const next = result?.[key]?.filter((b) => b.binding === binding.binding) ?? [];
			if (next.length !== 1 || next[0][field] !== binding[field]) {
				problems.push(`Storage binding "${binding.binding}" would be removed or redirected.`);
			}
		}
	}
	if (ours?.name && result?.name !== ours.name) problems.push(`The Worker name would change from "${ours.name}" to "${result?.name}".`);
	return problems;
}

// ── the merge ──────────────────────────────────────────────────────

/**
 * @param {{ base: string | null, ours: string, theirs: string }} texts
 *   `base` is null when the release the copy came from is not known: every
 *   value the customer's file has then counts as theirs to keep.
 * @returns {{ text: string, value: unknown, conflicts: {path: string, ours: unknown, theirs: unknown}[], problems: string[] }}
 */
/** Durable Object migration tags the merged config has and this copy's does not. */
export function newMigrationTags(oursText, mergedText) {
	const tags = (text) => {
		try {
			const cfg = parseJsonc(text);
			return Array.isArray(cfg?.migrations) ? cfg.migrations.map((m) => m?.tag).filter((t) => typeof t === "string") : [];
		} catch {
			return [];
		}
	};
	const have = new Set(tags(oursText));
	return tags(mergedText).filter((t) => !have.has(t));
}

export function mergeWrangler({ base, ours, theirs }) {
	const o = parseJsonc(ours);
	const tTree = parseJsoncTree(theirs);
	const t = toValue(tTree);
	const b = base === null ? MISSING : parseJsonc(base);
	const conflicts = [];
	let value;
	if (b === MISSING) {
		// No base: keep the customer's values, add what only the release has,
		// and list every value where the two differ, so the customer can check.
		value = overlay(o, t, "", conflicts);
	} else {
		value = merge3(b, o, t, "$", conflicts);
	}
	// The Worker name is never changed by an update: Email Routing rules and
	// Durable Object data are tied to it.
	if (isObj(o) && typeof o.name === "string" && isObj(value) && value.name !== o.name) {
		if (!conflicts.some((c) => c.path === "$.name")) conflicts.push({ path: "$.name", ours: o.name, theirs: value.name });
		value = { ...value, name: o.name };
	}
	const list = [];
	edits(theirs, tTree, value, indentUnit(theirs), list);
	const text = applyEdits(theirs, list);
	const reparsed = parseJsonc(text);
	if (!eq(reparsed, value)) throw new Error("wrangler.jsonc: the merged file does not read back as the merged value");
	const problems = checkSafe(o, value);
	// A customer's tag may collide with a newly shipped one. Keeping theirs
	// silently skips the release's class creation even if the merge looks clean.
	for (const migration of t.migrations ?? []) {
		if (!value.migrations?.some((m) => eq(m, migration))) {
			problems.push(`Required migration "${migration.tag}" is missing or conflicts with a local migration.`);
		}
	}
	return { text, value, conflicts, problems };
}

/**
 * Without a base: the customer's values win, keyed array elements are matched
 * by identity, and what only the release has is added. Nothing the customer
 * has is removed. The one value taken from the release is
 * `compatibility_date`, because the release's code is written for it. Every
 * value where the two differ is pushed onto `conflicts`, so the pull request
 * lists it.
 */
function overlay(ours, theirs, path = "", conflicts = []) {
	const at = path || "$";
	if (isObj(ours) && isObj(theirs)) {
		const out = {};
		for (const k of [...Object.keys(theirs), ...Object.keys(ours).filter((k) => !(k in theirs))]) {
			const sub = path ? `${path}.${k}` : k;
			out[k] = k in ours ? (k in theirs ? overlay(ours[k], theirs[k], sub, conflicts) : ours[k]) : theirs[k];
		}
		return out;
	}
	if (eq(ours, theirs)) return theirs;
	// The release sets the runtime it was tested on; the old date is reported.
	if (path === "compatibility_date") {
		conflicts.push({ path: `$.${path}`, ours, theirs, kept: "release" });
		return theirs;
	}
	if (Array.isArray(ours) && Array.isArray(theirs) && [...ours, ...theirs].every((v) => identity(v) !== null)) {
		const o = keyed(ours);
		const t = keyed(theirs);
		// The customer's order first (see merge3), then what only the release has.
		return [
			...[...o.keys()].map((id) => (t.has(id) ? overlay(o.get(id), t.get(id), `${path}[${id}]`, conflicts) : o.get(id))),
			...[...t.keys()].filter((id) => !o.has(id)).map((id) => t.get(id)),
		];
	}
	if (Array.isArray(ours) && Array.isArray(theirs) && path === "compatibility_flags") {
		// Flags: the customer's, plus the release's new ones.
		return [...ours, ...theirs.filter((v) => !ours.some((x) => eq(x, v)))];
	}
	// Anything else (cron schedules, lists, plain values): the customer's, listed.
	conflicts.push({ path: path ? `$.${path}` : at, ours, theirs });
	return ours;
}

/**
 * package.json, when git's merge by lines stops on it. The deploy writes the
 * project's name into the file, on the line beside the version that every
 * release changes, so a copy whose name was changed in the deploy form
 * overlaps every release by lines and none by value. Merged like
 * wrangler.jsonc: by value, written into the release's text.
 *
 * @param {{ base: string | null, ours: string | null, theirs: string | null }} texts
 * @returns {string | null} the merged file, or null when a value was changed
 *   by both sides (or a side is missing or isn't JSON): that stays a conflict.
 */
export function mergePackageJson({ base, ours, theirs }) {
	if (base === null || ours === null || theirs === null) return null;
	try {
		const tTree = parseJsoncTree(theirs);
		const conflicts = [];
		const value = merge3(parseJsonc(base), parseJsonc(ours), toValue(tTree), "$", conflicts);
		if (conflicts.length || !isObj(value)) return null;
		const list = [];
		edits(theirs, tTree, value, indentUnit(theirs), list);
		const text = applyEdits(theirs, list);
		return eq(parseJsonc(text), value) ? text : null;
	} catch {
		return null;
	}
}

/** How many values differ between two parsed files. Keyed array elements are matched by identity, as the merge matches them. */
function valueDistance(a, b) {
	if (eq(a, b)) return 0;
	const allKeyed = (v) => Array.isArray(v) && v.every((x) => identity(x) !== null);
	let x;
	let y;
	if (isObj(a) && isObj(b)) {
		x = new Map(Object.entries(a));
		y = new Map(Object.entries(b));
	} else if (allKeyed(a) && allKeyed(b)) {
		x = keyed(a);
		y = keyed(b);
	} else return 1;
	let n = 0;
	for (const k of new Set([...x.keys(), ...y.keys()])) n += x.has(k) && y.has(k) ? valueDistance(x.get(k), y.get(k)) : 1;
	return n;
}

// ── versions ───────────────────────────────────────────────────────

export function parseVersion(v) {
	const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(v ?? "").trim());
	return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

export function compareVersions(a, b) {
	const x = parseVersion(a);
	const y = parseVersion(b);
	if (!x || !y) throw new Error(`not a version: ${!x ? a : b}`);
	for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
	return 0;
}

// ── git ────────────────────────────────────────────────────────────

function makeGit(cwd, env = {}) {
	const run = (args, opts = {}) => {
		const res = spawnSync("git", args, {
			cwd,
			encoding: "utf8",
			maxBuffer: 1 << 28,
			input: opts.input,
			env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...env, ...(opts.env ?? {}) },
		});
		if (res.error) throw res.error;
		if (res.status !== 0 && !opts.allowFail) {
			throw new Error(`git ${args.join(" ")} failed: ${(res.stderr || res.stdout).trim()}`);
		}
		return opts.allowFail ? res : res.stdout.replace(/\n$/, "");
	};
	return run;
}

/** Release tags on the upstream, newest first, as { version, tag, sha }. */
export function listReleases(git, upstream) {
	const out = git(["ls-remote", "--tags", "--refs", upstream, "refs/tags/v*"]);
	const releases = [];
	for (const line of out.split("\n")) {
		const [sha, ref] = line.split("\t");
		const tag = ref?.replace("refs/tags/", "");
		// Tags before 1.0.0 (v0.0.1 was a CLI-only build) are not app releases.
		if (!sha || !tag || !TAG_RE.test(tag) || compareVersions(tag, FIRST_RELEASE) < 0) continue;
		releases.push({ version: tag.slice(1), tag, sha });
	}
	return releases.sort((a, b) => compareVersions(b.version, a.version));
}

/**
 * The files the Deploy button writes into a copy. It puts the Worker name,
 * resource ids and bucket names into wrangler.jsonc, and the project's name
 * into package.json when the deploy form changed it. Every other file,
 * README.md included, arrives as the public commit has it.
 */
const DEPLOY_WRITES = [CONFIG, PACKAGE];

/** Most files outside DEPLOY_WRITES that may differ for a copy to count as made from a public commit. */
const MAX_BASE_DRIFT = 5;

/**
 * The public commit a copy without a release version was made from, so its
 * own edits can still be carried over:
 *   - a clone of the public repository shares its history: the merge base;
 *   - a Deploy-button copy starts as one new commit holding a public commit's
 *     files, with the deploy's edits to DEPLOY_WRITES: the public commit
 *     whose files differ least from that first commit.
 */
function findBase(git, upstream, head, targetRev) {
	const mb = git(["merge-base", head, targetRev], { allowFail: true });
	if (mb.status === 0 && mb.stdout.trim()) return { rev: mb.stdout.trim(), note: null };
	const fetched = git(["fetch", "--quiet", "--no-tags", upstream, "+refs/heads/main:refs/cloudmail-releases/main"], { allowFail: true });
	if (fetched.status !== 0) return null;
	// With no shared history, match the copy's files against public commits.
	// Against what it holds now first: a copy upgraded by hand before releases
	// had numbers holds a newer public tree than its first commit. Against its
	// first commit second, for a copy with many edits of its own.
	const roots = git(["rev-list", "--max-parents=0", head]).split("\n").filter(Boolean);
	const root = roots[roots.length - 1];
	const candidates = git(["rev-list", "--first-parent", "--max-count=500", "refs/cloudmail-releases/main"]).split("\n").filter(Boolean);
	const read = (rev, path) => {
		const res = git(["show", `${rev}:${path}`], { allowFail: true });
		return res.status === 0 ? res.stdout : null;
	};
	// How far a public commit's DEPLOY_WRITES are from the copy's, in values.
	const deployDistance = (rev, tree) => {
		let n = 0;
		for (const path of DEPLOY_WRITES) {
			const theirs = read(rev, path);
			const ours = read(tree, path);
			if (theirs === ours) continue;
			try {
				n += valueDistance(parseJsonc(theirs ?? "null"), parseJsonc(ours ?? "null"));
			} catch {
				n += 1;
			}
		}
		return n;
	};
	const closest = (tree) => {
		const seen = [];
		let least = Infinity;
		for (const c of candidates) {
			const n = git(["diff", "--name-only", "--no-renames", c, tree, "--", ".", ...DEPLOY_WRITES.map((p) => `:(exclude)${p}`)]).split("\n").filter(Boolean).length;
			if (least === 0 && n > 0) break;
			least = Math.min(least, n);
			seen.push({ rev: c, n });
		}
		if (least > MAX_BASE_DRIFT) return null;
		// Public commits that differ only in DEPLOY_WRITES tie here. The copy
		// was made from the one whose values in those files are closest to its
		// own: the deploy's edits count the same against each of them, and a
		// sync's change counts against every commit but the one the copy came
		// from. So a sync made after the copy is not taken as its base (that
		// would hide the sync's change from the merge), and a copy made from
		// that sync doesn't have the sync's change read as the customer's own.
		// When that ties too, the oldest wins.
		const tied = seen.filter((s) => s.n === least);
		let best = null;
		for (const s of tied) {
			const d = tied.length > 1 ? deployDistance(s.rev, tree) : 0;
			if (!best || d <= best.d) best = { ...s, d };
		}
		return best;
	};
	// Of the two matches, the newer one is the copy's starting point: a copy
	// upgraded by hand matches a newer commit by what it holds now, while the
	// customer's own edits can tie older commits against HEAD.
	const byHead = closest(head);
	const byRoot = closest(root);
	const newer = (a, b) => git(["merge-base", "--is-ancestor", a.rev, b.rev], { allowFail: true }).status === 0 ? b : a;
	const best = byHead && byRoot ? newer(byHead, byRoot) : byHead ?? byRoot;
	return best ? { rev: best.rev, note: null } : null;
}

/** A path's entry in a tree ("mode type sha"), or "" when the tree has no such path. */
function entryAt(git, rev, path) {
	const res = git(["ls-tree", rev, "--", path], { allowFail: true });
	return res.status === 0 ? res.stdout.trim().split("\t")[0] : "";
}

/**
 * Workflow files an earlier update left as they were (`--keep-workflows`),
 * still unchanged since: path -> true. That update recorded the release as
 * merged, so without this the old file would look like the customer's own
 * edit from then on and never be replaced. A file the copy still lacks counts
 * as unchanged too. VENDOR_WORKFLOWS are never due: older updaters kept and
 * recorded them like any other workflow file.
 */
function pendingWorkflows(git, head) {
	const out = new Map();
	const log = git(["log", "--format=%H%x00%B%x01", "-E", "--grep=^Kept-workflow: ", head], { allowFail: true });
	if (log.status !== 0) return out;
	for (const entry of log.stdout.split("\x01")) {
		const [sha, body = ""] = entry.trim().split("\x00");
		if (!sha) continue;
		for (const m of body.matchAll(/^Kept-workflow: (\S+)$/gm)) {
			const path = m[1];
			if (out.has(path) || vendorOnly(path)) continue; // the newest update that kept it decides
			out.set(path, entryAt(git, sha, path) === entryAt(git, head, path));
		}
	}
	for (const [p, same] of out) if (!same) out.delete(p);
	return out;
}

/**
 * Who the updater's commits are by, and when: dated like the release, so
 * preparing the same update twice makes the same commit. Works where git has
 * no user configured (CI runners, a fresh machine).
 */
function updaterIdentity(date) {
	return {
		env: {
			GIT_AUTHOR_DATE: date,
			GIT_COMMITTER_DATE: date,
			GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME || "cloudmail updater",
			GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL || "updater@cloudmail.invalid",
			GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME || "cloudmail updater",
			GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL || "updater@cloudmail.invalid",
		},
	};
}

/** Refuse to move an update branch that holds commits the new one doesn't contain. */
function guardBranch(git, branch, commit) {
	const existing = git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { allowFail: true });
	const sha = existing.status === 0 ? existing.stdout.trim() : "";
	if (!sha || sha === commit) return;
	if (git(["merge-base", "--is-ancestor", sha, commit], { allowFail: true }).status === 0) return;
	// A subject survives an amend. Only replace the exact tip we prepared.
	const prior = git(["rev-parse", "--verify", "--quiet", `refs/cloudmail-prepared/${branch}`], { allowFail: true });
	if (prior.status === 0 && prior.stdout.trim() === sha) return;
	throw new Error(`Branch ${branch} already exists with commits this update doesn't contain. Merge it, or delete it (git branch -D ${branch}), then run the update again.`);
}

function readJsonAt(git, rev, path) {
	const res = git(["show", `${rev}:${path}`], { allowFail: true });
	if (res.status !== 0) return null;
	try {
		return JSON.parse(res.stdout);
	} catch {
		return null;
	}
}

// ── the update ─────────────────────────────────────────────────────

/**
 * @param {object} opts
 * @param {string} opts.cwd          the customer's checkout
 * @param {string} [opts.upstream]   git URL or path of the public repository
 * @param {string} [opts.to]         a version; default the newest release
 * @param {boolean} [opts.check]     only report
 * @param {string} [opts.branchPrefix]
 */
export function runUpdate({ cwd, upstream = DEFAULT_UPSTREAM, to, check = false, keepWorkflows = false, skip = [], branchPrefix = "cloudmail-update/" }) {
	const git = makeGit(cwd);
	// `git merge-tree --write-tree --merge-base` is from git 2.40 (March 2023).
	const gv = /(\d+)\.(\d+)/.exec(git(["--version"]));
	if (gv && (Number(gv[1]) < 2 || (Number(gv[1]) === 2 && Number(gv[2]) < 40))) {
		throw new Error(`The updater needs git 2.40 or newer; this is ${gv[0]}.`);
	}
	const root = git(["rev-parse", "--show-toplevel"]);
	const g = makeGit(root);
	if (g(["status", "--porcelain", "--untracked-files=no"]).trim() && !check) {
		throw new Error("This checkout has uncommitted changes. Commit or put them aside first.");
	}
	const head = g(["rev-parse", "HEAD"]);
	const pkg = readJsonAt(g, head, "package.json");
	if (!pkg || (pkg.version !== undefined && !parseVersion(pkg.version))) throw new Error("Invalid package.json or version in the current checkout.");
	// Copies made before releases had numbers carry no version: treat them as
	// older than every release, with no known base.
	const current = parseVersion(pkg?.version) ? pkg.version : "0.0.0";

	const all = listReleases(g, upstream);
	if (!all.length) throw new Error(`No releases found at ${upstream}.`);
	// Skipped releases are never a target (a release rolled back from stays
	// rolled back). They still count as a base, for a copy that runs one.
	const skipped = (v) => skip.some((x) => parseVersion(x) && compareVersions(x, v) === 0);
	const releases = all.filter((r) => !skipped(r.version));
	if (!releases.length) {
		return { current, latest: all[0].version, target: null, updateAvailable: false, status: "up_to_date", conflicts: [], configConflicts: [], problems: [], carried: [], workflowsKept: [], workflowsLeft: [], notes: ["Every release is in the skip list."] };
	}
	const target = to ? releases.find((r) => compareVersions(r.version, to) === 0) : releases[0];
	if (!target) throw new Error(`Release ${to} not found at ${upstream}. Newest: ${releases[0].version}.`);
	const base = all.find((r) => compareVersions(r.version, current) === 0) ?? null;

	const result = {
		current,
		latest: releases[0].version,
		target: target.version,
		upstream,
		updateAvailable: compareVersions(target.version, current) > 0,
		branch: null,
		commit: null,
		conflicts: [],
		configConflicts: [],
		problems: [],
		carried: [],
		// Always empty. The workflow file in a copy stops automatic merging for
		// any path listed here, and the workflow can never replace itself, so a
		// path here would stop that copy for good.
		workflowsKept: [],
		// Workflow files this run left as the copy has them (--keep-workflows).
		workflowsLeft: [],
		notes: [],
	};
	if (!result.updateAvailable) {
		const done = { ...result, status: compareVersions(target.version, current) < 0 ? "newer_than_release" : "up_to_date" };
		// Workflow files an earlier update had to leave behind: bring the
		// release's version in now, where this run can write them.
		const pending = pendingWorkflows(g, head);
		if (!pending.size || !base) return done;
		if (keepWorkflows || check) {
			return { ...done, notes: [`Workflow files the ${current} update left behind are still due: ${[...pending.keys()].map((p) => `\`${p}\``).join(", ")}. Run \`npm run update\` on your computer to bring them in.`] };
		}
		g(["fetch", "--quiet", "--no-tags", upstream, `+refs/tags/${base.tag}:refs/cloudmail-releases/${base.tag}`]);
		const relRev = g(["rev-parse", `refs/cloudmail-releases/${base.tag}^{commit}`]);
		const tmp = mkdtempSync(join(tmpdir(), "cloudmail-update-"));
		let tree;
		try {
			const idx = { env: { GIT_INDEX_FILE: join(tmp, "index") } };
			g(["read-tree", head], idx);
			for (const path of pending.keys()) {
				const rel = g(["ls-tree", relRev, "--", path]);
				if (rel) {
					const [mode, , sha] = rel.split(/\s+/);
					g(["update-index", "--add", "--cacheinfo", `${mode},${sha},${path}`], idx);
				} else g(["update-index", "--force-remove", "--", path], idx);
			}
			tree = g(["write-tree"], idx);
		} finally {
			rmSync(tmp, { recursive: true, force: true });
		}
		if (tree === g(["rev-parse", `${head}^{tree}`])) return done;
		const msg = `Bring in the workflow files cloudmail ${current} changed\n\nThe ${current} update left these as they were:\n${[...pending.keys()].map((p) => `  ${p}`).join("\n")}\n`;
		const commit = g(["commit-tree", tree, "-p", head, "-F", "-"], { ...updaterIdentity(g(["log", "-1", "--format=%cI", relRev])), input: msg });
		const branch = `${branchPrefix}${base.tag}-workflows`;
		guardBranch(g, branch, commit);
		g(["branch", "--force", branch, commit]);
		g(["update-ref", `refs/cloudmail-prepared/${branch}`, commit]);
		return { ...result, status: "updated", target: current, branch, commit, workflowsBrought: [...pending.keys()] };
	}
	if (check) return { ...result, status: "available" };

	// Fetch the releases we need.
	// A tag that moved between listing and fetching is a stop, reported like any other.
	const fetchRef = ({ tag, sha }) => {
		const ref = `refs/cloudmail-releases/${tag}`;
		g(["fetch", "--quiet", "--no-tags", upstream, `+refs/tags/${tag}:${ref}`]);
		return g(["rev-parse", ref]) === sha ? null : `Tag ${tag} changed while updating. Check the release before retrying.`;
	};
	const moved = [fetchRef(target), base ? fetchRef(base) : null].filter(Boolean);
	if (moved.length) return { ...result, status: "unsafe", problems: moved };
	// Release tags are annotated: work with the commits they point at.
	const targetRev = g(["rev-parse", `refs/cloudmail-releases/${target.tag}^{commit}`]);
	// The base is the public commit this copy last took: what the customer
	// changed is the difference from it. A copy that was updated before has it
	// as a parent (merge base). A Deploy-button copy was made from whatever the
	// public main held that day, often a sync after the tag of the version it
	// carries, so the tag alone is not enough: look for the closest public
	// commit first and use the tag only when that finds nothing.
	let baseRev = null;
	const found = findBase(g, upstream, head, targetRev);
	const tagRev = base ? g(["rev-parse", `refs/cloudmail-releases/${base.tag}^{commit}`]) : null;
	// The newer of the two wins. A squash-merged update PR drops the release
	// parent, so for a Deploy-button copy findBase can only match the copy's
	// first commit: older than the release the copy now runs, whose tag is the
	// better base. A copy made from a sync after its tag has it the other way.
	const isAncestor = (a, b) => g(["merge-base", "--is-ancestor", a, b], { allowFail: true }).status === 0;
	if (found && tagRev && found.rev !== tagRev && isAncestor(found.rev, tagRev)) {
		baseRev = tagRev;
	} else if (found) {
		baseRev = found.rev;
	} else if (tagRev) {
		baseRev = tagRev;
	} else {
		return { ...result, status: "unsafe", problems: ["Cannot identify this copy’s starting point. Compare your changes with the release by hand before upgrading."] };
	}

	// Workflow files an earlier update had to leave behind: the release's
	// version is due (and kept again below when this run can't write them).
	const pending = pendingWorkflows(g, head);

	const show = (rev, path = CONFIG) => {
		const res = g(["show", `${rev}:${path}`], { allowFail: true });
		return res.status === 0 ? res.stdout : null;
	};

	// 1. Every file but wrangler.jsonc: a three-way merge of trees.
	let tree;
	let packageText = null;
	if (baseRev) {
		const res = g(["merge-tree", "--write-tree", "--name-only", "--no-messages", `--merge-base=${baseRev}`, head, targetRev], { allowFail: true });
		const lines = res.stdout.trim().split("\n");
		tree = lines[0];
		// Kept and vendor-only workflow files are put back from HEAD below, and
		// pending ones are taken from the release, so their conflicts don't count.
		let conflicted = lines
			.slice(1)
			.filter(Boolean)
			.filter((p) => p !== CONFIG && !pending.has(p) && !vendorOnly(p) && !(keepWorkflows && p.startsWith(`${WORKFLOWS}/`)));
		// package.json that overlaps by lines only (the deploy's name beside the
		// release's version) is settled by value.
		if (conflicted.includes(PACKAGE)) {
			packageText = mergePackageJson({ base: show(baseRev, PACKAGE), ours: show(head, PACKAGE), theirs: show(targetRev, PACKAGE) });
			if (packageText !== null) conflicted = conflicted.filter((p) => p !== PACKAGE);
		}
		if (res.status === 1 && conflicted.length) {
			return { ...result, status: "conflicts", conflicts: [...new Set(conflicted)] };
		}
		if (res.status !== 0 && res.status !== 1) throw new Error(`git merge-tree failed: ${res.stderr.trim()}`);
		// Which of the customer's own edits were carried over.
		const mine = g(["diff", "--name-only", "--no-renames", baseRev, head]).split("\n").filter(Boolean);
		result.carried = mine.filter((p) => p !== CONFIG && p !== "package.json" && p !== "package-lock.json" && !pending.has(p) && !vendorOnly(p));
	} else {
		tree = g(["rev-parse", `${targetRev}^{tree}`]);
	}

	// 2. wrangler.jsonc: merged by value.
	const ours = show(head);
	if (!ours) return { ...result, status: "unsafe", problems: ["This checkout has no wrangler.jsonc. Check your deployment configuration before updating."] };
	const theirs = show(targetRev);
	if (!theirs) throw new Error(`Release ${target.version} has no ${CONFIG}.`);
	let configText = theirs;
	if (ours) {
		const merged = mergeWrangler({ base: baseRev ? show(baseRev) : null, ours, theirs });
		result.configConflicts = merged.conflicts;
		result.problems = merged.problems;
		configText = merged.text;
	}
	if (result.problems.length) return { ...result, status: "unsafe" };
	const addedMigrations = newMigrationTags(ours, configText);
	if (addedMigrations.length) {
		result.notes.push(
			`This update adds a Durable Object migration (${addedMigrations.map((t) => `\`${t}\``).join(", ")}). ` +
				"The Workers Builds preview check on this pull request fails, because Cloudflare cannot upload a preview version that carries a migration (error 10211). " +
				"The deploy after merging applies it, so merging is safe. Once it is deployed, the Worker cannot be rolled back to a version from before it.",
		);
	}

	// Put the merged config into the tree through a throwaway index.
	const tmp = mkdtempSync(join(tmpdir(), "cloudmail-update-"));
	try {
		const idx = { env: { GIT_INDEX_FILE: join(tmp, "index") } };
		g(["read-tree", tree], idx);
		const blob = g(["hash-object", "-w", "--stdin"], { input: configText });
		g(["update-index", "--add", "--cacheinfo", `100644,${blob},${CONFIG}`], idx);
		if (packageText !== null) {
			const pkgBlob = g(["hash-object", "-w", "--stdin"], { input: packageText });
			g(["update-index", "--add", "--cacheinfo", `100644,${pkgBlob},${PACKAGE}`], idx);
		}
		for (const path of pending.keys()) {
			const rel = g(["ls-tree", targetRev, "--", path]);
			if (rel) {
				const [mode, , sha] = rel.split(/\s+/);
				g(["update-index", "--add", "--cacheinfo", `${mode},${sha},${path}`], idx);
			} else g(["update-index", "--force-remove", "--", path], idx);
		}
		// Back to what the copy has: its own file, or no file.
		const putBack = (path) => {
			const mine = g(["ls-tree", head, "--", path]);
			if (mine) {
				const [mode, , sha] = mine.split(/\s+/);
				g(["update-index", "--add", "--cacheinfo", `${mode},${sha},${path}`], idx);
			} else g(["update-index", "--force-remove", "--", path], idx);
		};
		for (const path of VENDOR_WORKFLOWS) putBack(path);
		if (keepWorkflows) {
			const changed = g(["diff-index", "--cached", "--name-only", "--no-renames", head, "--", WORKFLOWS], idx).split("\n").filter(Boolean);
			for (const path of changed) putBack(path);
			result.workflowsLeft = changed;
			if (changed.length) {
				// Old workflow files keep working with new releases (they only call
				// scripts/update.mjs and scripts/release-notes.mjs), so this is a
				// note and never a reason to wait. The trailer lines are repeated
				// here because the workflow puts notes in the pull request's
				// description, which a squash merge may use as the commit message.
				const names = changed.map((p) => `\`${p}\``).join(", ");
				const one = changed.length === 1;
				result.notes.push(
					`${names} ${one ? "stays as it is" : "stay as they are"} in this update: GitHub doesn't let the update workflow change workflow files. Nothing stops working. To bring in the release's ${one ? "version" : "versions"}, run \`npm run update\` on your computer once after merging.\n\n${changed.map((p) => `Kept-workflow: ${p}`).join("\n")}`,
				);
			}
		}
		tree = g(["write-tree"], idx);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}

	if (readJsonAt(g, targetRev, PACKAGE)?.version !== target.version || readJsonAt(g, tree, PACKAGE)?.version !== target.version) {
		return { ...result, status: "unsafe", problems: ["The tag, release and merged package versions must match."] };
	}

	// 3. A commit with both parents, on its own branch.
	const message = [
		`Update cloudmail to ${target.version}`,
		"",
		`From ${current}. Release notes: ${upstream.replace(/\.git$/, "")}/releases/tag/${target.tag}`,
		...(result.carried.length ? ["", "Your changes carried over:", ...result.carried.map((p) => `  ${p}`)] : []),
		...(result.configConflicts.length
			? ["", "wrangler.jsonc values where yours and the release's differ (yours kept unless marked):", ...result.configConflicts.map((c) => `  ${c.path}${c.kept === "release" ? " (release's kept)" : ""}`)]
			: []),
		// Workflow files left as they were: a later run that can write them brings the release's in.
		...(result.workflowsLeft.length ? ["", ...result.workflowsLeft.map((p) => `Kept-workflow: ${p}`)] : []),
		// The update workflow marks its own commits, so it can tell them from
		// anyone else's on the same branch (a local `npm run update` included).
		...(process.env.CLOUDMAIL_UPDATE_WORKFLOW === "1" ? ["", "Prepared-by: cloudmail-update workflow"] : []),
	].join("\n");
	// Dated like the release, so preparing the same update twice on the same
	// branch makes the same commit and a scheduled run pushes nothing new.
	const commitEnv = updaterIdentity(g(["log", "-1", "--format=%cI", targetRev]));
	const commit = g(["commit-tree", tree, "-p", head, "-p", targetRev, "-F", "-"], { ...commitEnv, input: message });
	const branch = `${branchPrefix}${target.tag}`;
	guardBranch(g, branch, commit);
	g(["branch", "--force", branch, commit]);
	g(["update-ref", `refs/cloudmail-prepared/${branch}`, commit]);
	return { ...result, status: "updated", branch, commit };
}

// ── command line ───────────────────────────────────────────────────

function parseArgs(argv) {
	const opts = { check: false, keepWorkflows: false, skip: (process.env.CLOUDMAIL_SKIP_VERSIONS || "").split(","), json: false, to: undefined, upstream: process.env.CLOUDMAIL_UPSTREAM || DEFAULT_UPSTREAM };
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--check") opts.check = true;
		else if (a === "--keep-workflows") opts.keepWorkflows = true;
		else if (a === "--skip") opts.skip.push(...String(argv[++i] ?? "").split(","));
		else if (a.startsWith("--skip=")) opts.skip.push(...a.slice(7).split(","));
		else if (a === "--json") opts.json = true;
		else if (a === "--to") opts.to = argv[++i];
		else if (a.startsWith("--to=")) opts.to = a.slice(5);
		else if (a === "--upstream") opts.upstream = argv[++i];
		else if (a.startsWith("--upstream=")) opts.upstream = a.slice(11);
		else if (a === "-h" || a === "--help") {
			console.log("usage: npm run update -- [--check] [--to X.Y.Z] [--skip X.Y.Z,...] [--keep-workflows] [--json] [--upstream <git url>]");
			process.exit(0);
		} else throw new Error(`unknown argument: ${a}`);
	}
	if (opts.to !== undefined && !parseVersion(opts.to)) throw new Error(`--to needs a version like 1.2.3, got ${opts.to}`);
	return opts;
}

function report(r) {
	const lines = [];
	switch (r.status) {
		case "up_to_date":
			lines.push(`cloudmail ${r.current} is the newest release.`);
			break;
		case "newer_than_release":
			lines.push(`This copy (${r.current}) is newer than release ${r.target}. Nothing to do.`);
			break;
		case "available":
			lines.push(`cloudmail ${r.target} is available (you run ${r.current}). Run \`npm run update\` to prepare it.`);
			break;
		case "conflicts":
			lines.push(`Your changes to these files overlap the ${r.target} release, so nothing was written:`);
			lines.push(...r.conflicts.map((p) => `  ${p}`));
			lines.push("Undo your change to them (or apply it again after updating), then run the update again.");
			break;
		case "unsafe":
			lines.push(`Updating to ${r.target} was stopped, because the result could not be verified:`);
			lines.push(...r.problems.map((p) => `  ${p}`));
			lines.push("Nothing was written. Ask on https://github.com/cloudmail-hq/cloudmail/discussions before going on.");
			break;
		case "updated":
			lines.push(
				r.workflowsBrought
					? `Prepared the workflow files cloudmail ${r.target} changed (${r.workflowsBrought.join(", ")}) on branch ${r.branch}.`
					: `Prepared cloudmail ${r.target} (from ${r.current}) on branch ${r.branch}.`,
			);
			if (r.carried.length) lines.push(`Your changes carried over: ${r.carried.join(", ")}.`);
			if (r.configConflicts.length) {
				lines.push("wrangler.jsonc values where yours and the release's differ (yours kept unless marked):");
				lines.push(...r.configConflicts.map((c) => `  ${c.path}${c.kept === "release" ? " (release's kept)" : ""}`));
			}
			lines.push("Next: read the release notes, then merge the branch into the branch Workers Builds deploys:");
			lines.push(`  git merge ${r.branch} && git push`);
			break;
	}
	lines.push(...r.notes);
	return lines.join("\n");
}

const EXIT = { up_to_date: 0, newer_than_release: 0, updated: 0, available: 10, conflicts: 2, unsafe: 3 };

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
	let opts;
	try {
		opts = parseArgs(process.argv.slice(2));
		opts.skip = opts.skip.map((v) => v.trim().replace(/^v/, "")).filter(Boolean);
		for (const v of opts.skip) if (!parseVersion(v)) throw new Error(`--skip needs versions like 1.2.3, got ${v}`);
		const r = runUpdate({ cwd: process.cwd(), upstream: opts.upstream, to: opts.to, check: opts.check, keepWorkflows: opts.keepWorkflows, skip: opts.skip });
		// Config values can contain secrets. Reports and PRs need only their paths.
		r.configConflicts = r.configConflicts.map(({ path, kept }) => ({ path, kept }));
		console.log(opts.json ? JSON.stringify(r, null, 2) : report(r));
		process.exit(EXIT[r.status] ?? 1);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		if (opts?.json) console.log(JSON.stringify({ status: "error", error: message }));
		else console.error(message);
		process.exit(1);
	}
}

export { report };

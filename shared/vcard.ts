/**
 * vCard 3.0 and 4.0 (RFC 6350, RFC 2426): reading, editing and writing.
 *
 * The stored vCard text is the source of truth for a contact. A client such as
 * Apple Contacts writes properties this app never shows (`X-ABLabel`, photos,
 * related names, grouped `item1.` labels), and every one of them has to come
 * back unchanged when that client syncs again. So a card is kept as a list of
 * content lines; the fields the app shows (name, addresses, phones) are read
 * out of it, and an edit replaces only the lines it is about.
 *
 * Tolerant like ./icalendar.ts: malformed input yields what could be read.
 * Pure module, no Worker imports; the browser uses it too.
 */

import { unfoldLines } from "./icalendar";

export interface VCardLine {
	/** `item1` in `item1.EMAIL`, upper-cased; empty when ungrouped. */
	group: string;
	/** The group and name as the card spelled them (`item1.X-ABLabel`), for writing back. */
	rawName?: string;
	/** Property name, upper-cased. */
	name: string;
	/**
	 * Parameters in order. A bare vCard 2.1 parameter (`TEL;WORK:`) is kept as
	 * `["TYPE", "WORK"]`, which is what it means.
	 */
	params: [string, string][];
	/** The raw value: TEXT stays escaped. */
	value: string;
}

export interface VCard {
	version: string;
	lines: VCardLine[];
}

/** Split a line at its first colon outside quotes. */
function splitLine(line: string): { head: string; value: string } | null {
	let quoted = false;
	for (let i = 0; i < line.length; i += 1) {
		const ch = line[i];
		if (ch === '"') quoted = !quoted;
		else if (ch === ":" && !quoted) return { head: line.slice(0, i), value: line.slice(i + 1) };
	}
	return null;
}

function parseHead(head: string): { group: string; name: string; rawName: string; params: [string, string][] } | null {
	const segments: string[] = [];
	let current = "";
	let quoted = false;
	for (const ch of head) {
		if (ch === '"') {
			quoted = !quoted;
			continue;
		}
		if (ch === ";" && !quoted) {
			segments.push(current);
			current = "";
			continue;
		}
		current += ch;
	}
	segments.push(current);
	const first = (segments.shift() ?? "").trim();
	if (!first) return null;
	const dot = first.lastIndexOf(".");
	const group = dot > 0 ? first.slice(0, dot).toUpperCase() : "";
	const name = (dot > 0 ? first.slice(dot + 1) : first).toUpperCase();
	if (!/^[A-Z0-9-]+$/.test(name)) return null;
	const params: [string, string][] = [];
	for (const seg of segments) {
		const eq = seg.indexOf("=");
		if (eq <= 0) {
			const bare = seg.trim();
			if (bare) params.push(["TYPE", bare]);
			continue;
		}
		params.push([seg.slice(0, eq).trim().toUpperCase(), seg.slice(eq + 1).trim()]);
	}
	return { group, name, rawName: first, params };
}

/**
 * vCard 2.1 lets a quoted-printable value continue with a soft line break
 * (`=` at the end of the line). Join those first, before unfolding. Only a
 * line whose parameters say QUOTED-PRINTABLE continues this way: a base64
 * photo or a URL may end in `=` too, and the line after it is a property of
 * its own.
 */
function joinSoftBreaks(text: string): string {
	const lines = text.split(/\r?\n/);
	const out: string[] = [];
	for (let i = 0; i < lines.length; i += 1) {
		let line = lines[i]!;
		const colon = line.indexOf(":");
		const qp = colon > 0 && /QUOTED-PRINTABLE/i.test(line.slice(0, colon));
		while (qp && line.endsWith("=") && i + 1 < lines.length) {
			line = line.slice(0, -1) + lines[i + 1]!;
			i += 1;
		}
		out.push(line);
	}
	return out.join("\r\n");
}

/** Decode a quoted-printable value (vCard 2.1 `ENCODING=QUOTED-PRINTABLE`) as UTF-8 or Latin-1. */
function decodeQuotedPrintable(value: string, charset: string): string {
	const bytes: number[] = [];
	for (let i = 0; i < value.length; i += 1) {
		const ch = value[i]!;
		if (ch === "=" && /^[0-9A-Fa-f]{2}$/.test(value.slice(i + 1, i + 3))) {
			bytes.push(Number.parseInt(value.slice(i + 1, i + 3), 16));
			i += 2;
		} else {
			const code = ch.charCodeAt(0);
			if (code < 0x80) bytes.push(code);
			else for (const b of new TextEncoder().encode(ch)) bytes.push(b);
		}
	}
	const label = /^(iso-8859-1|latin1|windows-1252)$/i.test(charset) ? "windows-1252" : "utf-8";
	try {
		return new TextDecoder(label, { fatal: label === "utf-8" }).decode(new Uint8Array(bytes));
	} catch {
		return new TextDecoder("windows-1252").decode(new Uint8Array(bytes));
	}
}

/**
 * A 2.1 line with `ENCODING=QUOTED-PRINTABLE`, decoded to plain text and
 * re-escaped, with the encoding parameters removed, so it reads like any
 * 3.0 line from here on.
 */
function normaliseLegacyLine(line: VCardLine): VCardLine {
	const enc = line.params.find(([k, v]) => (k === "ENCODING" && /^quoted-printable$/i.test(v)) || (k === "TYPE" && /^quoted-printable$/i.test(v)));
	if (!enc) return line;
	const charset = line.params.find(([k]) => k === "CHARSET")?.[1] ?? "utf-8";
	const params = line.params.filter(([k, v]) => k !== "CHARSET" && !(k === "ENCODING" || (k === "TYPE" && /^quoted-printable$/i.test(v))));
	// Structured values keep their `;` separators; each part is decoded on its own.
	const value = line.value
		.split(";")
		.map((part) => escapeVText(decodeQuotedPrintable(part, charset)))
		.join(";");
	return { ...line, params, value };
}

/** Parse the first vCard in `text`, or null when there is none. */
export function parseVCard(text: string): VCard | null {
	if (!text || !/BEGIN:VCARD/i.test(text)) return null;
	const lines: VCardLine[] = [];
	let inside = false;
	let done = false;
	const legacy = /VERSION:2\.1/i.test(text);
	for (const raw of unfoldLines(legacy ? joinSoftBreaks(text) : text)) {
		const split = splitLine(raw);
		if (!split) continue;
		const head = parseHead(split.head);
		if (!head) continue;
		if (head.name === "BEGIN" && split.value.trim().toUpperCase() === "VCARD") {
			if (inside || done) break;
			inside = true;
			continue;
		}
		if (head.name === "END" && split.value.trim().toUpperCase() === "VCARD") {
			if (inside) done = true;
			break;
		}
		if (!inside) continue;
		lines.push(legacy ? normaliseLegacyLine({ ...head, value: split.value }) : { ...head, value: split.value });
	}
	if (!inside) return null;
	const version = lines.find((l) => l.name === "VERSION")?.value.trim() ?? "3.0";
	return { version, lines: lines.filter((l) => l.name !== "VERSION") };
}

/** Undo TEXT escaping (`\n`, `\,`, `\;`, `\\`). */
export function unescapeVText(value: string): string {
	let out = "";
	for (let i = 0; i < value.length; i += 1) {
		const ch = value[i];
		if (ch !== "\\") {
			out += ch;
			continue;
		}
		const next = value[i + 1];
		if (next === undefined) {
			out += "\\";
			break;
		}
		out += next === "n" || next === "N" ? "\n" : next;
		i += 1;
	}
	return out;
}

export function escapeVText(value: string): string {
	return value.replace(/\\/g, "\\\\").replace(/,/g, "\\,").replace(/;/g, "\\;").replace(/\r\n|\r|\n/g, "\\n");
}

/** Split a structured value (`N`, `ADR`) on unescaped semicolons, unescaping each part. */
export function splitStructured(value: string): string[] {
	const parts: string[] = [];
	let current = "";
	for (let i = 0; i < value.length; i += 1) {
		const ch = value[i];
		if (ch === "\\" && i + 1 < value.length) {
			current += ch + value[i + 1];
			i += 1;
			continue;
		}
		if (ch === ";") {
			parts.push(unescapeVText(current));
			current = "";
			continue;
		}
		current += ch;
	}
	parts.push(unescapeVText(current));
	return parts;
}

function paramText(value: string): string {
	const clean = value.replace(/["\r\n]/g, "");
	return /[;:,]/.test(clean) && !/^[\w-]+(,[\w-]+)*$/.test(clean) ? `"${clean}"` : clean;
}

function foldVLine(line: string): string {
	const enc = new TextEncoder();
	if (enc.encode(line).byteLength <= 75) return line;
	const out: string[] = [];
	let current = "";
	let size = 0;
	let limit = 75;
	for (const ch of line) {
		const n = enc.encode(ch).byteLength;
		if (size + n > limit) {
			out.push(current);
			current = "";
			size = 0;
			limit = 74;
		}
		current += ch;
		size += n;
	}
	out.push(current);
	return out.join("\r\n ");
}

/** Write a card back as text, CRLF line ends. */
export function writeVCard(card: VCard): string {
	const out = ["BEGIN:VCARD", `VERSION:${card.version}`];
	for (const l of card.lines) {
		let head = l.rawName && l.rawName.toUpperCase() === (l.group ? `${l.group}.${l.name}` : l.name) ? l.rawName : l.group ? `${l.group}.${l.name}` : l.name;
		for (const [k, v] of l.params) head += `;${k}=${paramText(v)}`;
		out.push(foldVLine(`${head}:${l.value.replace(/\r\n|\r|\n/g, "\\n")}`));
	}
	out.push("END:VCARD");
	return `${out.join("\r\n")}\r\n`;
}

// -- The fields the app shows ------------------------------------------

export interface ContactField {
	value: string;
	/** `work`, `home`, `cell`… lower-cased, without `pref` or `internet`. */
	types: string[];
	pref: boolean;
}

export interface ContactSummary {
	uid: string | null;
	/** Formatted name; falls back to the N parts, the org, then the first address. */
	fn: string;
	givenName: string;
	familyName: string;
	org: string;
	title: string;
	emails: ContactField[];
	phones: ContactField[];
	note: string;
	/** `KIND:group` (4.0) or `X-ADDRESSBOOKSERVER-KIND:group` (Apple). */
	isGroup: boolean;
}

const NOISE_TYPES = new Set(["pref", "internet", "x400", "voice"]);

function typesOf(line: VCardLine): { types: string[]; pref: boolean } {
	const types: string[] = [];
	let pref = false;
	for (const [k, v] of line.params) {
		if (k === "PREF") pref = true;
		if (k !== "TYPE") continue;
		for (const t of v.split(",")) {
			const type = t.trim().toLowerCase();
			if (!type) continue;
			if (type === "pref") pref = true;
			if (!NOISE_TYPES.has(type) && !types.includes(type)) types.push(type);
		}
	}
	return { types, pref };
}

function fieldValue(line: VCardLine): string {
	return unescapeVText(line.value).trim();
}

/** What the contacts list and search show of a card. */
export function summarizeVCard(card: VCard): ContactSummary {
	const get = (name: string) => card.lines.find((l) => l.name === name);
	const n = get("N");
	const nParts = n ? splitStructured(n.value) : [];
	const familyName = (nParts[0] ?? "").trim();
	const givenName = (nParts[1] ?? "").trim();
	const org = get("ORG") ? splitStructured(get("ORG")!.value)[0]?.trim() ?? "" : "";
	const emails: ContactField[] = card.lines
		.filter((l) => l.name === "EMAIL")
		.map((l) => ({ value: fieldValue(l).replace(/^mailto:/i, "").toLowerCase(), ...typesOf(l) }))
		.filter((f) => f.value.includes("@"));
	const phones: ContactField[] = card.lines
		.filter((l) => l.name === "TEL")
		.map((l) => ({ value: fieldValue(l).replace(/^tel:/i, ""), ...typesOf(l) }))
		.filter((f) => f.value);
	let fn = get("FN") ? fieldValue(get("FN")!) : "";
	if (!fn) fn = [givenName, familyName].filter(Boolean).join(" ");
	if (!fn) fn = org;
	if (!fn) fn = emails[0]?.value ?? "";
	const kind = (get("KIND")?.value ?? get("X-ADDRESSBOOKSERVER-KIND")?.value ?? "").trim().toLowerCase();
	return {
		uid: get("UID") ? fieldValue(get("UID")!).replace(/^urn:uuid:/i, "") || null : null,
		fn,
		givenName,
		familyName,
		org,
		title: get("TITLE") ? fieldValue(get("TITLE")!) : "",
		emails,
		phones,
		note: get("NOTE") ? fieldValue(get("NOTE")!) : "",
		isGroup: kind === "group",
	};
}

export interface ContactInput {
	fn?: string;
	givenName?: string;
	familyName?: string;
	org?: string;
	title?: string;
	emails?: { value: string; types?: string[] }[];
	phones?: { value: string; types?: string[] }[];
	note?: string;
}

function cleanTypes(types: string[] | undefined): string[] {
	return (types ?? []).map((t) => t.toLowerCase()).filter((t) => /^[a-z-]{1,20}$/.test(t));
}

/**
 * Apply an edit from the app to a card, or make a new one when `base` is null.
 *
 * Only the fields `input` names change; anything left undefined keeps the
 * card's own lines exactly as a contacts app wrote them. A list that is given
 * (emails, phones) is matched against the existing lines by value: a line whose
 * value stays keeps its group, its Apple `X-ABLabel` and every parameter; a
 * removed line takes its group's label with it; a new value is added plainly.
 * N keeps its middle name, prefix and suffix, and ORG its units, when only the
 * given or family name or the organisation name changes.
 */
export function applyContactInput(base: VCard | null, input: ContactInput, uid: string, revIso?: string): VCard {
	const card: VCard = base ? { version: base.version, lines: base.lines.map((l) => ({ ...l, params: [...l.params] })) } : { version: "3.0", lines: [] };
	const v4 = card.version.startsWith("4");
	const dropGroups = new Set<string>();
	const replaceSingle = (name: string, value: string | null) => {
		const index = card.lines.findIndex((l) => l.name === name);
		if (value === null || value === "") {
			for (const l of card.lines) if (l.name === name && l.group) dropGroups.add(l.group);
			card.lines = card.lines.filter((l) => l.name !== name);
			return;
		}
		if (index === -1) card.lines.push({ group: "", name, params: [], value });
		else {
			card.lines[index] = { ...card.lines[index]!, value };
			card.lines = card.lines.filter((l, i) => l.name !== name || i === index);
		}
	};
	const structured = (name: string, index: number, value: string | undefined, width: number) => {
		if (value === undefined) return;
		const line = card.lines.find((l) => l.name === name);
		const parts = line ? splitStructured(line.value) : [];
		while (parts.length < width) parts.push("");
		parts[index] = value.trim();
		const joined = parts.map(escapeVText).join(";");
		if (line) line.value = joined;
		else card.lines.push({ group: "", name, params: [], value: joined });
	};
	const list = (name: "EMAIL" | "TEL", items: { value: string; types?: string[] }[] | undefined) => {
		if (items === undefined) return;
		// `mailto:` and `tel:` URIs (vCard 4) are matched by the address they name.
		const norm = (v: string) => (name === "EMAIL" ? v.trim().replace(/^mailto:/i, "").toLowerCase() : v.trim().replace(/^tel:/i, ""));
		const wanted = items.map((i) => ({ value: norm(i.value), types: cleanTypes(i.types) })).filter((i) => i.value);
		const kept = new Set<string>();
		card.lines = card.lines.filter((l) => {
			if (l.name !== name) return true;
			const v = norm(unescapeVText(l.value));
			const match = wanted.find((w) => w.value === v);
			if (!match || kept.has(v)) {
				if (l.group) dropGroups.add(l.group);
				return false;
			}
			kept.add(v);
			if (match.types.length) {
				const pref = l.params.some(([k, val]) => k === "PREF" || (k === "TYPE" && /(^|,)pref(,|$)/i.test(val)));
				l.params = l.params.filter(([k]) => k !== "TYPE");
				const types = name === "EMAIL" && !v4 ? ["internet", ...match.types] : [...match.types];
				if (pref && !v4) types.push("pref");
				l.params.push(["TYPE", types.join(",")]);
			}
			return true;
		});
		for (const w of wanted) {
			if (kept.has(w.value)) continue;
			kept.add(w.value);
			const types = name === "EMAIL" && !v4 ? ["internet", ...w.types] : w.types;
			card.lines.push({ group: "", name, params: types.length ? [["TYPE", types.join(",")]] : [], value: escapeVText(w.value) });
		}
	};

	if (!card.lines.some((l) => l.name === "UID")) card.lines.unshift({ group: "", name: "UID", params: [], value: escapeVText(uid) });
	structured("N", 0, input.familyName, 5);
	structured("N", 1, input.givenName, 5);
	if (input.fn !== undefined || !card.lines.some((l) => l.name === "FN")) {
		const n = card.lines.find((l) => l.name === "N");
		const nParts = n ? splitStructured(n.value) : [];
		const fn = (input.fn ?? "").trim() || [nParts[1], nParts[0]].filter(Boolean).join(" ").trim();
		replaceSingle("FN", escapeVText(fn));
	}
	if (!card.lines.some((l) => l.name === "N")) card.lines.push({ group: "", name: "N", params: [], value: ";;;;" });
	if (input.org !== undefined) {
		if (!input.org.trim()) replaceSingle("ORG", null);
		else structured("ORG", 0, input.org, 1);
	}
	if (input.title !== undefined) replaceSingle("TITLE", input.title.trim() ? escapeVText(input.title.trim()) : null);
	if (input.note !== undefined) replaceSingle("NOTE", input.note.trim() ? escapeVText(input.note.trim()) : null);
	list("EMAIL", input.emails);
	list("TEL", input.phones);
	// FN is required (RFC 6350 §6.2.1): with no name, the organisation or the first address stands in.
	if (!card.lines.some((l) => l.name === "FN")) {
		const org = card.lines.find((l) => l.name === "ORG");
		const email = card.lines.find((l) => l.name === "EMAIL");
		const stand = (org ? splitStructured(org.value)[0]?.trim() : "") || (email ? unescapeVText(email.value).replace(/^mailto:/i, "").trim() : "");
		const at = card.lines.findIndex((l) => l.name === "UID");
		card.lines.splice(at + 1, 0, { group: "", name: "FN", params: [], value: escapeVText(stand) });
	}

	// A label belongs to its group: drop it once nothing else in the group is left.
	const liveGroups = new Set(card.lines.filter((l) => l.group && l.name !== "X-ABLABEL").map((l) => l.group));
	card.lines = card.lines.filter((l) => !(l.name === "X-ABLABEL" && l.group && dropGroups.has(l.group) && !liveGroups.has(l.group)));
	card.lines = card.lines.filter((l) => l.name !== "REV");
	if (revIso) card.lines.push({ group: "", name: "REV", params: [], value: revIso });
	return card;
}

/** A read-only card for a directory entry (a mailbox or a group address). */
export function directoryVCard(entry: { uid: string; address: string; name: string; kind: "mailbox" | "group" }): string {
	const card: VCard = {
		version: "3.0",
		lines: [
			{ group: "", name: "UID", params: [], value: escapeVText(entry.uid) },
			{ group: "", name: "FN", params: [], value: escapeVText(entry.name || entry.address) },
			{ group: "", name: "N", params: [], value: `;${escapeVText(entry.name || entry.address)};;;` },
			{ group: "", name: "EMAIL", params: [["TYPE", "internet,work"]], value: escapeVText(entry.address) },
		],
	};
	if (entry.kind === "group") card.lines.push({ group: "", name: "X-CLOUDMAIL-KIND", params: [], value: "group" });
	return writeVCard(card);
}

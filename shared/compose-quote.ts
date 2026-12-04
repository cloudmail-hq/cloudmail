/**
 * The original message under a forward or a reply, as HTML.
 *
 * Forwards and reply quotes used to run the original through an HTML-to-text
 * pass and escape the result, so a designed message (tables, buttons, colours,
 * images, links) arrived as a column of plain lines. Gmail, Outlook and Apple
 * Mail all keep the original's HTML and add a header above it, and so does
 * this: the forward header follows Gmail's "---------- Forwarded message
 * ---------" block, and a reply quote is the original inside a bordered
 * `<blockquote>` under an "On <date>, <who> wrote:" line.
 *
 * The block is marked with `data-cm-quote` so the composer can keep it out of
 * the editor (TipTap would rebuild it from its own schema and drop the tables
 * and styles) and split it back off a reopened draft.
 *
 * Pure string functions: the app composer, the agent's tools, the REST forward
 * route and inbound auto-forwarding all build the same markup.
 */

import { isTrackingImage } from "./email-privacy";
import { bodyAsHtml } from "./plain-text-html";
import { PIXEL_MARKER, stripTrackingPixelsForDisplay } from "./tracking-inject";

/** Attribute that marks the quote block; its value is the kind. */
export const QUOTE_ATTR = "data-cm-quote";

export type QuoteKind = "forward" | "reply";

function escapeHtml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

// ── Cleaning the original ──────────────────────────────────────────
//
// One pass over the markup, reading tags the way a browser's tokenizer does.
// It replaced a stack of regular expressions that each looked right alone and
// kept failing together: removing one tag built another, a quote inside an
// attribute hid the rest of the message, and a few hundred kilobytes of
// unclosed tags took minutes. Reading tags properly has none of those, and it
// is linear in the size of the input, which a sender controls.

/** Elements whose content a browser reads as raw text, up to the close tag or the end. */
const RAW_TEXT = new Set([
	"script", "style", "title", "textarea", "iframe", "noembed", "noframes", "xmp", "plaintext",
]);
/** Elements dropped with what is inside them. One that never closes loses only its tag. */
const DROP_WITH_CONTENT = new Set(["head", "noscript", "template", "object", "applet", "frameset", "select"]);
/** Tags dropped on their own; what is inside them stays. */
const DROP_TAG = new Set([
	"html", "body", "meta", "link", "base", "form", "input", "button",
	"option", "optgroup", "embed", "frame", "param",
	// SVG animation can set a link's address after the fact.
	"animate", "set", "animatemotion", "animatetransform",
]);
const URL_ATTRS = new Set(["href", "src", "action", "formaction", "xlink:href", "background", "poster"]);
/** Element names as mail writes them, `o:p` and `v:shape` included. */
const SAFE_TAG_NAME = /^[a-zA-Z][a-zA-Z0-9:_-]*$/;
/** An attribute name that cannot unbalance the tag it is written back into. */
const SAFE_ATTR_NAME = /^[^\s"'<>/=`]+$/;

const isSpace = (c: number) => c === 32 || c === 9 || c === 10 || c === 12 || c === 13;
const isLetter = (c: number) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
/** Whitespace, `/` or `>`: what ends a tag name. */
const endsName = (c: number) => isSpace(c) || c === 47 || c === 62;

interface TagAttr {
	name: string;
	/** The attribute as written, quotes included. */
	raw: string;
	/** The value without its quotes; null for an attribute with no value. */
	value: string | null;
	quoted: boolean;
}

interface StartTag {
	rawName: string;
	name: string;
	attrs: TagAttr[];
	/** Index just past the closing `>`. */
	end: number;
	selfClosing: boolean;
	/** False when a `/` separates attributes, as in `<img/src=…>`. */
	tidy: boolean;
}

/**
 * Read the start tag at `lt`, or null when the input ends inside it. A browser
 * drops such a tag and everything after it, and so does the caller.
 */
function readStartTag(s: string, lt: number): StartTag | null {
	const n = s.length;
	let j = lt + 1;
	while (j < n && !endsName(s.charCodeAt(j))) j++;
	const rawName = s.slice(lt + 1, j);
	const attrs: TagAttr[] = [];
	let slashes = 0;
	let lastSlash = -1;
	for (;;) {
		while (j < n) {
			const c = s.charCodeAt(j);
			if (c === 47) {
				slashes++;
				lastSlash = j;
			} else if (!isSpace(c)) break;
			j++;
		}
		if (j >= n) return null;
		if (s.charCodeAt(j) === 62) break;

		// A name runs to whitespace, `/`, `>` or `=`. A leading `=` is part of it.
		const nameStart = j;
		if (s.charCodeAt(j) === 61) j++;
		while (j < n) {
			const c = s.charCodeAt(j);
			if (endsName(c) || c === 61) break;
			j++;
		}
		const name = s.slice(nameStart, j);

		let k = j;
		while (k < n && isSpace(s.charCodeAt(k))) k++;
		if (k >= n || s.charCodeAt(k) !== 61) {
			attrs.push({ name, raw: name, value: null, quoted: false });
			continue;
		}
		k++;
		while (k < n && isSpace(s.charCodeAt(k))) k++;
		if (k >= n) return null;
		const q = s.charCodeAt(k);
		if (q === 34 || q === 39) {
			const close = s.indexOf(q === 34 ? '"' : "'", k + 1);
			if (close < 0) return null;
			attrs.push({ name, raw: s.slice(nameStart, close + 1), value: s.slice(k + 1, close), quoted: true });
			j = close + 1;
		} else {
			// Unquoted: to whitespace or `>`. A `/` is part of the value.
			let e = k;
			while (e < n) {
				const c = s.charCodeAt(e);
				if (isSpace(c) || c === 62) break;
				e++;
			}
			attrs.push({ name, raw: s.slice(nameStart, e), value: s.slice(k, e), quoted: false });
			j = e;
		}
	}
	const selfClosing = lastSlash === j - 1;
	return {
		rawName,
		name: rawName.toLowerCase(),
		attrs,
		end: j + 1,
		selfClosing,
		tidy: slashes === (selfClosing ? 1 : 0),
	};
}

/** The character for a numeric reference; U+FFFD for one no browser accepts. */
function codePointChar(code: number): string {
	// `String.fromCodePoint` throws above U+10FFFF, and a sender picks the number.
	return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "\ufffd";
}

/**
 * Whether an attribute value is a script URL once a browser has read it.
 *
 * Browsers decode character references and drop whitespace and control
 * characters before they look at the scheme, so `java&#115;cript:` and a
 * `javascript:` split by a tab both run.
 */
function isScriptUrl(value: string): boolean {
	const url = value
		.replace(/&#x([0-9a-f]+);?/gi, (_, hex: string) => codePointChar(Number.parseInt(hex, 16)))
		.replace(/&#(\d+);?/g, (_, dec: string) => codePointChar(Number.parseInt(dec, 10)))
		.replace(/&(?:tab|newline);/gi, "")
		.replace(/&colon;/gi, ":")
		.replace(/[\u0000- \u007f-\u009f]+/g, "")
		.toLowerCase();
	return /^(?:javascript:|vbscript:|data:text\/html)/.test(url);
}

/**
 * The tag as it is sent: without event handlers, with script URLs replaced by
 * `#`, without attributes that would leave a stray quote in it, and with any
 * `<` inside a value written as `&lt;` (the value reads the same). A tag that
 * needed no change, and is written the usual way, goes out as it was written.
 */
function writeTag(source: string, lt: number, tag: StartTag): string {
	let changed = !tag.tidy;
	const kept: string[] = [];
	for (const a of tag.attrs) {
		const lower = a.name.toLowerCase();
		if (!SAFE_ATTR_NAME.test(a.name) || lower.startsWith("on")) {
			changed = true;
		} else if (a.value !== null && URL_ATTRS.has(lower) && isScriptUrl(a.value)) {
			kept.push(`${a.name}="#"`);
			changed = true;
		} else if (a.value !== null && !a.quoted && /["'<`]/.test(a.value)) {
			kept.push(`${a.name}="${a.value.replace(/"/g, "&quot;").replace(/</g, "&lt;")}"`);
			changed = true;
		} else if (a.value !== null && a.value.includes("<")) {
			const quote = a.raw[a.raw.length - 1];
			kept.push(`${a.name}=${quote}${a.value.replace(/</g, "&lt;")}${quote}`);
			changed = true;
		} else {
			kept.push(a.raw);
		}
	}
	if (!changed) return source.slice(lt, tag.end);
	return `<${tag.rawName}${kept.length ? ` ${kept.join(" ")}` : ""}${tag.selfClosing ? " /" : ""}>`;
}

/** Whether this `<img>` is one of our open pixels or a known tracker. */
function isTrackerImage(tag: StartTag): boolean {
	let src: string | null = null;
	for (const a of tag.attrs) {
		const lower = a.name.toLowerCase();
		if (lower === PIXEL_MARKER) return true;
		if (lower === "src" && src === null) src = (a.value ?? "").trim();
	}
	// The tracker checks read a tag written the usual way, so they get one.
	const plain = `<img ${tag.attrs.map((a) => a.raw.replace(/[<>]/g, "")).join(" ")}>`;
	if (stripTrackingPixelsForDisplay(plain) !== plain) return true;
	return !!src && /^(?:https?:)?\/\//i.test(src) && isTrackingImage(plain, src);
}

const closeTagPatterns = new Map<string, RegExp>();

/** Index just past the next `</name>` at or after `from`; -1 when there is none. */
function afterCloseTag(s: string, name: string, from: number): number {
	let pattern = closeTagPatterns.get(name);
	if (!pattern) {
		pattern = new RegExp(`</${name}(?=[\\s/>])`, "gi");
		closeTagPatterns.set(name, pattern);
	}
	pattern.lastIndex = from;
	const m = pattern.exec(s);
	if (!m) return -1;
	const gt = s.indexOf(">", m.index + m[0].length);
	return gt < 0 ? s.length : gt + 1;
}

/**
 * The markup with everything a forward must not carry taken out, and the
 * `style` of the document's `<body>` tag, which the caller puts on a wrapper.
 *
 * In what comes out, every `<` starts a tag this wrote: text and attribute
 * values hold none. So nothing removed here can join the text around it into
 * a new tag, and a reader that treats some element's content as raw text
 * finds no tag hidden in an attribute.
 */
function cleanHtml(input: string): { html: string; bodyStyle: string | null } {
	const n = input.length;
	const out: string[] = [];
	let bodyStyle: string | null = null;
	let sawBody = false;
	// Searches that found nothing are not repeated: they scan to the end of the
	// input, and a sender can repeat the tag that starts them.
	const neverCloses = new Set<string>();
	let bangClose = -2;
	let i = 0;

	while (i < n) {
		const lt = input.indexOf("<", i);
		if (lt < 0) {
			out.push(input.slice(i));
			break;
		}
		if (lt > i) out.push(input.slice(i, lt));
		const next = input.charCodeAt(lt + 1);

		// Comments. One left open hides the rest of the document in a browser.
		if (input.startsWith("<!--", lt)) {
			if (input.startsWith(">", lt + 4)) {
				i = lt + 5;
				continue;
			}
			if (input.startsWith("->", lt + 4)) {
				i = lt + 6;
				continue;
			}
			const dashes = input.indexOf("-->", lt + 4);
			if (bangClose !== -1 && bangClose < lt + 4) bangClose = input.indexOf("--!>", lt + 4);
			const bang = bangClose >= lt + 4 ? bangClose : -1;
			if (dashes < 0 && bang < 0) break;
			i = bang >= 0 && (dashes < 0 || bang < dashes) ? bang + 4 : dashes + 3;
			continue;
		}

		// `<!doctype>`, `<![endif]>`, `<?xml ?>`, `</ >`: read as a comment up to `>`.
		if (next === 33 || next === 63 || (next === 47 && !isLetter(input.charCodeAt(lt + 2)))) {
			const gt = input.indexOf(">", lt + 2);
			if (gt < 0) break;
			i = gt + 1;
			continue;
		}

		if (next === 47) {
			let j = lt + 2;
			while (j < n && !endsName(input.charCodeAt(j))) j++;
			const rawName = input.slice(lt + 2, j);
			const gt = input.indexOf(">", j);
			if (gt < 0) break;
			i = gt + 1;
			const name = rawName.toLowerCase();
			if (SAFE_TAG_NAME.test(rawName) && !RAW_TEXT.has(name) && !DROP_WITH_CONTENT.has(name) && !DROP_TAG.has(name)) {
				out.push(`</${rawName}>`);
			}
			continue;
		}

		// A `<` that starts no tag is text. Written as `&lt;` it reads the same
		// and cannot become the start of a tag once something next to it is gone.
		if (!isLetter(next)) {
			out.push("&lt;");
			i = lt + 1;
			continue;
		}

		const tag = readStartTag(input, lt);
		if (!tag) break;
		i = tag.end;
		// `<scr<meta>ipt>` is one tag with a name no element has. It is dropped
		// and what was inside it stays as text.
		if (!SAFE_TAG_NAME.test(tag.rawName)) continue;

		if (RAW_TEXT.has(tag.name)) {
			const after = afterCloseTag(input, tag.name, i);
			// A script or style that never closes takes the rest of the document
			// with it in a browser. Sending the rest would show its source as text.
			if (after < 0) break;
			i = after;
			continue;
		}
		if (DROP_WITH_CONTENT.has(tag.name)) {
			if (!neverCloses.has(tag.name)) {
				const after = afterCloseTag(input, tag.name, i);
				if (after >= 0) i = after;
				else neverCloses.add(tag.name);
			}
			continue;
		}
		if (tag.name === "body" && !sawBody) {
			sawBody = true;
			bodyStyle = tag.attrs.find((a) => a.name.toLowerCase() === "style")?.value ?? null;
		}
		if (DROP_TAG.has(tag.name)) continue;
		if (tag.name === "img" && isTrackerImage(tag)) continue;
		out.push(writeTag(input, lt, tag));
	}

	return { html: out.join(""), bodyStyle };
}

/**
 * The part of a stored message that can sit inside another one.
 *
 * A received body is often a whole document: `<!doctype>`, `<html>`, a `<head>`
 * with `<style>` and `<meta>`, then `<body>`. Pasted as is inside a `<div>` it
 * is invalid markup, and the head's `<style>` rules would restyle the note
 * written above it. So this keeps the document's content, wrapped in a `<div>`
 * that carries the body's own inline style (its font and colour usually live
 * there), and drops:
 *
 * - `<style>` blocks. The reading pane already renders without them, and the
 *   templates that survive Gmail keep their look in inline styles.
 * - Scripts, frames, forms and event handler attributes, and script URLs.
 *   Every mail client strips them too; removing them here keeps them out of
 *   our own Sent copy and drafts as well.
 * - Comments, which carry Outlook-only conditional markup.
 * - Tracking images: ours (the forward must not report an open of the original
 *   send) and known trackers, so the recipient's open is not reported to the
 *   original sender.
 *
 * Where the original would not show something in a browser (the rest of a
 * document after a script, style or comment that never closes), the forward
 * leaves it out too. Plain-text bodies become paragraphs.
 */
export function forwardableHtml(body: string | null | undefined): string {
	if (!body || !body.trim()) return "";
	const { html, bodyStyle } = cleanHtml(bodyAsHtml(body));
	const content = html.trim();
	if (!content) return "";
	// The style came out of an attribute, so it is still entity-escaped.
	const style = bodyStyle?.trim();
	return style
		? `<div style="${style.replace(/"/g, "&quot;").replace(/</g, "&lt;")}">${content}</div>`
		: content;
}

/** `Name <address>`, or the address alone. */
function senderLine(address: string, name?: string | null): string {
	const cleanName = name?.trim().replace(/^"|"$/g, "");
	if (cleanName && cleanName.toLowerCase() !== address.toLowerCase()) {
		return `<strong dir="auto">${escapeHtml(cleanName)}</strong> &lt;${escapeHtml(address)}&gt;`;
	}
	return `&lt;${escapeHtml(address)}&gt;`;
}

export interface ForwardQuoteInput {
	/** Original sender's address. */
	from: string;
	/** Original sender's display name, when the message carried one. */
	fromName?: string | null;
	/** Already formatted for the reader. */
	date?: string | null;
	subject?: string | null;
	to?: string | null;
	cc?: string | null;
	/** The original's stored body, HTML or plain text. */
	body?: string | null;
	/** Files that could not travel with the forward, named so the reader knows. */
	omittedAttachments?: readonly string[];
}

/**
 * The forwarded original, Gmail-style: a header block naming the original
 * sender, date, subject and recipients, then the original's own HTML.
 */
export function buildForwardQuote(input: ForwardQuoteInput): string {
	const lines = [`From: ${senderLine(input.from, input.fromName)}`];
	if (input.date) lines.push(`Date: ${escapeHtml(input.date)}`);
	if (input.subject) lines.push(`Subject: ${escapeHtml(input.subject)}`);
	if (input.to) lines.push(`To: ${escapeHtml(input.to)}`);
	if (input.cc) lines.push(`Cc: ${escapeHtml(input.cc)}`);
	if (input.omittedAttachments?.length) {
		lines.push(
			`Attachments not included: ${escapeHtml(input.omittedAttachments.join(", "))} (too large to forward)`,
		);
	}
	const original = forwardableHtml(input.body);
	return (
		`<div class="cm_quote" ${QUOTE_ATTR}="forward">` +
		`<div dir="auto">---------- Forwarded message ---------<br>${lines.join("<br>")}<br></div><br>` +
		original +
		`</div>`
	);
}

export interface ReplyQuoteInput {
	/** Already formatted for the reader. */
	date: string;
	sender: string;
	/** The part of the original to quote; see `splitQuotedBody`. */
	body?: string | null;
}

/**
 * The original under a reply: "On <date>, <who> wrote:" and the original's
 * HTML in a bordered blockquote, the markup Gmail sends. Empty when there is
 * nothing to quote.
 */
export function buildReplyQuote(input: ReplyQuoteInput): string {
	const original = forwardableHtml(input.body);
	if (!original) return "";
	return (
		`<div class="cm_quote" ${QUOTE_ATTR}="reply">` +
		`<div dir="auto">On ${escapeHtml(input.date)}, ${escapeHtml(input.sender)} wrote:<br></div>` +
		`<blockquote style="margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex">` +
		original +
		`</blockquote></div>`
	);
}

const QUOTE_START = new RegExp(`<div\\b[^>]*\\s${QUOTE_ATTR}\\s*=\\s*["']?(forward|reply)\\b`, "i");

/**
 * Split a body into what the writer typed and the quote block under it.
 *
 * The quote always goes at the end, so everything from its opening tag on is
 * the quote. A body without one (a new message, or a draft saved before the
 * block existed) comes back whole as `note`.
 */
export function splitComposeQuote(html: string | null | undefined): {
	note: string;
	quote: { kind: QuoteKind; html: string } | null;
} {
	const source = html ?? "";
	const match = QUOTE_START.exec(source);
	if (!match) return { note: source, quote: null };
	const note = source.slice(0, match.index).replace(/(?:\s|<br\s*\/?>)+$/i, "");
	return {
		note,
		quote: { kind: match[1]!.toLowerCase() as QuoteKind, html: source.slice(match.index) },
	};
}

/** The note and the quote as one body, with a blank line between them. */
export function joinComposeQuote(note: string, quoteHtml: string | null | undefined): string {
	if (!quoteHtml) return note;
	return note.trim() ? `${note}<br>${quoteHtml}` : quoteHtml;
}

/** Content-IDs a body refers to with `cid:`, lowercased and without brackets. */
export function referencedContentIds(html: string | null | undefined): Set<string> {
	const ids = new Set<string>();
	if (!html) return ids;
	for (const m of html.matchAll(/cid:([^"'\s)>]+)/gi)) {
		ids.add(m[1]!.replace(/^<|>$/g, "").trim().toLowerCase());
	}
	return ids;
}

/** A stored Content-ID without its angle brackets, case kept: the form to send. */
export function stripContentIdBrackets(id: string | null | undefined): string {
	return (id ?? "").trim().replace(/^<|>$/g, "").trim();
}

/** Lowercased form of a stored Content-ID, only for comparing with the above. */
export function normalizeContentId(id: string | null | undefined): string {
	return stripContentIdBrackets(id).toLowerCase();
}

/**
 * The stored parts a draft keeps when its attachments are replaced.
 *
 * The composer lists only files. Inline parts (inline disposition with a
 * Content-ID) are images the quoted original shows by `cid:`, and a draft back
 * from Undo Send stores them as its own rows. Replacing the set with the
 * composer's file list deleted them, so the sent forward showed broken images.
 * A part is kept while `html` still refers to it and the new set does not bring
 * its own copy. One the body no longer shows (the quote was removed) goes.
 */
export function inlinePartsKept<
	T extends { content_id?: string | null; disposition?: string | null },
>(
	stored: readonly T[],
	html: string | null | undefined,
	replacements: readonly { contentId?: string | null; disposition?: string | null }[] = [],
): T[] {
	const wanted = referencedContentIds(html);
	if (wanted.size === 0) return [];
	const supplied = new Set(
		replacements.map((r) => normalizeContentId(r.contentId)).filter((id) => id !== ""),
	);
	return stored.filter((att) => {
		if (att.disposition !== "inline") return false;
		const id = normalizeContentId(att.content_id);
		return id !== "" && wanted.has(id) && !supplied.has(id);
	});
}

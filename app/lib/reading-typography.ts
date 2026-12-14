/**
 * Typography decisions for the message frame.
 *
 * These lived inline in `EmailIframe` as part of a template string, which meant
 * the rules could only be checked by eye in a browser. They are pure functions of
 * the sender's HTML, so they belong somewhere a test can reach them.
 *
 * The constraint that shapes all of it: the body of a message is *someone else's
 * markup*, only partially specified. A rule that improves a plain reply can
 * destroy a table-based newsletter, so each rule below is gated on evidence that
 * the sender left that decision to us.
 */

/**
 * Whether the message brings its own colours.
 *
 * Matters because a newsletter that sets `color: #333` on its text but leaves the
 * background to the client renders near-black on near-black the moment the client
 * goes dark. There is no safe way to recolour someone else's markup, so those
 * messages stay on the light canvas they were authored against.
 *
 * Plain-text mail and simple replies — most of a working inbox — declare nothing,
 * so they get a true dark rendering.
 */
export function declaresOwnColors(html: string): boolean {
	// Legacy presentational attributes, still common in bulk mail.
	if (/<[^>]+\s(?:bgcolor|color)\s*=/i.test(html)) return true;

	// Inline styles are checked one attribute at a time rather than with a single
	// pattern over the whole document. Matching `(?:^|;)` against the full HTML
	// cannot anchor to the start of an attribute value, so a declaration that
	// comes first — `style="color:#333"`, the most common shape in real mail —
	// would go undetected and the message would be wrongly recoloured.
	for (const [, , value] of html.matchAll(/style\s*=\s*(["'])([^"']*)\1/gi)) {
		if (/(?:^|;)\s*(?:color|background(?:-color)?)\s*:/i.test(value)) {
			return true;
		}
	}
	return false;
}

/** One start or end tag, as `scanTags` reads it. */
interface Tag {
	close: boolean;
	/** Lower-cased element name. */
	name: string;
	/** Lower-cased attribute names to their raw values; the first of a repeat wins. */
	attrs: Map<string, string>;
}

const isAlpha = (c: number) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const isNameChar = (c: number) => isAlpha(c) || (c >= 48 && c <= 57);
const isSpace = (c: number) => c === 32 || c === 9 || c === 10 || c === 12 || c === 13;

/**
 * The tags of a message body, in document order.
 *
 * The layout and surface checks below are questions about tags and their
 * attributes, and the body is sender-controlled, so they share this one reader
 * instead of each running its own pattern over the whole document. Two
 * properties matter:
 *
 * - **Linear.** The reader only moves forward: each character is looked at once,
 *   whatever the markup. A document-wide pattern that restarts at every `<` and
 *   runs to the next `>` rescans the same text from each start, so a crafted
 *   body costs the square of its size and freezes the reading pane while the
 *   message is still collapsed.
 * - **Quote-aware.** A `>` or `<` inside a quoted attribute value is part of the
 *   value, as it is to the browser. A pattern that ends a tag at the first `>`
 *   lost every attribute after `alt="a > b"`, and one that refuses `<` lost the
 *   whole tag, row breaks included.
 *
 * Comments are skipped. A tag that never closes ends the scan, since everything
 * after it is inside that tag as far as the browser is concerned.
 */
function* scanTags(html: string): Generator<Tag> {
	const n = html.length;
	let i = 0;
	while (i < n) {
		const lt = html.indexOf("<", i);
		if (lt === -1) return;
		if (html.startsWith("<!--", lt)) {
			// `<!-->` and `<!--->` are empty comments that close at once, as the
			// browser reads them.
			if (html.startsWith(">", lt + 4)) {
				i = lt + 5;
				continue;
			}
			if (html.startsWith("->", lt + 4)) {
				i = lt + 6;
				continue;
			}
			// The browser ends a comment at `-->` or at `--!>`, whichever comes
			// first. One forward search for `--` finds both.
			let k = lt + 4;
			for (;;) {
				const dashes = html.indexOf("--", k);
				if (dashes === -1) return;
				if (html.startsWith(">", dashes + 2)) {
					i = dashes + 3;
					break;
				}
				if (html.startsWith("!>", dashes + 2)) {
					i = dashes + 4;
					break;
				}
				k = dashes + 1;
			}
			continue;
		}
		let j = lt + 1;
		const close = html.charCodeAt(j) === 47; // "/"
		if (close) j++;
		if (!isAlpha(html.charCodeAt(j))) {
			// Text such as "a < b": not a tag.
			i = lt + 1;
			continue;
		}
		const nameStart = j;
		while (j < n && isNameChar(html.charCodeAt(j))) j++;
		const name = html.slice(nameStart, j).toLowerCase();
		const attrs = new Map<string, string>();
		for (;;) {
			while (j < n && (isSpace(html.charCodeAt(j)) || html.charCodeAt(j) === 47)) j++;
			if (j >= n) return;
			if (html.charCodeAt(j) === 62) {
				// ">"
				j++;
				break;
			}
			const attrStart = j;
			while (j < n) {
				const c = html.charCodeAt(j);
				if (isSpace(c) || c === 47 || c === 61 || c === 62) break; // / = >
				j++;
			}
			const attrName = html.slice(attrStart, j).toLowerCase();
			while (j < n && isSpace(html.charCodeAt(j))) j++;
			let value = "";
			if (html.charCodeAt(j) === 61) {
				// "="
				j++;
				while (j < n && isSpace(html.charCodeAt(j))) j++;
				const quote = html.charCodeAt(j);
				if (quote === 34 || quote === 39) {
					const end = html.indexOf(html[j], j + 1);
					if (end === -1) return;
					value = html.slice(j + 1, end);
					j = end + 1;
				} else {
					const valueStart = j;
					while (j < n && !isSpace(html.charCodeAt(j)) && html.charCodeAt(j) !== 62) j++;
					value = html.slice(valueStart, j);
				}
			}
			if (attrName && !attrs.has(attrName)) attrs.set(attrName, value);
		}
		i = j;
		yield { close, name, attrs };
	}
}

/** An inline style's declarations, property (lower-cased) to value (lower-cased). */
function styleProps(style: string | undefined): Map<string, string> {
	const props = new Map<string, string>();
	if (!style) return props;
	for (const declaration of style.split(";")) {
		const colon = declaration.indexOf(":");
		if (colon === -1) continue;
		const prop = declaration.slice(0, colon).trim().toLowerCase();
		if (prop) props.set(prop, declaration.slice(colon + 1).trim().toLowerCase());
	}
	return props;
}

/**
 * A length that actually constrains: `600`, `600px`, `100%`, `calc(100% - 32px)`;
 * not `0`, `0px`, `auto`, `none` or an empty value.
 */
function isPositiveLength(value: string | undefined): boolean {
	if (value === undefined) return false;
	// CSS math is a sender sizing something, whatever it evaluates to.
	if (/^(?:calc|min|max|clamp)\(/i.test(value)) return true;
	return Number.parseFloat(value) > 0;
}

/**
 * Whether the sender laid the message out themselves.
 *
 * A `<table>` in an email is almost never tabular data — it is the layout engine
 * bulk mail has used for twenty years, sized in fixed pixels. Capping the line
 * length of a document like that does nothing useful and can force horizontal
 * scrolling, so the measure cap below is withheld from these.
 *
 * The tells:
 *
 * - A table with a real width (`width="600"`, `width:600px`, `min-width:600px`)
 *   is being positioned, not merely wrapped.
 * - A row with two or more cells means columns, but only in a table dressed the
 *   way layout tables are (an alignment, a background, cell padding or spacing,
 *   `role="presentation"`, or cells given their own widths), or nested inside
 *   one: a dressed one-cell wrapper around a bare column table is the commonest
 *   newsletter skeleton there is.
 * - A non-image element with a `max-width` is the modern spelling of the same
 *   intent.
 *
 * A multi-column table with none of that is data: it is what Gmail and Apple
 * Mail produce when someone pastes a table into a reply
 * (`<table><tr><th>Company</th><th>Period</th>…`). Counting it as layout took
 * the gutter away from the whole message, so a plain letter with one small table
 * in it sat flat against the frame edge. A single-cell table is a wrapper, and
 * stacked one-cell rows are not columns, so neither counts either.
 *
 * A bordered table (`border="1"`) is how Google Sheets and Outlook paste a grid,
 * and both add `cellpadding`, `cellspacing` and cell widths as they do. So on a
 * bordered table exactly those three are not evidence of layout. The rest still
 * are: a table width, an alignment, a background, `role="presentation"`, or a
 * layout table around it.
 *
 * `max-width` on an image does not count: `max-width: 100%` is how a picture
 * keeps itself inside its column, and `max-width: 1px` is how a tracking pixel
 * (ours included, which senders' clients often leave above the quote) stays
 * invisible.
 *
 * Answered per table, in one pass over `scanTags`. Two document-wide patterns
 * could not tell whether the dressed table and the multi-cell row were the same
 * table: a pasted data table plus a one-cell signature table with
 * `cellpadding="0"` matched as layout.
 */
/** Attributes that mark a layout table whether or not it is bordered. */
function dressedAsLayout(attrs: Map<string, string>): boolean {
	if (attrs.has("align") || attrs.has("bgcolor") || attrs.has("background")) return true;
	// Only the presentational roles: `role="grid"` or `role="table"` says data.
	const role = attrs.get("role")?.trim().toLowerCase();
	return role === "presentation" || role === "none";
}

interface OpenTable {
	/** Drawn with borders, as a pasted grid is: its padding and cell widths say nothing. */
	grid: boolean;
	/** It, or a table around it, carries the attributes layout tables do. */
	dressed: boolean;
	/** Cells seen so far in its current row. */
	cells: number;
	/** Some row has two or more cells. */
	columns: boolean;
}

export function bringsOwnLayout(html: string): boolean {
	const open: OpenTable[] = [];
	for (const { close, name, attrs } of scanTags(html)) {
		if (close) {
			if (name === "table") open.pop();
			continue;
		}
		const style = styleProps(attrs.get("style"));
		if (name !== "img" && isPositiveLength(style.get("max-width"))) return true;
		const parent = open[open.length - 1];
		if (name === "table") {
			if (hasWidth(attrs, style) || isPositiveLength(style.get("min-width"))) return true;
			// A bare `border` draws a border too.
			const border = attrs.get("border")?.trim();
			const grid = border !== undefined && (border === "" || Number.parseFloat(border) > 0);
			const dressed =
				(parent?.dressed ?? false) ||
				dressedAsLayout(attrs) ||
				(!grid && (attrs.has("cellpadding") || attrs.has("cellspacing")));
			open.push({ grid, dressed, cells: 0, columns: false });
			continue;
		}
		if (!parent) continue;
		if (name === "tr") {
			parent.cells = 0;
		} else if (name === "td" || name === "th") {
			parent.cells += 1;
			if (parent.cells >= 2) parent.columns = true;
			// A cell the sender sized dresses its table, except in a bordered grid,
			// where Outlook gives every pasted cell a width.
			if (!parent.grid && hasWidth(attrs, style)) parent.dressed = true;
			if (parent.columns && parent.dressed) return true;
		}
	}
	return false;
}

/** Whether a tag sets itself a real width, as an attribute or in its style. */
function hasWidth(attrs: Map<string, string>, style: Map<string, string>): boolean {
	return isPositiveLength(attrs.get("width")) || isPositiveLength(style.get("width"));
}

/**
 * Elements that cannot contain anything, so they are never a message's canvas.
 *
 * A newsletter often opens with a tracking pixel or a spacer, and a forward opens
 * with a `<br>`; none of those is the surface the message is painted on.
 */
const VOID_ELEMENTS = new Set([
	"area",
	"base",
	"br",
	"col",
	"embed",
	"hr",
	"img",
	"input",
	"link",
	"meta",
	"param",
	"source",
	"track",
	"wbr",
]);

/**
 * The message's outermost element, or null if it has none.
 *
 * The first tag in document order is necessarily the outermost one — nothing can
 * be nested before it — so this needs no depth tracking. Void elements are
 * skipped because they hold nothing, and so are hidden ones: a preheader
 * (`display: none` text for the inbox preview) is conventionally the first thing
 * in a newsletter and is not its canvas either.
 */
function outerElementAttrs(html: string): Map<string, string> | null {
	for (const { close, name, attrs } of scanTags(html)) {
		if (close || VOID_ELEMENTS.has(name)) continue;
		if (styleProps(attrs.get("style")).get("display")?.startsWith("none")) continue;
		return attrs;
	}
	return null;
}

/** Whether an element's attributes declare a background that actually paints. */
function declaresBackground(attrs: Map<string, string>): boolean {
	// Legacy presentational attribute, still common in bulk mail.
	if (attrs.has("bgcolor")) return true;

	const style = styleProps(attrs.get("style"));
	const backgrounds = ["background", "background-color", "background-image"]
		.map((prop) => style.get(prop))
		.filter((value) => value !== undefined);
	if (backgrounds.length === 0) return false;
	// `none` and `transparent` are the absence of a surface, not the presence of
	// one.
	return !backgrounds.some((value) => value === "none" || value === "transparent");
}

/**
 * Whether the message paints its own surface.
 *
 * The question behind this one is "would a gutter of ours read as a frame around
 * this?", and the answer is yes for anything that arrives with a canvas of its
 * own. That is a wider set than `bringsOwnLayout`: a table sized in pixels is the
 * classic newsletter, but plenty of current ones are divs carrying a background
 * and their own padding, no table anywhere, and those look just as wrong inset
 * inside a card — a coloured band floating in a white margin, indented from a
 * column that is already indented.
 *
 * So this is `bringsOwnLayout` plus a background, but only a background on the
 * *outermost* element. Any background anywhere is far too eager: a forward written
 * before 1.4.0 leads with a paragraph and a signature and then insets
 * the original in a `background-color: #f9f9f9` block, and an ordinary reply may
 * hold a single highlighted callout or a shaded code block. Those are messages
 * with a coloured patch inside them, not messages with a surface of their own,
 * and dropping the gutter for them would push the text that surrounds the patch
 * flat against the frame edge.
 *
 * Deliberately narrower than `declaresOwnColors` in the other direction too,
 * which also counts a text colour: `color: #333` says nothing about whether a
 * message has a surface, and treating it as though it did would strip the gutter
 * from ordinary replies that merely set their type colour — which is most of
 * them.
 *
 * Where the outer element merely wraps the real canvas, this answers false and
 * the message keeps its gutter. That is the safe direction to be wrong in: a
 * gutter that was not needed costs some width, where one wrongly removed puts
 * text against an edge.
 */
export function paintsOwnSurface(html: string): boolean {
	if (bringsOwnLayout(html)) return true;
	const outer = outerElementAttrs(html);
	return outer === null ? false : declaresBackground(outer);
}

/**
 * The reading measure, in `ch`, or null to leave the width alone.
 *
 * ~70 characters per line is the range typographic research and every reading
 * app converges on; the mailer was letting text run the full width of the pane,
 * which on a 1920px monitor is well over 200 characters and forces the eye to
 * hunt for the start of the next line.
 *
 * Returned as `ch` rather than `px` so the measure tracks the font: it stays
 * correct if the size changes, and it stays correct when a reader has zoomed.
 */
export function readingMeasureCh(html: string): number | null {
	if (!html.trim()) return null;
	if (bringsOwnLayout(html)) return null;
	return 70;
}

/**
 * Base type scale for the message frame.
 *
 * 14px was below the 15–16px that every mail client and reading surface has
 * settled on, and it was paired with a 1.65 line-height that is generous for
 * body copy but too tight once a paragraph runs long. 15px/1.7 is the smallest
 * change that reads as comfortable at arm's length without re-flowing a
 * fixed-width newsletter, which is sized in pixels and unaffected by either.
 */
export const BODY_FONT_SIZE_PX = 15;
export const BODY_LINE_HEIGHT = 1.7;

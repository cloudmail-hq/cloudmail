/**
 * RFC 5322 / MIME message builder for Exchange ActiveSync (EAS).
 *
 * The app stores a message as parsed fields (addresses, subject, HTML, text,
 * attachments), not as the MIME it arrived in. A mail client that asks for
 * the raw message (`message/rfc822`) therefore gets one rebuilt here.
 *
 * Only web standard APIs are used (Uint8Array, TextEncoder, crypto), so the
 * same code runs in the Worker and in tests.
 *
 * Everything written is 7-bit clean: text is sent as 7bit, quoted-printable or
 * base64, attachments as base64, and non-ASCII header text as RFC 2047
 * encoded-words. The exceptions are a non-ASCII addr-spec, message id or
 * content id: they have no encoded form and are passed through as UTF-8.
 *
 * The input is untrusted (it is whatever a sender put in a message). CR, LF
 * and NUL are removed from every header value, so no field can add a header or
 * end the header block early, and no input makes the builder throw.
 */

export interface MimeAttachment {
	filename: string;
	/** e.g. "application/pdf"; default "application/octet-stream" when empty or malformed */
	mimetype: string;
	content: Uint8Array;
	/** Content-ID without angle brackets, for cid: references */
	contentId?: string | null;
	/** true → Content-Disposition: inline, and (when contentId is set and there is an HTML body) placed in multipart/related */
	inline?: boolean;
}

export interface MimeMessageInput {
	/** Already formatted address or address list, e.g. `"Ann Lee" <ann@example.com>` or `a@x.com, b@y.com`. */
	from: string;
	to?: string | null;
	cc?: string | null;
	bcc?: string | null;
	replyTo?: string | null;
	subject?: string | null;
	/** Date header; ISO string or Date. Invalid or missing → header omitted. */
	date?: string | Date | null;
	/** With or without angle brackets; emitted with them. */
	messageId?: string | null;
	inReplyTo?: string | null;
	references?: string[] | null;
	html?: string | null;
	text?: string | null;
	attachments?: MimeAttachment[];
	/** Extra headers, emitted after the standard ones. Names that are not valid header field names, or that duplicate a structural header (Content-Type, Content-Transfer-Encoding, MIME-Version, and the ones above), are skipped. */
	headers?: Array<{ name: string; value: string }>;
}

export interface MimeBuildOptions {
	/** Returns a unique boundary token each call; default uses crypto.getRandomValues. Injected so tests are deterministic. */
	boundary?: () => string;
}

const CRLF = "\r\n";
const utf8 = new TextEncoder();

/**
 * RFC 5322 2.1.1 asks for lines of at most 78 characters, and RFC 2047
 * section 2 for at most 76 on a line that holds an encoded-word. Folding
 * every header at 76 satisfies both.
 */
const FOLD_AT = 76;
/**
 * RFC 5322 2.1.1: a line MUST be at most 998 characters. A header with no
 * whitespace to fold on is broken a little before that, which leaves room for
 * the last character to be a multi-byte one.
 */
const HARD_FOLD_AT = 990;

/**
 * UTF-8 bytes per encoded-word. 39 bytes are 52 base64 characters, 64 with the
 * `=?UTF-8?B?` and `?=` around them. RFC 2047 section 2 allows 75 per word and
 * 76 per line that holds one, and the longest name a word can share a line
 * with here is "Reply-To: ", so 64 keeps every such line inside the limit.
 */
const WORD_BYTES = 39;

/** Characters of percent-encoded text per RFC 2231 parameter section, so `filename*10*=…;` fits on a folded line. */
const SECTION_CHARS = 50;

/**
 * An ASCII value with a word too long for a legal line, or with a run of
 * white space that would fold into a blank line. It is sent as encoded-words
 * instead, which carry both exactly.
 */
const UNFOLDABLE_RUN = /[^ \t]{900,}|[ \t]{60,}/;

const ENCODED_WORD = /^=\?[^?\s]+\?[BbQq]\?[^?\s]*\?=$/;

/** A surrogate with no partner. TextEncoder writes it as U+FFFD; doing that up front keeps the byte counts here exact. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * RFC 5322 3.6.8 ftext: printable US-ASCII except the colon. The length cap
 * is ours: a name cannot be folded, so it has to fit on the first line.
 */
const FIELD_NAME = /^[\x21-\x39\x3B-\x7E]{1,64}$/;

/**
 * Headers the builder writes itself. `Content-*` as a whole is refused too
 * (see `extraHeaderLines`).
 */
const OWN_HEADERS = new Set([
	"from",
	"to",
	"cc",
	"bcc",
	"reply-to",
	"subject",
	"date",
	"message-id",
	"in-reply-to",
	"references",
	"mime-version",
]);

const MEDIA_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/;

/** RFC 2046 5.1.1 bchars: up to 70 characters, the last one not a space. */
const BOUNDARY = /^[0-9A-Za-z'()+_,\-./:=? ]{0,69}[0-9A-Za-z'()+_,\-./:=?]$/;

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const BASE64_ALPHABET = utf8.encode("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/");
const HEX = "0123456789ABCDEF";

/**
 * RFC 2045 6.7 rule 2: 33-60 and 62-126 may stand for themselves. Space and
 * tab are in the table as themselves too; `quotedPrintable` escapes them where
 * they end a line (rule 3). Everything else is `=XX`, upper case (rule 1).
 */
const QP_TOKENS: string[] = Array.from({ length: 256 }, (_, byte) =>
	(byte >= 33 && byte <= 126 && byte !== 61) || byte === 32 || byte === 9
		? String.fromCharCode(byte)
		: `=${HEX[byte >> 4]}${HEX[byte & 15]}`,
);

/** A piece of the output: bytes as they are, or bytes to be written as base64. */
type Segment = Uint8Array | { base64: Uint8Array };

/** A MIME entity: its own Content-* header lines (unfolded) and its body. */
interface Entity {
	mediaType: string;
	headers: string[];
	body: Segment[];
}

const isAscii = (value: string) => /^[\x00-\x7F]*$/.test(value);

/** The input is typed, but it is data from storage: anything that is not text counts as absent. */
const asText = (value: unknown) => (typeof value === "string" ? value : typeof value === "number" ? String(value) : "");

/**
 * A header value that cannot break out of its line: a line break, with the
 * white space after it, becomes one space (so words on two lines do not run
 * together), NUL and the other control characters are dropped. TAB stays, it
 * is legal white space.
 */
function cleanHeaderValue(value: unknown): string {
	return asText(value)
		.replace(/[\r\n]+[ \t]*/g, " ")
		.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "")
		.replace(LONE_SURROGATE, "\uFFFD")
		.trim();
}

/** RFC 5322 3.2.4 quoted-string: only `"` and `\` need a backslash. */
const quote = (value: string) => `"${value.replace(/["\\]/g, "\\$&")}"`;

/** Bytes of one code point in UTF-8. */
const utf8Width = (codePoint: number) => (codePoint < 0x80 ? 1 : codePoint < 0x800 ? 2 : codePoint < 0x10000 ? 3 : 4);

/** Size of `base64Into`'s output for `length` input bytes: 76 character lines, CRLF between them, none after the last. */
function base64Size(length: number): number {
	const chars = Math.ceil(length / 3) * 4;
	return chars === 0 ? 0 : chars + (Math.ceil(chars / 76) - 1) * 2;
}

/**
 * Writes `source` as base64 into `target` at `offset` and returns the offset
 * after it. Lines are 76 characters (RFC 2045 6.8). It writes straight into
 * the message buffer, three bytes at a time, so a 20 MB attachment costs one
 * pass and no intermediate string.
 */
function base64Into(source: Uint8Array, target: Uint8Array, offset: number): number {
	const length = source.length;
	let column = 0;
	for (let i = 0; i < length; i += 3) {
		if (column === 76) {
			target[offset++] = 13;
			target[offset++] = 10;
			column = 0;
		}
		const a = source[i];
		const b = i + 1 < length ? source[i + 1] : 0;
		const c = i + 2 < length ? source[i + 2] : 0;
		target[offset++] = BASE64_ALPHABET[a >> 2];
		target[offset++] = BASE64_ALPHABET[((a & 3) << 4) | (b >> 4)];
		target[offset++] = i + 1 < length ? BASE64_ALPHABET[((b & 15) << 2) | (c >> 6)] : 61;
		target[offset++] = i + 2 < length ? BASE64_ALPHABET[c & 63] : 61;
		column += 4;
	}
	return offset;
}

/**
 * RFC 2047 encoded-words for `text`, separated by one space. Each word holds
 * whole characters: section 5 forbids splitting a multi-octet character
 * between two words, and a client decodes each word on its own.
 */
function encodeWords(text: string): string {
	const words: string[] = [];
	let chunk = "";
	let size = 0;
	const flush = () => {
		const bytes = utf8.encode(chunk);
		const encoded = new Uint8Array(base64Size(bytes.length));
		base64Into(bytes, encoded, 0);
		words.push(`=?UTF-8?B?${String.fromCharCode(...encoded)}?=`);
		chunk = "";
		size = 0;
	};
	// Iterating a string yields code points, so a surrogate pair stays together.
	for (const char of text) {
		const width = utf8Width(char.codePointAt(0) ?? 0);
		if (chunk && size + width > WORD_BYTES) flush();
		chunk += char;
		size += width;
	}
	if (chunk) flush();
	return words.join(" ");
}

/**
 * An unstructured header value (Subject, extra headers). ASCII is sent as it
 * is, which also leaves a value that is already encoded-words alone.
 */
function encodeUnstructured(value: unknown): string {
	const text = cleanHeaderValue(value);
	return isAscii(text) && !UNFOLDABLE_RUN.test(text) ? text : encodeWords(text);
}

/**
 * Display-name + address formatting: quotes and escapes the name when needed,
 * RFC 2047-encodes non-ASCII names. `formatAddress("Ann Lee", "ann@example.com")`
 * → `"Ann Lee" <ann@example.com>`; empty name → bare address.
 */
export function formatAddress(name: string | null | undefined, address: string): string {
	const addrSpec = cleanHeaderValue(address).replace(/[<>]/g, "").trim();
	const displayName = cleanHeaderValue(name);
	if (!displayName) return addrSpec;
	// An encoded-word is not allowed inside a quoted-string (RFC 2047 section
	// 5), so it is one or the other. A name that is encoded-words already is
	// left as it is for the same reason.
	const preEncoded = displayName.split(/[ \t]+/).every((word) => ENCODED_WORD.test(word));
	const phrase = preEncoded ? displayName : isAscii(displayName) ? quote(displayName) : encodeWords(displayName);
	return addrSpec ? `${phrase} <${addrSpec}>` : phrase;
}

/** Splits an address list at the commas that are outside quoted strings, comments and angle brackets. */
function splitAddressList(list: string): string[] {
	const items: string[] = [];
	let start = 0;
	let quoted = false;
	let commentDepth = 0;
	let angle = false;
	for (let i = 0; i < list.length; i++) {
		const char = list[i];
		if (quoted) {
			if (char === "\\") i++;
			else if (char === '"') quoted = false;
		} else if (commentDepth > 0) {
			if (char === "\\") i++;
			else if (char === "(") commentDepth++;
			else if (char === ")") commentDepth--;
		} else if (char === '"') quoted = true;
		else if (char === "(") commentDepth = 1;
		else if (char === "<") angle = true;
		else if (char === ">") angle = false;
		else if (char === "," && !angle) {
			items.push(list.slice(start, i));
			start = i + 1;
		}
	}
	items.push(list.slice(start));
	return items;
}

/**
 * One element of an address list with the non-ASCII words of its display name
 * turned into encoded-words. The addr-spec is never touched (RFC 2047 section
 * 5 forbids an encoded-word there), and ASCII words, which may be
 * encoded-words already, are copied as they are.
 */
function encodeMailbox(item: string): string {
	if (isAscii(item)) return item;

	type Token = { kind: "space" | "word" | "other"; raw: string; text: string };
	const tokens: Token[] = [];
	const length = item.length;
	let i = 0;
	while (i < length) {
		const start = i;
		const char = item[i];
		if (char === "<") {
			// The address itself: copied as it is.
			while (i < length && item[i] !== ">") i++;
			i = Math.min(i + 1, length);
			tokens.push({ kind: "other", raw: item.slice(start, i), text: "" });
		} else if (char === " " || char === "\t") {
			while (i < length && (item[i] === " " || item[i] === "\t")) i++;
			tokens.push({ kind: "space", raw: item.slice(start, i), text: "" });
		} else if (char === '"') {
			let text = "";
			i++;
			while (i < length && item[i] !== '"') {
				if (item[i] === "\\" && i + 1 < length) i++;
				text += item[i++];
			}
			if (i >= length) {
				// No closing quote: the quote is dropped, so it cannot swallow the address that follows.
				i = start + 1;
				continue;
			}
			i++;
			tokens.push({ kind: "word", raw: item.slice(start, i), text });
		} else if (char === "(") {
			let depth = 0;
			do {
				if (item[i] === "\\") i++;
				else if (item[i] === "(") depth++;
				else if (item[i] === ")") depth--;
				i++;
			} while (i < length && depth > 0);
			i = Math.min(i, length);
			tokens.push({ kind: "other", raw: item.slice(start, i), text: "" });
		} else if (char === ":" || char === ";") {
			// Group syntax ("Team: a@x.com, b@x.com;"): the punctuation is not part of a name.
			i++;
			tokens.push({ kind: "other", raw: char, text: "" });
		} else {
			while (i < length && !' \t"(:;<'.includes(item[i])) i++;
			const raw = item.slice(start, i);
			tokens.push({ kind: "word", raw, text: raw });
		}
	}
	// An unquoted word with an "@" is an addr-spec written without angle brackets, not part of a name.
	const needsEncoding = (token: Token | undefined) =>
		token?.kind === "word" && !isAscii(token.raw) && (token.raw.startsWith('"') || !token.raw.includes("@"));
	const isEncodedWord = (token: Token | undefined) => token?.kind === "word" && ENCODED_WORD.test(token.raw);
	let out = "";
	let t = 0;
	while (t < tokens.length) {
		const token = tokens[t];
		if (token.kind === "other" && token.raw.startsWith("(") && !isAscii(token.raw)) {
			// A comment, as in the old "ann@example.com (Ann Lee)" form, may hold encoded-words too.
			const inner = token.raw.slice(1, token.raw.endsWith(")") ? -1 : undefined).replace(/\\(.)/g, "$1");
			out += `(${encodeWords(inner)})`;
			t++;
			continue;
		}
		if (!needsEncoding(token)) {
			out += token.raw;
			t++;
			continue;
		}
		// A client drops the white space between two encoded-words (RFC 2047
		// 6.2), so neighbouring non-ASCII words are encoded as one text with
		// their spaces inside it.
		let text = token.text;
		let end = t + 1;
		while (tokens[end]?.kind === "space" && needsEncoding(tokens[end + 1])) {
			text += ` ${tokens[end + 1].text}`;
			end += 2;
		}
		// The same rule applies next to a word that was encoded before it got here.
		if (tokens[t - 1]?.kind === "space" && isEncodedWord(tokens[t - 2])) text = ` ${text}`;
		if (tokens[end]?.kind === "space" && isEncodedWord(tokens[end + 1])) text += " ";
		// An encoded-word must be set off from its neighbours by white space.
		if (out && !/[ \t]$/.test(out)) out += " ";
		out += encodeWords(text);
		if (tokens[end] && tokens[end].kind !== "space") out += " ";
		t = end;
	}
	return out;
}

/** An address list as given, with raw non-ASCII display names encoded. */
function encodeAddressList(value: unknown): string {
	// A long run of white space could fold into a line of nothing else, which some parsers read as the end of the headers.
	const list = cleanHeaderValue(value).replace(/[ \t]{2,}/g, " ");
	if (isAscii(list)) return list;
	return (
		splitAddressList(list)
			.map(encodeMailbox)
			// An encoded-word may not sit right against the comma (RFC 2047 section 5 (3)).
			.map((item, index) => (index > 0 && !/^[ \t]/.test(item) ? ` ${item}` : item))
			.join(",")
	);
}

/** Message ids from a header value, each in angle brackets, whether or not they came with them. */
function messageIds(value: unknown): string[] {
	const text = cleanHeaderValue(value);
	const candidates = text.match(/<[^<>]*>/g) ?? text.split(/[\s,]+/);
	return candidates
		.map((id) => id.replace(/[<>\s]/g, ""))
		.filter(Boolean)
		.map((id) => `<${id}>`);
}

/** RFC 5322 3.3 date-time in UTC, e.g. `Tue, 01 Dec 2026 10:20:30 +0000`; null when there is no usable date. */
function formatDate(value: unknown): string | null {
	let date: Date;
	if (value instanceof Date) date = value;
	else if (typeof value === "string" && value.trim() !== "") date = new Date(value);
	else if (typeof value === "number") date = new Date(value);
	else return null;
	if (Number.isNaN(date.getTime())) return null;
	const year = date.getUTCFullYear();
	// RFC 5322 3.3: "The year is any numeric year 1900 or later", written with four digits here.
	if (year < 1900 || year > 9999) return null;
	const two = (n: number) => String(n).padStart(2, "0");
	return (
		`${DAYS[date.getUTCDay()]}, ${two(date.getUTCDate())} ${MONTHS[date.getUTCMonth()]} ${year} ` +
		`${two(date.getUTCHours())}:${two(date.getUTCMinutes())}:${two(date.getUTCSeconds())} +0000`
	);
}

/**
 * Folds one header line ("Name: value", no line breaks in it). A fold goes in
 * front of white space that is already there, so unfolding gives the same
 * value back. A stretch with no white space runs on to the hard limit and is
 * then broken with an added space, which keeps the message legal at the cost
 * of that one (already absurd) token.
 */
function foldHeader(line: string): string {
	let out = "";
	let lineStart = 0;
	let lineBytes = 0;
	let foldPoint = -1;
	let bytesAtFoldPoint = 0;
	let seenText = false;
	for (let i = 0; i < line.length; i++) {
		const code = line.charCodeAt(i);
		const isSpace = code === 32 || code === 9;
		const lowSurrogate = code >= 0xdc00 && code <= 0xdfff;
		// Counted in UTF-8 bytes per UTF-16 unit, so a surrogate pair comes to its four.
		const width = code < 0x80 ? 1 : code < 0x800 || (code >= 0xd800 && code <= 0xdfff) ? 2 : 3;
		// Only white space that follows text is a fold point: a folded line must not be white space alone.
		if (isSpace && seenText) {
			foldPoint = i;
			bytesAtFoldPoint = lineBytes;
		}
		if (!isSpace) seenText = true;
		if (lineBytes + width > FOLD_AT && foldPoint > lineStart) {
			out += line.slice(lineStart, foldPoint) + CRLF;
			lineStart = foldPoint;
			lineBytes -= bytesAtFoldPoint;
			foldPoint = -1;
			seenText = !isSpace;
		} else if (lineBytes + width > HARD_FOLD_AT && !lowSurrogate) {
			out += `${line.slice(lineStart, i)}${CRLF} `;
			lineStart = i;
			lineBytes = 1;
			foldPoint = -1;
		}
		lineBytes += width;
	}
	return out + line.slice(lineStart);
}

/** RFC 2045 6.7 quoted-printable of text whose line breaks are already CRLF. */
function quotedPrintable(bytes: Uint8Array): string {
	const out: string[] = [];
	const length = bytes.length;
	let line = "";
	for (let i = 0; i < length; i++) {
		const byte = bytes[i];
		if (byte === 13 && bytes[i + 1] === 10) {
			out.push(line, CRLF);
			line = "";
			i++;
			continue;
		}
		// Rule 3: white space at the end of a line is escaped, or a relay may strip it.
		const endsLine = i + 1 === length || (bytes[i + 1] === 13 && bytes[i + 2] === 10);
		const token = (byte === 32 || byte === 9) && endsLine ? `=${HEX[byte >> 4]}${HEX[byte & 15]}` : QP_TOKENS[byte];
		// Rule 5: at most 76 characters with the "=" of the soft break. A token
		// is added whole, so an "=XX" never straddles two lines.
		if (line.length + token.length > 75) {
			out.push(line, `=${CRLF}`);
			line = "";
		}
		line += token;
	}
	out.push(line);
	return out.join("");
}

/**
 * A text part. When the body is sent as readable lines (7bit or
 * quoted-printable), those lines are added to `readable` so a boundary can be
 * checked against them.
 */
function textPart(subtype: "plain" | "html", content: string, readable: string[]): Entity {
	const bytes = utf8.encode(content.replace(/\r\n|\r|\n/g, CRLF));
	const length = bytes.length;
	// 7bit needs short lines of printable ASCII (RFC 2045 2.7); count what quoted-printable would have to escape.
	let sevenBit = true;
	let escapes = 0;
	let lineLength = 0;
	for (let i = 0; i < length; i++) {
		const byte = bytes[i];
		if (byte === 13 && bytes[i + 1] === 10) {
			lineLength = 0;
			i++;
		} else if (byte === 9 || (byte >= 32 && byte <= 126)) {
			if (byte === 61) escapes++;
			if (++lineLength > 998) sevenBit = false;
		} else {
			escapes++;
			sevenBit = false;
		}
	}

	let encoding: string;
	let body: Segment;
	if (sevenBit) {
		encoding = "7bit";
		body = bytes;
		readable.push(new TextDecoder().decode(bytes));
	} else if (escapes * 2 > length) {
		// More than half of the bytes would become "=XX" (Cyrillic, Greek, CJK,
		// emoji): quoted-printable would be over twice the size, against a
		// third more for base64, and no easier to read.
		encoding = "base64";
		body = { base64: bytes };
	} else {
		encoding = "quoted-printable";
		const encoded = quotedPrintable(bytes);
		body = utf8.encode(encoded);
		readable.push(encoded);
	}
	return {
		mediaType: `text/${subtype}`,
		headers: [`Content-Type: text/${subtype}; charset=utf-8`, `Content-Transfer-Encoding: ${encoding}`],
		body: [body],
	};
}

/**
 * A filename with no path separators or control characters; "attachment" when
 * nothing is left. It is cut to 255 characters (the extension is kept), which
 * is what a file system takes and keeps the quoted form inside one legal line.
 */
function cleanFilename(filename: unknown): string {
	const name = asText(filename)
		.replace(/[\\/]/g, "")
		.replace(/[\x00-\x1F\x7F-\x9F\u2028\u2029]/g, "")
		.trim();
	if (name === "" || /^\.+$/.test(name)) return "attachment";
	const chars = Array.from(name);
	if (chars.length <= 255) return name;
	const extension = /\.[^.\s]{1,16}$/.exec(name)?.[0] ?? "";
	return chars.slice(0, 255 - Array.from(extension).length).join("") + extension;
}

/**
 * RFC 2231 extended parameter: `name*=UTF-8''…`, or numbered sections
 * (`name*0*=UTF-8''…`, `name*1*=…`) when the value is too long for one line.
 * The charset goes on the first section only (section 4.1). A section holds
 * whole characters.
 */
function extendedParameter(name: string, value: string): string[] {
	const pieces: string[] = [];
	for (const char of value) {
		// attribute-char (RFC 2231 section 7): ASCII without space, controls, "*", "'", "%" and the tspecials.
		if (/^[A-Za-z0-9!#$&+\-.^_`{|}~]$/.test(char)) pieces.push(char);
		else pieces.push(Array.from(utf8.encode(char), (byte) => `%${HEX[byte >> 4]}${HEX[byte & 15]}`).join(""));
	}
	const sections: string[] = [];
	let section = "";
	for (const piece of pieces) {
		if (section && section.length + piece.length > SECTION_CHARS) {
			sections.push(section);
			section = "";
		}
		section += piece;
	}
	sections.push(section);
	if (sections.length === 1) return [`${name}*=UTF-8''${sections[0]}`];
	return sections.map((text, index) => `${name}*${index}*=${index === 0 ? "UTF-8''" : ""}${text}`);
}

const cleanContentId = (contentId: unknown) => cleanHeaderValue(contentId).replace(/[<>\s]/g, "");

function attachmentPart(attachment: MimeAttachment): Entity {
	let mediaType = cleanHeaderValue(attachment.mimetype).split(";")[0].trim().toLowerCase();
	// A multipart/* or message/* body may not be base64 (RFC 2046 5.1 and
	// 5.2.1), and a client would look for parts inside it. It travels as an
	// opaque file instead.
	if (!MEDIA_TYPE.test(mediaType) || mediaType.startsWith("multipart/") || mediaType.startsWith("message/")) {
		mediaType = "application/octet-stream";
	}
	const filename = cleanFilename(attachment.filename);
	const disposition = attachment.inline ? "inline" : "attachment";
	const contentId = cleanContentId(attachment.contentId);
	const content = (attachment as { content?: unknown }).content;
	const bytes =
		content instanceof Uint8Array
			? content
			: ArrayBuffer.isView(content)
				? new Uint8Array(content.buffer, content.byteOffset, content.byteLength)
				: content instanceof ArrayBuffer
					? new Uint8Array(content)
					: new Uint8Array(0);

	const headers: string[] = [];
	if (isAscii(filename)) {
		headers.push(`Content-Type: ${mediaType}; name=${quote(filename)}`);
		headers.push("Content-Transfer-Encoding: base64");
		headers.push(`Content-Disposition: ${disposition}; filename=${quote(filename)}`);
	} else {
		// RFC 2231 is the standard form. Clients that predate it read `name`
		// from Content-Type and expect encoded-words there, although RFC 2047
		// section 5 does not allow them in a parameter.
		headers.push(`Content-Type: ${mediaType}; name="${encodeWords(filename)}"`);
		headers.push("Content-Transfer-Encoding: base64");
		headers.push(`Content-Disposition: ${disposition}; ${extendedParameter("filename", filename).join("; ")}`);
	}
	if (contentId) headers.push(`Content-ID: <${contentId}>`);
	return { mediaType, headers, body: [{ base64: bytes }] };
}

/** Header block, blank line, body. No line break after the body. */
function writeEntity(entity: Entity, out: Segment[], messageHeaders: string[] = []): void {
	let head = "";
	for (const line of messageHeaders) head += foldHeader(line) + CRLF;
	for (const line of entity.headers) head += foldHeader(line) + CRLF;
	out.push(utf8.encode(head + CRLF));
	for (const segment of entity.body) out.push(segment);
}

/** "=_" cannot occur in quoted-printable or base64 output, and 24 random characters do not occur in 7bit text by chance. */
function randomBoundary(): string {
	let token = "=_cm_";
	for (const byte of crypto.getRandomValues(new Uint8Array(24))) token += (byte % 36).toString(36);
	return token;
}

/**
 * Boundary tokens for one message. A token is refused when it is not a legal
 * boundary, when it is a prefix of (or prefixed by) one already used, or when
 * "--token" occurs in a text body as it is sent: RFC 2046 5.1.1 says a
 * delimiter must not appear in the parts it encloses, not even as the start of
 * a line. Base64 bodies cannot contain "--", so only the readable bodies are
 * checked.
 */
function boundarySource(generate: (() => string) | undefined, readable: string[]): () => string {
	const used: string[] = [];
	const usable = (token: unknown): token is string =>
		typeof token === "string" &&
		BOUNDARY.test(token) &&
		!used.some((other) => other.startsWith(token) || token.startsWith(other)) &&
		!readable.some((body) => body.includes(`--${token}`));
	return () => {
		// An injected generator gets a few tries, then the random one takes over.
		for (let attempt = 0; generate && attempt < 4; attempt++) {
			const token: unknown = generate();
			if (usable(token)) {
				used.push(token);
				return token;
			}
		}
		for (;;) {
			const token = randomBoundary();
			if (usable(token)) {
				used.push(token);
				return token;
			}
		}
	};
}

/**
 * Extra headers as "Name: value" lines. Every `Content-*` name is refused, not
 * only Content-Type and Content-Transfer-Encoding: RFC 2045 section 9 keeps
 * that prefix for fields that describe the body, and the body here is rebuilt,
 * so a stored Content-Length or Content-MD5 would be wrong.
 */
function extraHeaderLines(headers: unknown): string[] {
	const lines: string[] = [];
	if (!Array.isArray(headers)) return lines;
	for (const header of headers) {
		const name = typeof header?.name === "string" ? header.name : "";
		const lower = name.toLowerCase();
		if (!FIELD_NAME.test(name) || OWN_HEADERS.has(lower) || lower.startsWith("content-")) continue;
		lines.push(`${name}: ${encodeUnstructured(header.value)}`.trimEnd());
	}
	return lines;
}

export function buildMimeMessage(input: MimeMessageInput, options?: MimeBuildOptions): Uint8Array {
	const message = (input ?? {}) as MimeMessageInput;

	const headers: string[] = [];
	const add = (name: string, value: string | null) => {
		if (value) headers.push(`${name}: ${value}`);
	};
	add("From", encodeAddressList(message.from));
	add("To", encodeAddressList(message.to));
	add("Cc", encodeAddressList(message.cc));
	add("Bcc", encodeAddressList(message.bcc));
	add("Reply-To", encodeAddressList(message.replyTo));
	add("Subject", encodeUnstructured(message.subject));
	add("Date", formatDate(message.date));
	add("Message-ID", messageIds(message.messageId)[0] ?? null);
	add("In-Reply-To", messageIds(message.inReplyTo).join(" "));
	add("References", (Array.isArray(message.references) ? message.references : []).flatMap(messageIds).join(" "));
	headers.push("MIME-Version: 1.0");
	headers.push(...extraHeaderLines(message.headers));

	const html = typeof message.html === "string" && message.html !== "" ? message.html : null;
	const text = typeof message.text === "string" && message.text !== "" ? message.text : null;
	const attachments = (Array.isArray(message.attachments) ? message.attachments : []).filter(Boolean);
	// Only an image the HTML can point at with cid: belongs next to it.
	const related: MimeAttachment[] = html === null ? [] : attachments.filter((a) => a.inline && cleanContentId(a.contentId));
	const mixed = attachments.filter((a) => !related.includes(a));

	// The text parts are encoded first, so a boundary can be checked against the lines they are sent as.
	const readable: string[] = [];
	const textEntity = text !== null || html === null ? textPart("plain", text ?? "", readable) : null;
	const htmlEntity = html !== null ? textPart("html", html, readable) : null;

	const nextBoundary = boundarySource(typeof options?.boundary === "function" ? options.boundary : undefined, readable);
	const multipart = (subtype: string, children: Entity[], parameters = ""): Entity => {
		const boundary = nextBoundary();
		const body: Segment[] = [];
		for (const child of children) {
			body.push(utf8.encode(`--${boundary}${CRLF}`));
			writeEntity(child, body);
			// This CRLF belongs to the delimiter that follows, not to the part (RFC 2046 5.1.1).
			body.push(utf8.encode(CRLF));
		}
		body.push(utf8.encode(`--${boundary}--`));
		return {
			mediaType: `multipart/${subtype}`,
			headers: [`Content-Type: multipart/${subtype};${parameters} boundary="${boundary}"`],
			body,
		};
	};

	let root: Entity;
	if (textEntity && htmlEntity) {
		// The plainest form first, the preferred one last (RFC 2046 5.1.4).
		root = multipart("alternative", [textEntity, htmlEntity]);
	} else {
		root = htmlEntity ?? textEntity ?? textPart("plain", "", readable);
	}
	if (related.length > 0) {
		// RFC 2387 3.1: the type parameter names the media type of the root part, which comes first.
		root = multipart("related", [root, ...related.map(attachmentPart)], ` type="${root.mediaType}";`);
	}
	if (mixed.length > 0) root = multipart("mixed", [root, ...mixed.map(attachmentPart)]);

	const segments: Segment[] = [];
	writeEntity(root, segments, headers);

	const sizeOf = (segment: Segment) => (segment instanceof Uint8Array ? segment.length : base64Size(segment.base64.length));
	let total = 0;
	for (const segment of segments) total += sizeOf(segment);
	// The message ends with a line break unless its last bytes already are one.
	let last: Segment | undefined;
	for (const segment of segments) if (sizeOf(segment) > 0) last = segment;
	const endsWithLineBreak =
		last instanceof Uint8Array && last.length >= 2 && last[last.length - 2] === 13 && last[last.length - 1] === 10;

	const out = new Uint8Array(total + (endsWithLineBreak ? 0 : 2));
	let offset = 0;
	for (const segment of segments) {
		if (segment instanceof Uint8Array) {
			out.set(segment, offset);
			offset += segment.length;
		} else {
			offset = base64Into(segment.base64, out, offset);
		}
	}
	if (!endsWithLineBreak) {
		out[offset++] = 13;
		out[offset++] = 10;
	}
	return out;
}

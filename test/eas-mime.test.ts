/**
 * The ActiveSync MIME builder: every message is parsed back with postal-mime
 * (the parser the app uses for inbound mail) and compared with its input, and
 * the bytes are checked against the RFC 5322 / 2045 / 2047 limits directly.
 */
import PostalMime, { decodeWords } from "postal-mime";
import { describe, expect, it } from "vitest";
import { buildMimeMessage, formatAddress, type MimeMessageInput } from "../shared/eas/mime";

const decoder = new TextDecoder();

/** A fresh deterministic boundary generator: =_test_0, =_test_1, … */
const counter = () => {
	let n = 0;
	return () => `=_test_${n++}`;
};
const build = (input: MimeMessageInput) => buildMimeMessage(input, { boundary: counter() });
const rawOf = (input: MimeMessageInput) => decoder.decode(build(input));
const parse = (input: MimeMessageInput) => PostalMime.parse(build(input));

/** postal-mime ends a decoded text part with a line break of its own; line endings and that tail are not compared. */
const norm = (text: string | undefined) => (text ?? "").replace(/\r\n/g, "\n").replace(/\n+$/, "");

/** The message's header block as physical lines (folds kept). */
const headerBlock = (raw: string) => raw.slice(0, raw.indexOf("\r\n\r\n")).split("\r\n");
/** The same, unfolded: one "Name: value" per entry. */
const headerFields = (raw: string) =>
	raw
		.slice(0, raw.indexOf("\r\n\r\n"))
		.replace(/\r\n(?=[ \t])/g, "")
		.split("\r\n");
const headerNames = (raw: string) => headerFields(raw).map((line) => line.slice(0, line.indexOf(":")));
const header = (raw: string, name: string) =>
	headerFields(raw)
		.find((line) => line.toLowerCase().startsWith(`${name.toLowerCase()}:`))
		?.slice(name.length + 1)
		.trim();
/** Everything after the first blank line. */
const bodyOf = (raw: string) => raw.slice(raw.indexOf("\r\n\r\n") + 4);

/** Only CRLF line breaks, and no line over 998 bytes. Returns the longest line. */
function checkWireFormat(bytes: Uint8Array): number {
	let lineLength = 0;
	let longest = 0;
	for (let i = 0; i < bytes.length; i++) {
		const byte = bytes[i];
		if (byte === 13) {
			if (bytes[i + 1] !== 10) throw new Error(`bare CR at ${i}`);
		} else if (byte === 10) {
			if (bytes[i - 1] !== 13) throw new Error(`bare LF at ${i}`);
			lineLength = 0;
		} else if (++lineLength > longest) {
			longest = lineLength;
		}
		if (byte === 0) throw new Error(`NUL at ${i}`);
	}
	if (longest > 998) throw new Error(`line of ${longest} bytes`);
	return longest;
}

/** Bytes 0..255, repeated. */
const allBytes = (repeat: number) => Uint8Array.from({ length: 256 * repeat }, (_, i) => i % 256);
const contentBytes = (content: unknown) => new Uint8Array(content as ArrayBuffer);

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 1, 2, 255]);
const pdf = { filename: "report.pdf", mimetype: "application/pdf", content: Uint8Array.from([37, 80, 68, 70]) };
const inlineImage = { filename: "pixel.png", mimetype: "image/png", content: PNG, contentId: "img1", inline: true };
const HTML = '<p>Hello <img src="cid:img1"></p>';

describe("formatAddress", () => {
	it("quotes the display name", () => {
		expect(formatAddress("Ann Lee", "ann@example.com")).toBe('"Ann Lee" <ann@example.com>');
	});

	it("returns the bare address when there is no name", () => {
		expect(formatAddress("", "ann@example.com")).toBe("ann@example.com");
		expect(formatAddress(null, "ann@example.com")).toBe("ann@example.com");
		expect(formatAddress(undefined, "ann@example.com")).toBe("ann@example.com");
		expect(formatAddress("   ", "ann@example.com")).toBe("ann@example.com");
	});

	it("escapes quotes and backslashes", () => {
		expect(formatAddress('Lee, Ann "AL" \\o/', "ann@example.com")).toBe('"Lee, Ann \\"AL\\" \\\\o/" <ann@example.com>');
	});

	it("encodes a non-ASCII name as encoded-words, not inside quotes", () => {
		const formatted = formatAddress("山田 太郎", "taro@example.jp");
		expect(formatted).toMatch(/^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?= <taro@example\.jp>$/);
		expect(formatted).not.toContain('"');
	});

	it("leaves a name that is already encoded-words alone", () => {
		expect(formatAddress("=?UTF-8?B?5bGx55Sw?=", "y@example.jp")).toBe("=?UTF-8?B?5bGx55Sw?= <y@example.jp>");
	});

	it("cannot be used to add a header", () => {
		const formatted = formatAddress("Ann\r\nBcc: evil@example.com", "ann@example.com\r\nX-Evil: 1");
		expect(formatted).not.toMatch(/[\r\n]/);
	});

	it("round trips through a From header", async () => {
		for (const name of ["Ann Lee", 'Lee, Ann "AL"', "Zoë Müller", "山田 太郎", "Ann 🎉 Lee", "O'Brien (Sales)"]) {
			const parsed = await parse({ from: formatAddress(name, "ann@example.com"), text: "x" });
			expect(parsed.from).toEqual({ name, address: "ann@example.com" });
		}
	});
});

describe("structure", () => {
	const top = (input: MimeMessageInput) => header(rawOf(input), "Content-Type");

	it("text only is text/plain", () => {
		expect(top({ from: "a@x.com", text: "hello" })).toBe("text/plain; charset=utf-8");
	});

	it("html only is text/html, with no multipart around it", () => {
		const raw = rawOf({ from: "a@x.com", html: "<b>hi</b>" });
		expect(header(raw, "Content-Type")).toBe("text/html; charset=utf-8");
		expect(raw).not.toContain("multipart/");
	});

	it("html and text is multipart/alternative, plain first", async () => {
		const input = { from: "a@x.com", text: "plain body", html: "<b>html body</b>" };
		const raw = rawOf(input);
		expect(header(raw, "Content-Type")).toBe('multipart/alternative; boundary="=_test_0"');
		expect(raw.indexOf("text/plain")).toBeGreaterThan(0);
		expect(raw.indexOf("text/plain")).toBeLessThan(raw.indexOf("text/html"));
		const parsed = await parse(input);
		expect(norm(parsed.text)).toBe("plain body");
		expect(norm(parsed.html)).toBe("<b>html body</b>");
	});

	it("neither html nor text is an empty text/plain part", async () => {
		const raw = rawOf({ from: "a@x.com" });
		expect(header(raw, "Content-Type")).toBe("text/plain; charset=utf-8");
		expect(bodyOf(raw).trim()).toBe("");
		expect(norm((await parse({ from: "a@x.com", html: "", text: null })).text)).toBe("");
	});

	it("an inline image with a content id and html is multipart/related", () => {
		expect(top({ from: "a@x.com", html: HTML, attachments: [inlineImage] })).toBe(
			'multipart/related; type="text/html"; boundary="=_test_0"',
		);
	});

	it("related wraps the alternative when there is text too", () => {
		const raw = rawOf({ from: "a@x.com", html: HTML, text: "Hello", attachments: [inlineImage] });
		expect(header(raw, "Content-Type")).toBe('multipart/related; type="multipart/alternative"; boundary="=_test_1"');
		expect(raw.indexOf("multipart/alternative; boundary")).toBeLessThan(raw.indexOf("image/png"));
	});

	it("any other attachment makes the outermost part multipart/mixed", () => {
		expect(top({ from: "a@x.com", text: "x", attachments: [pdf] })).toBe('multipart/mixed; boundary="=_test_0"');
		expect(top({ from: "a@x.com", html: HTML, attachments: [pdf] })).toBe('multipart/mixed; boundary="=_test_0"');
		expect(top({ from: "a@x.com", attachments: [pdf] })).toBe('multipart/mixed; boundary="=_test_0"');
	});

	it("an inline attachment is not related without a content id or without html", () => {
		expect(top({ from: "a@x.com", html: HTML, attachments: [{ ...inlineImage, contentId: null }] })).toMatch(
			/^multipart\/mixed;/,
		);
		expect(top({ from: "a@x.com", html: HTML, attachments: [{ ...inlineImage, contentId: "<>" }] })).toMatch(
			/^multipart\/mixed;/,
		);
		expect(top({ from: "a@x.com", text: "x", attachments: [inlineImage] })).toMatch(/^multipart\/mixed;/);
		expect(top({ from: "a@x.com", html: HTML, attachments: [{ ...inlineImage, inline: false }] })).toMatch(
			/^multipart\/mixed;/,
		);
	});

	it("nests mixed > related > alternative, each with its own boundary", async () => {
		const input = { from: "a@x.com", html: HTML, text: "Hello", attachments: [pdf, inlineImage] };
		const raw = rawOf(input);
		expect(header(raw, "Content-Type")).toBe('multipart/mixed; boundary="=_test_2"');
		const order = ["multipart/mixed", "multipart/related", "multipart/alternative", "text/plain", "text/html", "image/png", "application/pdf"];
		const positions = order.map((type) => raw.indexOf(`Content-Type: ${type}`));
		expect(positions.every((p) => p >= 0)).toBe(true);
		expect([...positions].sort((a, b) => a - b)).toEqual(positions);
		// Each level closes, innermost first.
		expect(raw.indexOf("--=_test_0--")).toBeLessThan(raw.indexOf("--=_test_1--"));
		expect(raw.indexOf("--=_test_1--")).toBeLessThan(raw.indexOf("--=_test_2--"));

		const parsed = await parse(input);
		expect(norm(parsed.text)).toBe("Hello");
		expect(norm(parsed.html)).toBe(HTML);
		expect(parsed.attachments.map((a) => [a.filename, a.disposition, a.related ?? false])).toEqual([
			["pixel.png", "inline", true],
			["report.pdf", "attachment", false],
		]);
	});
});

describe("headers", () => {
	it("writes the headers in the fixed order", () => {
		const raw = rawOf({
			headers: [{ name: "X-Mailer", value: "cloudmail" }],
			references: ["r1@host"],
			inReplyTo: "p@host",
			messageId: "m@host",
			date: "2026-12-01T10:20:30Z",
			subject: "Order",
			replyTo: "r@x.com",
			bcc: "b@x.com",
			cc: "c@x.com",
			to: "t@x.com",
			from: "f@x.com",
			text: "x",
		});
		expect(headerNames(raw)).toEqual([
			"From",
			"To",
			"Cc",
			"Bcc",
			"Reply-To",
			"Subject",
			"Date",
			"Message-ID",
			"In-Reply-To",
			"References",
			"MIME-Version",
			"X-Mailer",
			"Content-Type",
			"Content-Transfer-Encoding",
		]);
		expect(header(raw, "MIME-Version")).toBe("1.0");
	});

	it("omits headers that have no value, but always writes MIME-Version", () => {
		const raw = rawOf({ from: "f@x.com", to: null, cc: "", subject: null, date: null, references: [], text: "x" });
		expect(headerNames(raw)).toEqual(["From", "MIME-Version", "Content-Type", "Content-Transfer-Encoding"]);
	});

	it("formats the date as RFC 5322 in UTC", () => {
		expect(header(rawOf({ from: "f@x.com", date: "2026-12-01T10:20:30Z" }), "Date")).toBe("Tue, 01 Dec 2026 10:20:30 +0000");
		expect(header(rawOf({ from: "f@x.com", date: new Date(Date.UTC(2026, 11, 1, 10, 20, 30)) }), "Date")).toBe(
			"Tue, 01 Dec 2026 10:20:30 +0000",
		);
		// A local offset is converted, not copied.
		expect(header(rawOf({ from: "f@x.com", date: "2026-03-05T01:02:03+05:30" }), "Date")).toBe("Wed, 04 Mar 2026 19:32:03 +0000");
	});

	it("omits an invalid or missing date", () => {
		for (const date of ["not a date", "", "   ", null, undefined, new Date(Number.NaN)]) {
			expect(headerNames(rawOf({ from: "f@x.com", date }))).not.toContain("Date");
		}
	});

	it("round trips the date", async () => {
		const parsed = await parse({ from: "f@x.com", date: "2026-12-01T10:20:30Z", text: "x" });
		expect(parsed.date).toBe("2026-12-01T10:20:30.000Z");
	});

	it("preserves Message-ID, In-Reply-To and References, with angle brackets either way", async () => {
		const parsed = await parse({
			from: "f@x.com",
			messageId: "abc.123@mail.example.com",
			inReplyTo: "<parent@mail.example.com>",
			references: ["root@mail.example.com", "<mid@mail.example.com>", "<parent@mail.example.com>"],
			text: "x",
		});
		expect(parsed.messageId).toBe("<abc.123@mail.example.com>");
		expect(parsed.inReplyTo).toBe("<parent@mail.example.com>");
		expect(parsed.references).toBe("<root@mail.example.com> <mid@mail.example.com> <parent@mail.example.com>");
	});

	it("folds a long References header between ids and keeps every id whole", async () => {
		const references = Array.from({ length: 40 }, (_, i) => `ref-${i}-0123456789abcdef@mail.example.com`);
		const input = { from: "f@x.com", references, text: "x" };
		const raw = rawOf(input);
		for (const line of headerBlock(raw)) expect(line.length).toBeLessThanOrEqual(78);
		const parsed = await parse(input);
		expect(parsed.references).toBe(references.map((id) => `<${id}>`).join(" "));
	});

	it("round trips an ASCII subject", async () => {
		const input = { from: "f@x.com", subject: "Re: Q4 numbers (final) = 100%?", text: "x" };
		expect(header(rawOf(input), "Subject")).toBe("Re: Q4 numbers (final) = 100%?");
		expect((await parse(input)).subject).toBe("Re: Q4 numbers (final) = 100%?");
	});

	it("round trips non-ASCII subjects", async () => {
		for (const subject of [
			"Grüße aus Zürich",
			"日本語の件名",
			"Привет, мир",
			"Launch 🎉🚀 day",
			"مرحبا بالعالم",
			"mixed ASCII and 日本語 and émoji 🎉 together",
		]) {
			const input = { from: "f@x.com", subject, text: "x" };
			expect(isAsciiOnly(headerBlock(rawOf(input)).join(""))).toBe(true);
			expect((await parse(input)).subject).toBe(subject);
		}
	});

	it("round trips a very long ASCII subject, folded at 78 columns", async () => {
		const subject = Array.from({ length: 120 }, (_, i) => `word${i}`).join(" ");
		const input = { from: "f@x.com", subject, text: "x" };
		const raw = rawOf(input);
		const lines = headerBlock(raw);
		expect(lines.filter((line) => line.startsWith(" ")).length).toBeGreaterThan(5);
		for (const line of lines) expect(line.length).toBeLessThanOrEqual(78);
		expect((await parse(input)).subject).toBe(subject);
	});

	it("round trips a very long non-ASCII subject as several encoded-words", async () => {
		const subject = "日本語の件名はとても長い🎉。".repeat(40);
		const input = { from: "f@x.com", subject, text: "x" };
		const raw = rawOf(input);
		const words = raw.match(/=\?UTF-8\?B\?[A-Za-z0-9+/=]*\?=/g) ?? [];
		expect(words.length).toBeGreaterThan(20);
		for (const line of headerBlock(raw)) expect(line.length).toBeLessThanOrEqual(76);
		expect((await parse(input)).subject).toBe(subject);
	});

	it("keeps every encoded-word within 75 characters and on a character boundary", () => {
		// 1, 2, 3 and 4 byte characters at every alignment.
		for (const unit of ["é", "日", "🎉", "aé", "a日", "ab🎉", "é日🎉a"]) {
			for (let lead = 0; lead < 4; lead++) {
				const subject = "x".repeat(lead) + unit.repeat(60);
				const raw = rawOf({ from: "f@x.com", subject, text: "x" });
				const words = raw.match(/=\?UTF-8\?B\?[A-Za-z0-9+/=]*\?=/g) ?? [];
				expect(words.length).toBeGreaterThan(1);
				let joined = "";
				for (const word of words) {
					expect(word.length).toBeLessThanOrEqual(75);
					const bytes = Uint8Array.from(atob(word.slice(10, -2)), (c) => c.charCodeAt(0));
					// Each word decodes on its own: a split character would throw here.
					joined += new TextDecoder("utf-8", { fatal: true }).decode(bytes);
				}
				expect(joined).toBe(subject);
			}
		}
	});

	it("separates encoded-words by folding white space", () => {
		const raw = rawOf({ from: "f@x.com", subject: "日本語".repeat(40), text: "x" });
		expect(raw).not.toMatch(/\?==\?/);
		const subjectLines = headerBlock(raw).filter((line) => line.includes("=?UTF-8?B?"));
		// One word per line: the first after "Subject: ", the rest after the fold's space.
		for (const line of subjectLines) expect(line).toMatch(/^(Subject:| )\s?=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/);
	});

	it("leaves a subject that is already encoded-words alone", async () => {
		const encoded = "=?UTF-8?B?5pel5pys6Kqe?= =?UTF-8?Q?caf=C3=A9?=";
		const input = { from: "f@x.com", subject: encoded, text: "x" };
		expect(header(rawOf(input), "Subject")).toBe(encoded);
		expect((await parse(input)).subject).toBe("日本語café");
	});

	it("keeps a subject with no spaces inside the 998 byte limit", async () => {
		const subject = "A".repeat(5000);
		const input = { from: "f@x.com", subject, text: "x" };
		expect(checkWireFormat(build(input))).toBeLessThanOrEqual(78);
		expect((await parse(input)).subject).toBe(subject);
	});

	it("round trips display names in from, to and cc", async () => {
		const parsed = await parse({
			from: formatAddress('Lee, Ann "AL"', "ann@example.com"),
			to: [formatAddress("Bob Stone", "bob@example.com"), formatAddress("Zoë Müller", "zoe@example.com"), "bare@example.com"].join(", "),
			cc: [formatAddress("山田 太郎", "taro@example.jp"), formatAddress("O'Neil, Pat", "pat@example.com")].join(", "),
			text: "x",
		});
		expect(parsed.from).toEqual({ name: 'Lee, Ann "AL"', address: "ann@example.com" });
		expect(parsed.to).toEqual([
			{ name: "Bob Stone", address: "bob@example.com" },
			{ name: "Zoë Müller", address: "zoe@example.com" },
			{ name: "", address: "bare@example.com" },
		]);
		expect(parsed.cc).toEqual([
			{ name: "山田 太郎", address: "taro@example.jp" },
			{ name: "O'Neil, Pat", address: "pat@example.com" },
		]);
	});

	it("encodes raw non-ASCII display names in a list, and never the addr-spec", async () => {
		const input = {
			from: "Zoë Müller <zoe@example.com>",
			to: 'Zoë Müller <zoe@example.com>,"Søren, Å" <soren@example.dk>, =?UTF-8?B?5bGx55Sw?= <yamada@example.jp>, plain@example.com, Ann Lee <ann@example.com>',
			cc: "山田 太郎 <taro@example.jp>",
			replyTo: "Zoë <reply@example.com>",
			bcc: "Ünsal <hidden@example.com>",
			text: "x",
		};
		const raw = rawOf(input);
		expect(isAsciiOnly(headerBlock(raw).join(""))).toBe(true);
		for (const address of ["<zoe@example.com>", "<soren@example.dk>", "<yamada@example.jp>", "plain@example.com", "Ann Lee <ann@example.com>"]) {
			expect(header(raw, "To")).toContain(address);
		}
		// The word that was already encoded is copied, not encoded again.
		expect(header(raw, "To")).toContain("=?UTF-8?B?5bGx55Sw?= <yamada@example.jp>");

		const parsed = await parse(input);
		expect(parsed.from).toEqual({ name: "Zoë Müller", address: "zoe@example.com" });
		expect(parsed.to).toEqual([
			{ name: "Zoë Müller", address: "zoe@example.com" },
			{ name: "Søren, Å", address: "soren@example.dk" },
			{ name: "山田", address: "yamada@example.jp" },
			{ name: "", address: "plain@example.com" },
			{ name: "Ann Lee", address: "ann@example.com" },
		]);
		expect(parsed.cc).toEqual([{ name: "山田 太郎", address: "taro@example.jp" }]);
		expect(parsed.replyTo).toEqual([{ name: "Zoë", address: "reply@example.com" }]);
		expect(parsed.bcc).toEqual([{ name: "Ünsal", address: "hidden@example.com" }]);
	});

	it("keeps the space between an ASCII word and a non-ASCII word of one name", async () => {
		const parsed = await parse({ from: "Dr Zoë Müller PhD <zoe@example.com>", text: "x" });
		expect(parsed.from).toEqual({ name: "Dr Zoë Müller PhD", address: "zoe@example.com" });
	});

	it("folds a long address list at 78 columns", async () => {
		const to = Array.from({ length: 60 }, (_, i) => formatAddress(`Person Number ${i}`, `person${i}@example.com`)).join(", ");
		const input = { from: "f@x.com", to, text: "x" };
		for (const line of headerBlock(rawOf(input))) expect(line.length).toBeLessThanOrEqual(78);
		const parsed = await parse(input);
		expect(parsed.to).toHaveLength(60);
		expect(parsed.to?.[59]).toEqual({ name: "Person Number 59", address: "person59@example.com" });
	});

	it("emits extra headers after the standard ones and encodes their values", async () => {
		const input = {
			from: "f@x.com",
			text: "x",
			headers: [
				{ name: "X-Mailer", value: "cloudmail" },
				{ name: "List-Unsubscribe", value: "<mailto:u@x.com>" },
				{ name: "X-Note", value: "Grüße" },
			],
		};
		const raw = rawOf(input);
		expect(header(raw, "X-Mailer")).toBe("cloudmail");
		expect(header(raw, "List-Unsubscribe")).toBe("<mailto:u@x.com>");
		// postal-mime hands back a header it does not know as it was sent.
		const note = (await parse(input)).headers.find((h) => h.key === "x-note")?.value ?? "";
		expect(note).toMatch(/^=\?UTF-8\?B\?/);
		expect(decodeWords(note)).toBe("Grüße");
	});

	it("skips extra headers that duplicate a structural header or have an invalid name", () => {
		const raw = rawOf({
			from: "f@x.com",
			subject: "Real",
			text: "x",
			headers: [
				{ name: "Content-Type", value: "text/evil" },
				{ name: "content-transfer-encoding", value: "binary" },
				{ name: "MIME-Version", value: "9.9" },
				{ name: "Subject", value: "Fake" },
				{ name: "FROM", value: "evil@example.com" },
				{ name: "Bcc", value: "evil@example.com" },
				{ name: "Message-Id", value: "<evil@host>" },
				{ name: "Content-Length", value: "1" },
				{ name: "Bad Name", value: "1" },
				{ name: "Bad:Name", value: "1" },
				{ name: "X-Evil\r\nBcc", value: "evil@example.com" },
				{ name: "Näme", value: "1" },
				{ name: "", value: "1" },
				{ name: "X-Kept", value: "yes" },
			],
		});
		expect(headerNames(raw)).toEqual(["From", "Subject", "MIME-Version", "X-Kept", "Content-Type", "Content-Transfer-Encoding"]);
		expect(header(raw, "Content-Type")).toBe("text/plain; charset=utf-8");
		expect(header(raw, "Subject")).toBe("Real");
		expect(raw).not.toContain("evil");
	});
});

/** No byte above 127. */
function isAsciiOnly(value: string): boolean {
	return /^[\x00-\x7F]*$/.test(value);
}

describe("text bodies", () => {
	const encodingOf = (input: MimeMessageInput) => header(rawOf(input), "Content-Transfer-Encoding");

	it("sends plain ASCII as 7bit, untouched", async () => {
		const text = "Hello Ann,\n\nSee you on Monday = fine.\n-- \nBob";
		const input = { from: "f@x.com", text };
		const raw = rawOf(input);
		expect(header(raw, "Content-Transfer-Encoding")).toBe("7bit");
		expect(bodyOf(raw)).toBe("Hello Ann,\r\n\r\nSee you on Monday = fine.\r\n-- \r\nBob\r\n");
		expect(norm((await parse(input)).text)).toBe(text);
	});

	it("normalises LF, CR and CRLF line endings to CRLF", async () => {
		const input = { from: "f@x.com", text: "one\ntwo\rthree\r\nfour\n\n\rfive" };
		const bytes = build(input);
		checkWireFormat(bytes);
		expect(bodyOf(decoder.decode(bytes))).toBe("one\r\ntwo\r\nthree\r\nfour\r\n\r\n\r\nfive\r\n");
		expect(norm((await parse(input)).text)).toBe("one\ntwo\nthree\nfour\n\n\nfive");
	});

	it("sends accented Latin as quoted-printable", async () => {
		const text = "Chère Zoë,\n\nVoilà le café crème à 3,50 € — déjà payé.\nÀ bientôt !";
		const input = { from: "f@x.com", text, html: `<p>${text.replace(/\n/g, "<br>\n")}</p>` };
		const raw = rawOf(input);
		expect(raw.match(/Content-Transfer-Encoding: quoted-printable/g)).toHaveLength(2);
		expect(raw).toContain("Ch=C3=A8re Zo=C3=AB,");
		expect(isAsciiOnly(raw)).toBe(true);
		const parsed = await parse(input);
		expect(norm(parsed.text)).toBe(text);
		expect(norm(parsed.html)).toBe(input.html);
	});

	it("sends CJK, Cyrillic and emoji as base64, and round trips them", async () => {
		for (const text of [
			"日本語の本文です。\n二行目もあります。",
			"Привет, мир! Это тест.",
			"🎉🚀✨ launch day 🎉🚀✨ 🎉🚀✨ 🎉🚀✨",
			"مرحبا بالعالم",
		]) {
			const input = { from: "f@x.com", text, html: `<p>${text}</p>` };
			const raw = rawOf(input);
			expect(raw.match(/Content-Transfer-Encoding: base64/g)).toHaveLength(2);
			expect(isAsciiOnly(raw)).toBe(true);
			const parsed = await parse(input);
			expect(norm(parsed.text)).toBe(text);
			expect(norm(parsed.html)).toBe(`<p>${text}</p>`);
		}
	});

	it("uses quoted-printable for mostly-ASCII text with a few emoji", async () => {
		const text = `Thanks for the update, the launch went well 🎉 and the numbers look good.\n${"All fine here. ".repeat(20)}`;
		const input = { from: "f@x.com", text };
		expect(encodingOf(input)).toBe("quoted-printable");
		expect(rawOf(input)).toContain("=F0=9F=8E=89");
		expect(norm((await parse(input)).text)).toBe(norm(text));
	});

	it("encodes a line longer than 998 characters and round trips it", async () => {
		const long = "The quick brown fox jumps over the lazy dog. ".repeat(60).trim();
		expect(long.length).toBeGreaterThan(998);
		const text = `short line\n${long}\nlast line`;
		const input = { from: "f@x.com", text, html: `<p>${long}</p>` };
		const bytes = build(input);
		expect(checkWireFormat(bytes)).toBeLessThanOrEqual(78);
		expect(decoder.decode(bytes)).not.toContain("Content-Transfer-Encoding: 7bit");
		const parsed = await parse(input);
		expect(norm(parsed.text)).toBe(text);
		expect(norm(parsed.html)).toBe(`<p>${long}</p>`);
	});

	it("keeps a line of exactly 998 characters as 7bit, and encodes one of 999", () => {
		expect(encodingOf({ from: "f@x.com", text: `a\n${"x".repeat(998)}\nb` })).toBe("7bit");
		expect(encodingOf({ from: "f@x.com", text: `a\n${"x".repeat(999)}\nb` })).toBe("quoted-printable");
	});

	it("round trips a long line with no spaces", async () => {
		const text = "x".repeat(5000);
		const input = { from: "f@x.com", text };
		expect(checkWireFormat(build(input))).toBeLessThanOrEqual(76);
		expect(norm((await parse(input)).text)).toBe(text);
	});

	it("keeps quoted-printable lines within 76 characters and never splits an =XX", () => {
		// Every alignment of an escape against the 76 column limit.
		for (let lead = 0; lead < 80; lead++) {
			const text = `${"a".repeat(lead)}${"é=abcd".repeat(40)} tail`;
			const raw = rawOf({ from: "f@x.com", text });
			expect(header(raw, "Content-Transfer-Encoding")).toBe("quoted-printable");
			const lines = bodyOf(raw).split("\r\n");
			for (const line of lines) {
				expect(line.length).toBeLessThanOrEqual(76);
				// Without the "=" of a soft break, a line is literals and whole =XX triplets.
				expect(line.replace(/=$/, "")).toMatch(/^([^=]|=[0-9A-F]{2})*$/);
			}
			expect(lines.some((line) => line.endsWith("="))).toBe(true);
		}
	});

	it("decodes quoted-printable soft breaks back to the original at every alignment", async () => {
		for (let lead = 0; lead < 80; lead++) {
			const text = `${"a".repeat(lead)}${"é=abcd".repeat(40)} tail\nsecond line ü`;
			expect(norm((await parse({ from: "f@x.com", text })).text)).toBe(text);
		}
	});

	it("encodes trailing spaces and tabs in quoted-printable, and round trips them", async () => {
		const text = "é first line   \nsecond\t\n   \nfourth with trailing space ";
		const input = { from: "f@x.com", text };
		const raw = rawOf(input);
		expect(header(raw, "Content-Transfer-Encoding")).toBe("quoted-printable");
		for (const line of bodyOf(raw).split("\r\n")) expect(line).not.toMatch(/[ \t]$/);
		expect(raw).toContain("first line  =20\r\nsecond=09\r\n  =20\r\n");
		const parsed = await parse(input);
		expect((parsed.text ?? "").replace(/\r\n/g, "\n").replace(/\n$/, "")).toBe(text);
	});

	it("round trips trailing spaces in a 7bit body", async () => {
		const text = "first line   \nsecond\t\nthird";
		const input = { from: "f@x.com", text };
		expect(encodingOf(input)).toBe("7bit");
		expect((await parse(input)).text?.replace(/\r\n/g, "\n")).toBe(`${text}\n`);
	});

	it("escapes '=' and control characters in quoted-printable", async () => {
		const text = "é a=b c\u0001d\u007fe   f";
		const input = { from: "f@x.com", text };
		const raw = rawOf(input);
		expect(bodyOf(raw)).toBe("=C3=A9 a=3Db c=01d=7Fe =C2=A0 f\r\n");
		expect(norm((await parse(input)).text)).toBe(text);
	});

	it("a body with a NUL or a bare control character is not sent as 7bit", () => {
		expect(encodingOf({ from: "f@x.com", text: "a\u0000b" })).not.toBe("7bit");
		checkWireFormat(build({ from: "f@x.com", text: "a\u0000b", html: "<p>\u0000</p>" }));
	});

	it("round trips an html body with markup, entities and attributes", async () => {
		const html = '<!doctype html>\n<html><body style="margin:0">\n<a href="https://example.com/?a=1&amp;b=2">Link</a>\n<p>Tschüß &amp; bye</p>\n</body></html>';
		const input = { from: "f@x.com", html };
		expect(norm((await parse(input)).html)).toBe(html);
	});
});

describe("boundaries", () => {
	it("a body line that looks like a boundary does not split the message", async () => {
		const text = "before\n--=_test_0\n--=_test_0--\n--=_test_1\nafter";
		const html = "<pre>--=_test_0\n--=_test_1--</pre>";
		const input = { from: "f@x.com", text, html, attachments: [pdf] };
		const raw = rawOf(input);
		const parsed = await parse(input);
		expect(norm(parsed.text)).toBe(text);
		expect(norm(parsed.html)).toBe(html);
		expect(parsed.attachments).toHaveLength(1);
		// The boundaries in use are not the ones the body contains.
		const used = [...raw.matchAll(/boundary="([^"]+)"/g)].map((m) => m[1]);
		expect(used).toHaveLength(2);
		for (const boundary of used) {
			expect(text).not.toContain(`--${boundary}`);
			expect(html).not.toContain(`--${boundary}`);
		}
	});

	it("a body line that looks like any boundary-ish string round trips", async () => {
		const text = "--\n----\n--boundary\n--=_cm_abcdefghijklmnopqrstuvwx\n--=_cm_abcdefghijklmnopqrstuvwx--\nend";
		const input = { from: "f@x.com", text, html: "<p>x</p>", attachments: [pdf] };
		const parsed = await PostalMime.parse(buildMimeMessage(input));
		expect(norm(parsed.text)).toBe(text);
		expect(parsed.attachments).toHaveLength(1);
	});

	it("uses a different boundary at each level", () => {
		const raw = decoder.decode(buildMimeMessage({ from: "f@x.com", text: "t", html: HTML, attachments: [pdf, inlineImage] }));
		const used = [...raw.matchAll(/boundary="([^"]+)"/g)].map((m) => m[1]);
		expect(used).toHaveLength(3);
		expect(new Set(used).size).toBe(3);
		for (const boundary of used) expect(boundary).toMatch(/^=_cm_[0-9a-z]{24}$/);
	});

	it("default boundaries differ between messages", () => {
		const one = /boundary="([^"]+)"/.exec(decoder.decode(buildMimeMessage({ from: "f@x.com", text: "t", html: "h" })))?.[1];
		const two = /boundary="([^"]+)"/.exec(decoder.decode(buildMimeMessage({ from: "f@x.com", text: "t", html: "h" })))?.[1];
		expect(one).toBeTruthy();
		expect(one).not.toBe(two);
	});

	it("falls back to a random boundary when the injected one repeats or is not a legal boundary", async () => {
		for (const boundary of [() => "same", () => "bad\r\nboundary", () => 'quote"d', () => "", () => "x".repeat(80)]) {
			const input = { from: "f@x.com", text: "t", html: HTML, attachments: [pdf, inlineImage] };
			const bytes = buildMimeMessage(input, { boundary });
			checkWireFormat(bytes);
			const used = [...decoder.decode(bytes).matchAll(/boundary="([^"]+)"/g)].map((m) => m[1]);
			expect(new Set(used).size).toBe(3);
			const parsed = await PostalMime.parse(bytes);
			expect(norm(parsed.text)).toBe("t");
			expect(parsed.attachments).toHaveLength(2);
		}
	});
});

describe("attachments", () => {
	it("round trips every byte value exactly", async () => {
		const content = allBytes(3);
		const parsed = await parse({
			from: "f@x.com",
			text: "see attached",
			attachments: [{ filename: "all-bytes.bin", mimetype: "application/octet-stream", content }],
		});
		expect(parsed.attachments).toHaveLength(1);
		expect(parsed.attachments[0].filename).toBe("all-bytes.bin");
		expect(parsed.attachments[0].mimeType).toBe("application/octet-stream");
		expect(parsed.attachments[0].disposition).toBe("attachment");
		expect(contentBytes(parsed.attachments[0].content)).toEqual(content);
	});

	it("round trips lengths around the base64 padding and line boundaries", async () => {
		for (const length of [1, 2, 3, 4, 55, 56, 57, 58, 59, 113, 114, 115, 171, 1000]) {
			const content = Uint8Array.from({ length }, (_, i) => (i * 37 + 11) % 256);
			const input = { from: "f@x.com", text: "x", attachments: [{ filename: "a.bin", mimetype: "application/x-test", content }] };
			checkWireFormat(build(input));
			expect(contentBytes((await parse(input)).attachments[0].content)).toEqual(content);
		}
	});

	it("writes base64 in lines of exactly 76 characters", () => {
		const raw = rawOf({ from: "f@x.com", text: "x", attachments: [{ ...pdf, content: allBytes(4) }] });
		const part = raw.slice(raw.indexOf("Content-Disposition: attachment"));
		const lines = part.slice(part.indexOf("\r\n\r\n") + 4, part.indexOf("\r\n--=_test_0--")).split("\r\n");
		expect(lines.length).toBe(Math.ceil((Math.ceil(1024 / 3) * 4) / 76));
		for (const line of lines.slice(0, -1)) expect(line).toMatch(/^[A-Za-z0-9+/]{76}$/);
		expect(lines[lines.length - 1]).toMatch(/^[A-Za-z0-9+/]{1,76}={0,2}$/);
	});

	it("matches the platform's base64", () => {
		const content = allBytes(1);
		const raw = rawOf({ from: "f@x.com", text: "x", attachments: [{ ...pdf, content }] });
		const part = raw.slice(raw.indexOf("Content-Disposition: attachment"));
		const encoded = part.slice(part.indexOf("\r\n\r\n") + 4, part.indexOf("\r\n--=_test_0--")).replace(/\r\n/g, "");
		expect(encoded).toBe(btoa(String.fromCharCode(...content)));
	});

	it("writes an ASCII filename quoted, with quotes and backslashes escaped", async () => {
		const input = { from: "f@x.com", text: "x", attachments: [{ ...pdf, filename: 'Q4 "final" report.pdf' }] };
		const raw = rawOf(input);
		expect(raw).toContain('Content-Disposition: attachment; filename="Q4 \\"final\\" report.pdf"');
		expect(raw).toContain('Content-Type: application/pdf; name="Q4 \\"final\\" report.pdf"');
		expect((await parse(input)).attachments[0].filename).toBe('Q4 "final" report.pdf');
	});

	it("writes a non-ASCII filename as RFC 2231 filename* and an encoded name=", async () => {
		const filename = "résumé 日本.pdf";
		const input = { from: "f@x.com", text: "x", attachments: [{ ...pdf, filename }] };
		const raw = rawOf(input);
		expect(isAsciiOnly(raw)).toBe(true);
		expect(raw).toContain("filename*=UTF-8''r%C3%A9sum%C3%A9%20%E6%97%A5%E6%9C%AC.pdf");
		expect(raw).toMatch(/Content-Type: application\/pdf;\r\n name="=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?="/);
		expect((await parse(input)).attachments[0].filename).toBe(filename);
	});

	it("the encoded name= alone gives the filename back, for a client without RFC 2231", () => {
		const filename = "résumé 日本.pdf";
		const raw = rawOf({ from: "f@x.com", text: "x", attachments: [{ ...pdf, filename }] });
		const name = /name="([^"]+)"/.exec(raw.replace(/\r\n(?=[ \t])/g, ""))?.[1] ?? "";
		expect(decodeWords(name)).toBe(filename);
	});

	it("splits a long non-ASCII filename into RFC 2231 sections that fit a line", async () => {
		const filename = "とても長い日本語のファイル名がここにありますので分割されます報告書最終版 (2).pdf";
		const input = { from: "f@x.com", text: "x", attachments: [{ ...pdf, filename }] };
		const raw = rawOf(input);
		expect(raw).toContain("filename*0*=UTF-8''%E3%81%A8");
		expect(raw).toMatch(/\r\n filename\*1\*=%[0-9A-F]{2}/);
		for (const line of raw.split("\r\n")) expect(line.length).toBeLessThanOrEqual(78);
		// No percent-encoded character is cut between two sections.
		for (const section of raw.matchAll(/filename\*\d+\*=(?:UTF-8'')?([^;\r]*)/g)) {
			expect(() => decodeURIComponent(section[1])).not.toThrow();
		}
		expect((await parse(input)).attachments[0].filename).toBe(filename);
	});

	it("strips path separators and control characters from filenames", async () => {
		const cases: Array<[string, string]> = [
			["../../etc/passwd", "....etcpasswd"],
			["C:\\Users\\ann\\report.pdf", "C:Usersannreport.pdf"],
			["a\u0000b\u0007c\td.txt", "abcd.txt"],
			["evil\r\nContent-Type: text/html\r\n\r\n<script>.txt", "evilContent-Type: texthtml<script>.txt"],
			["", "attachment"],
			["   ", "attachment"],
			["///", "attachment"],
			["..", "attachment"],
		];
		for (const [filename, expected] of cases) {
			const input = { from: "f@x.com", text: "x", attachments: [{ ...pdf, filename }] };
			checkWireFormat(build(input));
			const parsed = await parse(input);
			expect(parsed.attachments).toHaveLength(1);
			expect(parsed.attachments[0].filename).toBe(expected);
			expect(parsed.attachments[0].mimeType).toBe("application/pdf");
		}
	});

	it("falls back to application/octet-stream for an empty or malformed type", async () => {
		for (const mimetype of ["", "   ", "pdf", "application/", "/pdf", "text/html\r\nX-Evil: 1", "a b/c", "multipart/mixed", "message/rfc822"]) {
			const input = { from: "f@x.com", text: "x", attachments: [{ ...pdf, mimetype }] };
			const parsed = await parse(input);
			expect(parsed.attachments).toHaveLength(1);
			expect(parsed.attachments[0].mimeType).toBe("application/octet-stream");
			expect(rawOf(input)).not.toContain("X-Evil");
		}
	});

	it("keeps a valid type, lower-cased and without parameters", async () => {
		const input = { from: "f@x.com", text: "x", attachments: [{ ...pdf, mimetype: 'Image/SVG+XML; charset="utf-8"' }] };
		expect(rawOf(input)).toContain('Content-Type: image/svg+xml; name="report.pdf"');
		expect((await parse(input)).attachments[0].mimeType).toBe("image/svg+xml");
	});

	it("an inline image with a content id is related, inline, and keeps its cid", async () => {
		for (const contentId of ["img1", "<img1>", " <img1> "]) {
			const input = { from: "f@x.com", html: HTML, text: "Hello", attachments: [{ ...inlineImage, contentId }] };
			const raw = rawOf(input);
			expect(raw).toContain("Content-ID: <img1>\r\n");
			expect(raw).toContain('Content-Disposition: inline; filename="pixel.png"');
			const parsed = await parse(input);
			expect(parsed.attachments).toHaveLength(1);
			expect(parsed.attachments[0]).toMatchObject({
				filename: "pixel.png",
				mimeType: "image/png",
				disposition: "inline",
				related: true,
				contentId: "<img1>",
			});
			expect(contentBytes(parsed.attachments[0].content)).toEqual(PNG);
			expect(norm(parsed.html)).toBe(HTML);
		}
	});

	it("writes Content-ID for a regular attachment too, and cannot be used to add a header", async () => {
		const input = {
			from: "f@x.com",
			text: "x",
			attachments: [{ ...pdf, contentId: "doc1@host\r\nX-Evil: 1" }],
		};
		const raw = rawOf(input);
		expect(raw).toContain("Content-ID: <doc1@hostX-Evil:1>\r\n");
		expect(raw).not.toMatch(/^X-Evil/m);
		const parsed = await parse(input);
		expect(parsed.attachments[0].disposition).toBe("attachment");
		expect(parsed.attachments[0].related).toBeUndefined();
	});

	it("handles a zero-length attachment", async () => {
		const input = {
			from: "f@x.com",
			text: "x",
			attachments: [
				{ filename: "empty.txt", mimetype: "text/plain", content: new Uint8Array(0) },
				{ filename: "after.bin", mimetype: "application/octet-stream", content: Uint8Array.from([1, 2, 3]) },
			],
		};
		checkWireFormat(build(input));
		const parsed = await parse(input);
		expect(parsed.attachments.map((a) => a.filename)).toEqual(["empty.txt", "after.bin"]);
		expect(contentBytes(parsed.attachments[0].content).length).toBe(0);
		// The part after the empty one is intact.
		expect(contentBytes(parsed.attachments[1].content)).toEqual(Uint8Array.from([1, 2, 3]));
		expect(rawOf(input)).toContain('Content-Disposition: attachment; filename="empty.txt"\r\n\r\n\r\n--=_test_0\r\n');
		expect(norm(parsed.text)).toBe("x");
	});

	it("keeps several attachments in order", async () => {
		const attachments = Array.from({ length: 5 }, (_, i) => ({
			filename: `file-${i}.bin`,
			mimetype: "application/octet-stream",
			content: Uint8Array.from({ length: 100 + i }, (_, j) => (i + j) % 256),
		}));
		const parsed = await parse({ from: "f@x.com", text: "x", attachments });
		expect(parsed.attachments.map((a) => a.filename)).toEqual(attachments.map((a) => a.filename));
		parsed.attachments.forEach((a, i) => expect(contentBytes(a.content)).toEqual(attachments[i].content));
	});

	it("reads a Uint8Array that is a view into a larger buffer", async () => {
		const content = new Uint8Array(allBytes(1).buffer, 10, 20);
		const parsed = await parse({ from: "f@x.com", text: "x", attachments: [{ ...pdf, content }] });
		expect(contentBytes(parsed.attachments[0].content)).toEqual(Uint8Array.from({ length: 20 }, (_, i) => i + 10));
	});
});

describe("header injection", () => {
	const EVIL = "\r\nBcc: evil@example.com";

	it("a subject with CRLF produces no Bcc header", async () => {
		for (const breakChars of ["\r\n", "\n", "\r", "\r\n\r\n", "\n\n"]) {
			const input = { from: "f@x.com", subject: `Hello${breakChars}Bcc: evil@example.com`, text: "body" };
			const bytes = build(input);
			checkWireFormat(bytes);
			const raw = decoder.decode(bytes);
			expect(headerNames(raw)).toEqual(["From", "Subject", "MIME-Version", "Content-Type", "Content-Transfer-Encoding"]);
			expect(raw).not.toMatch(/^Bcc:/im);
			const parsed = await PostalMime.parse(bytes);
			expect(parsed.bcc).toBeUndefined();
			expect(parsed.subject).toBe("Hello Bcc: evil@example.com");
			expect(norm(parsed.text)).toBe("body");
		}
	});

	it("a display name with CRLF produces no Bcc header", async () => {
		const input = {
			from: formatAddress(`Ann${EVIL}`, "ann@example.com"),
			to: `"Bob${EVIL}" <bob@example.com>`,
			cc: `Zoë${EVIL} <zoe@example.com>`,
			text: "body",
		};
		const bytes = build(input);
		checkWireFormat(bytes);
		const raw = decoder.decode(bytes);
		expect(headerNames(raw)).toEqual(["From", "To", "Cc", "MIME-Version", "Content-Type", "Content-Transfer-Encoding"]);
		expect(raw).not.toMatch(/^Bcc:/im);
		const parsed = await PostalMime.parse(bytes);
		expect(parsed.bcc).toBeUndefined();
		expect(parsed.from?.address).toBe("ann@example.com");
	});

	it("no field can add a header or end the header block early", async () => {
		const input: MimeMessageInput = {
			from: `a@x.com${EVIL}`,
			to: `t@x.com${EVIL}`,
			cc: `c@x.com${EVIL}`,
			replyTo: `r@x.com\r\n\r\nbody injected`,
			subject: `S${EVIL}`,
			messageId: `m@host>${EVIL}`,
			inReplyTo: `p@host${EVIL}`,
			references: [`r@host${EVIL}`, "ok@host\r\n\r\ninjected"],
			text: "real body",
			headers: [
				{ name: "X-A", value: `v${EVIL}` },
				{ name: "X-B", value: "v\r\n\r\n<script>" },
				{ name: `X-C${EVIL}`, value: "v" },
			],
			attachments: [{ filename: `f${EVIL}.txt`, mimetype: `text/plain${EVIL}`, content: Uint8Array.from([1]), contentId: `c${EVIL}` }],
		};
		const bytes = build(input);
		checkWireFormat(bytes);
		const raw = decoder.decode(bytes);
		expect(headerNames(raw)).toEqual([
			"From",
			"To",
			"Cc",
			"Reply-To",
			"Subject",
			"Message-ID",
			"In-Reply-To",
			"References",
			"MIME-Version",
			"X-A",
			"X-B",
			"Content-Type",
		]);
		// "Bcc:" never starts a line anywhere in the message.
		expect(raw).not.toMatch(/^Bcc:/im);
		const parsed = await PostalMime.parse(bytes);
		expect(parsed.bcc).toBeUndefined();
		expect(norm(parsed.text)).toBe("real body");
		expect(parsed.attachments).toHaveLength(1);
	});

	it("drops NUL and other control characters from header values", () => {
		const raw = rawOf({ from: "f@x.com", subject: "a\u0000b\u0007c\u001bd\u007fe", text: "x" });
		expect(header(raw, "Subject")).toBe("abcde");
	});
});

describe("wire format", () => {
	const samples: Array<[string, MimeMessageInput]> = [
		["empty", { from: "" }],
		["text", { from: "f@x.com", text: "hello\nworld" }],
		["html", { from: "f@x.com", html: "<p>héllo</p>\n" }],
		["bare CR and LF in every field", { from: "a\rb@x.com", subject: "s\rt\nu", text: "a\rb\nc\r\n\rd\n\re", html: "<p>\r</p>\n\r" }],
		["long lines", { from: "f@x.com", subject: "S".repeat(3000), text: "x".repeat(3000), html: `<p>${"日本語".repeat(2000)}</p>` }],
		[
			"everything",
			{
				from: "Zoë Müller <zoe@example.com>",
				to: Array.from({ length: 30 }, (_, i) => `Person ${i} <p${i}@example.com>`).join(", "),
				subject: "日本語の件名はとても長い🎉。".repeat(20),
				date: "2026-12-01T10:20:30Z",
				messageId: "m@host",
				references: Array.from({ length: 30 }, (_, i) => `r${i}@mail.example.com`),
				text: "plain\ntext  \n",
				html: HTML,
				attachments: [inlineImage, { ...pdf, filename: "résumé 日本.pdf", content: allBytes(8) }],
				headers: [{ name: "X-Long", value: "word ".repeat(400) }],
			},
		],
	];

	it.each(samples)("%s: only CRLF, no NUL, no line over 998 bytes", (_label, input) => {
		expect(() => checkWireFormat(build(input))).not.toThrow();
	});

	it.each(samples)("%s: ends with exactly one line break", (_label, input) => {
		const raw = rawOf(input);
		expect(raw.endsWith("\r\n")).toBe(true);
	});

	it("is 7-bit clean when the addresses are ASCII", () => {
		for (const [, input] of samples.slice(1)) expect(isAsciiOnly(rawOf(input))).toBe(true);
	});

	it("no base64 line is longer than 76 characters", () => {
		const raw = rawOf({
			from: "f@x.com",
			text: "日本語の本文".repeat(200),
			html: `<p>${"Привет ".repeat(300)}</p>`,
			attachments: [{ ...pdf, content: allBytes(20) }, inlineImage],
		});
		const parts = raw.split(/\r\n--=_test_\d+(?:--)?(?:\r\n|$)/).filter((part) => part.includes("Content-Transfer-Encoding: base64"));
		expect(parts).toHaveLength(4);
		for (const part of parts) {
			const lines = part.slice(part.indexOf("\r\n\r\n") + 4).split("\r\n");
			expect(lines.length).toBeGreaterThan(0);
			for (const line of lines) {
				expect(line.length).toBeLessThanOrEqual(76);
				expect(line).toMatch(/^[A-Za-z0-9+/]*={0,2}$/);
			}
		}
	});

	it("header lines stay within 78 columns when there is white space to fold on", () => {
		for (const [, input] of samples) for (const line of headerBlock(rawOf(input))) expect(line.length).toBeLessThanOrEqual(78);
	});

	it("no folded header line is white space only", () => {
		const raw = rawOf({ from: "f@x.com", subject: `a${" ".repeat(300)}b${"\t".repeat(200)}c`, to: `a@x.com,${" ".repeat(400)}b@x.com`, text: "x" });
		const lines = headerBlock(raw);
		expect(lines.length).toBeGreaterThan(3);
		for (const line of lines) expect(line.trim()).not.toBe("");
		expect(headerNames(raw)).toEqual(["From", "To", "Subject", "MIME-Version", "Content-Type", "Content-Transfer-Encoding"]);
	});
});

describe("odd input", () => {
	it("does not throw on empty, null or wrongly typed fields", async () => {
		const odd: unknown[] = [
			{},
			{ from: "" },
			{ from: null, to: null, cc: null, bcc: null, replyTo: null, subject: null, date: null, messageId: null, inReplyTo: null, references: null, html: null, text: null },
			{ from: "f@x.com", attachments: [], headers: [], references: [] },
			{ from: "f@x.com", attachments: [null, undefined, {}, { filename: null, mimetype: null, content: null }] },
			{ from: "f@x.com", headers: [null, {}, { name: null, value: null }, { name: "X-Ok", value: undefined }] },
			{ from: 42, subject: {}, text: 7, html: [], references: "r@host", date: {} },
			{ from: "f@x.com", subject: "\ud83d lone surrogate \udc00", text: "\ud83d", attachments: [{ ...pdf, filename: "\ud83d.pdf" }] },
			{ from: "\"unterminated <a@x.com>, (comment <b@x.com>", to: "<<>>,,,;:", cc: "Zoë \"open <z@x.com>" },
			null,
			undefined,
		];
		for (const input of odd) {
			const bytes = buildMimeMessage(input as MimeMessageInput);
			checkWireFormat(bytes);
			expect(decoder.decode(bytes)).toContain("MIME-Version: 1.0\r\n");
			await expect(PostalMime.parse(bytes)).resolves.toBeDefined();
		}
		expect(() => buildMimeMessage({ from: "f@x.com" }, { boundary: null as unknown as () => string })).not.toThrow();
	});

	it("an unterminated quote in a name does not swallow the address", async () => {
		const parsed = await parse({ from: 'Zoë "open <zoe@example.com>', text: "x" });
		expect(parsed.from?.address).toBe("zoe@example.com");
	});
});

describe("size", () => {
	it("builds a message with a 5 MB attachment", async () => {
		const content = new Uint8Array(5 * 1024 * 1024);
		for (let i = 0; i < content.length; i++) content[i] = (i * 31 + (i >> 8)) & 255;
		const bytes = buildMimeMessage({
			from: "f@x.com",
			subject: "Big file",
			text: "see attached",
			attachments: [{ filename: "big.bin", mimetype: "application/octet-stream", content }],
		});
		// base64 is 4/3 of the input plus a CRLF per 76 characters.
		expect(bytes.length).toBeGreaterThan(Math.ceil(content.length / 3) * 4);
		expect(bytes.length).toBeLessThan(content.length * 1.4);
		expect(checkWireFormat(bytes)).toBeLessThanOrEqual(78);
		const parsed = await PostalMime.parse(bytes);
		const received = contentBytes(parsed.attachments[0].content);
		expect(received.length).toBe(content.length);
		// Compared in one pass: toEqual on 5 MB arrays is slow.
		let same = true;
		for (let i = 0; i < content.length && same; i++) same = received[i] === content[i];
		expect(same).toBe(true);
	});
});

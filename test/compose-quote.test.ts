import { describe, expect, it } from "vitest";
import {
	buildForwardQuote,
	buildReplyQuote,
	forwardableHtml,
	joinComposeQuote,
	normalizeContentId,
	referencedContentIds,
	splitComposeQuote,
	stripContentIdBrackets,
} from "../shared/compose-quote";

/**
 * The shape of the reported message: Microsoft's partner notice, a full HTML
 * document with a head, media-query styles, a table layout, a styled button
 * link, remote images and a tracking pixel.
 */
const DESIGNED = `<!DOCTYPE html><html lang="en"><head>
<meta http-equiv="Content-Type" content="text/html; charset=utf-8">
<title>Action required</title>
<style id="mediaqueries">@media only screen and (max-width: 640px) { .wrap { padding: 0 !important; } }</style>
</head><body class="ltr" style="color: #11100f;font-family: Segoe UI, Roboto, &quot;Helvetica Neue&quot;, Arial">
<!--[if mso]><table><tr><td><![endif]-->
<table role="presentation" width="640" style="background:#ffffff"><tr><td style="padding:24px">
<h1 style="font-size:28px">Confirm your organization’s participation</h1>
<p><strong>Redington Limited</strong>, a Microsoft partner, has nominated you.</p>
<a href="https://partner.microsoft.com/confirm?id=1" style="background:#3c5ed6;color:#fff;padding:10px 16px;display:inline-block">Confirm or decline &gt;</a>
<img src="https://images.ecomm.microsoft.com/logo.png" width="120" height="40" alt="Microsoft">
<img height="" width="auto" src="https://nam.safelink.emails.azure.net/trackingpixel/?p=abc" alt="" style="width: auto;display: block">
</td></tr></table>
<script>alert(1)</script>
<button onclick="steal()">x</button>
</body></html>`;

describe("forwardableHtml", () => {
	const out = forwardableHtml(DESIGNED);

	it("keeps the layout, styles, links and images", () => {
		expect(out).toContain('<table role="presentation" width="640" style="background:#ffffff">');
		expect(out).toContain('<h1 style="font-size:28px">');
		expect(out).toContain("<strong>Redington Limited</strong>");
		expect(out).toContain('href="https://partner.microsoft.com/confirm?id=1"');
		expect(out).toContain("background:#3c5ed6");
		expect(out).toContain('src="https://images.ecomm.microsoft.com/logo.png"');
	});

	it("drops the document shell and keeps the body's own style on a wrapper", () => {
		expect(out).not.toMatch(/<!doctype|<html|<head|<body|<meta|<title/i);
		expect(out).not.toContain("@media");
		expect(out.startsWith('<div style="color: #11100f;font-family: Segoe UI, Roboto, &quot;Helvetica Neue&quot;, Arial">')).toBe(true);
	});

	it("removes scripts, event handlers, comments and form controls", () => {
		expect(out).not.toContain("<script");
		expect(out).not.toContain("alert(1)");
		expect(out).not.toContain("onclick");
		expect(out).not.toContain("<button");
		expect(out).not.toContain("<!--");
	});

	it("removes tracking pixels so a forward does not report an open", () => {
		expect(out).not.toContain("trackingpixel");
	});

	it("removes our own open pixel", () => {
		const own = '<p>Hi</p><img data-tt-open="1" src="https://mail.example.com/t/o/abc.def" width="1" height="1">';
		expect(forwardableHtml(own)).toBe("<p>Hi</p>");
	});

	it("removes a tracking image written with a slash before its attributes", () => {
		expect(
			forwardableHtml('<p>Hi</p><img/src="https://mail.example.com/t/o/abc.def" data-tt-open="1" width="1" height="1">'),
		).toBe("<p>Hi</p>");
		expect(forwardableHtml('<p>Hi</p><img/src="https://t.example.com/trackingpixel/?p=1"/alt="">')).toBe("<p>Hi</p>");
		// An ordinary image written that way stays, in the usual form.
		expect(forwardableHtml('<img/src="https://cdn.example.com/a/logo.png"/alt="Logo">')).toBe(
			'<img src="https://cdn.example.com/a/logo.png" alt="Logo">',
		);
		// A `src=` inside another attribute is not the image's address.
		expect(forwardableHtml('<img alt="see /src=x" src="https://cdn.example.com/b.png">')).toBe(
			'<img alt="see /src=x" src="https://cdn.example.com/b.png">',
		);
	});

	it("neutralises javascript: links", () => {
		expect(forwardableHtml('<a href="javascript:alert(1)">x</a>')).toBe('<a href="#">x</a>');
		expect(forwardableHtml(`<a href="javascript:alert('x')">x</a>`)).toBe('<a href="#">x</a>');
		expect(forwardableHtml('<a href=\'javascript:void(0); go("a")\'>x</a>')).toBe('<a href="#">x</a>');
		expect(forwardableHtml('<a href=javascript:go()>x</a>')).toBe('<a href="#">x</a>');
		expect(forwardableHtml('<a href="https://ok.example/?q=javascript:1">x</a>')).toContain("https://ok.example");
	});

	it("finds handlers and script URLs however the tag is written", () => {
		expect(forwardableHtml('<img src="x"onerror="alert(1)">')).toBe('<img src="x">');
		expect(forwardableHtml("<img/onerror=alert(1) src=x>")).toBe("<img src=x>");
		expect(forwardableHtml('<a href="java&#115;cript:alert(1)">x</a>')).toBe('<a href="#">x</a>');
		expect(forwardableHtml('<a href="&#x6A;avascript:alert(1)">x</a>')).toBe('<a href="#">x</a>');
		expect(forwardableHtml('<a href="java\tscript:alert(1)">x</a>')).toBe('<a href="#">x</a>');
		expect(forwardableHtml('<br/><img src="a.png" onload="x()" />')).toBe('<br/><img src="a.png" />');
	});

	it("does not let a removal build a blocked tag", () => {
		// `<scr<meta>ipt>` is one tag with a name no element has: it is dropped,
		// and what a browser would show as text stays text.
		expect(forwardableHtml("<div>hi</div><scr<meta>ipt>alert(1)</scr<meta>ipt>")).toBe("<div>hi</div>ipt>alert(1)ipt>");
		expect(forwardableHtml("<div>hi</div><ifr<link>ame src=x></ifr<link>ame>")).toBe("<div>hi</div>ame src=x>ame>");
		expect(forwardableHtml("<p>a</p><scr<!-- x -->ipt>alert(1)</script>")).toBe("<p>a</p>ipt>alert(1)");
		expect(
			forwardableHtml('<p>a</p><scr<img src="https://t.example.com/trackingpixel/?p=1">ipt>alert(1)</script>'),
		).toBe("<p>a</p>ipt>alert(1)");
		const nested = `<p>a</p>${"<scr".repeat(12)}<meta>${"ipt>".repeat(12)}alert(1)</script>`;
		expect(forwardableHtml(nested)).toBe(`<p>a</p>${"ipt>".repeat(12)}alert(1)`);
		// A stray `<` is text, written so it cannot start a tag later.
		expect(forwardableHtml("a <<meta>script>alert(1)</script>")).toBe("a &lt;script>alert(1)");
	});

	it("keeps the rest of the message after a tag with a stray quote", () => {
		expect(
			forwardableHtml('<p>Before</p><img src="a.png" alt="27" monitor"><p>After one</p><p>After two</p>'),
		).toBe('<p>Before</p><img src="a.png" alt="27"><p>After one</p><p>After two</p>');
		expect(
			forwardableHtml(`<p>Before</p><a href="https://x.example" title='Don't miss'>link</a><p>After</p>`),
		).toBe(`<p>Before</p><a href="https://x.example" title='Don' t>link</a><p>After</p>`);
		expect(forwardableHtml('<p>1 <3 you</p><p>After</p>')).toBe("<p>1 &lt;3 you</p><p>After</p>");
	});

	it("does not send the source of a script or style that never closes", () => {
		expect(forwardableHtml("<html><body><p>Visible</p><script>token=SECRET</body></html>")).toBe("<p>Visible</p>");
		expect(forwardableHtml("<p>Visible</p><style>.a{color:red}")).toBe("<p>Visible</p>");
		expect(forwardableHtml("<p>a</p><script>x</script foo><p>b</p>")).toBe("<p>a</p><p>b</p>");
		expect(forwardableHtml("<p>a</p><textarea>typed</textarea><p>b</p>")).toBe("<p>a</p><p>b</p>");
	});

	it("keeps content written before the body tag", () => {
		expect(forwardableHtml("<p>hello</p><body><p>second body</p></body>")).toBe("<p>hello</p><p>second body</p>");
	});

	it("is not misled by a body tag inside an attribute", () => {
		expect(forwardableHtml('<body><p title="</body>">x</p><p>y</p></body>')).toBe(
			'<p title="&lt;/body>">x</p><p>y</p>',
		);
	});

	it("keeps an unquoted image address as written", () => {
		expect(forwardableHtml("<img src=https://cdn.example.com/a/>")).toBe("<img src=https://cdn.example.com/a/>");
	});

	it("takes time in step with the size of the message, whatever it holds", () => {
		const hostile = [
			"<style ".repeat(60000),
			"<img x ".repeat(60000),
			"<meta x ".repeat(60000),
			"<select>".repeat(60000),
			"<!-- a ".repeat(60000),
			"<scr<meta>ipt>".repeat(40000),
			'<a title="'.repeat(60000),
		];
		for (const tail of hostile) {
			const started = performance.now();
			const out = forwardableHtml(`<p>hi</p>${tail}`);
			// Each took under 40 ms when written; the old cleaner took 5 to 50 s.
			expect(performance.now() - started).toBeLessThan(2000);
			expect(out.startsWith("<p>hi</p>")).toBe(true);
		}
	});

	it("does not throw on a character reference no browser accepts", () => {
		expect(forwardableHtml('<a href="&#x110000;">x</a>')).toBe('<a href="&#x110000;">x</a>');
		expect(forwardableHtml('<a href="&#9999999999;javascript:alert(1)">x</a>')).toContain(">x</a>");
		expect(forwardableHtml('<a href="&#0;javascript:alert(1)">x</a>')).toContain(">x</a>");
	});

	it("ignores a body tag inside a comment", () => {
		expect(
			forwardableHtml("<html><head><style>x</style></head><body><p>A</p><!-- </body> --><p>B</p></body></html>"),
		).toBe("<p>A</p><p>B</p>");
		expect(
			forwardableHtml('<html><!--[if mso]><body style="font-family:Arial"><![endif]--><body><p>Real content</p></body></html>'),
		).toBe("<p>Real content</p>");
	});

	it("ignores a body tag inside a script or a style", () => {
		expect(
			forwardableHtml('<html><body><script>document.write("</body>")</script><p>Hello</p></body></html>'),
		).toBe("<p>Hello</p>");
		expect(
			forwardableHtml('<html><body><style>.x{content:"</body>"}</style><p>Hello</p></body></html>'),
		).toBe("<p>Hello</p>");
	});

	it("leaves text that only looks like an attribute alone", () => {
		const code = "<p>Use &lt;Button onClick={save}&gt; and set online=true first</p>";
		expect(forwardableHtml(code)).toBe(code);
		const link = '<a href="https://ok.example/?a=1" title="a > b">x</a>';
		expect(forwardableHtml(link)).toBe(link);
	});

	it("drops a tag that never closes, so nothing after the original joins it", () => {
		expect(forwardableHtml("<p>fine</p><img src=x onerror=alert(1)")).toBe("<p>fine</p>");
	});

	it("turns a plain-text body into paragraphs", () => {
		expect(forwardableHtml("Hello\n\nSecond line")).toBe("<p>Hello</p><p>Second line</p>");
	});

	it("is empty for an empty body", () => {
		expect(forwardableHtml("")).toBe("");
		expect(forwardableHtml(null)).toBe("");
	});
});

describe("buildForwardQuote", () => {
	const quote = buildForwardQuote({
		from: "microsoft-noreply@microsoft.com",
		fromName: "Microsoft",
		date: "Wed, Dec 2, 2026, 3:42 PM",
		subject: "Action required: <Confirm>",
		to: "ashish@sightradar.com",
		body: DESIGNED,
	});

	it("leads with a Gmail-style header", () => {
		expect(quote).toContain("---------- Forwarded message ---------");
		expect(quote).toContain("From: <strong dir=\"auto\">Microsoft</strong> &lt;microsoft-noreply@microsoft.com&gt;");
		expect(quote).toContain("Date: Wed, Dec 2, 2026, 3:42 PM");
		expect(quote).toContain("Subject: Action required: &lt;Confirm&gt;");
		expect(quote).toContain("To: ashish@sightradar.com");
	});

	it("carries the original HTML, not a plain-text copy", () => {
		expect(quote).toContain('<table role="presentation"');
		expect(quote).toContain('href="https://partner.microsoft.com/confirm?id=1"');
	});

	it("names attachments that did not fit", () => {
		const q = buildForwardQuote({ from: "a@b.com", body: "<p>x</p>", omittedAttachments: ["big.zip (12 MB)"] });
		expect(q).toContain("Attachments not included: big.zip (12 MB)");
	});

	it("escapes a display name trying to inject markup", () => {
		const q = buildForwardQuote({ from: "a@b.com", fromName: '<img src=x onerror="1">', body: "<p>x</p>" });
		expect(q).not.toContain("<img src=x");
	});
});

describe("buildReplyQuote", () => {
	it("quotes the original HTML in a bordered blockquote", () => {
		const q = buildReplyQuote({ date: "Fri, Aug 14, 2026", sender: "alex@workorai.com", body: "<p>Hi <a href=\"https://x.example\">there</a></p>" });
		expect(q).toContain("On Fri, Aug 14, 2026, alex@workorai.com wrote:");
		expect(q).toContain("<blockquote");
		expect(q).toContain('<a href="https://x.example">there</a>');
	});

	it("is empty when there is nothing to quote", () => {
		expect(buildReplyQuote({ date: "d", sender: "s", body: "" })).toBe("");
	});
});

describe("splitComposeQuote / joinComposeQuote", () => {
	const quote = buildForwardQuote({ from: "a@b.com", body: DESIGNED });

	it("round-trips a note and its quote", () => {
		const note = "<p>FYI, see below.</p>";
		const full = joinComposeQuote(note, quote);
		const split = splitComposeQuote(full);
		expect(split.note).toBe(note);
		expect(split.quote).toEqual({ kind: "forward", html: quote });
	});

	it("sends the quote alone when there is no note", () => {
		expect(joinComposeQuote("", quote)).toBe(quote);
	});

	it("leaves a body without a quote block whole", () => {
		expect(splitComposeQuote("<p>Just a note</p>")).toEqual({ note: "<p>Just a note</p>", quote: null });
	});
});

describe("referencedContentIds", () => {
	it("finds cid: references, normalised", () => {
		const ids = referencedContentIds('<img src="cid:Logo@01"><img src=\'cid:<b2>\'>');
		expect([...ids].sort()).toEqual(["b2", "logo@01"]);
	});
});

describe("Content-ID forms", () => {
	it("keeps the stored case for sending and lowercases only to compare", () => {
		expect(stripContentIdBrackets("<image001.png@01DA1B2C.3D4E5F60>")).toBe("image001.png@01DA1B2C.3D4E5F60");
		expect(normalizeContentId("<image001.png@01DA1B2C.3D4E5F60>")).toBe("image001.png@01da1b2c.3d4e5f60");
	});
});

/**
 * Message bodies for the frame-height suite (`frame-suite.mjs`).
 *
 * `follows` cases have a height that depends on the frame's own viewport, each
 * spelled a different way. They must end at a bounded height with the whole
 * message reachable. `ordinary` cases must keep their full height and never
 * scroll inside the frame.
 *
 * Every body ends in `<p id="end">`, so "reachable" is checked the same way
 * everywhere: scroll the frame to the bottom and see the marker.
 */

const END = `<p id="end">End of message.</p>`;
const TEXT = `<p>Hello, this is the text before the tall block. It is ordinary prose.</p>`;
const tall = (style) => `${TEXT}<div style="${style}">tall block</div>${END}`;

/** A 1x1 GIF, for the url(data:...) case: its `;` sits inside the URL. */
const GIF = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

export const FOLLOWS = [
	["vh", tall("height:100vh")],
	["min-height-vh", tall("min-height:100vh")],
	["svh", tall("height:100svh")],
	["lvh", tall("height:100lvh")],
	["dvh", tall("min-height:100dvh")],
	["vb", tall("height:100vb")],
	["svb", tall("height:100svb")],
	["dvb", tall("height:100dvb")],
	["vmax", tall("height:100vmax")],
	["dvmax", tall("height:100dvmax")],
	["vmin", tall("height:100vmin")],
	["200vh", tall("height:200vh")],
	["60vh", tall("height:60vh")],
	["calc", tall("min-height:calc(100vh - 10px)")],
	["calc-mixed", tall("height:calc(50vh + 50vmax + 20px)")],
	["var", tall("--h:100vh;height:var(--h)")],
	["var-fallback", tall("height:var(--missing, 100dvh)")],
	["css-escape", tall("height:100\\76 h")],
	["css-escape-long", tall("height:100\\000076h")],
	["entity-decimal", tall("height:100&#118;h")],
	["entity-hex", tall("height:100&#x76;h")],
	["entity-named", tall("height:calc(100vh &plus; 0px)")],
	["comment", tall("height:/* ; */100vh")],
	["data-url", tall(`background:url(${GIF});height:100vh`)],
	["quoted-string", tall(`font-family:'a;b';height:100vh`)],
	["uppercase", tall("HEIGHT:100VH")],
	["img-vh", `${TEXT}<img style="height:100vh;width:auto" src="${GIF}">${END}`],
	["padding-vh", tall("padding-top:100vh")],
	["nested", `${TEXT}<div style="min-height:50vh"><div style="min-height:100vh">deep</div></div>${END}`],
	["in-wide-table", `<table width="900" style="width:900px"><tr><td style="height:100vh">wide and tall</td></tr></table>${END}`],
	["with-images", `${TEXT}<div style="height:100vh">tall</div>${[1, 2, 3].map((n) => `<img src="/img/${n}?d=${n}&w=600&h=300">`).join("")}${END}`],
	// Width units do not follow the frame's height. Listed so they are shown to
	// stay bounded too, at the height they actually ask for.
	// Shallow followers: a height fits, and the frame should find it rather than
	// hold at the floor with a blank band below.
	["min-50vh-short", `<p>Short.</p><div style="min-height:50vh">block</div>${END}`],
	["80vh", tall("height:80vh")],
	// A named details group: opening the second closes the first, so the count
	// of open ones stays at one while what is open changes.
	["details-group", `${TEXT}<details name="g" open><summary>One</summary><div style="height:100vh">tall</div></details><details name="g" id="two"><summary>Two</summary><p>Short.</p></details>${END}`],
	// Followers with a cap: they stop following past it, so a height fits.
	["min-vh-px", `${TEXT}<div style="height:min(100vh, 600px)">capped hero</div><div style="height:300px">text below</div>${END}`],
	["max-height-vh", `${TEXT}<div style="height:100vh;max-height:600px">capped hero</div><div style="height:300px">text below</div>${END}`],
	["vw", tall("height:100vw")],
	["vi", tall("height:100vi")],
];

const IMAGES = [1, 2, 3, 4, 5]
	.map((n) => `<p>Picture ${n}</p><img src="/img/${n}?d=${n + 1}&w=600&h=${200 + 40 * n}">`)
	.join("");

const TABLE_ROWS = Array.from({ length: 12 }, (_, i) => `<tr><td width="300">Row ${i + 1}</td><td width="300">Item</td><td width="300">$${(i + 1) * 3}.00</td></tr>`).join("");

export const ORDINARY = [
	["short-reply", `<p>Thanks, that works for me. See you Thursday.</p><p>Sam</p>${END}`],
	["table-900", `<table width="900" style="width:900px;background:#f5f5f5"><tr><td colspan="3"><h1>Newsletter</h1></td></tr>${TABLE_ROWS}</table>${END}`],
	["images-sequence", `<p>Five unsized images, arriving one after another.</p>${IMAGES}${END}`],
	["long-text", `${Array.from({ length: 60 }, (_, i) => `<p>Paragraph ${i + 1}. Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor.</p>`).join("")}${END}`],
	// Text that only looks like a unit, inside a URL and a quoted string.
	["unit-lookalikes", `<p style="background:url(/img/9?d=0&w=1&h=1&name=100vh.png)">A link to <a href="https://example.com/100vh">100vh</a>, and 'height:100vh' as text.</p>${END}`],
];

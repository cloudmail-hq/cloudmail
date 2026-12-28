/**
 * Finding a site's favicon: parse the icons its HTML declares, or ask Google's
 * favicon service for the host.
 *
 * A site usually knows its own icon best, so the HTML it serves for people is
 * the first source. When it doesn't answer (a domain that only does email,
 * say, or a site that blocks datacenter fetches), Google's service has a copy
 * for most of the web — including the ICO files Workers cannot decode, which
 * Google converts to PNG.
 *
 * Pure and dependency-free, so the Worker and the tests share it.
 */

export interface FaviconCandidate {
	href: string;
	/** Pixels of one declared size, or 0 when the tag doesn't say. Bigger wins. */
	size: number;
}

const ICON_REL = /(?:^|\s)(?:icon|shortcut\s+icon|apple-touch-icon)(?:\s|$)/;

/** ASCII whitespace, for measuring a data URL. */
export const dataUrlBytes = (url: string) => {
	const comma = url.indexOf(",");
	return comma === -1 ? 0 : url.length - comma - 1;
};

/** A favicon data URL must stay tiny: it would be stored and served back. */
export const FAVICON_DATA_URL_MAX = 100_000;

/**
 * Every icon an HTML page declares, best first: raster types before SVG (an
 * SVG can't be stored or served back safely), then larger declared sizes, with
 * `mask-icon` (a monochrome shape, often black) last.
 *
 * `href` is resolved against `base`; a `data:` URL is kept as is when small.
 * Everything else (relative URLs that don't parse, `javascript:`) is dropped.
 */
export function extractIcons(html: string, base: string, max = 40_000): FaviconCandidate[] {
	const head = html.slice(0, max);
	const out: FaviconCandidate[] = [];
	const tag = /<link\b[^>]*>/gi;
	let m: RegExpExecArray | null;
	while ((m = tag.exec(head))) {
		const attrs = m[0];
		const rel = /\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
		const href = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
		const relValue = (rel?.[1] ?? rel?.[2] ?? rel?.[3] ?? "").toLowerCase();
		const hrefValue = href?.[1] ?? href?.[2] ?? href?.[3];
		if (!relValue || !hrefValue || !ICON_REL.test(relValue)) continue;
		const sizes = /\bsizes\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
		const sizeText = sizes?.[1] ?? sizes?.[2] ?? sizes?.[3] ?? "";
		const px = /(\d+)x\d+/i.exec(sizeText);
		const type = /\btype\s*=\s*"(image\/[^"]+)"/i.exec(attrs)?.[1]?.toLowerCase() ?? "";
		const mask = relValue.includes("mask-icon");
		let url: string | null = null;
		if (hrefValue.startsWith("data:")) {
			if (dataUrlBytes(hrefValue) <= FAVICON_DATA_URL_MAX && !hrefValue.slice(0, 30).includes("svg")) {
				url = hrefValue;
			}
		} else {
			try {
				const resolved = new URL(hrefValue, base);
				if (resolved.protocol === "https:" || resolved.protocol === "http:") url = resolved.toString();
			} catch {
				// A relative URL against a base that can't take one: skip.
			}
		}
		if (!url) continue;
		// Mask icons are mono; SVG can't be re-served. Both rank behind raster.
		const penalty = mask ? 10_000 : type === "image/svg+xml" || url.endsWith(".svg") ? 5_000 : 0;
		out.push({ href: url, size: (px ? Number(px[1]) : 0) - penalty });
	}
	return out.sort((a, b) => b.size - a.size);
}

/**
 * Google's favicon service URL for a host: a PNG for nearly every public site,
 * 128px where one exists. It answers a generic globe for a host it doesn't
 * know, which is why a site's own HTML is tried first.
 */
export function googleFaviconUrl(hostname: string): string {
	return `https://www.google.com/s2/favicons?domain=${encodeURIComponent(hostname.toLowerCase())}&sz=128`;
}

/** The image type some bytes claim to be, for what a fetch hands back. */
export function sniffFavicon(bytes: Uint8Array): "image/png" | "image/jpeg" | "image/webp" | "image/gif" | null {
	const at = (offset: number, ...want: number[]) => want.every((b, i) => bytes[offset + i] === b);
	if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
	if (at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
	if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return "image/webp";
	if (at(0, 0x47, 0x49, 0x46, 0x38) && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) return "image/gif";
	return null;
}

/** Generic glyphs a favicon service returns for a host it doesn't know. */
const KNOWN_GLOBE_MD5 = new Set([
	// www.google.com/s2/favicons for an unknown host, at sz=128 (checked 2026-12-28).
	"f51485d69fd9c9a63b83671c483d86a5",
]);

/** MD5, by hand: a favicon service's "unknown site" picture is known by its hash. */
function md5Hex(input: Uint8Array): string {
	const add = (a: number, b: number) => (a + b) | 0;
	const rol = (x: number, n: number) => (x << n) | (x >>> (32 - n));
	const K = Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32) | 0);
	const S = [7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21];
	const bitLen = input.length * 8;
	const padded = new Uint8Array(((input.length + 8) >> 6 << 6) + 64);
	padded.set(input);
	padded[input.length] = 0x80;
	const view = new DataView(padded.buffer);
	view.setUint32(padded.length - 8, bitLen >>> 0, true);
	view.setUint32(padded.length - 4, Math.floor(bitLen / 2 ** 32), true);
	let [a0, b0, c0, d0] = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476];
	for (let off = 0; off < padded.length; off += 64) {
		const M = Array.from({ length: 16 }, (_, i) => view.getUint32(off + i * 4, true));
		let [a, b, c, d] = [a0, b0, c0, d0];
		for (let i = 0; i < 64; i++) {
			let f: number, g: number;
			if (i < 16) [f, g] = [(b & c) | (~b & d), i];
			else if (i < 32) [f, g] = [(d & b) | (~d & c), (5 * i + 1) % 16];
			else if (i < 48) [f, g] = [b ^ c ^ d, (3 * i + 5) % 16];
			else [f, g] = [c ^ (b | ~d), (7 * i) % 16];
			const tmp = d;
			d = c;
			c = b;
			b = add(b, rol(add(add(a, f), add(K[i]!, M[g]!)), S[i]!));
			a = tmp;
		}
		a0 = add(a0, a);
		b0 = add(b0, b);
		c0 = add(c0, c);
		d0 = add(d0, d);
	}
	const out = new Uint8Array(16);
	const dv = new DataView(out.buffer);
	[a0, b0, c0, d0].forEach((word, i) => dv.setUint32(i * 4, word, true));
	return [...out].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** True when the bytes are a favicon service's "unknown site" picture. */
export function isGenericGlobe(bytes: Uint8Array): boolean {
	return KNOWN_GLOBE_MD5.has(md5Hex(bytes));
}

import { parseFragment, type DefaultTreeAdapterTypes } from "parse5";
import { normalizeContentId } from "shared/compose-quote";

/** Actual image src attributes, not CID mentions in comments, text or other attributes. */
export function cidImageSources(html: string | null | undefined) {
	const sources: { id: string; start: number; end: number }[] = [];
	if (!html || !/cid:/i.test(html)) return sources;
	// Parse inertly in both browser and SSR. Use source locations to replace only
	// the src attribute; reserializing would change unrelated message markup.
	const nodes: DefaultTreeAdapterTypes.ChildNode[] = [...parseFragment(html, { sourceCodeLocationInfo: true }).childNodes];
	while (nodes.length) {
		const node = nodes.pop()!;
		if (!("tagName" in node)) continue;
		if (node.tagName === "img") {
			const src = node.attrs.find((attr) => attr.name === "src")?.value.trim();
			const loc = node.sourceCodeLocation?.attrs?.src;
			if (loc && src && /^cid:/i.test(src)) {
				const id = normalizeContentId(src.slice(4));
				if (id) sources.push({ id, start: loc.startOffset, end: loc.endOffset });
			}
		}
		for (const child of node.childNodes) nodes.push(child);
	}
	return sources.sort((a, b) => a.start - b.start);
}

export function resolveCidImages(html: string, urls: Map<string, string>): string {
	if (!urls.size) return html;
	const out: string[] = [];
	let start = 0;
	for (const src of cidImageSources(html)) {
		const url = urls.get(src.id);
		if (!url) continue;
		out.push(html.slice(start, src.start), `src="${url.replace(/&/g, "&amp;").replace(/"/g, "&quot;")}"`);
		start = src.end;
	}
	return out.length ? out.join("") + html.slice(start) : html;
}

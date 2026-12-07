/**
 * Just enough XML for WebDAV request bodies, and a writer for its answers.
 *
 * CalDAV and CardDAV bodies are small documents in a handful of namespaces
 * (`DAV:`, CalDAV, CardDAV, Apple's and Thunderbird's extensions). Prefixes
 * vary between clients (`D:`, `d:`, `A:`, none at all with a default
 * namespace), so every element is read as its namespace URI plus local name,
 * written `{DAV:}prop`.
 *
 * A DOCTYPE is refused outright: no entity a client declares is ever
 * expanded, so the billion-laughs and external-entity tricks have nothing to
 * work with. Depth and size are bounded by the caller and here.
 */

export interface XmlElement {
	/** `{namespace}local`. */
	name: string;
	attrs: Record<string, string>;
	children: XmlElement[];
	text: string;
}

export class XmlError extends Error {}

const MAX_DEPTH = 32;
const MAX_ELEMENTS = 20000;

const ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };

function decodeEntities(text: string): string {
	return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-z]+);/g, (whole, ref: string) => {
		if (ref.startsWith("#x")) {
			const code = Number.parseInt(ref.slice(2), 16);
			return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
		}
		if (ref.startsWith("#")) {
			const code = Number.parseInt(ref.slice(1), 10);
			return Number.isFinite(code) && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
		}
		return ENTITIES[ref] ?? whole;
	});
}

interface Scope {
	prefixes: Record<string, string>;
}

/** Parse a document and return its root element. Throws `XmlError` on malformed input. */
export function parseXml(source: string): XmlElement {
	let i = 0;
	const n = source.length;
	let count = 0;
	const stack: { el: XmlElement; rawName: string; scope: Scope }[] = [];
	let root: XmlElement | null = null;
	const rootScope: Scope = { prefixes: { xml: "http://www.w3.org/XML/1998/namespace" } };

	const resolve = (raw: string, scope: Scope, isAttr: boolean): string => {
		const colon = raw.indexOf(":");
		const prefix = colon === -1 ? "" : raw.slice(0, colon);
		const local = colon === -1 ? raw : raw.slice(colon + 1);
		if (isAttr && !prefix) return local;
		const ns = scope.prefixes[prefix];
		if (ns === undefined) {
			if (!prefix) return `{}${local}`;
			throw new XmlError(`Unknown namespace prefix ${prefix}`);
		}
		return `{${ns}}${local}`;
	};

	while (i < n) {
		const lt = source.indexOf("<", i);
		if (lt === -1) {
			if (stack.length && source.slice(i).trim()) stack[stack.length - 1]!.el.text += decodeEntities(source.slice(i));
			break;
		}
		if (lt > i && stack.length) stack[stack.length - 1]!.el.text += decodeEntities(source.slice(i, lt));
		if (source.startsWith("<?", lt)) {
			const end = source.indexOf("?>", lt);
			if (end === -1) throw new XmlError("Unclosed processing instruction");
			i = end + 2;
			continue;
		}
		if (source.startsWith("<!--", lt)) {
			const end = source.indexOf("-->", lt);
			if (end === -1) throw new XmlError("Unclosed comment");
			i = end + 3;
			continue;
		}
		if (source.startsWith("<![CDATA[", lt)) {
			const end = source.indexOf("]]>", lt);
			if (end === -1) throw new XmlError("Unclosed CDATA");
			if (stack.length) stack[stack.length - 1]!.el.text += source.slice(lt + 9, end);
			i = end + 3;
			continue;
		}
		if (source.startsWith("<!", lt)) throw new XmlError("DOCTYPE is not accepted");
		if (source[lt + 1] === "/") {
			const end = source.indexOf(">", lt);
			if (end === -1) throw new XmlError("Unclosed end tag");
			const rawName = source.slice(lt + 2, end).trim();
			const top = stack.pop();
			if (!top || top.rawName !== rawName) throw new XmlError(`Mismatched end tag ${rawName}`);
			i = end + 1;
			continue;
		}
		// Start tag: read up to the closing `>` outside quotes.
		let j = lt + 1;
		let quote: string | null = null;
		while (j < n) {
			const ch = source[j]!;
			if (quote) {
				if (ch === quote) quote = null;
			} else if (ch === '"' || ch === "'") quote = ch;
			else if (ch === ">") break;
			j += 1;
		}
		if (j >= n) throw new XmlError("Unclosed start tag");
		let inner = source.slice(lt + 1, j);
		const selfClosing = inner.endsWith("/");
		if (selfClosing) inner = inner.slice(0, -1);
		const nameMatch = /^([^\s/>]+)/.exec(inner);
		if (!nameMatch) throw new XmlError("Empty tag");
		const rawName = nameMatch[1]!;
		const rawAttrs: [string, string][] = [];
		const attrRe = /([^\s=]+)\s*=\s*("([^"]*)"|'([^']*)')/g;
		const rest = inner.slice(rawName.length);
		let m: RegExpExecArray | null;
		while ((m = attrRe.exec(rest))) rawAttrs.push([m[1]!, decodeEntities(m[3] ?? m[4] ?? "")]);

		const parentScope = stack.length ? stack[stack.length - 1]!.scope : rootScope;
		let scope = parentScope;
		for (const [k, v] of rawAttrs) {
			if (k === "xmlns" || k.startsWith("xmlns:")) {
				if (scope === parentScope) scope = { prefixes: { ...parentScope.prefixes } };
				scope.prefixes[k === "xmlns" ? "" : k.slice(6)] = v;
			}
		}
		const attrs: Record<string, string> = {};
		for (const [k, v] of rawAttrs) {
			if (k === "xmlns" || k.startsWith("xmlns:")) continue;
			attrs[resolve(k, scope, true)] = v;
		}
		const el: XmlElement = { name: resolve(rawName, scope, false), attrs, children: [], text: "" };
		count += 1;
		if (count > MAX_ELEMENTS) throw new XmlError("Too many elements");
		if (stack.length) stack[stack.length - 1]!.el.children.push(el);
		else if (root) throw new XmlError("More than one root element");
		else root = el;
		if (!selfClosing) {
			if (stack.length >= MAX_DEPTH) throw new XmlError("Too deep");
			stack.push({ el, rawName, scope });
		}
		i = j + 1;
	}
	if (stack.length) throw new XmlError("Unclosed element");
	if (!root) throw new XmlError("No root element");
	return root;
}

export function childEl(el: XmlElement | null | undefined, name: string): XmlElement | undefined {
	return el?.children.find((c) => c.name === name);
}

export function childEls(el: XmlElement | null | undefined, name: string): XmlElement[] {
	return el ? el.children.filter((c) => c.name === name) : [];
}

// -- Writing ------------------------------------------------------------

export const NS = {
	DAV: "DAV:",
	CALDAV: "urn:ietf:params:xml:ns:caldav",
	CARDDAV: "urn:ietf:params:xml:ns:carddav",
	CS: "http://calendarserver.org/ns/",
	APPLE: "http://apple.com/ns/ical/",
	ME: "http://me.com/_namespace/",
} as const;

const PREFIXES: Record<string, string> = {
	[NS.DAV]: "d",
	[NS.CALDAV]: "cal",
	[NS.CARDDAV]: "card",
	[NS.CS]: "cs",
	[NS.APPLE]: "ical",
	[NS.ME]: "me",
};

export function escapeXml(text: string): string {
	return text.replace(/[<>&"']/g, (ch) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[ch]!);
}

/** A node to write: `{ns}local`, then children or text. */
export interface XmlOut {
	name: string;
	children?: XmlOut[];
	text?: string;
	attrs?: Record<string, string>;
}

export function x(name: string, content?: XmlOut[] | string | null, attrs?: Record<string, string>): XmlOut {
	if (typeof content === "string") return { name, text: content, attrs };
	return { name, children: content ?? undefined, attrs };
}

function split(name: string): { ns: string; local: string } {
	const m = /^\{([^}]*)\}(.+)$/.exec(name);
	return m ? { ns: m[1]!, local: m[2]! } : { ns: "", local: name };
}

/**
 * Write a document. Known namespaces get short prefixes declared on the root;
 * any other namespace (a property a client asked for that this server does not
 * have) gets a generated prefix declared where it is used.
 */
export function writeXml(root: XmlOut): string {
	let extra = 0;
	const write = (node: XmlOut, isRoot: boolean): string => {
		const { ns, local } = split(node.name);
		let decl = "";
		let tag: string;
		if (ns && PREFIXES[ns]) tag = `${PREFIXES[ns]}:${local}`;
		else if (ns) {
			extra += 1;
			tag = `x${extra}:${local}`;
			decl = ` xmlns:x${extra}="${escapeXml(ns)}"`;
		} else tag = local;
		if (isRoot) {
			for (const [uri, prefix] of Object.entries(PREFIXES)) decl += ` xmlns:${prefix}="${escapeXml(uri)}"`;
		}
		const attrs = Object.entries(node.attrs ?? {})
			.map(([k, v]) => ` ${k}="${escapeXml(v)}"`)
			.join("");
		const body = node.text !== undefined ? escapeXml(node.text) : (node.children ?? []).map((c) => write(c, false)).join("");
		return body ? `<${tag}${decl}${attrs}>${body}</${tag}>` : `<${tag}${decl}${attrs}/>`;
	};
	return `<?xml version="1.0" encoding="utf-8"?>\n${write(root, true)}`;
}

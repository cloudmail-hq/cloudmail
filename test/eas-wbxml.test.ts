/**
 * The ActiveSync WBXML codec: byte-exact encoding, round trips, the helper
 * functions, the token tables, and every way a document from the network can
 * be malformed.
 */
import { describe, expect, it } from "vitest";
import {
	CODE_PAGES,
	WbxmlError,
	child,
	childText,
	childrenOf,
	decodeWbxml,
	el,
	encodeWbxml,
	has,
	textOf,
	toDebugXml,
	type EasNode,
} from "../shared/eas/wbxml";

/** "03 01 6A 00" -> bytes. */
const hexBytes = (hex: string) => Uint8Array.from(hex.trim().split(/\s+/).map((pair) => Number.parseInt(pair, 16)));
/** A document: the standard header (WBXML 1.3, unknown public id, UTF-8, no string table) and a body. */
const doc = (...body: number[]) => Uint8Array.from([0x03, 0x01, 0x6a, 0x00, ...body]);
/** The same for a long body: `count` copies of `open`, then `count` copies of `close` when given. No argument spread. */
const repeated = (count: number, open: number, close?: number) => {
	const bytes = new Uint8Array(4 + count * (close === undefined ? 1 : 2));
	bytes.set([0x03, 0x01, 0x6a, 0x00]);
	bytes.fill(open, 4, 4 + count);
	if (close !== undefined) bytes.fill(close, 4 + count);
	return bytes;
};
const ascii = (value: string) => Array.from(value, (c) => c.charCodeAt(0));
const roundTrip = (node: EasNode) => decodeWbxml(encodeWbxml(node));
const rejects = (bytes: Uint8Array, options?: Parameters<typeof decodeWbxml>[1]) => expect(() => decodeWbxml(bytes, options)).toThrow(WbxmlError);

// Tag bytes used below, from [MS-ASWBXML]: token, plus 0x40 when the element has content.
const SYNC = 0x45; // AirSync:Sync 0x05
const COLLECTIONS = 0x5c; // AirSync:Collections 0x1C
const SYNC_KEY = 0x4b; // AirSync:SyncKey 0x0B
const END = 0x01;
const STR_I = 0x03;
const OPAQUE = 0xc3;

describe("encodeWbxml: byte-exact fixtures", () => {
	it("encodes a FolderSync request", () => {
		// <FolderHierarchy:FolderSync><FolderHierarchy:SyncKey>0</FolderHierarchy:SyncKey></FolderHierarchy:FolderSync>
		//
		// 03        WBXML version 1.3
		// 01        public identifier: unknown
		// 6A        charset: UTF-8 (IANA MIBenum 106)
		// 00        string table length 0
		// 00 07     SWITCH_PAGE to code page 7, FolderHierarchy (the initial page is 0)
		// 56        FolderSync: token 0x16 ([MS-ASWBXML] 2.1.2.1.8) | 0x40 "has content"
		// 52        SyncKey: token 0x12 (same page) | 0x40
		// 03 30 00  STR_I, "0", terminator
		// 01        END of SyncKey
		// 01        END of FolderSync
		const bytes = encodeWbxml(el("FolderHierarchy:FolderSync", [el("FolderHierarchy:SyncKey", "0")]));
		expect(Array.from(bytes)).toEqual(Array.from(hexBytes("03 01 6A 00 00 07 56 52 03 30 00 01 01")));
	});

	// The worked example in [MS-ASWBXML] section 3, "Algorithm Examples": a Sync
	// response that adds a contact, with the WBXML bytes printed in the document.
	// https://learn.microsoft.com/en-us/openspecs/exchange_server_protocols/ms-aswbxml/d3ce3e10-16a3-4cf0-87f3-2c2a5b028ac8
	const SPEC_EXAMPLE = hexBytes(
		"03 01 6A 00 45 5C 4F 50 03 43 6F 6E 74 61 63 74 73 00 01 4B 03 32 00 01 52 03 32 00 01 4E 03 31 00 01 56 47 4D 03 32 3A 31 00 01 5D " +
			"00 11 4A 46 03 31 00 01 4C 03 30 00 01 4D 03 31 00 01 01 00 01 5E 03 46 75 6E 6B 2C 20 44 6F 6E 00 01 5F 03 44 6F 6E 00 01 69 03 46 75 6E 6B 00 01 " +
			"00 11 56 03 31 00 01 01 01 01 01 01 01",
	);
	const specExampleTree = el("AirSync:Sync", [
		el("AirSync:Collections", [
			el("AirSync:Collection", [
				el("AirSync:Class", "Contacts"),
				el("AirSync:SyncKey", "2"),
				el("AirSync:CollectionId", "2"),
				el("AirSync:Status", "1"),
				el("AirSync:Commands", [
					el("AirSync:Add", [
						el("AirSync:ServerId", "2:1"),
						el("AirSync:ApplicationData", [
							el("AirSyncBase:Body", [el("AirSyncBase:Type", "1"), el("AirSyncBase:EstimatedDataSize", "0"), el("AirSyncBase:Truncated", "1")]),
							el("Contacts:FileAs", "Funk, Don"),
							el("Contacts:FirstName", "Don"),
							el("Contacts:LastName", "Funk"),
							el("AirSyncBase:NativeBodyType", "1"),
						]),
					]),
				]),
			]),
		]),
	]);

	it("encodes the [MS-ASWBXML] section 3 example to the published bytes", () => {
		expect(Array.from(encodeWbxml(specExampleTree))).toEqual(Array.from(SPEC_EXAMPLE));
	});

	it("decodes the [MS-ASWBXML] section 3 example to the published XML", () => {
		expect(decodeWbxml(SPEC_EXAMPLE)).toEqual(specExampleTree);
	});

	it("writes the header and switches page only when the page changes", () => {
		const bytes = encodeWbxml(
			el("AirSync:Sync", [el("AirSync:SyncKey", "1"), el("Email:Subject", "a"), el("Email:Read", "1"), el("AirSync:Status", "1")]),
		);
		expect(Array.from(bytes)).toEqual([
			...[0x03, 0x01, 0x6a, 0x00],
			SYNC,
			...[SYNC_KEY, STR_I, 0x31, 0x00, END],
			...[0x00, 0x02], // to Email
			...[0x54, STR_I, 0x61, 0x00, END], // Subject 0x14
			...[0x55, STR_I, 0x31, 0x00, END], // Read 0x15, same page: no switch
			...[0x00, 0x00], // back to AirSync
			...[0x4e, STR_I, 0x31, 0x00, END], // Status 0x0E
			END,
		]);
	});
});

describe("round trips", () => {
	it("keeps a Sync response that switches pages several times", () => {
		const tree = el("AirSync:Sync", [
			el("AirSync:Collections", [
				el("AirSync:Collection", [
					el("AirSync:SyncKey", "1234567"),
					el("AirSync:CollectionId", "inbox"),
					el("AirSync:Status", "1"),
					el("AirSync:MoreAvailable"),
					el("AirSync:Commands", [
						el("AirSync:Add", [
							el("AirSync:ServerId", "inbox:42"),
							el("AirSync:ApplicationData", [
								el("Email:To", '"Ana" <ana@example.com>'),
								el("Email:From", "bo@example.com"),
								el("Email:Subject", "Quarterly numbers"),
								el("Email:DateReceived", "2026-12-01T09:30:00.000Z"),
								el("Email:Read", "0"),
								el("AirSyncBase:Body", [
									el("AirSyncBase:Type", "2"),
									el("AirSyncBase:EstimatedDataSize", "21"),
									el("AirSyncBase:Data", "<p>Hello &amp; bye</p>"),
								]),
								el("AirSyncBase:Attachments", [
									el("AirSyncBase:Attachment", [
										el("AirSyncBase:DisplayName", "report.pdf"),
										el("AirSyncBase:FileReference", "att:42:1"),
										el("AirSyncBase:Method", "1"),
										el("AirSyncBase:EstimatedDataSize", "51234"),
									]),
								]),
								el("Email:MessageClass", "IPM.Note"),
								el("Email2:ConversationId", new Uint8Array([1, 2, 3, 0, 255])),
								el("Email:Flag"),
							]),
						]),
						el("AirSync:Delete", [el("AirSync:ServerId", "inbox:7")]),
					]),
				]),
			]),
		]);
		expect(roundTrip(tree)).toEqual(tree);
	});

	it("keeps one element from every code page that has tokens", () => {
		const children = CODE_PAGES.flatMap(({ namespace, tokens }) => Object.keys(tokens).map((name) => el(`${namespace}:${name}`, name)));
		expect(children.length).toBeGreaterThan(500);
		const tree = el("AirSync:Sync", children);
		expect(roundTrip(tree)).toEqual(tree);
	});

	it("keeps opaque content, including zero bytes", () => {
		const mime = new TextEncoder().encode("From: a@example.com\r\nSubject: x\r\n\r\nbody\0tail");
		const tree = el("ComposeMail:SendMail", [el("ComposeMail:ClientId", "c-1"), el("ComposeMail:SaveInSentItems"), el("ComposeMail:Mime", mime)]);
		const back = roundTrip(tree);
		expect(back).toEqual(tree);
		expect(child(back, "ComposeMail:Mime")?.opaque).toBeInstanceOf(Uint8Array);
		expect(has(back, "ComposeMail:SaveInSentItems")).toBe(true);
	});

	it("keeps non-ASCII text", () => {
		const text = "Zürich — 日本語 — שלום — 😀 — \uFEFFbom";
		const tree = el("Email:Subject", text);
		expect(roundTrip(tree)).toEqual(tree);
		// "é" is C3 A9 in UTF-8.
		expect(Array.from(encodeWbxml(el("AirSync:SyncKey", "é")))).toEqual(Array.from(doc(SYNC_KEY, STR_I, 0xc3, 0xa9, 0x00, END)));
	});

	it("writes a multi-byte length for opaque data of 200 and of 70,000 bytes", () => {
		for (const [size, length] of [
			[200, [0x81, 0x48]], // 200 = 1 * 128 + 72
			[70_000, [0x84, 0xa2, 0x70]], // 70,000 = 4 * 16,384 + 34 * 128 + 112
		] as const) {
			const data = Uint8Array.from({ length: size }, (_, i) => (i * 31 + 7) & 0xff);
			const bytes = encodeWbxml(el("ComposeMail:Mime", data));
			// header, SWITCH_PAGE 21, Mime 0x10 | 0x40, OPAQUE, length
			expect(Array.from(bytes.subarray(0, 8 + length.length))).toEqual([0x03, 0x01, 0x6a, 0x00, 0x00, 0x15, 0x50, OPAQUE, ...length]);
			expect(bytes.length).toBe(8 + length.length + size + 1);
			expect(bytes[bytes.length - 1]).toBe(END);
			expect(decodeWbxml(bytes)).toEqual({ tag: "ComposeMail:Mime", opaque: data });
		}
	});

	it("handles a document of a few megabytes with many elements", () => {
		const big = new Uint8Array(3_000_000).fill(0x41);
		const base64 = "QUJD".repeat(250_000);
		const items = Array.from({ length: 20_000 }, (_, i) => el("AirSync:Add", [el("AirSync:ServerId", `id:${i}`)]));
		const tree = el("AirSync:Sync", [el("AirSync:Commands", items), el("ItemOperations:Data", base64), el("ComposeMail:Mime", big)]);
		const bytes = encodeWbxml(tree);
		expect(bytes.length).toBeGreaterThan(4_000_000);
		const back = decodeWbxml(bytes);
		// The 3 MB value is compared with a loop: a deep equality check on it takes seconds.
		const mime = back.children!.pop()!;
		expect(mime.tag).toBe("ComposeMail:Mime");
		expect(mime.opaque!.length).toBe(big.length);
		expect(mime.opaque!.every((b) => b === 0x41)).toBe(true);
		expect(back).toEqual({ tag: "AirSync:Sync", children: tree.children!.slice(0, 2) });
	});
});

describe("empty elements", () => {
	it("encodes an element without content as a bare token", () => {
		expect(Array.from(encodeWbxml(el("AirSync:GetChanges")))).toEqual(Array.from(doc(0x13)));
		expect(Array.from(encodeWbxml(el("AirSync:Sync", [el("AirSync:GetChanges"), el("AirSync:Partial")])))).toEqual(Array.from(doc(SYNC, 0x13, 0x26, END)));
	});

	it("encodes empty text, an empty children array and zero-length opaque as an empty element", () => {
		for (const node of [
			el("AirSync:SyncKey", ""),
			el("AirSync:SyncKey", []),
			el("AirSync:SyncKey", [null, undefined, false]),
			el("AirSync:SyncKey", new Uint8Array(0)),
			{ tag: "AirSync:SyncKey", text: "", children: [] },
		]) {
			expect(Array.from(encodeWbxml(node))).toEqual(Array.from(doc(0x0b)));
		}
		expect(roundTrip(el("AirSync:Sync", [el("AirSync:SyncKey", "")]))).toEqual({ tag: "AirSync:Sync", children: [{ tag: "AirSync:SyncKey" }] });
	});

	it("decodes empty elements in each form a client can send", () => {
		expect(decodeWbxml(doc(0x13))).toEqual({ tag: "AirSync:GetChanges" });
		// Content flag set, nothing inside.
		expect(decodeWbxml(doc(0x53, END))).toEqual({ tag: "AirSync:GetChanges" });
		// An empty inline string.
		const empty = decodeWbxml(doc(SYNC_KEY, STR_I, 0x00, END));
		expect(empty).toEqual({ tag: "AirSync:SyncKey", text: "" });
		expect(textOf(empty)).toBe("");
	});
});

describe("encodeWbxml: rejected trees", () => {
	const throws = (node: unknown, message?: RegExp) => {
		expect(() => encodeWbxml(node as EasNode)).toThrow(WbxmlError);
		if (message) expect(() => encodeWbxml(node as EasNode)).toThrow(message);
	};

	it("refuses a node with more than one kind of content", () => {
		const kid = el("AirSync:SyncKey", "1");
		throws({ tag: "AirSync:Sync", text: "a", opaque: new Uint8Array([1]) });
		throws({ tag: "AirSync:Sync", text: "a", children: [kid] });
		throws({ tag: "AirSync:Sync", opaque: new Uint8Array([1]), children: [kid] });
		throws({ tag: "AirSync:Sync", text: "a", opaque: new Uint8Array([1]), children: [kid] });
		throws(el("AirSync:Sync", [{ tag: "AirSync:SyncKey", text: "a", opaque: new Uint8Array([1]) }]), /AirSync:SyncKey/);
		// An empty children array is not content.
		expect(roundTrip({ tag: "AirSync:SyncKey", text: "a", children: [] })).toEqual({ tag: "AirSync:SyncKey", text: "a" });
	});

	it("refuses text with a NUL character instead of truncating it", () => {
		throws(el("Email:Subject", "before\0after"), /NUL/);
		throws(el("AirSync:Sync", [el("Email:Subject", "\0")]), /Email:Subject/);
	});

	it("refuses an unknown tag or namespace and names it", () => {
		throws(el("AirSync:Nope"), /AirSync:Nope/);
		throws(el("Nope:Sync"), /Nope:Sync/);
		throws(el("Sync"), /"Sync"/);
		throws(el(""), /Unknown tag/);
		throws(el("airsync:Sync"), /airsync:Sync/);
		throws(el("AirSync:sync"), /AirSync:sync/);
		// AirNotify is reserved and has no tokens; Find (page 25) is not part of this table.
		throws(el("AirNotify:Notification"), /AirNotify:Notification/);
		throws(el("Find:Find"), /Find:Find/);
		// Names that exist on Object.prototype are not tags.
		throws(el("AirSync:constructor"), /AirSync:constructor/);
		throws(el("AirSync:toString"), /AirSync:toString/);
		throws(el("AirSync:Sync", [el("AirSync:Collections", [el("Email:Bogus", "x")])]), /Email:Bogus/);
	});

	it("refuses values that are not nodes", () => {
		throws(null);
		throws(undefined);
		throws("AirSync:Sync");
		throws({ tag: 5 });
		throws({ tag: "AirSync:SyncKey", text: 5 });
		throws({ tag: "AirSync:SyncKey", opaque: [1, 2] });
		throws({ tag: "AirSync:Sync", children: "x" });
		throws({ tag: "AirSync:Sync", children: [null] });
	});
});

describe("decodeWbxml: header", () => {
	it("accepts version bytes 0x01 to 0x03 only", () => {
		for (const version of [0x01, 0x02, 0x03]) {
			expect(decodeWbxml(Uint8Array.from([version, 0x01, 0x6a, 0x00, 0x05]))).toEqual({ tag: "AirSync:Sync" });
		}
		for (const version of [0x00, 0x04, 0x13, 0xff]) rejects(Uint8Array.from([version, 0x01, 0x6a, 0x00, 0x05]));
	});

	it("reads the public identifier as a multi-byte integer, with a string table index after 0", () => {
		expect(decodeWbxml(Uint8Array.from([0x03, 0x00, 0x00, 0x6a, 0x00, 0x05]))).toEqual({ tag: "AirSync:Sync" });
		expect(decodeWbxml(Uint8Array.from([0x03, 0x00, 0x81, 0x00, 0x6a, 0x00, 0x05]))).toEqual({ tag: "AirSync:Sync" });
		expect(decodeWbxml(Uint8Array.from([0x03, 0x81, 0x00, 0x6a, 0x00, 0x05]))).toEqual({ tag: "AirSync:Sync" });
		rejects(Uint8Array.from([0x03, 0x00]));
		rejects(Uint8Array.from([0x03, 0x81, 0x81, 0x81, 0x81, 0x81, 0x00, 0x6a, 0x00, 0x05]));
	});

	it("accepts UTF-8 and an unknown charset, and nothing else", () => {
		expect(decodeWbxml(Uint8Array.from([0x03, 0x01, 0x00, 0x00, SYNC_KEY, STR_I, 0xc3, 0xa9, 0x00, END]))).toEqual({ tag: "AirSync:SyncKey", text: "é" });
		rejects(Uint8Array.from([0x03, 0x01, 0x04, 0x00, 0x05])); // ISO-8859-1
		rejects(Uint8Array.from([0x03, 0x01, 0x03, 0x00, 0x05])); // US-ASCII
		rejects(Uint8Array.from([0x03, 0x01, 0x87, 0x68, 0x00, 0x05])); // 1000, UCS-2
	});

	it("skips a string table but refuses every token that would read it", () => {
		const table = [0x03, 0x01, 0x6a, 0x03, 0x61, 0x62, 0x00];
		expect(decodeWbxml(Uint8Array.from([...table, SYNC_KEY, STR_I, 0x31, 0x00, END]))).toEqual({ tag: "AirSync:SyncKey", text: "1" });
		rejects(Uint8Array.from([...table, SYNC_KEY, 0x83, 0x00, END])); // STR_T
		for (const literal of [0x04, 0x44, 0x84, 0xc4]) {
			rejects(Uint8Array.from([...table, literal, 0x00, END]));
			rejects(Uint8Array.from([...table, SYNC, literal, 0x00, END, END]));
		}
		// The same tokens are refused without a string table too.
		rejects(doc(SYNC_KEY, 0x83, 0x00, END));
		rejects(doc(0x04, 0x00));
	});

	it("refuses a truncated header or string table", () => {
		rejects(new Uint8Array(0));
		rejects(Uint8Array.from([0x03]));
		rejects(Uint8Array.from([0x03, 0x01]));
		rejects(Uint8Array.from([0x03, 0x01, 0x6a]));
		rejects(Uint8Array.from([0x03, 0x01, 0x6a, 0x05, 0x61, 0x62])); // table of 5 bytes, 2 present
		rejects(Uint8Array.from([0x03, 0x01, 0x6a, 0x81])); // length cut short
		rejects(doc()); // header and nothing else: no root element
	});

	it("reads a view that does not start at offset 0 of its buffer", () => {
		const padded = Uint8Array.from([0xff, 0xff, 0xff, ...doc(SYNC, SYNC_KEY, STR_I, 0x37, 0x00, END, END), 0xff]);
		expect(decodeWbxml(padded.subarray(3, padded.length - 1))).toEqual(el("AirSync:Sync", [el("AirSync:SyncKey", "7")]));
	});
});

describe("decodeWbxml: rejected documents", () => {
	it("refuses attributes", () => {
		rejects(doc(0x85)); // Sync with attributes, no content
		rejects(doc(0xc5, END)); // Sync with attributes and content
		rejects(doc(SYNC, 0x8b, END)); // SyncKey with attributes, nested
		rejects(doc(SYNC, 0xcb, STR_I, 0x31, 0x00, END, END));
	});

	it("refuses ENTITY, PI and the extension tokens", () => {
		rejects(doc(SYNC_KEY, 0x02, 0x41, END)); // ENTITY
		rejects(doc(0x43, 0x05, END)); // PI before the root
		rejects(doc(SYNC, 0x43, END, END)); // PI inside an element
		for (const ext of [0x40, 0x41, 0x42, 0x80, 0x81, 0x82, 0xc0, 0xc1, 0xc2]) {
			rejects(doc(SYNC_KEY, ext, 0x00, END));
			rejects(doc(ext, 0x00));
		}
	});

	it("refuses an unknown code page", () => {
		rejects(doc(0x00, 25, 0x05)); // Find, not in this table
		rejects(doc(0x00, 26, 0x05));
		rejects(doc(0x00, 0xff, 0x05));
		rejects(doc(SYNC, 0x00, 0x80, 0x05, END));
		rejects(doc(0x00)); // SWITCH_PAGE without a page byte
		rejects(doc(SYNC, 0x00));
	});

	it("refuses a token the current page does not define", () => {
		rejects(doc(0x11)); // AirSync has no 0x11
		rejects(doc(0x51, END));
		rejects(doc(0x3f)); // AirSync ends at 0x29
		rejects(doc(0x00, 0x03, 0x05)); // AirNotify is reserved and empty
		rejects(doc(0x00, 0x03, 0x46, END));
		rejects(doc(0x00, 0x07, 0x0b)); // FolderHierarchy has no 0x0B
		rejects(doc(SYNC, 0x00, 0x05, 0x0d, END)); // Move has no 0x0D
		// The same token is fine on a page that defines it.
		expect(decodeWbxml(doc(0x00, 0x02, 0x3f))).toEqual({ tag: "Email:DisallowNewTimeProposal" });
	});

	it("refuses truncated input", () => {
		rejects(doc(SYNC_KEY, STR_I, 0x31)); // string without a terminator
		rejects(doc(SYNC_KEY, STR_I)); // string token and nothing else
		rejects(doc(SYNC_KEY, OPAQUE)); // no length
		rejects(doc(SYNC_KEY, OPAQUE, 0x05, 0x01, 0x02)); // 5 bytes promised, 2 present
		rejects(doc(SYNC_KEY, OPAQUE, 0x81)); // length cut short
		rejects(doc(SYNC_KEY, OPAQUE, 0x8f, 0xff, 0xff, 0xff, 0x7f, END)); // 4 GiB promised
		rejects(doc(SYNC_KEY, OPAQUE, 0xff, 0xff, 0xff, 0xff, 0x7f, END)); // does not fit in 32 bits
		rejects(doc(SYNC_KEY, OPAQUE, 0x81, 0x81, 0x81, 0x81, 0x81, 0x00, END)); // length longer than 5 bytes
		rejects(doc(SYNC)); // missing END
		rejects(doc(SYNC, SYNC_KEY, STR_I, 0x31, 0x00, END)); // missing END of the root
		rejects(doc(SYNC, COLLECTIONS)); // two missing ENDs
		rejects(doc(SYNC_KEY, STR_I, 0x31, 0x00)); // missing END after text
	});

	it("refuses every prefix of a valid document", () => {
		const bytes = encodeWbxml(
			el("AirSync:Sync", [el("AirSync:SyncKey", "12"), el("Email:Subject", "hé"), el("ComposeMail:Mime", new Uint8Array(200)), el("AirSync:Partial")]),
		);
		for (let length = 0; length < bytes.length; length++) rejects(bytes.subarray(0, length));
		expect(() => decodeWbxml(bytes)).not.toThrow();
	});

	it("refuses more than one root element and trailing bytes", () => {
		rejects(doc(0x05, 0x05));
		rejects(doc(SYNC, END, SYNC, END));
		rejects(doc(SYNC, END, 0x00, 0x02, 0x54, STR_I, 0x61, 0x00, END)); // second root on another page
		rejects(doc(SYNC, END, END)); // END with nothing open
		rejects(doc(SYNC, END, 0x00)); // trailing zero byte
		rejects(doc(SYNC, END, 0x00, 0x00)); // trailing page switch
		rejects(doc(SYNC, END, STR_I, 0x61, 0x00)); // trailing text
		rejects(doc(SYNC, END, 0x0a)); // a newline is 0x0A, the Fetch token
		rejects(doc(END)); // END before any element
		rejects(doc(STR_I, 0x61, 0x00)); // text outside an element
		rejects(doc(OPAQUE, 0x01, 0x61)); // opaque outside an element
		rejects(doc(0x00, 0x00)); // page switch and no root
	});

	it("refuses an empty body", () => {
		rejects(new Uint8Array(0));
		rejects(new Uint8Array(new ArrayBuffer(8), 4, 0));
	});

	it("refuses input that is not a Uint8Array", () => {
		for (const bad of [null, undefined, "AwFqAAU=", [0x03, 0x01, 0x6a, 0x00, 0x05], new ArrayBuffer(5), 5, {}]) {
			expect(() => decodeWbxml(bad as unknown as Uint8Array)).toThrow(WbxmlError);
		}
	});

	it("enforces maxDepth", () => {
		const nested = (depth: number) => repeated(depth, SYNC, END);
		expect(() => decodeWbxml(nested(32))).not.toThrow();
		rejects(nested(33));
		expect(() => decodeWbxml(nested(3), { maxDepth: 3 })).not.toThrow();
		rejects(nested(4), { maxDepth: 3 });
		// An empty element counts as a level too.
		expect(() => decodeWbxml(doc(SYNC, SYNC, 0x05, END, END), { maxDepth: 3 })).not.toThrow();
		rejects(doc(SYNC, SYNC, 0x05, END, END), { maxDepth: 2 });
		rejects(doc(0x05), { maxDepth: 0 });
		// Depth far past the limit fails cleanly and does not exhaust the call stack.
		rejects(repeated(200_000, SYNC));
		rejects(repeated(200_000, SYNC), { maxDepth: 1_000_000, maxNodes: 1_000_000 });
		const deep = decodeWbxml(nested(50_000), { maxDepth: 50_000 });
		expect(deep.tag).toBe("AirSync:Sync");
	});

	it("enforces maxNodes", () => {
		// A root with `count` empty children: count + 1 elements.
		const flat = (count: number) => {
			const bytes = repeated(count + 2, 0x13);
			bytes[4] = SYNC;
			bytes[bytes.length - 1] = END;
			return bytes;
		};
		expect(() => decodeWbxml(flat(9), { maxNodes: 10 })).not.toThrow();
		rejects(flat(10), { maxNodes: 10 });
		expect(() => decodeWbxml(flat(99_999))).not.toThrow();
		rejects(flat(100_000));
		rejects(doc(0x05), { maxNodes: 0 });
	});
});

describe("decodeWbxml: content chunks", () => {
	it("joins several inline strings", () => {
		expect(decodeWbxml(doc(SYNC_KEY, STR_I, 0x61, 0x62, 0x00, STR_I, 0x63, 0x00, STR_I, 0x00, END))).toEqual({ tag: "AirSync:SyncKey", text: "abc" });
		// A character split across two chunks: "é" is C3 A9.
		expect(decodeWbxml(doc(SYNC_KEY, STR_I, 0xc3, 0x00, STR_I, 0xa9, 0x00, END))).toEqual({ tag: "AirSync:SyncKey", text: "é" });
	});

	it("joins several opaque chunks", () => {
		expect(decodeWbxml(doc(SYNC_KEY, OPAQUE, 0x02, 0x01, 0x00, OPAQUE, 0x00, OPAQUE, 0x01, 0xff, END))).toEqual({
			tag: "AirSync:SyncKey",
			opaque: Uint8Array.from([0x01, 0x00, 0xff]),
		});
	});

	it("makes the content opaque when any chunk is opaque, keeping the order", () => {
		const node = decodeWbxml(doc(SYNC_KEY, STR_I, 0x61, 0x00, OPAQUE, 0x02, 0x00, 0xff, STR_I, 0xc3, 0xa9, 0x00, END));
		expect(node).toEqual({ tag: "AirSync:SyncKey", opaque: Uint8Array.from([0x61, 0x00, 0xff, 0xc3, 0xa9]) });
		expect(node.text).toBeUndefined();
		// A zero-length opaque chunk still makes the node opaque.
		expect(decodeWbxml(doc(SYNC_KEY, OPAQUE, 0x00, END))).toEqual({ tag: "AirSync:SyncKey", opaque: new Uint8Array(0) });
	});

	it("accepts a padded multi-byte length", () => {
		expect(decodeWbxml(doc(SYNC_KEY, OPAQUE, 0x80, 0x80, 0x02, 0x41, 0x42, END))).toEqual({ tag: "AirSync:SyncKey", opaque: Uint8Array.from([0x41, 0x42]) });
	});

	it("drops whitespace-only text next to child elements", () => {
		const ws = [STR_I, 0x20, 0x0d, 0x0a, 0x09, 0x00];
		expect(decodeWbxml(doc(SYNC, ...ws, SYNC_KEY, STR_I, 0x31, 0x00, END, ...ws, 0x13, STR_I, 0x00, END))).toEqual(
			el("AirSync:Sync", [el("AirSync:SyncKey", "1"), el("AirSync:GetChanges")]),
		);
		// Whitespace is content when there are no children.
		expect(decodeWbxml(doc(SYNC_KEY, STR_I, 0x20, 0x00, END))).toEqual({ tag: "AirSync:SyncKey", text: " " });
	});

	it("refuses other content next to child elements", () => {
		rejects(doc(SYNC, STR_I, 0x61, 0x00, SYNC_KEY, STR_I, 0x31, 0x00, END, END)); // text before a child
		rejects(doc(SYNC, 0x13, STR_I, 0x61, 0x00, END)); // text after a child
		rejects(doc(SYNC, 0x13, STR_I, 0xc2, 0xa0, 0x00, END)); // a no-break space is not XML whitespace
		rejects(doc(SYNC, 0x13, OPAQUE, 0x01, 0x20, END)); // opaque next to a child, even a space
		rejects(doc(SYNC, OPAQUE, 0x00, 0x13, END));
	});

	it("decodes malformed UTF-8 with replacement characters", () => {
		expect(decodeWbxml(doc(SYNC_KEY, STR_I, 0x61, 0xff, 0x62, 0x00, END)).text).toBe("a�b");
		expect(decodeWbxml(doc(SYNC_KEY, STR_I, 0xc3, 0x00, END)).text).toBe("�"); // cut-off sequence
		expect(decodeWbxml(doc(SYNC_KEY, STR_I, 0xed, 0xa0, 0x80, 0x00, END)).text).toMatch(/^�+$/); // lone surrogate
		expect(textOf(el("ComposeMail:Mime", Uint8Array.from([0x61, 0xfe, 0x62])))).toBe("a�b");
	});

	it("returns opaque content as a view of the input, not a copy", () => {
		const bytes = doc(SYNC_KEY, OPAQUE, 0x03, 0x0a, 0x0b, 0x0c, END);
		const opaque = decodeWbxml(bytes).opaque!;
		expect(opaque.buffer).toBe(bytes.buffer);
		expect(Array.from(opaque)).toEqual([0x0a, 0x0b, 0x0c]);
	});
});

describe("tree helpers", () => {
	it("el builds each kind of node", () => {
		expect(el("AirSync:Sync")).toEqual({ tag: "AirSync:Sync" });
		expect(el("AirSync:SyncKey", "1")).toEqual({ tag: "AirSync:SyncKey", text: "1" });
		expect(el("AirSync:SyncKey", "")).toEqual({ tag: "AirSync:SyncKey", text: "" });
		const data = Uint8Array.from([1, 2]);
		expect(el("ComposeMail:Mime", data).opaque).toBe(data);
		const kid = el("AirSync:SyncKey", "1");
		expect(el("AirSync:Sync", [null, kid, undefined, false, el("AirSync:Partial")])).toEqual({
			tag: "AirSync:Sync",
			children: [kid, { tag: "AirSync:Partial" }],
		});
		expect(el("AirSync:Sync", [])).toEqual({ tag: "AirSync:Sync", children: [] });
	});

	it("el refuses numbers and booleans", () => {
		for (const bad of [1, 0, true, false, null, {}]) {
			expect(() => el("AirSync:Status", bad as unknown as string)).toThrow(WbxmlError);
		}
	});

	const tree = el("AirSync:Sync", [
		el("AirSync:Collection", [el("AirSync:SyncKey", "1")]),
		el("AirSync:Status", "1"),
		el("AirSync:Collection", [el("AirSync:SyncKey", "2")]),
		el("AirSync:Partial"),
		el("ComposeMail:Mime", new TextEncoder().encode("héllo")),
	]);

	it("child and childrenOf look at direct children only", () => {
		expect(child(tree, "AirSync:Status")).toEqual({ tag: "AirSync:Status", text: "1" });
		expect(child(tree, "AirSync:Collection")).toBe(tree.children![0]);
		expect(child(tree, "AirSync:SyncKey")).toBeUndefined();
		expect(child(undefined, "AirSync:SyncKey")).toBeUndefined();
		expect(child(el("AirSync:Sync"), "AirSync:SyncKey")).toBeUndefined();
		expect(childrenOf(tree, "AirSync:Collection")).toEqual([tree.children![0], tree.children![2]]);
		expect(childrenOf(tree, "AirSync:SyncKey")).toEqual([]);
		expect(childrenOf(undefined, "AirSync:Collection")).toEqual([]);
		expect(childrenOf(el("AirSync:SyncKey", "1"), "AirSync:Collection")).toEqual([]);
	});

	it("textOf, childText and has", () => {
		expect(textOf(child(tree, "AirSync:Status"))).toBe("1");
		expect(textOf(child(tree, "ComposeMail:Mime"))).toBe("héllo");
		expect(textOf(child(tree, "AirSync:Partial"))).toBe("");
		expect(textOf(child(tree, "AirSync:Collection"))).toBe("");
		expect(textOf(undefined)).toBe("");
		expect(childText(tree, "AirSync:Status")).toBe("1");
		expect(childText(tree, "ComposeMail:Mime")).toBe("héllo");
		expect(childText(tree, "AirSync:Partial")).toBe("");
		expect(childText(tree, "AirSync:WindowSize")).toBeUndefined();
		expect(childText(undefined, "AirSync:Status")).toBeUndefined();
		expect(has(tree, "AirSync:Partial")).toBe(true);
		expect(has(tree, "AirSync:GetChanges")).toBe(false);
		expect(has(tree, "AirSync:SyncKey")).toBe(false);
		expect(has(undefined, "AirSync:Partial")).toBe(false);
	});

	it("toDebugXml renders an indented tree", () => {
		expect(toDebugXml(el("AirSync:Sync", [el("AirSync:Collection", [el("Email:Subject", "a < b & c"), el("AirSync:SyncKey", "")]), el("AirSync:Partial"), el("ComposeMail:Mime", new Uint8Array(12))]))).toBe(
			[
				"<AirSync:Sync>",
				"  <AirSync:Collection>",
				"    <Email:Subject>a &lt; b &amp; c</Email:Subject>",
				"    <AirSync:SyncKey/>",
				"  </AirSync:Collection>",
				"  <AirSync:Partial/>",
				"  <ComposeMail:Mime>[opaque 12 bytes]</ComposeMail:Mime>",
				"</AirSync:Sync>",
			].join("\n"),
		);
		expect(toDebugXml(el("AirSync:Sync"))).toBe("<AirSync:Sync/>");
	});
});

describe("CODE_PAGES", () => {
	const NAMESPACES = [
		"AirSync",
		"Contacts",
		"Email",
		"AirNotify",
		"Calendar",
		"Move",
		"ItemEstimate",
		"FolderHierarchy",
		"MeetingResponse",
		"Tasks",
		"ResolveRecipients",
		"ValidateCert",
		"Contacts2",
		"Ping",
		"Provision",
		"Search",
		"GAL",
		"AirSyncBase",
		"Settings",
		"DocumentLibrary",
		"ItemOperations",
		"ComposeMail",
		"Email2",
		"Notes",
		"RightsManagement",
	];

	it("has pages 0 to 24 with the expected namespaces, in order", () => {
		expect(CODE_PAGES.map((p) => p.page)).toEqual(NAMESPACES.map((_, i) => i));
		expect(CODE_PAGES.map((p) => p.namespace)).toEqual(NAMESPACES);
	});

	it("has no duplicate token within a page and keeps every token in 0x05..0x3F", () => {
		for (const { page, namespace, tokens } of CODE_PAGES) {
			const values = Object.values(tokens);
			expect(new Set(values).size, `duplicate token in page ${page} ${namespace}`).toBe(values.length);
			for (const [name, token] of Object.entries(tokens)) {
				expect(Number.isInteger(token), `${namespace}:${name}`).toBe(true);
				expect(token, `${namespace}:${name}`).toBeGreaterThanOrEqual(0x05);
				expect(token, `${namespace}:${name}`).toBeLessThanOrEqual(0x3f);
				expect(name, `${namespace}:${name}`).toMatch(/^[A-Za-z][A-Za-z0-9]*$/);
			}
		}
	});

	it("keeps AirNotify reserved with no tokens, and every other page populated", () => {
		for (const { page, tokens } of CODE_PAGES) {
			if (page === 3) expect(Object.keys(tokens)).toEqual([]);
			else expect(Object.keys(tokens).length, `page ${page}`).toBeGreaterThan(0);
		}
	});

	// Token counts per page as listed in [MS-ASWBXML] 2.1.2.1.1 to 2.1.2.1.25,
	// so a dropped or added row shows up here.
	it("has the number of tokens the specification lists for each page", () => {
		expect(CODE_PAGES.map((p) => Object.keys(p.tokens).length)).toEqual([34, 57, 58, 0, 47, 8, 8, 17, 12, 33, 25, 6, 10, 8, 54, 27, 14, 40, 38, 8, 21, 18, 18, 5, 20]);
	});

	it("matches spot values from the specification, including 16.0 and 16.1 additions", () => {
		const token = (tag: string) => {
			const [namespace, name] = tag.split(":");
			return CODE_PAGES.find((p) => p.namespace === namespace)?.tokens[name];
		};
		expect(token("AirSync:Sync")).toBe(0x05);
		expect(token("AirSync:HeartbeatInterval")).toBe(0x29);
		expect(token("Email:DisallowNewTimeProposal")).toBe(0x3f);
		expect(token("Calendar:ClientUid")).toBe(0x3c);
		expect(token("ItemEstimate:GetItemEstimate")).toBe(0x05);
		expect(token("FolderHierarchy:FolderSync")).toBe(0x16);
		expect(token("MeetingResponse:SendResponse")).toBe(0x12);
		expect(token("MeetingResponse:ProposedStartTime")).toBe(0x10);
		expect(token("Ping:Ping")).toBe(0x05);
		expect(token("Provision:AccountOnlyRemoteWipe")).toBe(0x3b);
		expect(token("Provision:RequireStorageCardEncryption")).toBe(0x10);
		expect(token("AirSyncBase:Body")).toBe(0x0a);
		expect(token("AirSyncBase:InstanceId")).toBe(0x2d);
		expect(token("Settings:RightsManagementInformation")).toBe(0x2b);
		expect(token("ComposeMail:Mime")).toBe(0x10);
		expect(token("ComposeMail:Forwardees")).toBe(0x15);
		expect(token("Email2:Send")).toBe(0x17);
		expect(token("RightsManagement:RemoveRightsManagementProtection")).toBe(0x18);
	});

	it("decodes every token of every page to its own tag", () => {
		for (const { page, namespace, tokens } of CODE_PAGES) {
			for (const [name, token] of Object.entries(tokens)) {
				expect(decodeWbxml(doc(0x00, page, token))).toEqual({ tag: `${namespace}:${name}` });
				expect(Array.from(encodeWbxml(el(`${namespace}:${name}`)))).toEqual(Array.from(page === 0 ? doc(token) : doc(0x00, page, token)));
			}
		}
	});
});

describe("fuzz", () => {
	/** mulberry32: a small seeded PRNG, so a failure can be reproduced. */
	const prng = (seed: number) => () => {
		seed = (seed + 0x6d2b79f5) | 0;
		let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};

	/** Decode and check the outcome: a well-formed tree, or a WbxmlError. Returns true when it decoded. */
	const attempt = (bytes: Uint8Array, label: string): boolean => {
		let node: EasNode;
		try {
			node = decodeWbxml(bytes);
		} catch (error) {
			if (!(error instanceof WbxmlError)) {
				throw new Error(`${label}: threw ${String(error)} for ${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(" ")}`);
			}
			return false;
		}
		expect(typeof node.tag, label).toBe("string");
		// Whatever decodes can be encoded again, and that encoding is stable.
		const again = decodeWbxml(encodeWbxml(node));
		expect(decodeWbxml(encodeWbxml(again)), label).toEqual(again);
		return true;
	};

	it("returns a node or throws WbxmlError for 2,000 random byte arrays", () => {
		const random = prng(0x5eed1234);
		let decoded = 0;
		for (let i = 0; i < 2000; i++) {
			const length = Math.floor(random() * 64);
			const bytes = Uint8Array.from({ length }, () => Math.floor(random() * 256));
			// Half the inputs get a valid header, so the body parser is reached.
			if (i % 2 === 0 && length >= 4) bytes.set([0x03, 0x01, 0x6a, 0x00]);
			// A quarter draw the body from a small alphabet of meaningful bytes.
			if (i % 4 === 0) {
				const alphabet = [0x00, 0x01, 0x03, 0xc3, 0x45, 0x05, 0x4b, 0x0b, 0x02, 0x11, 0x41, 0x00, 0x01, 0x01];
				for (let j = 4; j < length; j++) bytes[j] = alphabet[Math.floor(random() * alphabet.length)];
			}
			if (attempt(bytes, `random #${i}`)) decoded += 1;
		}
		// The alphabet inputs do produce valid documents now and then; all 2,000 finished.
		expect(decoded).toBeGreaterThan(0);
		expect(decoded).toBeLessThan(2000);
	});

	it("returns a node or throws WbxmlError for 2,000 mutations of a valid document", () => {
		const random = prng(0xc0ffee);
		const valid = encodeWbxml(
			el("AirSync:Sync", [
				el("AirSync:Collections", [
					el("AirSync:Collection", [
						el("AirSync:SyncKey", "42"),
						el("AirSync:CollectionId", "inbox"),
						el("AirSync:GetChanges"),
						el("AirSync:Commands", [
							el("AirSync:Add", [
								el("AirSync:ServerId", "inbox:1"),
								el("AirSync:ApplicationData", [
									el("Email:Subject", "Héllo wörld"),
									el("AirSyncBase:Body", [el("AirSyncBase:Type", "1"), el("AirSyncBase:Data", "text body")]),
									el("Email2:ConversationId", Uint8Array.from([9, 8, 7, 0, 6])),
									el("ComposeMail:Mime", new Uint8Array(200).fill(0x2e)),
								]),
							]),
						]),
					]),
				]),
			]),
		);
		expect(attempt(valid, "unmutated")).toBe(true);
		let decoded = 0;
		for (let i = 0; i < 2000; i++) {
			let bytes = Uint8Array.from(valid);
			const edits = 1 + Math.floor(random() * 3);
			for (let e = 0; e < edits; e++) {
				const at = Math.floor(random() * bytes.length);
				const kind = Math.floor(random() * 5);
				if (kind === 0) bytes[at] = Math.floor(random() * 256);
				else if (kind === 1) bytes[at] ^= 1 << Math.floor(random() * 8);
				else if (kind === 2) bytes = Uint8Array.from([...bytes.subarray(0, at), ...bytes.subarray(at + 1)]); // delete a byte
				else if (kind === 3) bytes = Uint8Array.from([...bytes.subarray(0, at), Math.floor(random() * 256), ...bytes.subarray(at)]); // insert a byte
				else bytes = bytes.slice(0, at); // truncate
			}
			if (attempt(bytes, `mutation #${i}`)) decoded += 1;
		}
		// Some mutations only touch text or opaque bytes and still decode; most do not.
		expect(decoded).toBeGreaterThan(0);
		expect(decoded).toBeLessThan(2000);
	});
});

import { describe, expect, it } from "vitest";
import { parseEasRequest } from "../workers/lib/eas/http";

/** The base64 query form ([MS-ASHTTP] 2.2.1.1.1.1). */
function base64Query(parts: {
	version: number;
	command: number;
	deviceId: Uint8Array | string;
	policyKey?: number;
	deviceType: string;
	params?: [number, Uint8Array | string][];
}): string {
	const enc = new TextEncoder();
	const bytes = (v: Uint8Array | string) => (typeof v === "string" ? enc.encode(v) : v);
	const out: number[] = [parts.version, parts.command, 0x09, 0x04];
	const id = bytes(parts.deviceId);
	out.push(id.length, ...id);
	if (parts.policyKey === undefined) out.push(0);
	else {
		const key = new Uint8Array(4);
		new DataView(key.buffer).setUint32(0, parts.policyKey, true);
		out.push(4, ...key);
	}
	const type = bytes(parts.deviceType);
	out.push(type.length, ...type);
	for (const [tag, value] of parts.params ?? []) {
		const v = bytes(value);
		out.push(tag, v.length, ...v);
	}
	return btoa(String.fromCharCode(...out));
}

const headers = (h: Record<string, string> = {}) => ({ get: (name: string) => h[name.toLowerCase()] ?? null });
const url = (query: string) => new URL(`https://mail.example.com/Microsoft-Server-ActiveSync?${query}`);

describe("ActiveSync request parsing", () => {
	it("reads the plain form, with the version from the header", () => {
		const r = parseEasRequest(url("Cmd=Sync&User=a%40example.com&DeviceId=abc123&DeviceType=iPhone"), headers({ "ms-asprotocolversion": "14.0" }));
		expect(r).toMatchObject({ ok: true, info: { command: "Sync", version: "14.0", deviceId: "abc123", deviceType: "iPhone", user: "a@example.com" } });
	});

	it("reads the base64 form with the version byte in decimal, as the spec writes it", () => {
		const q = base64Query({ version: 141, command: 0, deviceId: "dev1", deviceType: "SmartPhone", params: [[8, "a@example.com"]] });
		const r = parseEasRequest(url(q), headers());
		expect(r).toMatchObject({ ok: true, info: { command: "Sync", version: "14.1", deviceId: "dev1", deviceType: "SmartPhone", user: "a@example.com" } });
	});

	it("takes the version header when a client writes the byte as hex digits (0x91 for 14.1)", () => {
		const q = base64Query({ version: 0x91, command: 9, deviceId: "goeas0001", deviceType: "SmartPhone" });
		expect(parseEasRequest(url(q), headers({ "ms-asprotocolversion": "14.1" }))).toMatchObject({ ok: true, info: { command: "FolderSync", version: "14.1" } });
		// Without a header there is nothing to go on.
		expect(parseEasRequest(url(q), headers())).toMatchObject({ ok: false, error: { kind: "bad_version" } });
	});

	it("keeps a binary device id as hex, and reads the policy key and the options bits", () => {
		const guid = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
		const q = base64Query({ version: 121, command: 3, deviceId: guid, policyKey: 3_000_000_001, deviceType: "PocketPC", params: [[7, new Uint8Array([0x03])], [1, "inbox"], [3, "m1"]] });
		const r = parseEasRequest(url(encodeURIComponent(q)), headers());
		expect(r).toMatchObject({
			ok: true,
			info: { command: "SmartReply", version: "12.1", deviceId: "deadbeef000102030405060708090a0b", policyKey: "3000000001", collectionId: "inbox", itemId: "m1", saveInSent: true, acceptMultipart: true },
		});
	});

	it("refuses a truncated base64 query", () => {
		const q = base64Query({ version: 141, command: 0, deviceId: "dev1", deviceType: "SmartPhone" }).slice(0, 8);
		expect(parseEasRequest(url(q), headers())).toMatchObject({ ok: false });
	});
});

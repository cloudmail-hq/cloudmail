import { describe, expect, it } from "vitest";
import { sha256Hex } from "../workers/auth/crypto";
import {
	bridgeKeyMatches,
	DEFAULT_IMAP_BRIDGE_CONFIG,
	generateBridgeKey,
	publicImapBridgeConfig,
	validImapHost,
} from "../workers/lib/imap-bridge-config";
import { bridgeRunCommand } from "../app/components/settings/ImapBridgePanel";

describe("IMAP bridge config", () => {
	it("makes keys of the documented shape", () => {
		const key = generateBridgeKey();
		expect(key).toMatch(/^cmb_[a-z2-7]{40}$/);
		expect(generateBridgeKey()).not.toBe(key);
	});

	it("accepts the key only while IMAP is on and the hash matches", async () => {
		const key = generateBridgeKey();
		const on = { ...DEFAULT_IMAP_BRIDGE_CONFIG, enabled: true, keyHash: await sha256Hex(key) };
		expect(await bridgeKeyMatches(on, key)).toBe(true);
		expect(await bridgeKeyMatches(on, generateBridgeKey())).toBe(false);
		expect(await bridgeKeyMatches(on, null)).toBe(false);
		expect(await bridgeKeyMatches(on, "cmb_short")).toBe(false);
		expect(await bridgeKeyMatches({ ...on, enabled: false }, key)).toBe(false);
		expect(await bridgeKeyMatches({ ...on, keyHash: null }, key)).toBe(false);
	});

	it("never shows the hash", () => {
		const shown = publicImapBridgeConfig({ ...DEFAULT_IMAP_BRIDGE_CONFIG, keyHash: "a".repeat(64) });
		expect(shown).not.toHaveProperty("keyHash");
		expect(shown.hasKey).toBe(true);
	});

	it("takes host names only", () => {
		expect(validImapHost("imap.example.com")).toBe(true);
		for (const bad of ["imap", "https://imap.example.com", "imap.example.com:993", "a b.example.com", "-x.example.com"]) {
			expect(validImapHost(bad), bad).toBe(false);
		}
	});

	it("gives a build command and a run command that work when pasted", () => {
		const cmd = bridgeRunCommand({ appUrl: "https://mail.example.com", host: "imap.example.com", key: "cmb_k" });
		const [build, ...run] = cmd.split("\n");
		expect(build).toBe("docker build -t cloudmail-imap https://github.com/cloudmail-hq/cloudmail.git#main:bridge");
		expect(run[0]!.startsWith("docker run ")).toBe(true);
		// Every run line but the last continues onto the next.
		expect(run.slice(0, -1).every((l) => l.endsWith(" \\"))).toBe(true);
		expect(run.at(-1)).toBe("  cloudmail-imap");
		expect(cmd).toContain("CLOUDMAIL_BRIDGE_KEY=cmb_k");
	});
});

describe("IMAP bridge config cache", () => {
	it("reads the stored value when asked for a fresh read", async () => {
		const { readImapBridgeConfig, writeImapBridgeConfig, clearImapBridgeConfigCache, IMAP_BRIDGE_CONFIG_KEY } = await import("../workers/lib/imap-bridge-config");
		const store = new Map<string, string>();
		const bucket = {
			get: async (k: string) => (store.has(k) ? { json: async () => JSON.parse(store.get(k)!) } : null),
			put: async (k: string, v: string) => void store.set(k, v),
		} as unknown as R2Bucket;
		clearImapBridgeConfigCache();
		expect((await readImapBridgeConfig(bucket)).enabled).toBe(false);
		// Written by another isolate: this one's cache still says off.
		store.set(IMAP_BRIDGE_CONFIG_KEY, JSON.stringify({ enabled: true }));
		expect((await readImapBridgeConfig(bucket)).enabled).toBe(false);
		expect((await readImapBridgeConfig(bucket, { fresh: true })).enabled).toBe(true);
		await writeImapBridgeConfig(bucket, { ...(await readImapBridgeConfig(bucket, { fresh: true })), enabled: false });
		expect((await readImapBridgeConfig(bucket)).enabled).toBe(false);
	});
});

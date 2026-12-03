/**
 * Data written and mail sent under the names from before the product was
 * called cloudmail must keep working. One test per name in
 * shared/legacy-names.ts: the old form is still read, and the new form is
 * what gets written, except where an older build still has to read it.
 */

import { describe, expect, it } from "vitest";
import { ONBOARDING_DISMISS_KEY, onboardingDismissed } from "../app/components/onboarding/logic";
import { FORWARDED_HEADER, decideForward } from "../shared/forwarding";
import { imageProxyExpiry, signImageUrl, verifyImageUrl } from "../shared/image-proxy";
import * as legacy from "../shared/legacy-names";
import { ATTACHMENT_HEADER, FOLDER_HEADER, exportHeaders, messageToMbox } from "../shared/mbox";
import { decryptSecret, encryptSecret, type SecretPurpose } from "../workers/auth/crypto";
import { openProviderToken, sealProviderHeader, sealProviderToken } from "../workers/lib/ai-provider-secrets";
import { CF_CONNECTION_PURPOSE, openCloudflareToken, sealCloudflareToken } from "../workers/lib/cf-connection-store";
import { DOMAIN_SENDING_INFO, openSesSecret, sealResendKey, sealSesSecret } from "../workers/lib/domain-sending-store";
import { EVENTS_GRANT_HEADER, grantHeader, setGrantHeader } from "../workers/lib/events";
import { openImportPassword, sealImportPassword } from "../workers/lib/import-credential-store";

const KEY = "key material";

/** Encrypt the way a build from before the rename did: under the old label, same associated data. */
const sealOld = (plaintext: string, info: string, aad?: string) => encryptSecret(plaintext, KEY, { info, aad });

describe("secrets encrypted under the old key labels", () => {
	it("two-factor seeds", async () => {
		const old = await sealOld("JBSWY3DPEHPK3PXP", legacy.LEGACY_TOTP_INFO);
		expect(await decryptSecret(old, KEY)).toBe("JBSWY3DPEHPK3PXP");
	});

	it("the Cloudflare token", async () => {
		const old = await sealOld("cf-token", legacy.LEGACY_CF_CONNECTION_INFO, CF_CONNECTION_PURPOSE.aad);
		expect(await openCloudflareToken(old, KEY)).toBe("cf-token");
	});

	it("per-domain sending credentials", async () => {
		const old = await sealOld("ses-secret", legacy.LEGACY_DOMAIN_SENDING_INFO, "domain-sending:example.com:ses-secret");
		expect(await openSesSecret(old, KEY, "Example.com")).toBe("ses-secret");
	});

	it("AI provider keys", async () => {
		const old = await sealOld("sk-test", legacy.LEGACY_AI_PROVIDER_KEY_INFO, "ai-provider:prov_1:token");
		expect(await openProviderToken(old, KEY, "prov_1")).toBe("sk-test");
	});

	it("the IMAP password of a mail import", async () => {
		const old = await sealOld("hunter2", legacy.LEGACY_IMPORT_IMAP_INFO, "import:job_1");
		expect(await openImportPassword(old, KEY, "job_1")).toBe("hunter2");
	});

	it("still fail with the wrong key, record or purpose", async () => {
		const old = await sealOld("cf-token", legacy.LEGACY_CF_CONNECTION_INFO, CF_CONNECTION_PURPOSE.aad);
		await expect(openCloudflareToken(old, "another key")).rejects.toThrow();
		// A Cloudflare token row is not a TOTP seed, under either label.
		await expect(decryptSecret(old, KEY)).rejects.toThrow();
		const moved = await sealOld("ses-secret", legacy.LEGACY_DOMAIN_SENDING_INFO, "domain-sending:a.example:ses-secret");
		await expect(openSesSecret(moved, KEY, "b.example")).rejects.toThrow();
	});

	it("new secrets are still written under the label the previous build reads", async () => {
		// Decrypted with the old label alone, as the previous build would: a
		// Durable Object still on that build, or a deployment rolled back to it.
		const asOldBuild = (info: string, aad?: string): SecretPurpose => ({ info, aad });
		expect(await decryptSecret(await encryptSecret("seed", KEY), KEY, asOldBuild(legacy.LEGACY_TOTP_INFO))).toBe("seed");
		expect(
			await decryptSecret(await sealCloudflareToken("t", KEY), KEY, asOldBuild(legacy.LEGACY_CF_CONNECTION_INFO, CF_CONNECTION_PURPOSE.aad)),
		).toBe("t");
		expect(
			await decryptSecret(
				await sealSesSecret("s", KEY, "example.com"),
				KEY,
				asOldBuild(legacy.LEGACY_DOMAIN_SENDING_INFO, "domain-sending:example.com:ses-secret"),
			),
		).toBe("s");
		expect(
			await decryptSecret(
				await sealResendKey("r", KEY, "example.com"),
				KEY,
				asOldBuild(legacy.LEGACY_DOMAIN_SENDING_INFO, "domain-sending:example.com:resend-key"),
			),
		).toBe("r");
		expect(
			await decryptSecret(await sealProviderToken("k", KEY, "prov_1"), KEY, asOldBuild(legacy.LEGACY_AI_PROVIDER_KEY_INFO, "ai-provider:prov_1:token")),
		).toBe("k");
		expect(
			await decryptSecret(
				await sealProviderHeader("h", KEY, "prov_1", "X-Api-Key"),
				KEY,
				asOldBuild(legacy.LEGACY_AI_PROVIDER_KEY_INFO, "ai-provider:prov_1:header:x-api-key"),
			),
		).toBe("h");
		expect(
			await decryptSecret(await sealImportPassword("p", KEY, "job_1"), KEY, asOldBuild(legacy.LEGACY_IMPORT_IMAP_INFO, "import:job_1")),
		).toBe("p");
	});

	it("secrets under the cloudmail labels are read too, ready for the release that writes them", async () => {
		const sealNew = (plaintext: string, info: string, aad?: string) => encryptSecret(plaintext, KEY, { info, aad });
		expect(await decryptSecret(await sealNew("seed", "cloudmail-totp-v1"), KEY)).toBe("seed");
		expect(await openCloudflareToken(await sealNew("t", CF_CONNECTION_PURPOSE.info, CF_CONNECTION_PURPOSE.aad), KEY)).toBe("t");
		expect(await openSesSecret(await sealNew("s", DOMAIN_SENDING_INFO, "domain-sending:example.com:ses-secret"), KEY, "example.com")).toBe("s");
		expect(await openProviderToken(await sealNew("k", "cloudmail-ai-provider-v1", "ai-provider:prov_1:token"), KEY, "prov_1")).toBe("k");
		expect(await openImportPassword(await sealNew("p", "cloudmail-import-imap-v1", "import:job_1"), KEY, "job_1")).toBe("p");
	});
});

describe("image-proxy URLs signed by the previous build", () => {
	const SECRET = "proxy-secret";
	const url = "https://cdn.example/a.png";
	const now = Date.UTC(2026, 11, 3);
	const exp = imageProxyExpiry(now);

	async function signOld(target: string): Promise<string> {
		const enc = new TextEncoder();
		const key = await crypto.subtle.importKey("raw", enc.encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
		const mac = await crypto.subtle.sign("HMAC", key, enc.encode(`${legacy.LEGACY_IMAGE_PROXY_CONTEXT}${exp}:${target}`));
		return btoa(String.fromCharCode(...new Uint8Array(mac))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
	}

	it("still verify, for the URL they were signed for", async () => {
		const old = await signOld(url);
		expect(old).not.toBe(await signImageUrl(SECRET, url, exp));
		expect(await verifyImageUrl(SECRET, url, exp, old, now)).toBe(true);
		expect(await verifyImageUrl(SECRET, "https://cdn.example/b.png", exp, old, now)).toBe(false);
		expect(await verifyImageUrl("other-secret", url, exp, old, now)).toBe(false);
	});

	it("still expire", async () => {
		expect(await verifyImageUrl(SECRET, url, exp, await signOld(url), exp * 1000 + 1)).toBe(false);
	});
});

describe("headers", () => {
	const forward = { settings: { enabled: true, email: "ops@example.com" }, mailboxId: "support@example.org", localMailboxes: [] };

	it("a forward marked by an older build still stops a loop", () => {
		expect(FORWARDED_HEADER).toBe("X-Cloudmail-Forwarded-For");
		for (const key of [legacy.LEGACY_FORWARDED_HEADER, legacy.LEGACY_FORWARDED_HEADER.toLowerCase(), FORWARDED_HEADER]) {
			expect(decideForward({ ...forward, inboundHeaderKeys: ["from", key] }).skip, key).toBe("loop-already-forwarded");
		}
		expect(decideForward({ ...forward, inboundHeaderKeys: ["from"] }).skip).not.toBe("loop-already-forwarded");
	});

	it("an export drops folder and attachment headers an older export wrote, and writes the new ones", () => {
		const message = {
			id: "e1",
			sender: "a@example.com",
			body: "hi",
			folder_id: "inbox",
			raw_headers: JSON.stringify([
				{ key: "From", value: "a@example.com" },
				{ key: legacy.LEGACY_MBOX_FOLDER_HEADER, value: "archive" },
				{ key: legacy.LEGACY_MBOX_ATTACHMENT_HEADER, value: "ghost.pdf; type=x; size=1" },
			]),
		};
		const keys = exportHeaders(message).map((h) => h.key);
		expect(keys).toContain(FOLDER_HEADER);
		expect(keys).not.toContain(legacy.LEGACY_MBOX_FOLDER_HEADER);
		expect(keys).not.toContain(legacy.LEGACY_MBOX_ATTACHMENT_HEADER);
		const text = messageToMbox(message, [{ filename: "a.pdf", mimetype: "application/pdf", size: 1 }]);
		expect(text).toContain(`${ATTACHMENT_HEADER}: a.pdf; type=application/pdf; size=1`);
		expect(text.toLowerCase()).not.toContain(legacy.LEGACY_NAME);
	});

	it("the events object reads a grant under either header name", () => {
		expect(EVENTS_GRANT_HEADER).toBe("x-cloudmail-events-grant");
		expect(grantHeader(new Headers({ [EVENTS_GRANT_HEADER]: "new" }))).toBe("new");
		expect(grantHeader(new Headers({ [legacy.LEGACY_EVENTS_GRANT_HEADER]: "old" }))).toBe("old");
		expect(grantHeader(new Headers({ [EVENTS_GRANT_HEADER]: "new", [legacy.LEGACY_EVENTS_GRANT_HEADER]: "old" }))).toBe("new");
		expect(grantHeader(new Headers())).toBeNull();
	});

	it("the Worker sends the grant under both names, for an events object still on the older version", () => {
		const headers = new Headers({ [legacy.LEGACY_EVENTS_GRANT_HEADER]: "forged", [EVENTS_GRANT_HEADER]: "forged" });
		setGrantHeader(headers, "real");
		expect(headers.get(EVENTS_GRANT_HEADER)).toBe("real");
		expect(headers.get(legacy.LEGACY_EVENTS_GRANT_HEADER)).toBe("real");
	});
});

describe("browser storage", () => {
	const store = (items: Record<string, string>) => ({ getItem: (key: string) => items[key] ?? null });

	it("a setup banner dismissed before the update stays dismissed", () => {
		expect(ONBOARDING_DISMISS_KEY).toBe("cloudmail:onboarding-dismissed");
		expect(onboardingDismissed(store({ [legacy.LEGACY_ONBOARDING_DISMISS_KEY]: "1" }))).toBe(true);
		expect(onboardingDismissed(store({ [ONBOARDING_DISMISS_KEY]: "1" }))).toBe(true);
		expect(onboardingDismissed(store({}))).toBe(false);
		expect(onboardingDismissed(store({ [legacy.LEGACY_ONBOARDING_DISMISS_KEY]: "0" }))).toBe(false);
	});
});

describe("the list of old names", () => {
	it("every entry carries the old name, and no cloudmail name does", () => {
		const values = Object.values(legacy) as string[];
		expect(values.length).toBeGreaterThan(10);
		for (const value of values) expect(value.toLowerCase(), value).toContain(legacy.LEGACY_NAME);
		for (const name of [FORWARDED_HEADER, FOLDER_HEADER, ATTACHMENT_HEADER, EVENTS_GRANT_HEADER, ONBOARDING_DISMISS_KEY, DOMAIN_SENDING_INFO, CF_CONNECTION_PURPOSE.info]) {
			expect(name.toLowerCase(), name).not.toContain(legacy.LEGACY_NAME);
		}
	});
});

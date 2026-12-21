import { describe, expect, it } from "vitest";
import { heldImagePath, signHeldAttachment, verifyHeldAttachment, type HeldPart } from "../shared/held-attachment";

const SECRET = "held-attachment-test-secret";
const part: HeldPart = { mailbox: "Sales@Example.com", approvalId: "apr_1", messageIndex: 0, attachmentIndex: 1 };
const NOW = Date.UTC(2026, 11, 21, 10);

describe("held attachment signatures", () => {
	it("verify the part they were made for", async () => {
		const sig = await signHeldAttachment(SECRET, part, NOW);
		expect(await verifyHeldAttachment(SECRET, part, sig, NOW)).toBe(true);
		// The mailbox is compared lowercased, as the route receives it.
		expect(await verifyHeldAttachment(SECRET, { ...part, mailbox: "sales@example.com" }, sig, NOW)).toBe(true);
	});

	it("refuse another part, approval or mailbox", async () => {
		const sig = await signHeldAttachment(SECRET, part, NOW);
		for (const other of [
			{ ...part, attachmentIndex: 0 },
			{ ...part, messageIndex: 1 },
			{ ...part, approvalId: "apr_2" },
			{ ...part, mailbox: "support@example.com" },
		]) {
			expect(await verifyHeldAttachment(SECRET, other, sig, NOW), JSON.stringify(other)).toBe(false);
		}
		expect(await verifyHeldAttachment("another-secret", part, sig, NOW)).toBe(false);
	});

	it("refuse an expired, tampered or far-future signature", async () => {
		const sig = await signHeldAttachment(SECRET, part, NOW);
		const [exp, mac] = sig.split(".");
		expect(await verifyHeldAttachment(SECRET, part, sig, NOW + 3 * 24 * 3600 * 1000)).toBe(false);
		expect(await verifyHeldAttachment(SECRET, part, `${exp}.${mac!.slice(0, -1)}A`, NOW)).toBe(false);
		expect(await verifyHeldAttachment(SECRET, part, `${Number(exp) + 30 * 24 * 3600}.${mac}`, NOW)).toBe(false);
		expect(await verifyHeldAttachment(SECRET, part, "garbage", NOW)).toBe(false);
	});

	it("build the frame route's path", () => {
		expect(heldImagePath(part, "1.abc")).toBe("/held/sales%40example.com/apr_1/0/1?sig=1.abc");
	});
});

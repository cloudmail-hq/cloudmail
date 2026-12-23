/**
 * Which refusals are final. A code listed as permanent sends the message back
 * to Drafts at once, so a code that time alone can fix must not be among them;
 * and every code has to have been placed on purpose.
 */

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { isPermanentSendError } from "../shared/send-errors";
import { isPermanentRefusal, PreSendRefusedError } from "../workers/lib/pre-send";

/** Codes that wait and are tried again, or that never reach the question. */
const NOT_PERMANENT = new Set([
	"E_EMAIL_SENDING_NOT_READY",
	"E_RATE_LIMIT_EXCEEDED",
	"E_DAILY_LIMIT_EXCEEDED",
	"E_PROVIDER_LOOKUP_FAILED",
	"E_SES_THROTTLED",
	"E_SES_REQUEST_TIMEOUT",
	"E_SES_DAILY_QUOTA",
	"E_SES_LIMIT_EXCEEDED",
	"E_RESEND_QUOTA_EXCEEDED",
	"E_RESEND_RATE_LIMITED",
	// Unclear, not refused: a person decides.
	"E_DELIVERY_FAILED",
	"E_INTERNAL_SERVER_ERROR",
	"E_SES_UNCONFIRMED",
	"E_RESEND_UNCONFIRMED",
]);

describe("permanent refusals", () => {
	it("every code with a sentence for people is either permanent or on the list of those that are not", () => {
		const source = readFileSync("shared/send-errors.ts", "utf8");
		const table = source.slice(source.indexOf("const FRIENDLY"), source.indexOf("const TRANSIENT"));
		const codes = [...table.matchAll(/^\t(E_[A-Z_]+):/gm)].map((m) => m[1]!);
		expect(codes.length).toBeGreaterThan(40);
		for (const code of codes) expect([code, isPermanentSendError(code)]).toEqual([code, !NOT_PERMANENT.has(code)]);
	});

	it("an unknown code, or none, is not permanent", () => {
		expect(isPermanentSendError("E_SOMETHING_NEW")).toBe(false);
		expect(isPermanentRefusal(new Error("Network connection lost."))).toBe(false);
		expect(isPermanentRefusal(undefined)).toBe(false);
	});

	const gate = (code: string, status: number) =>
		isPermanentRefusal(new PreSendRefusedError({ outcome: "block", code, status, error: "no", ruleCode: code, rule: "r", providerCode: "E_CONTENT_TOO_LARGE" } as never));

	it("our own gate: a no is final, a wait is not", () => {
		expect(gate("all_suppressed", 422)).toBe(true);
		expect(gate("invalid_message", 413)).toBe(true);
		expect(gate("plan_domain_limit", 403)).toBe(true);
		expect(gate("rule", 403)).toBe(true);
		expect(gate("rate_limited", 429)).toBe(false);
		expect(gate("bulk_paused", 423)).toBe(false);
		expect(gate("licence_required", 402)).toBe(false);
		expect(gate("licence_unavailable", 503)).toBe(false);
		expect(gate("rule", 503)).toBe(false);
	});
});

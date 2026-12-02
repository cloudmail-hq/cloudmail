/**
 * The app password format (`shared/app-passwords.ts`): what is generated, how
 * it is shown, and what a mail app's typed-in copy parses back to.
 */

import { describe, expect, it } from "vitest";
import {
	APP_PASSWORD_ALPHABET,
	APP_PASSWORD_ID_LENGTH,
	APP_PASSWORD_LENGTH,
	APP_PASSWORD_SECRET_LENGTH,
	formatAppPassword,
	generateAppPassword,
	parseAppPassword,
} from "../shared/app-passwords";

/** Fills with `start, start + step, …` (mod 256), carrying on across calls. */
function counter(start = 0, step = 1) {
	let next = start;
	return (bytes: Uint8Array) => {
		for (let i = 0; i < bytes.length; i++) {
			bytes[i] = next & 0xff;
			next += step;
		}
		return bytes;
	};
}

/** Always the same byte. */
const constant = (value: number) => (bytes: Uint8Array) => bytes.fill(value);

describe("generateAppPassword", () => {
	it("is deterministic for a given source of bytes", () => {
		const made = generateAppPassword(counter());
		// Bytes 0..23, each below the alphabet's length, map straight to it.
		expect(made.raw).toBe(APP_PASSWORD_ALPHABET.slice(0, APP_PASSWORD_LENGTH));
		expect(generateAppPassword(counter()).raw).toBe(made.raw);
	});

	it("splits into the public id and the secret", () => {
		const made = generateAppPassword(counter(7, 13));
		expect(made.raw).toHaveLength(APP_PASSWORD_LENGTH);
		expect(made.id).toHaveLength(APP_PASSWORD_ID_LENGTH);
		expect(made.secret).toHaveLength(APP_PASSWORD_SECRET_LENGTH);
		expect(made.id + made.secret).toBe(made.raw);
	});

	it("uses only characters from the alphabet", () => {
		const allowed = new Set(APP_PASSWORD_ALPHABET);
		for (const [start, step] of [[0, 1], [200, 1], [3, 7], [251, 5], [17, 97]]) {
			const { raw } = generateAppPassword(counter(start, step));
			expect(raw).toHaveLength(APP_PASSWORD_LENGTH);
			for (const ch of raw) expect(allowed.has(ch), `${ch} from ${start}/${step}`).toBe(true);
		}
		expect(APP_PASSWORD_ALPHABET).not.toMatch(/[01ilo]/);
		expect(new Set(APP_PASSWORD_ALPHABET).size).toBe(APP_PASSWORD_ALPHABET.length);
	});

	it("discards bytes that would favour the first characters", () => {
		// 248..255 are past the last whole multiple of the alphabet's length.
		// A source that starts there must not turn them into characters.
		const made = generateAppPassword(counter(248));
		expect(made.raw).toBe(APP_PASSWORD_ALPHABET.slice(0, APP_PASSWORD_LENGTH));
		// The largest byte that is kept maps to the last character.
		expect(generateAppPassword(constant(247)).raw).toBe(APP_PASSWORD_ALPHABET.at(-1)!.repeat(APP_PASSWORD_LENGTH));
	});

	it("asks for more bytes when a batch runs out", () => {
		let calls = 0;
		const made = generateAppPassword((bytes) => {
			calls++;
			// The first two batches are all discarded.
			return bytes.fill(calls <= 2 ? 255 : 5);
		});
		expect(calls).toBe(3);
		expect(made.raw).toBe(APP_PASSWORD_ALPHABET[5].repeat(APP_PASSWORD_LENGTH));
	});
});

describe("formatAppPassword", () => {
	it("groups by four with dashes", () => {
		expect(formatAppPassword("k7mq2xdnp4wv8hcrt6yb3fjz")).toBe("k7mq-2xdn-p4wv-8hcr-t6yb-3fjz");
	});

	it("round-trips through parse", () => {
		const made = generateAppPassword(counter(40, 11));
		const shown = formatAppPassword(made.raw);
		expect(shown).toMatch(/^([2-9a-z]{4}-){5}[2-9a-z]{4}$/);
		expect(parseAppPassword(shown)).toEqual({ id: made.id, secret: made.secret });
		expect(parseAppPassword(made.raw)).toEqual({ id: made.id, secret: made.secret });
	});
});

describe("parseAppPassword", () => {
	const SHOWN = "k7mq-2xdn-p4wv-8hcr-t6yb-3fjz";
	const PARSED = { id: "k7mq2xdn", secret: "p4wv8hcrt6yb3fjz" };

	it("ignores case, spaces and dashes", () => {
		expect(parseAppPassword(SHOWN)).toEqual(PARSED);
		expect(parseAppPassword(SHOWN.toUpperCase())).toEqual(PARSED);
		expect(parseAppPassword("k7mq 2xdn p4wv 8hcr t6yb 3fjz")).toEqual(PARSED);
		expect(parseAppPassword("  K7mq2Xdn-p4wv8hcr\tt6yb3fjz\n")).toEqual(PARSED);
		expect(parseAppPassword("k7mq2xdnp4wv8hcrt6yb3fjz")).toEqual(PARSED);
	});

	it("rejects the wrong length", () => {
		expect(parseAppPassword("")).toBeNull();
		expect(parseAppPassword("k7mq-2xdn-p4wv-8hcr-t6yb-3fj")).toBeNull();
		expect(parseAppPassword("k7mq-2xdn-p4wv-8hcr-t6yb-3fjz2")).toBeNull();
		expect(parseAppPassword("----    ----")).toBeNull();
	});

	it("rejects characters outside the alphabet", () => {
		for (const bad of ["0", "1", "i", "l", "o", "_", "é", "$"]) {
			expect(parseAppPassword(`${bad}7mq-2xdn-p4wv-8hcr-t6yb-3fjz`), bad).toBeNull();
		}
		// An account password typed by mistake.
		expect(parseAppPassword("correct horse battery staple")).toBeNull();
	});

	it("rejects over-long input before doing any work on it", () => {
		// 24 valid characters padded with separators past the bound.
		const padded = `${SHOWN}${" ".repeat(APP_PASSWORD_LENGTH * 3)}`;
		expect(padded.replace(/[\s-]/g, "")).toHaveLength(APP_PASSWORD_LENGTH);
		expect(parseAppPassword(padded)).toBeNull();
		expect(parseAppPassword("a".repeat(100_000))).toBeNull();
		// At the bound it still parses.
		const atBound = SHOWN.padEnd(APP_PASSWORD_LENGTH * 3, " ");
		expect(parseAppPassword(atBound)).toEqual(PARSED);
	});

	it("rejects anything that is not a string", () => {
		expect(parseAppPassword(null)).toBeNull();
		expect(parseAppPassword(undefined)).toBeNull();
		expect(parseAppPassword(123456 as unknown as string)).toBeNull();
	});
});

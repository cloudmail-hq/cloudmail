/**
 * Tests for sequence dispatch.
 *
 * The sequences feature previously did nothing: enrolling a contact wrote
 * pending step rows and there was no cron trigger, no `scheduled()` handler, and
 * no caller for `getPendingEmails` or `markEmailSent`. The UI reported
 * enrollments as active and no mail was ever sent.
 *
 * The behaviours worth pinning are the ones that decide whether a drip campaign
 * misbehaves in a way the user cannot see: sending a step that is not due,
 * continuing to send after cancellation, retrying a deleted template forever, or
 * one bad contact stopping everyone else's mail.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	SEQUENCE_BATCH_LIMIT,
	dispatchDueSequenceEmails,
} from "../workers/lib/sequence-dispatch";
import type { Env } from "../workers/types";

const HOUR = 3600;
const now = () => Math.floor(Date.now() / 1000);

/** In-memory stand-in for the R2 bucket the sequence store uses. */
function fakeBucket() {
	const store = new Map<string, string>();

	return {
		store,
		async get(key: string) {
			const value = store.get(key);
			if (value === undefined) return null;
			return { json: async <T>() => JSON.parse(value) as T, text: async () => value };
		},
		async put(key: string, value: string) {
			store.set(key, value);
		},
		async head(key: string) {
			return store.has(key) ? {} : null;
		},
		async delete(keys: string | string[]) {
			// R2 deletes one key or a batch of up to 1,000; the index code uses both.
			for (const k of Array.isArray(keys) ? keys : [keys]) store.delete(k);
		},
		async list({ prefix }: { prefix: string }) {
			return {
				objects: [...store.keys()]
					.filter((k) => k.startsWith(prefix))
					.map((key) => ({ key })),
			};
		},
	};
}

interface Harness {
	env: Env;
	bucket: ReturnType<typeof fakeBucket>;
	sent: any[];
	/** Everything handed to the mail service, whatever it answered. */
	attempts: any[];
	/** What was noted about each message. */
	recorded: [string, unknown][];
	created: { folder: string; email: any }[];
}

function harness(options: { sendThrows?: Error; /** Only for this recipient. */ throwsFor?: string } = {}): Harness {
	const bucket = fakeBucket();
	const sent: any[] = [];
	const attempts: any[] = [];
	const recorded: [string, unknown][] = [];
	const created: { folder: string; email: any }[] = [];

	const stub = {
		createEmail: async (folder: string, email: any) => {
			created.push({ folder, email });
		},
		recordDelivery: async (id: string, outcome: unknown) => void recorded.push([id, outcome]),
		// As the mailbox's ledger answers it (tested on the real one in unconfirmed-sends.test.ts).
		sequenceHasUnclearStep: async (id: string) => recorded.some(([, o]) => (o as { sequenceEnrollmentId?: string }).sequenceEnrollmentId === id),
	};

	const env = {
		BUCKET: bucket,
		MAILBOX: {
			idFromName: (name: string) => name,
			get: () => stub,
		},
		EMAIL: {
			// Returns a result because `sendEmail` reads `result.messageId` from it.
			send: async (message: unknown) => {
				attempts.push(message);
				if (options.sendThrows && (!options.throwsFor || (message as { to: string }).to === options.throwsFor)) throw options.sendThrows;
				sent.push(message);
				return { messageId: `msg-${sent.length}` };
			},
		},
	} as unknown as Env;

	return { env, bucket, sent, attempts, recorded, created };
}

function putTemplate(
	h: Harness,
	slug: string,
	subject = "Hello {{name}}",
	bodyHtml = "<p>Hi {{name}}, at {{email}}</p>",
) {
	h.bucket.store.set(
		`templates/${slug}.json`,
		JSON.stringify({
			id: slug,
			slug,
			name: slug,
			subject,
			bodyHtml,
			createdAt: now(),
			updatedAt: now(),
		}),
	);
}

function putEnrollment(
	h: Harness,
	id: string,
	overrides: Record<string, unknown> = {},
) {
	h.bucket.store.set(
		`sequence-enrollments/${id}.json`,
		JSON.stringify({
			id,
			sequenceId: "seq-1",
			personId: "person-1",
			personEmail: "contact@example.com",
			personName: "Ada Lovelace",
			fromAddress: "sales@example.org",
			status: "active",
			variables: {},
			enrolledAt: now(),
			cancelledAt: null,
			...overrides,
		}),
	);
}

function putStep(
	h: Harness,
	id: string,
	overrides: Record<string, unknown> = {},
) {
	h.bucket.store.set(
		`sequence-emails/${id}.json`,
		JSON.stringify({
			id,
			enrollmentId: "enr-1",
			stepOrder: 1,
			templateSlug: "welcome",
			scheduledAt: now() - 60,
			status: "pending",
			sentAt: null,
			sentEmailId: null,
			...overrides,
		}),
	);
}

function readStep(h: Harness, id: string) {
	return JSON.parse(h.bucket.store.get(`sequence-emails/${id}.json`)!);
}

beforeEach(() => {
	vi.restoreAllMocks();
	vi.spyOn(console, "error").mockImplementation(() => {});
	vi.spyOn(console, "log").mockImplementation(() => {});
});

describe("dispatching due steps", () => {
	it("sends a step whose time has come", async () => {
		const h = harness();
		putTemplate(h, "welcome");
		putEnrollment(h, "enr-1");
		putStep(h, "step-1");

		const result = await dispatchDueSequenceEmails(h.env);

		expect(result).toEqual({ sent: 1, unclear: 0, skipped: 0, suppressed: 0, failed: 0 });
		expect(h.sent).toHaveLength(1);
	});

	it("interpolates the contact into subject and body", async () => {
		const h = harness();
		putTemplate(h, "welcome");
		putEnrollment(h, "enr-1");
		putStep(h, "step-1");

		await dispatchDueSequenceEmails(h.env);

		const message = h.sent[0];
		expect(message.subject).toBe("Hello Ada Lovelace");
		expect(message.html).toContain("Ada Lovelace");
		expect(message.html).toContain("contact@example.com");
	});

	it("lets enrollment variables override the derived defaults", async () => {
		const h = harness();
		putTemplate(h, "welcome", "Hi {{name}}", "<p>{{company}}</p>");
		putEnrollment(h, "enr-1", {
			variables: { name: "Ada", company: "Analytical Engines Ltd" },
		});
		putStep(h, "step-1");

		await dispatchDueSequenceEmails(h.env);

		expect(h.sent[0].subject).toBe("Hi Ada");
		expect(h.sent[0].html).toContain("Analytical Engines Ltd");
	});

	it("falls back to the address local part when the contact has no name", async () => {
		const h = harness();
		putTemplate(h, "welcome", "Hi {{name}}", "<p>x</p>");
		putEnrollment(h, "enr-1", { personName: null });
		putStep(h, "step-1");

		await dispatchDueSequenceEmails(h.env);
		expect(h.sent[0].subject).toBe("Hi contact");
	});

	it("files a copy in the sender's Sent folder", async () => {
		// Otherwise the user has no record of mail sent on their behalf.
		const h = harness();
		putTemplate(h, "welcome");
		putEnrollment(h, "enr-1");
		putStep(h, "step-1");

		await dispatchDueSequenceEmails(h.env);

		expect(h.created).toHaveLength(1);
		expect(h.created[0].folder).toBe("sent");
		expect(h.created[0].email.sender).toBe("sales@example.org");
		expect(h.created[0].email.recipient).toBe("contact@example.com");
	});

	it("marks the step sent so it is not sent again", async () => {
		const h = harness();
		putTemplate(h, "welcome");
		putEnrollment(h, "enr-1");
		putStep(h, "step-1");

		await dispatchDueSequenceEmails(h.env);
		expect(readStep(h, "step-1").status).toBe("sent");

		// A second tick finds nothing to do.
		const second = await dispatchDueSequenceEmails(h.env);
		expect(second.sent).toBe(0);
		expect(h.sent).toHaveLength(1);
	});

	it("completes the enrollment once every step has gone out", async () => {
		const h = harness();
		// On an upgraded deployment whose due-time index is complete. During the
		// backfill the check is deferred (see sequence-due-index.test.ts).
		h.bucket.store.set("sequence-index/backfill.json", JSON.stringify({ pass: 2, after: null, done: true }));
		putTemplate(h, "welcome");
		putEnrollment(h, "enr-1");
		putStep(h, "step-1");
		// The markers `enrollPerson` would have written with the row.
		const at = String(readStep(h, "step-1").scheduledAt).padStart(12, "0");
		h.bucket.store.set(`sequence-due/${at}-step-1`, "");
		h.bucket.store.set("sequence-pending/enr-1/step-1", "");

		await dispatchDueSequenceEmails(h.env);

		const enrollment = JSON.parse(
			h.bucket.store.get("sequence-enrollments/enr-1.json")!,
		);
		expect(enrollment.status).toBe("completed");
		// `markEmailSent` removed both markers of the sent step.
		expect(h.bucket.store.has(`sequence-due/${at}-step-1`)).toBe(false);
		expect(h.bucket.store.has("sequence-pending/enr-1/step-1")).toBe(false);
	});
});

describe("steps that are not due", () => {
	it("leaves a future step alone", async () => {
		const h = harness();
		putTemplate(h, "welcome");
		putEnrollment(h, "enr-1");
		putStep(h, "step-1", { scheduledAt: now() + 48 * HOUR });

		const result = await dispatchDueSequenceEmails(h.env);

		expect(result.sent).toBe(0);
		expect(h.sent).toHaveLength(0);
		expect(readStep(h, "step-1").status).toBe("pending");
	});

	it("sends only the due steps of a multi-step sequence", async () => {
		const h = harness();
		putTemplate(h, "welcome");
		putEnrollment(h, "enr-1");
		putStep(h, "step-1", { stepOrder: 1, scheduledAt: now() - 60 });
		putStep(h, "step-2", { stepOrder: 2, scheduledAt: now() + 72 * HOUR });

		await dispatchDueSequenceEmails(h.env);

		expect(h.sent).toHaveLength(1);
		expect(readStep(h, "step-1").status).toBe("sent");
		expect(readStep(h, "step-2").status).toBe("pending");
	});

	it("ignores steps already sent or cancelled", async () => {
		const h = harness();
		putTemplate(h, "welcome");
		putEnrollment(h, "enr-1");
		putStep(h, "step-1", { status: "sent" });
		putStep(h, "step-2", { status: "cancelled" });

		const result = await dispatchDueSequenceEmails(h.env);
		expect(result).toEqual({ sent: 0, unclear: 0, skipped: 0, suppressed: 0, failed: 0 });
	});
});

describe("cancellation and missing data", () => {
	it("does not send for a cancelled enrollment", async () => {
		// Cancelling writes one object per step; a partial failure there must not
		// leave a stopped sequence still sending.
		const h = harness();
		putTemplate(h, "welcome");
		putEnrollment(h, "enr-1", { status: "cancelled" });
		putStep(h, "step-1");

		const result = await dispatchDueSequenceEmails(h.env);

		expect(h.sent).toHaveLength(0);
		expect(result.skipped).toBe(1);
		// And the orphaned step is cancelled, so it stops being reconsidered.
		expect(readStep(h, "step-1").status).toBe("cancelled");
	});

	it("cancels a step whose enrollment has vanished", async () => {
		const h = harness();
		putTemplate(h, "welcome");
		// Due long enough ago that it cannot be an enrolment still being written.
		putStep(h, "step-1", { scheduledAt: now() - 2 * HOUR });

		const result = await dispatchDueSequenceEmails(h.env);

		expect(result.skipped).toBe(1);
		expect(readStep(h, "step-1").status).toBe("cancelled");
	});

	it("leaves a just-due step alone while its enrollment may still be being written", async () => {
		const h = harness();
		putTemplate(h, "welcome");
		putStep(h, "step-1", { scheduledAt: now() - 60 });

		await dispatchDueSequenceEmails(h.env);

		expect(readStep(h, "step-1").status).toBe("pending");
	});

	it("cancels a step whose template was deleted rather than retrying forever", async () => {
		// Left pending, this would fail identically on every tick.
		const h = harness();
		putEnrollment(h, "enr-1");
		putStep(h, "step-1", { templateSlug: "deleted-template" });

		const result = await dispatchDueSequenceEmails(h.env);

		expect(result.skipped).toBe(1);
		expect(h.sent).toHaveLength(0);
		expect(readStep(h, "step-1").status).toBe("cancelled");
	});
});

describe("failure isolation", () => {
	it("sends a step once when the answer is not clear, and stops that person's sequence, not the others", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		// The service took the message and the answer got lost, every time it is asked.
		const h = harness({ sendThrows: new Error("Network connection lost."), throwsFor: "contact@example.com" });
		putTemplate(h, "welcome");
		putEnrollment(h, "enr-1");
		putStep(h, "step-1");
		putStep(h, "step-2", { stepOrder: 2, scheduledAt: now() - 30 });
		putEnrollment(h, "enr-2", { personEmail: "second@example.com" });
		putStep(h, "step-3", { enrollmentId: "enr-2", scheduledAt: now() - 20 });
		// An hour of ticks, every five minutes.
		for (let tick = 0; tick < 12; tick++) await dispatchDueSequenceEmails(h.env);
		expect(h.attempts.map((m) => m.to)).toEqual(["contact@example.com", "second@example.com"]);
		expect(readStep(h, "step-1")).toMatchObject({ status: "sent", sentEmailId: h.created[0]!.email.id });
		expect(readStep(h, "step-2").status).toBe("cancelled");
		expect(JSON.parse(h.bucket.store.get("sequence-enrollments/enr-1.json")!).status).toBe("cancelled");
		expect(readStep(h, "step-3").status).toBe("sent");
		// Its copy in Sent says what is known, and what happened to the sequence.
		expect(h.recorded).toContainEqual([
			h.created[0]!.email.id,
			{ error: expect.stringMatching(/^It is not known whether this message was sent.* This person's sequence has stopped\.$/), unconfirmed: true, sequenceEnrollmentId: "enr-1" },
		]);
	});

	/** Two steps due at once, an unclear answer to the first, and a bucket that refuses each of these keys `times` times. */
	async function stopWithFailingStorage(keys: string | string[], times: number) {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const h = harness({ sendThrows: new Error("Network connection lost."), throwsFor: "contact@example.com" });
		putTemplate(h, "welcome");
		putEnrollment(h, "enr-1");
		putStep(h, "step-1");
		putStep(h, "step-2", { stepOrder: 2, scheduledAt: now() + HOUR });
		const put = h.bucket.put;
		const left = new Map([keys].flat().map((k) => [k, times]));
		h.bucket.put = async (k: string, v: string) => {
			left.set(k, (left.get(k) ?? 0) - 1);
			if (left.get(k)! >= 0) throw new Error("put: we encountered an internal error (10001)");
			return put(k, v);
		};
		await dispatchDueSequenceEmails(h.env);
		return { h, note: (h.recorded[0]![1] as { error: string }).error };
	}

	it("stops the sequence, and doesn't repeat the step, when storage fails once at that moment", async () => {
		for (const key of ["sequence-enrollments/enr-1.json", "sequence-emails/step-1.json"]) {
			const { h, note } = await stopWithFailingStorage(key, 1);
			expect(readStep(h, "step-1").status).toBe("sent");
			expect(readStep(h, "step-2").status).toBe("cancelled");
			expect(note).toMatch(/This person's sequence has stopped\.$/);
			await dispatchDueSequenceEmails(h.env);
			expect(h.attempts).toHaveLength(1);
		}
	});

	it("a step that could not be marked as handed over is still not sent again", async () => {
		const { h, note } = await stopWithFailingStorage("sequence-emails/step-1.json", 9);
		expect(note).toMatch(/This person's sequence has stopped\.$/);
		for (let tick = 0; tick < 12; tick++) await dispatchDueSequenceEmails(h.env);
		expect(h.attempts).toHaveLength(1);
	});

	it("both tries of the write that stops the sequence fail: the next step finds out from the mailbox, and is not sent", async () => {
		const { h, note } = await stopWithFailingStorage("sequence-enrollments/enr-1.json", 2);
		expect(note).toMatch(/This person's sequence has stopped\.$/);
		// Nothing in the sequence's own data says so yet.
		expect(JSON.parse(h.bucket.store.get("sequence-enrollments/enr-1.json")!).status).toBe("active");
		expect(readStep(h, "step-2").status).toBe("pending");
		// Two hours on, the next step is due.
		const later = Date.now() + 2 * HOUR * 1000;
		vi.spyOn(Date, "now").mockImplementation(() => later);
		for (let tick = 0; tick < 12; tick++) await dispatchDueSequenceEmails(h.env);
		expect(h.attempts).toHaveLength(1);
		expect(readStep(h, "step-2").status).toBe("cancelled");
		expect(JSON.parse(h.bucket.store.get("sequence-enrollments/enr-1.json")!).status).toBe("cancelled");
	});

	it("nor is the same step sent again when it could not be marked either", async () => {
		const { h } = await stopWithFailingStorage(["sequence-enrollments/enr-1.json", "sequence-emails/step-1.json"], 2);
		expect(readStep(h, "step-1").status).toBe("pending");
		for (let tick = 0; tick < 12; tick++) await dispatchDueSequenceEmails(h.env);
		expect(h.attempts).toHaveLength(1);
	});

	it("stops after two unclear answers in a row: trouble at the mail service must not end everyone's sequence", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const h = harness({ sendThrows: new Error("Network connection lost.") });
		putTemplate(h, "welcome");
		for (let i = 1; i <= 6; i++) {
			putEnrollment(h, `enr-${i}`, { personEmail: `p${i}@example.com` });
			putStep(h, `step-${i}`, { enrollmentId: `enr-${i}`, scheduledAt: now() - 100 + i });
		}
		expect(await dispatchDueSequenceEmails(h.env)).toEqual({ sent: 0, unclear: 2, skipped: 0, suppressed: 0, failed: 0 });
		expect(h.attempts.map((m) => m.to)).toEqual(["p1@example.com", "p2@example.com"]);
		expect([3, 4, 5, 6].map((i) => readStep(h, `step-${i}`).status)).toEqual(["pending", "pending", "pending", "pending"]);
	});

	it("counts across steps that were skipped: they say nothing about the mail service", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const h = harness({ sendThrows: new Error("Network connection lost.") });
		putTemplate(h, "welcome");
		// Two steps due for each: the first stops the sequence, so the second is skipped.
		for (let i = 1; i <= 3; i++) {
			putEnrollment(h, `enr-${i}`, { personEmail: `p${i}@example.com` });
			putStep(h, `step-${i}a`, { enrollmentId: `enr-${i}`, scheduledAt: now() - 100 + i * 10 });
			putStep(h, `step-${i}b`, { enrollmentId: `enr-${i}`, stepOrder: 2, scheduledAt: now() - 99 + i * 10 });
		}
		await dispatchDueSequenceEmails(h.env);
		expect(h.attempts.map((m) => m.to)).toEqual(["p1@example.com", "p2@example.com"]);
		expect(readStep(h, "step-3a").status).toBe("pending");
	});

	it("an unclear last step ends the sequence, and is not sent again", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const h = harness({ sendThrows: new Error("Network connection lost.") });
		putTemplate(h, "welcome");
		putEnrollment(h, "enr-1");
		putStep(h, "step-1");
		for (let tick = 0; tick < 12; tick++) await dispatchDueSequenceEmails(h.env);
		expect(h.attempts).toHaveLength(1);
		expect(readStep(h, "step-1").status).toBe("sent");
	});

	it("keeps a step pending when the send is refused, so the next tick retries", async () => {
		const h = harness({ sendThrows: Object.assign(new Error("Rate limit exceeded"), { code: "E_RATE_LIMIT_EXCEEDED" }) });
		putTemplate(h, "welcome");
		putEnrollment(h, "enr-1");
		putStep(h, "step-1");

		const result = await dispatchDueSequenceEmails(h.env);

		expect(result.failed).toBe(1);
		expect(readStep(h, "step-1").status).toBe("pending");
	});

	it("does not let one unsendable contact stop the rest of the batch", async () => {
		const h = harness();
		putTemplate(h, "welcome");
		putEnrollment(h, "enr-1");
		putEnrollment(h, "enr-2", { personEmail: "second@example.com" });
		// First step has no template and will be skipped; the second must still go.
		putStep(h, "step-1", {
			templateSlug: "missing",
			scheduledAt: now() - 120,
		});
		putStep(h, "step-2", {
			enrollmentId: "enr-2",
			scheduledAt: now() - 60,
		});

		const result = await dispatchDueSequenceEmails(h.env);

		expect(result.skipped).toBe(1);
		expect(result.sent).toBe(1);
		expect(h.sent[0].to).toBe("second@example.com");
	});
});

describe("batching", () => {
	it("caps a single tick and leaves the rest for the next one", async () => {
		const h = harness();
		putTemplate(h, "welcome");
		putEnrollment(h, "enr-1");
		for (let i = 0; i < 5; i++) {
			putStep(h, `step-${i}`, { scheduledAt: now() - (100 - i) });
		}

		const result = await dispatchDueSequenceEmails(h.env, { limit: 2 });

		expect(result.sent).toBe(2);
		expect(h.sent).toHaveLength(2);

		// The remainder is still pending and picked up subsequently.
		const remaining = await dispatchDueSequenceEmails(h.env, { limit: 10 });
		expect(remaining.sent).toBe(3);
	});

	it("sends the most overdue first", async () => {
		const h = harness();
		putTemplate(h, "welcome");
		putEnrollment(h, "enr-1", { personEmail: "a@example.com" });
		putEnrollment(h, "enr-2", { personEmail: "b@example.com" });
		putStep(h, "recent", { enrollmentId: "enr-1", scheduledAt: now() - 10 });
		putStep(h, "stale", { enrollmentId: "enr-2", scheduledAt: now() - 10000 });

		await dispatchDueSequenceEmails(h.env, { limit: 1 });

		expect(h.sent[0].to).toBe("b@example.com");
	});

	it("exposes a sane default batch cap", async () => {
		expect(SEQUENCE_BATCH_LIMIT).toBeGreaterThan(0);
		expect(SEQUENCE_BATCH_LIMIT).toBeLessThanOrEqual(100);
	});

	it("does nothing and touches no mail service when there is no work", async () => {
		const h = harness();
		const result = await dispatchDueSequenceEmails(h.env);
		expect(result).toEqual({ sent: 0, unclear: 0, skipped: 0, suppressed: 0, failed: 0 });
		expect(h.sent).toHaveLength(0);
	});
});

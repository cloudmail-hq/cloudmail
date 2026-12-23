/**
 * Tests for the sequence due-time index.
 *
 * The cron used to list and read every `sequence-emails/` row on each tick, and
 * that set only grows. These tests check that a tick reads only due steps, that
 * the index stays correct as steps are sent, cancelled and orphaned, and that
 * rows written before the index existed are backfilled once.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { dispatchDueSequenceEmails } from "../workers/lib/sequence-dispatch";
import * as sequences from "../workers/lib/sequences";
import type { Env } from "../workers/types";

const HOUR = 3600;
const now = () => Math.floor(Date.now() / 1000);

/**
 * In-memory R2 that behaves like the real one where it matters here: keys
 * listed in lexicographic order, `limit`/`startAfter`/`truncated` honoured,
 * batch delete, `uploaded` set on write. Every call is counted, since each is
 * one subrequest.
 */
function r2() {
	const store = new Map<string, { value: string; uploaded: Date }>();
	const calls = { get: 0, put: 0, list: 0, delete: 0, head: 0 };
	const listed: string[] = [];
	const got: string[] = [];
	return {
		store,
		calls,
		listed,
		got,
		total: () => calls.get + calls.put + calls.list + calls.delete + calls.head,
		reset() {
			for (const k of Object.keys(calls) as (keyof typeof calls)[]) calls[k] = 0;
			listed.length = 0;
			got.length = 0;
		},
		set(key: string, value: string, uploaded = new Date()) {
			store.set(key, { value, uploaded });
		},
		async get(key: string) {
			calls.get += 1;
			got.push(key);
			const entry = store.get(key);
			if (!entry) return null;
			return { json: async <T>() => JSON.parse(entry.value) as T, text: async () => entry.value };
		},
		async put(key: string, value: string) {
			calls.put += 1;
			store.set(key, { value, uploaded: new Date() });
		},
		async head(key: string) {
			calls.head += 1;
			return store.has(key) ? {} : null;
		},
		async delete(keys: string | string[]) {
			calls.delete += 1;
			for (const k of Array.isArray(keys) ? keys : [keys]) store.delete(k);
		},
		async list(opts: { prefix?: string; limit?: number; startAfter?: string; cursor?: string }) {
			calls.list += 1;
			const prefix = opts.prefix ?? "";
			listed.push(prefix);
			const all = [...store.keys()]
				.filter((k) => k.startsWith(prefix))
				.filter((k) => !opts.startAfter || k > opts.startAfter)
				.sort();
			const start = opts.cursor ? Number(opts.cursor) : 0;
			const limit = Math.min(opts.limit ?? 1000, 1000);
			const page = all.slice(start, start + limit);
			const truncated = start + page.length < all.length;
			return {
				objects: page.map((key) => ({ key, uploaded: store.get(key)!.uploaded })),
				truncated,
				...(truncated ? { cursor: String(start + page.length) } : {}),
				delimitedPrefixes: [],
			};
		},
	};
}

type Bucket = ReturnType<typeof r2>;

function harness() {
	const bucket = r2();
	const sent: any[] = [];
	const stub = { sequenceHasUnclearStep: async () => false, createEmail: async () => {} };
	const env = {
		BUCKET: bucket,
		MAILBOX: { idFromName: (n: string) => n, get: () => stub },
		EMAIL: {
			send: async (message: any) => {
				sent.push(message);
				return { messageId: `msg-${sent.length}` };
			},
		},
	} as unknown as Env;
	return { env, bucket, sent, r2: bucket as unknown as R2Bucket };
}

function putTemplate(b: Bucket, slug = "welcome") {
	b.set(`templates/${slug}.json`, JSON.stringify({ id: slug, slug, name: slug, subject: "Hi", bodyHtml: "<p>x</p>", createdAt: 0, updatedAt: 0 }));
}

function putSequence(b: Bucket, id: string, delays: number[]) {
	b.set(
		`sequences/${id}.json`,
		JSON.stringify({
			id,
			name: id,
			steps: delays.map((delayHours, i) => ({ order: i + 1, templateSlug: "welcome", delayHours })),
			createdAt: 0,
			updatedAt: 0,
		}),
	);
}

function enroll(h: ReturnType<typeof harness>, personId: string, sequenceId = "seq-1") {
	return sequences.enrollPerson(h.r2, {
		sequenceId,
		personId,
		personEmail: `${personId}@example.com`,
		personName: null,
		fromAddress: "sales@example.org",
	});
}

/** A row in the pre-index shape: written straight to R2, no markers. */
function putLegacyStep(b: Bucket, id: string, overrides: Record<string, unknown> = {}) {
	b.set(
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

function putLegacyEnrollment(b: Bucket, id: string) {
	b.set(
		`sequence-enrollments/${id}.json`,
		JSON.stringify({
			id,
			sequenceId: "seq-1",
			personId: id,
			personEmail: `${id}@example.com`,
			personName: null,
			fromAddress: "sales@example.org",
			status: "active",
			variables: {},
			enrolledAt: 0,
			cancelledAt: null,
		}),
	);
}

const keys = (b: Bucket, prefix: string) => [...b.store.keys()].filter((k) => k.startsWith(prefix)).sort();
const row = (b: Bucket, id: string) => JSON.parse(b.store.get(`sequence-emails/${id}.json`)!.value);

/** Marks the backfill finished, as on a deployment that has been upgraded for a while. */
function markBackfillDone(b: Bucket) {
	b.set("sequence-index/backfill.json", JSON.stringify({ pass: 2, after: null, done: true }));
}

beforeEach(() => {
	vi.restoreAllMocks();
	vi.spyOn(console, "error").mockImplementation(() => {});
	vi.spyOn(console, "log").mockImplementation(() => {});
});

describe("index maintenance", () => {
	it("enrolling writes a due marker and an enrollment marker per pending step", async () => {
		const h = harness();
		putSequence(h.bucket, "seq-1", [0, 24]);
		const { scheduledEmails } = await enroll(h, "p1");

		expect(keys(h.bucket, "sequence-due/")).toHaveLength(2);
		expect(keys(h.bucket, "sequence-pending/")).toEqual(
			scheduledEmails.map((e) => `sequence-pending/${e.enrollmentId}/${e.id}`).sort(),
		);
		// Due keys sort in scheduledAt order.
		const [first, second] = keys(h.bucket, "sequence-due/");
		expect(first).toContain(scheduledEmails[0].id);
		expect(second).toContain(scheduledEmails[1].id);
	});

	it("sending removes the step's markers", async () => {
		const h = harness();
		markBackfillDone(h.bucket);
		putTemplate(h.bucket);
		putSequence(h.bucket, "seq-1", [0, 24]);
		const { scheduledEmails } = await enroll(h, "p1");

		const result = await dispatchDueSequenceEmails(h.env);

		expect(result.sent).toBe(1);
		expect(row(h.bucket, scheduledEmails[0].id).status).toBe("sent");
		const due = keys(h.bucket, "sequence-due/");
		expect(due).toHaveLength(1);
		expect(due[0]).toContain(scheduledEmails[1].id);
	});

	it("cancelling an enrollment removes its markers and leaves others alone", async () => {
		const h = harness();
		markBackfillDone(h.bucket);
		putSequence(h.bucket, "seq-1", [1, 24]);
		const a = await enroll(h, "p1");
		const b = await enroll(h, "p2");

		h.bucket.reset();
		expect(await sequences.cancelEnrollment(h.r2, a.enrollment.id)).toBe(true);

		for (const e of a.scheduledEmails) expect(row(h.bucket, e.id).status).toBe("cancelled");
		expect(keys(h.bucket, `sequence-pending/${a.enrollment.id}/`)).toEqual([]);
		expect(keys(h.bucket, "sequence-due/")).toHaveLength(2);
		for (const e of b.scheduledEmails) expect(row(h.bucket, e.id).status).toBe("pending");
		// Read through the enrollment's own markers, not a scan of every row.
		expect(h.bucket.listed).not.toContain("sequence-emails/");
	});

	it("cancelling one step removes its markers", async () => {
		const h = harness();
		putSequence(h.bucket, "seq-1", [1]);
		const { scheduledEmails } = await enroll(h, "p1");

		await sequences.cancelScheduledEmail(h.r2, scheduledEmails[0].id);

		expect(keys(h.bucket, "sequence-due/")).toEqual([]);
		expect(keys(h.bucket, "sequence-pending/")).toEqual([]);
	});

	it("completes the enrollment from its markers once the last step is sent", async () => {
		const h = harness();
		markBackfillDone(h.bucket);
		putTemplate(h.bucket);
		putSequence(h.bucket, "seq-1", [0, 0]);
		const { enrollment } = await enroll(h, "p1");

		await dispatchDueSequenceEmails(h.env);

		const stored = JSON.parse(h.bucket.store.get(`sequence-enrollments/${enrollment.id}.json`)!.value);
		expect(stored.status).toBe("completed");
		expect(h.bucket.listed).not.toContain("sequence-emails/");
	});

	it("does not complete an enrollment that still has a pending step", async () => {
		const h = harness();
		markBackfillDone(h.bucket);
		putTemplate(h.bucket);
		putSequence(h.bucket, "seq-1", [0, 24]);
		const { enrollment } = await enroll(h, "p1");

		await dispatchDueSequenceEmails(h.env);

		const stored = JSON.parse(h.bucket.store.get(`sequence-enrollments/${enrollment.id}.json`)!.value);
		expect(stored.status).toBe("active");
	});

	it("listScheduledEmails output is unchanged by the markers", async () => {
		const h = harness();
		putSequence(h.bucket, "seq-1", [1, 2]);
		const { enrollment, scheduledEmails } = await enroll(h, "p1");
		expect(await sequences.listScheduledEmails(h.r2, enrollment.id)).toEqual(scheduledEmails);
	});
});

describe("dispatch reads only due steps", () => {
	it("sends due steps and leaves future ones untouched", async () => {
		const h = harness();
		markBackfillDone(h.bucket);
		putTemplate(h.bucket);
		putSequence(h.bucket, "seq-1", [0, 48]);
		const { scheduledEmails } = await enroll(h, "p1");

		h.bucket.reset();
		const result = await dispatchDueSequenceEmails(h.env);

		expect(result.sent).toBe(1);
		expect(row(h.bucket, scheduledEmails[1].id).status).toBe("pending");
		// The future step's row is never read.
		expect(h.bucket.listed).toEqual(expect.arrayContaining(["sequence-due/"]));
		expect(h.bucket.listed).not.toContain("sequence-emails/");
		// The due lookup reads only due rows. (Marking step 1 sent then reads the
		// enrollment's other pending step to decide completion, which is right.)
		h.bucket.reset();
		h.bucket.set(`sequence-emails/${scheduledEmails[0].id}.json`, JSON.stringify({ ...scheduledEmails[0], status: "pending" }));
		await sequences.getPendingEmails(h.r2);
		expect(h.bucket.got).not.toContain(`sequence-emails/${scheduledEmails[1].id}.json`);
	});

	it("tick cost does not grow with sent history", async () => {
		const h = harness();
		markBackfillDone(h.bucket);
		putTemplate(h.bucket);
		// 2,000 rows already sent or cancelled: the old dispatcher read every one.
		for (let i = 0; i < 2000; i++) {
			putLegacyStep(h.bucket, `old-${String(i).padStart(4, "0")}`, { status: i % 2 ? "sent" : "cancelled" });
		}
		putSequence(h.bucket, "seq-1", [0]);
		await enroll(h, "p1");

		h.bucket.reset();
		const result = await dispatchDueSequenceEmails(h.env);
		expect(result.sent).toBe(1);
		const busy = h.bucket.total();

		// An idle tick: the done state is memoised, so it is one list of the due
		// index and one of the deferred completion checks, whatever the history.
		h.bucket.reset();
		await dispatchDueSequenceEmails(h.env);
		expect(h.bucket.total()).toBe(2);
		expect(h.bucket.calls.list).toBe(2);

		// One send costs a fixed handful of R2 calls, far below one per stored row.
		expect(busy).toBeLessThan(20);
	});

	it("caps the batch and takes the most overdue first", async () => {
		const h = harness();
		markBackfillDone(h.bucket);
		putTemplate(h.bucket);
		putSequence(h.bucket, "seq-1", [0]);
		const enrolled = [];
		for (let i = 0; i < 6; i++) enrolled.push(await enroll(h, `p${i}`));
		// Make p5 the most overdue, with a marker at its new time (what a
		// reschedule writes), and the others a little overdue.
		const target = enrolled[5].scheduledEmails[0];
		const moved = { ...target, scheduledAt: now() - 10 * HOUR };
		h.bucket.set(`sequence-emails/${target.id}.json`, JSON.stringify(moved));
		h.bucket.set(`sequence-due/${String(Math.floor(moved.scheduledAt)).padStart(12, "0")}-${target.id}`, "");
		const first = await dispatchDueSequenceEmails(h.env, { limit: 2 });
		expect(first.sent).toBe(2);
		// The most overdue step is in the first batch, whatever its id sorts as.
		const sentRow = JSON.parse(h.bucket.store.get(`sequence-emails/${target.id}.json`)!.value);
		expect(sentRow.status).toBe("sent");

		const rest = await dispatchDueSequenceEmails(h.env, { limit: 10 });
		expect(first.sent + rest.sent).toBe(6);
		expect(keys(h.bucket, "sequence-due/")).toEqual([]);
	});

	it("subrequests per tick stay bounded by the batch size", async () => {
		const h = harness();
		markBackfillDone(h.bucket);
		putTemplate(h.bucket);
		putSequence(h.bucket, "seq-1", [0]);
		for (let i = 0; i < 40; i++) await enroll(h, `p${i}`);

		h.bucket.reset();
		const result = await dispatchDueSequenceEmails(h.env, { limit: 10 });

		expect(result.sent).toBe(10);
		// One list of the due index; reads cover at most 2x the batch of markers.
		expect(h.bucket.listed.filter((p) => p === "sequence-due/")).toHaveLength(1);
		// Per send: row, enrollment, template, sequence reads; sent row write;
		// marker delete; enrollment completion check. Measured at 10 sends:
		expect(h.bucket.total()).toBeLessThanOrEqual(1 + 20 + 10 * 12);
	});
});

describe("stale markers", () => {
	it("a marker for a sent row is removed and nothing is sent", async () => {
		// A crash between writing the row as sent and deleting the marker.
		const h = harness();
		markBackfillDone(h.bucket);
		putTemplate(h.bucket);
		putSequence(h.bucket, "seq-1", [0]);
		const { scheduledEmails } = await enroll(h, "p1");
		const e = scheduledEmails[0];
		h.bucket.set(`sequence-emails/${e.id}.json`, JSON.stringify({ ...e, status: "sent", sentAt: now(), sentEmailId: "x" }));

		const result = await dispatchDueSequenceEmails(h.env);

		expect(result).toEqual({ sent: 0, unclear: 0, skipped: 0, suppressed: 0, failed: 0 });
		expect(h.sent).toHaveLength(0);
		expect(keys(h.bucket, "sequence-due/")).toEqual([]);
		expect(keys(h.bucket, "sequence-pending/")).toEqual([]);
	});

	it("a row with two due markers (rescheduled) is sent once", async () => {
		const h = harness();
		markBackfillDone(h.bucket);
		putTemplate(h.bucket);
		putSequence(h.bucket, "seq-1", [0]);
		const { scheduledEmails } = await enroll(h, "p1");
		const e = scheduledEmails[0];
		// Rescheduled earlier; the old marker is still there too.
		const moved = { ...e, scheduledAt: e.scheduledAt - 120 };
		h.bucket.set(`sequence-emails/${e.id}.json`, JSON.stringify(moved));
		h.bucket.set(`sequence-due/${String(moved.scheduledAt).padStart(12, "0")}-${e.id}`, "");

		const result = await dispatchDueSequenceEmails(h.env);

		expect(result.sent).toBe(1);
		expect(h.sent).toHaveLength(1);
		expect(keys(h.bucket, "sequence-due/")).toEqual([]);
	});

	it("a marker with no row is removed once it is old", async () => {
		const h = harness();
		markBackfillDone(h.bucket);
		const at = String(now() - 60).padStart(12, "0");
		h.bucket.set(`sequence-due/${at}-ghost`, "", new Date(Date.now() - 60 * 60 * 1000));

		const result = await dispatchDueSequenceEmails(h.env);

		expect(result.sent).toBe(0);
		expect(keys(h.bucket, "sequence-due/")).toEqual([]);
	});

	it("a fresh marker with no row yet is kept (enrollment still writing)", async () => {
		// enrollPerson writes the marker just before the row. Deleting it here would
		// leave that row pending with no marker, never to be sent.
		const h = harness();
		markBackfillDone(h.bucket);
		const at = String(now() - 1).padStart(12, "0");
		h.bucket.set(`sequence-due/${at}-in-flight`, "");

		await dispatchDueSequenceEmails(h.env);

		expect(keys(h.bucket, "sequence-due/")).toEqual([`sequence-due/${at}-in-flight`]);
	});

	it("a marker for a cancelled enrollment's step cancels the step instead of sending", async () => {
		const h = harness();
		markBackfillDone(h.bucket);
		putTemplate(h.bucket);
		putSequence(h.bucket, "seq-1", [0]);
		const { enrollment, scheduledEmails } = await enroll(h, "p1");
		const key = `sequence-enrollments/${enrollment.id}.json`;
		h.bucket.set(key, JSON.stringify({ ...enrollment, status: "cancelled" }));

		const result = await dispatchDueSequenceEmails(h.env);

		expect(result.skipped).toBe(1);
		expect(h.sent).toHaveLength(0);
		expect(row(h.bucket, scheduledEmails[0].id).status).toBe("cancelled");
		expect(keys(h.bucket, "sequence-due/")).toEqual([]);
	});
});

describe("backfill of rows written before the index", () => {
	it("indexes old pending rows once, then never scans again", async () => {
		const h = harness();
		putTemplate(h.bucket);
		putLegacyEnrollment(h.bucket, "enr-1");
		putLegacyStep(h.bucket, "due-now");
		putLegacyStep(h.bucket, "later", { scheduledAt: now() + 48 * HOUR });
		putLegacyStep(h.bucket, "done", { status: "sent" });

		const result = await dispatchDueSequenceEmails(h.env);

		// The old due row goes out on the first tick after the upgrade.
		expect(result.sent).toBe(1);
		expect(row(h.bucket, "due-now").status).toBe("sent");
		// Only the still-pending future row keeps markers.
		expect(keys(h.bucket, "sequence-due/")).toHaveLength(1);
		expect(keys(h.bucket, "sequence-due/")[0]).toContain("later");

		// Pass 1 done; pass 2 waits an hour, so no scan now.
		h.bucket.reset();
		await dispatchDueSequenceEmails(h.env);
		expect(h.bucket.listed).not.toContain("sequence-emails/");
	});

	it("runs a single verification pass a day later, then stops for good", async () => {
		const h = harness();
		putLegacyStep(h.bucket, "a", { scheduledAt: now() + 72 * HOUR });
		await sequences.ensureDueIndex(h.r2);

		// A row an old-version isolate wrote without markers during the rollout.
		putLegacyStep(h.bucket, "b", { scheduledAt: now() + 72 * HOUR });

		const tomorrow = now() + sequences.VERIFY_PASS_DELAY_SECONDS + HOUR;
		const second = await sequences.ensureDueIndex(h.r2, { now: tomorrow });
		expect(second.indexed).toBe(2);
		expect(keys(h.bucket, "sequence-due/").some((k) => k.endsWith("-b"))).toBe(true);
		expect(JSON.parse(h.bucket.store.get("sequence-index/backfill.json")!.value).done).toBe(true);

		h.bucket.reset();
		const third = await sequences.ensureDueIndex(h.r2, { now: tomorrow + 10 * HOUR });
		expect(third.scanned).toBe(0);
		expect(h.bucket.total()).toBe(0); // memoised in this isolate
	});

	it("resumes across ticks within the subrequest budget", async () => {
		const h = harness();
		for (let i = 0; i < 250; i++) {
			putLegacyStep(h.bucket, `s-${String(i).padStart(3, "0")}`, {
				scheduledAt: now() + 24 * HOUR,
				status: i % 5 === 0 ? "pending" : "sent",
			});
		}

		const budget = 60;
		const pass = () => JSON.parse(h.bucket.store.get("sequence-index/backfill.json")?.value ?? "{}").pass;
		let ticks = 0;
		let indexed = 0;
		while (pass() !== 2 && ticks < 100) {
			h.bucket.reset();
			const r = await sequences.ensureDueIndex(h.r2, { budget });
			expect(h.bucket.total()).toBeLessThanOrEqual(budget);
			indexed += r.indexed;
			ticks += 1;
		}

		expect(pass()).toBe(2);
		expect(ticks).toBeGreaterThan(1);
		expect(indexed).toBe(50);
		expect(keys(h.bucket, "sequence-due/")).toHaveLength(50);
	});

	it("puts off the completion check during the backfill, then completes", async () => {
		// Before both passes finish, "no pending markers" does not prove "no
		// pending rows", and the exact answer is the full scan this change removes.
		const h = harness();
		putTemplate(h.bucket);
		putLegacyEnrollment(h.bucket, "enr-1");
		putLegacyStep(h.bucket, "only");
		const enrollmentStatus = () =>
			JSON.parse(h.bucket.store.get("sequence-enrollments/enr-1.json")!.value).status;

		h.bucket.reset();
		await dispatchDueSequenceEmails(h.env);
		expect(row(h.bucket, "only").status).toBe("sent");
		expect(enrollmentStatus()).toBe("active");
		expect(keys(h.bucket, "sequence-index/recheck/")).toEqual(["sequence-index/recheck/enr-1"]);
		// No per-send scan of every row: the backfill page is the only list of rows.
		expect(h.bucket.listed.filter((p) => p === "sequence-emails/")).toHaveLength(1);

		// Pass 2 runs an hour later and completes the index; the check then runs.
		await sequences.ensureDueIndex(h.r2, { now: now() + sequences.VERIFY_PASS_DELAY_SECONDS + HOUR });
		await dispatchDueSequenceEmails(h.env);
		expect(enrollmentStatus()).toBe("completed");
		expect(keys(h.bucket, "sequence-index/recheck/")).toEqual([]);
	});

	it("an enrollment cancelled before the backfill finishes still cancels its old rows", async () => {
		// The pending-marker lookup is only trusted once the index is complete.
		const h = harness();
		putLegacyEnrollment(h.bucket, "enr-1");
		putLegacyStep(h.bucket, "s1", { scheduledAt: now() + HOUR });

		await sequences.cancelEnrollment(h.r2, "enr-1");

		expect(row(h.bucket, "s1").status).toBe("cancelled");
	});

	it("the default budget leaves room for dispatch under the 1,000-subrequest limit", () => {
		expect(sequences.BACKFILL_SUBREQUEST_BUDGET).toBeLessThanOrEqual(400);
	});
});

describe("review fixes", () => {
	it("stores the enrollment after its steps, and dispatch waits for it instead of cancelling a due step", async () => {
		const h = harness();
		markBackfillDone(h.bucket);
		putTemplate(h.bucket);
		putSequence(h.bucket, "seq-1", [0, 24]);
		const order: string[] = [];
		const put = h.bucket.put.bind(h.bucket);
		h.bucket.put = async (key: string, value: string) => {
			order.push(key.split("/")[0]);
			return put(key, value);
		};
		const { enrollment, scheduledEmails } = await enroll(h, "p1");
		expect(order.lastIndexOf("sequence-emails")).toBeLessThan(order.indexOf("sequence-enrollments"));
		// A tick that lands before the enrollment exists leaves the due step pending.
		h.bucket.put = put;
		const enrollmentObj = h.bucket.store.get(`sequence-enrollments/${enrollment.id}.json`)!;
		h.bucket.store.delete(`sequence-enrollments/${enrollment.id}.json`);
		const early = await dispatchDueSequenceEmails(h.env, { limit: 5 });
		expect(early.sent).toBe(0);
		expect(JSON.parse(h.bucket.store.get(`sequence-emails/${scheduledEmails[0].id}.json`)!.value).status).toBe("pending");
		h.bucket.store.set(`sequence-enrollments/${enrollment.id}.json`, enrollmentObj);
		const later = await dispatchDueSequenceEmails(h.env, { limit: 5 });
		expect(later.sent).toBe(1);
	});

	it("cancels every step of an enrollment even when marker cleanup fails", async () => {
		const h = harness();
		markBackfillDone(h.bucket);
		putTemplate(h.bucket);
		putSequence(h.bucket, "seq-1", [24, 48, 72]);
		const { enrollment, scheduledEmails } = await enroll(h, "p1");
		h.bucket.delete = async () => {
			throw new Error("R2 delete failed");
		};
		await expect(sequences.cancelEnrollment(h.r2, enrollment.id)).resolves.toBe(true);
		for (const step of scheduledEmails) {
			const row = JSON.parse(h.bucket.store.get(`sequence-emails/${step.id}.json`)!.value);
			expect(row.status).toBe("cancelled");
		}
	});
});

describe("enrolment that fails part way", () => {
	it("leaves nothing active, so a retry is not blocked as already enrolled", async () => {
		const h = harness();
		markBackfillDone(h.bucket);
		putTemplate(h.bucket);
		putSequence(h.bucket, "seq-1", [0, 24]);
		const put = h.bucket.put.bind(h.bucket);
		let rows = 0;
		h.bucket.put = async (key: string, value: string) => {
			if (key.startsWith("sequence-emails/") && ++rows === 2) throw new Error("R2 put failed");
			return put(key, value);
		};
		await expect(enroll(h, "p1")).rejects.toThrow("R2 put failed");
		// Nothing active is left behind: no enrollment, and the written row is cancelled.
		const enrollments = [...h.bucket.store.entries()].filter(([k]) => k.startsWith("sequence-enrollments/"));
		expect(enrollments).toHaveLength(0);
		const written = [...h.bucket.store.entries()].filter(([k]) => k.startsWith("sequence-emails/"));
		expect(written.every(([, v]) => JSON.parse(v.value).status === "cancelled")).toBe(true);
		h.bucket.put = put;
		await expect(enroll(h, "p1")).resolves.toBeTruthy();
	});
});

describe("deferred completion marker during the backfill", () => {
	it("never blocks marking a step sent when the marker write fails", async () => {
		const h = harness();
		putTemplate(h.bucket);
		putSequence(h.bucket, "seq-1", [0, 0]);
		const { scheduledEmails } = await enroll(h, "p1");
		// Backfill not done. Every write to the recheck key fails, as a
		// rate-limited or erroring R2 would answer it.
		const put = h.bucket.put.bind(h.bucket);
		let recheckWrites = 0;
		h.bucket.put = async (key: string, value: string) => {
			if (key.startsWith("sequence-index/recheck/")) {
				recheckWrites += 1;
				throw new Error("429");
			}
			return put(key, value);
		};
		for (const step of scheduledEmails) {
			await expect(sequences.markEmailSent(h.r2, step.id, `msg-${step.id}`)).resolves.toBeTruthy();
		}
		// Tried for each send (the key never got written), never fatal.
		expect(recheckWrites).toBe(2);
		for (const step of scheduledEmails) {
			expect(JSON.parse(h.bucket.store.get(`sequence-emails/${step.id}.json`)!.value).status).toBe("sent");
		}
	});
});

describe("a backlog of stale markers at the head of the index", () => {
	it("pages past them in one tick instead of spending ticks only cleaning", async () => {
		const h = harness();
		markBackfillDone(h.bucket);
		putTemplate(h.bucket);
		putSequence(h.bucket, "seq-1", [0]);
		// 120 old markers for rows already sent, as a rollback leaves them.
		const old = String(Math.floor(Date.now() / 1000) - 7 * 86400).padStart(12, "0");
		for (let i = 0; i < 120; i++) {
			const id = `old-${String(i).padStart(3, "0")}`;
			h.bucket.set(`sequence-emails/${id}.json`, JSON.stringify({ id, enrollmentId: "gone", stepOrder: 1, templateSlug: "welcome", scheduledAt: Number(old), status: "sent", sentAt: 1, sentEmailId: "x" }));
			h.bucket.set(`sequence-due/${old}-${id}`, "");
		}
		await enroll(h, "p1");
		const result = await dispatchDueSequenceEmails(h.env, { limit: 5 });
		expect(result.sent).toBe(1);
	});
});

describe("cancel with a failing marker cleanup", () => {
	it("still cancels every pending step when deleting stale markers throws", async () => {
		const h = harness();
		markBackfillDone(h.bucket);
		putTemplate(h.bucket);
		putSequence(h.bucket, "seq-1", [24, 48]);
		const { enrollment, scheduledEmails } = await enroll(h, "p1");
		// A marker left behind for a row that is no longer pending.
		const [first] = scheduledEmails;
		h.bucket.set(`sequence-emails/${first.id}.json`, JSON.stringify({ ...first, status: "sent" }));
		h.bucket.delete = async () => {
			throw new Error("R2 delete failed");
		};
		await expect(sequences.cancelEnrollment(h.r2, enrollment.id)).resolves.toBe(true);
		const second = JSON.parse(h.bucket.store.get(`sequence-emails/${scheduledEmails[1].id}.json`)!.value);
		expect(second.status).toBe("cancelled");
	});
});

describe("review fixes (fourth round)", () => {
	it("writes every step's markers before any row, so completion waits for the rest", async () => {
		const h = harness();
		markBackfillDone(h.bucket);
		putTemplate(h.bucket);
		putSequence(h.bucket, "seq-1", [0, 24, 48]);
		const order: string[] = [];
		const put = h.bucket.put.bind(h.bucket);
		h.bucket.put = async (key: string, value: string) => {
			order.push(key.split("/")[0]);
			return put(key, value);
		};
		await enroll(h, "p1");
		const lastMarker = Math.max(order.lastIndexOf("sequence-due"), order.lastIndexOf("sequence-pending"));
		expect(lastMarker).toBeLessThan(order.indexOf("sequence-emails"));
	});

	it("is ready at once on a deployment with no sequence rows", async () => {
		const h = harness();
		const first = await sequences.ensureDueIndex(h.r2);
		expect(first.ready).toBe(true);
		expect(JSON.parse(h.bucket.store.get("sequence-index/backfill.json")!.value).done).toBe(true);
	});
});

describe("new install, enrolled before the first cron tick", () => {
	it("becomes ready on the first tick, so completion is not put off for a day", async () => {
		const h = harness();
		putTemplate(h.bucket);
		putSequence(h.bucket, "seq-1", [0]);
		await enroll(h, "p1");
		const first = await sequences.ensureDueIndex(h.r2);
		expect(first.ready).toBe(true);
	});

	it("still waits for the verification pass when an older version wrote a row", async () => {
		const h = harness();
		putLegacyStep(h.bucket, "old", { scheduledAt: now() + 72 * HOUR });
		const first = await sequences.ensureDueIndex(h.r2);
		expect(first.ready).toBe(false);
	});

	it("leaves no markers behind when enrolment fails part way", async () => {
		const h = harness();
		markBackfillDone(h.bucket);
		putTemplate(h.bucket);
		putSequence(h.bucket, "seq-1", [0, 24]);
		const put = h.bucket.put.bind(h.bucket);
		let rows = 0;
		h.bucket.put = async (key: string, value: string) => {
			if (key.startsWith("sequence-emails/") && ++rows === 2) throw new Error("R2 put failed");
			return put(key, value);
		};
		await expect(enroll(h, "p1")).rejects.toThrow();
		expect(keys(h.bucket, "sequence-pending/")).toEqual([]);
		expect(keys(h.bucket, "sequence-due/")).toEqual([]);
	});
});

describe("backfill budget with marker checks", () => {
	it("stays within the budget when every row is a marked pending row", async () => {
		const h = harness();
		putTemplate(h.bucket);
		putSequence(h.bucket, "seq-1", [72]);
		for (let i = 0; i < 40; i++) await enroll(h, `p${i}`);
		h.bucket.reset();
		const budget = 60;
		const r = await sequences.ensureDueIndex(h.r2, { budget });
		expect(h.bucket.total()).toBeLessThanOrEqual(budget);
		expect(r.scanned).toBeGreaterThan(0);
	});
});

describe("legacy detection on later backfill ticks", () => {
	it("does not count this version's own sends as legacy rows", async () => {
		const h = harness();
		putTemplate(h.bucket);
		putSequence(h.bucket, "seq-1", [0]);
		const enrolled = [];
		for (let i = 0; i < 30; i++) enrolled.push(await enroll(h, `p${i}`));
		// Tick 1 scans only part of the rows (pass 1 stays open).
		const first = await sequences.ensureDueIndex(h.r2, { budget: 40 });
		expect(first.ready).toBe(false);
		// This version sends steps the scan has not reached yet (dispatch sends
		// any indexed due step, wherever it sorts).
		const after = JSON.parse(h.bucket.store.get("sequence-index/backfill.json")!.value).after as string;
		const ahead = enrolled
			.map((e) => e.scheduledEmails[0])
			.filter((step) => `sequence-emails/${step.id}.json` > after)
			.slice(0, 3);
		expect(ahead.length).toBeGreaterThan(0);
		for (const step of ahead) await sequences.markEmailSent(h.r2, step.id, `msg-${step.id}`);
		// Later ticks finish pass 1 and read those sent rows.
		let r = { ready: false } as { ready: boolean };
		for (let i = 0; i < 20 && !r.ready; i++) r = await sequences.ensureDueIndex(h.r2, { budget: 40 });
		expect(r.ready).toBe(true);
	});
});

describe("legacy detection: cancels by this version", () => {
	it("a cancel before the first tick does not push a new install into the day wait", async () => {
		const h = harness();
		putTemplate(h.bucket);
		putSequence(h.bucket, "seq-1", [24]);
		const { enrollment } = await enroll(h, "p1");
		await sequences.cancelEnrollment(h.r2, enrollment.id);
		const first = await sequences.ensureDueIndex(h.r2);
		expect(first.ready).toBe(true);
	});
});

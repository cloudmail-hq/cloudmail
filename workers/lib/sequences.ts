// Email Sequences Service - Stored in R2
// Sequences are drip campaigns that send templated emails on a schedule

// R2Bucket is an ambient global from the generated worker-configuration.d.ts.
// Do not import it from @cloudflare/workers-types - the two declarations are
// structurally incompatible and every call site fails to typecheck.

import { listJsonUnderPrefix } from "./r2";

export interface SequenceStep {
  order: number;
  templateSlug: string;
  delayHours: number;
}

export interface Sequence {
  id: string;
  name: string;
  steps: SequenceStep[];
  createdAt: number;
  updatedAt: number;
}

export interface SequenceEnrollment {
  id: string;
  sequenceId: string;
  personId: string;
  personEmail: string;
  personName: string | null;
  fromAddress: string;
  status: "active" | "completed" | "cancelled";
  variables: Record<string, string>;
  enrolledAt: number;
  cancelledAt: number | null;
}

export interface SequenceEmail {
  id: string;
  enrollmentId: string;
  stepOrder: number;
  templateSlug: string;
  scheduledAt: number;
  status: "pending" | "sent" | "cancelled";
  sentAt: number | null;
  sentEmailId: string | null;
}

const SEQUENCES_PREFIX = "sequences/";
const ENROLLMENTS_PREFIX = "sequence-enrollments/";
const SCHEDULED_EMAILS_PREFIX = "sequence-emails/";

function sequenceKey(id: string): string {
  return `${SEQUENCES_PREFIX}${id}.json`;
}

function enrollmentKey(id: string): string {
  return `${ENROLLMENTS_PREFIX}${id}.json`;
}

function scheduledEmailKey(id: string): string {
  return `${SCHEDULED_EMAILS_PREFIX}${id}.json`;
}

// ==================== Pending-step indexes ====================
//
// The cron used to find due steps by listing and reading every object under
// `sequence-emails/`. Sent and cancelled rows are rewritten, never removed, so
// that scan grew with every step ever scheduled. Two sets of empty marker
// objects replace it. A marker exists exactly while its step is pending:
//
//   sequence-due/<scheduledAt, 12 digits>-<emailId>
//     Sorted by due time, because R2 lists keys in lexicographic order. The cron
//     reads only the first few keys and stops at the first one that is not due.
//
//   sequence-pending/<enrollmentId>/<emailId>
//     One enrollment's pending steps. Cancelling an enrollment and checking
//     whether it is complete read only these keys.
//
// Ordering invariant (what keeps this safe without transactions):
//   - Markers are written BEFORE a row is first stored as pending.
//   - Markers are deleted AFTER a row is rewritten as sent or cancelled.
// A crash between the two writes can only leave a marker with no pending row
// behind it. Readers treat a marker as a hint: they re-read the row, act only
// on what the row says, and delete markers that no longer match. A pending row
// with no marker cannot come from these code paths. Rows written before this
// index existed are picked up by the one-time backfill (`ensureDueIndex`).

const DUE_PREFIX = "sequence-due/";
const PENDING_PREFIX = "sequence-pending/";
const INDEX_STATE_KEY = "sequence-index/backfill.json";
/**
 * `sequence-index/recheck/<enrollmentId>`: an enrollment whose "is every step
 * done?" check was put off because the index was not complete yet.
 */
const RECHECK_PREFIX = "sequence-index/recheck/";

/** Digits in the `scheduledAt` part of a due key; seconds, good to year 33658. */
const DUE_TIME_DIGITS = 12;

/**
 * How long a due marker with no row behind it is left alone.
 *
 * `enrollPerson` writes the marker a few milliseconds before the row. A step
 * with a zero delay is due at once, so a cron tick that lists it in that gap
 * finds no row. Deleting that marker would leave a pending row with no marker,
 * and the step would never be sent. A marker that is still orphaned after this
 * long comes from a write that failed, and is removed.
 */
const ORPHAN_MARKER_GRACE_MS = 15 * 60 * 1000;

/**
 * How long the dispatcher leaves a due step alone when its enrollment cannot
 * be read: `enrollPerson` writes the enrollment after the rows, so a
 * zero-delay step can be due a moment before its enrollment exists.
 */
export const ENROLLING_GRACE_SECONDS = ORPHAN_MARKER_GRACE_MS / 1000;

/**
 * Due-index keys one dispatch tick may look at while paging past stale
 * markers. Each due key costs one row read, so this also bounds those reads.
 */
const MAX_DUE_KEYS_PER_TICK = 250;

function dueKey(email: Pick<SequenceEmail, "id" | "scheduledAt">): string {
  // Floored: `delayHours` may be fractional. A floored key sorts no later than
  // the real time, and the row's own `scheduledAt` still decides whether it is due.
  const seconds = Math.max(0, Math.floor(email.scheduledAt));
  return `${DUE_PREFIX}${String(seconds).padStart(DUE_TIME_DIGITS, "0")}-${email.id}`;
}

function pendingKey(email: Pick<SequenceEmail, "id" | "enrollmentId">): string {
  return `${PENDING_PREFIX}${email.enrollmentId}/${email.id}`;
}

/** Splits a due key into its time and email id; null if it is not one of ours. */
function parseDueKey(key: string): { at: number; emailId: string } | null {
  const rest = key.slice(DUE_PREFIX.length);
  const dash = rest.indexOf("-");
  if (!key.startsWith(DUE_PREFIX) || dash !== DUE_TIME_DIGITS) return null;
  const at = Number(rest.slice(0, dash));
  const emailId = rest.slice(dash + 1);
  if (!Number.isInteger(at) || !emailId) return null;
  return { at, emailId };
}

/** Whether a row can be indexed. Rows that can't be indexed were never sendable. */
function indexable(email: SequenceEmail | null | undefined): email is SequenceEmail {
  return (
    !!email &&
    typeof email.id === "string" &&
    typeof email.enrollmentId === "string" &&
    Number.isFinite(email.scheduledAt)
  );
}

async function writeIndexMarkers(bucket: R2Bucket, email: SequenceEmail): Promise<void> {
  await Promise.all([bucket.put(dueKey(email), ""), bucket.put(pendingKey(email), "")]);
}

async function removeIndexMarkers(bucket: R2Bucket, email: SequenceEmail): Promise<void> {
  if (!indexable(email)) return;
  // One subrequest: R2 deletes up to 1000 keys per call.
  await bucket.delete([dueKey(email), pendingKey(email)]);
}

/** `removeIndexMarkers` after an authoritative row write: failures are logged, not thrown. */
async function removeIndexMarkersQuietly(bucket: R2Bucket, email: SequenceEmail): Promise<void> {
  await removeIndexMarkers(bucket, email).catch((e) =>
    console.error(`sequence index: could not remove markers for ${email.id}:`, (e as Error).message),
  );
}

async function readScheduledEmail(bucket: R2Bucket, id: string): Promise<SequenceEmail | null> {
  const obj = await bucket.get(scheduledEmailKey(id));
  if (!obj) return null;
  try {
    return await obj.json<SequenceEmail>();
  } catch {
    return null;
  }
}

/**
 * Backfill progress, kept in R2 so it carries over between cron ticks.
 *
 * `pass` 1 indexes every row that existed before the upgrade. The dispatcher
 * sends whatever is indexed from the first tick on, so due rows go out as soon
 * as the scan reaches them.
 *
 * `pass` 2 repeats the scan once, no earlier than `notBefore`. It catches rows
 * that the previous app version wrote without markers while both versions were
 * live (requests still in flight on old isolates during the deploy, or a
 * gradual deployment). When it finishes, `done` is set, the scan never runs
 * again, and only then is the index trusted to hold EVERY pending row
 * (`dueIndexReady`). Code that must see all of an enrollment's pending steps
 * (cancel, completion) keeps the old behaviour until then.
 */
interface IndexState {
  pass: 1 | 2;
  /** Last `sequence-emails/` key processed in this pass; the scan resumes after it. */
  after: string | null;
  /** Unix seconds. Pass 2 does not start before this. */
  notBefore?: number;
  done?: boolean;
  /**
   * Pass 1 met a row an older version wrote: one that is not pending (only
   * dispatch, which runs on cron ticks, makes rows terminal, so before this
   * version's first tick that means an older version did), or a pending row
   * with no marker. Without one, every row came from this version and the
   * verification pass has nothing to find.
   */
  sawLegacy?: boolean;
}

/**
 * Wait between the end of pass 1 and the start of pass 2: long enough for
 * requests on old-version isolates to have finished, and for a gradual
 * deployment of the update to have reached 100%. Until pass 2 is done, cancel
 * and completion keep the old full-scan behaviour, so the only cost of a long
 * wait is that finished enrollments flip to `completed` later.
 */
export const VERIFY_PASS_DELAY_SECONDS = 24 * 3600;

/**
 * R2 calls one cron tick may spend on the backfill.
 *
 * The 1,000 internal-subrequest limit per invocation is shared with dispatch
 * itself (about 12 R2 calls per send, 25 sends) and the other cron jobs. 300
 * covers about 290 mostly-sent rows per tick (one read each; pending rows cost
 * two more writes). 1,000 rows take four ticks (20 minutes) per pass and 10,000
 * rows about 35 ticks (3 hours) per pass.
 */
export const BACKFILL_SUBREQUEST_BUDGET = 300;

/**
 * Buckets whose backfill this isolate has seen finish, so a finished
 * deployment pays no R2 read for the check. `done` never goes back to false, so
 * the memo can't go stale. It is keyed by the binding object; if the runtime
 * hands out a new one, the state is read again.
 */
const doneBuckets = new WeakSet<object>();

async function readIndexState(bucket: R2Bucket): Promise<IndexState | null> {
  const obj = await bucket.get(INDEX_STATE_KEY);
  if (!obj) return null;
  try {
    return await obj.json<IndexState>();
  } catch {
    // Unreadable: start again. The backfill is idempotent.
    return null;
  }
}

function stateIsReady(state: IndexState | null): boolean {
  return state?.done === true;
}

/**
 * Whether every pending row is known to have markers. Until it does, callers
 * that need all of an enrollment's pending steps fall back to the full scan.
 */
async function dueIndexReady(bucket: R2Bucket): Promise<boolean> {
  if (doneBuckets.has(bucket)) return true;
  const ready = stateIsReady(await readIndexState(bucket));
  if (ready) doneBuckets.add(bucket);
  return ready;
}

export interface BackfillResult {
  /** Both passes have finished: every pending row has markers. */
  ready: boolean;
  /** Rows read in this call. */
  scanned: number;
  /** Pending rows given markers in this call. */
  indexed: number;
}

/**
 * Build the markers for rows written before the index existed.
 *
 * Runs at the start of every cron tick. Once the backfill has finished it costs
 * one R2 read, and nothing once this isolate has seen that.
 * Otherwise it scans `sequence-emails/` from where the last tick stopped. It
 * uses at most `budget` R2 calls, and saves its position before returning.
 *
 * Re-indexing a row that is already indexed rewrites the same empty markers,
 * so a tick cut off before saving its position only repeats work. A row sent
 * or cancelled between the read and the marker write gets a stale marker,
 * which the dispatcher removes when it reaches it.
 */
export async function ensureDueIndex(
  bucket: R2Bucket,
  options: { budget?: number; now?: number } = {},
): Promise<BackfillResult> {
  if (doneBuckets.has(bucket)) return { ready: true, scanned: 0, indexed: 0 };
  const now = options.now ?? Math.floor(Date.now() / 1000);
  let budget = (options.budget ?? BACKFILL_SUBREQUEST_BUDGET) - 1; // the state read
  const state: IndexState = (await readIndexState(bucket)) ?? { pass: 1, after: null };
  const result: BackfillResult = { ready: stateIsReady(state), scanned: 0, indexed: 0 };

  if (state.done) {
    doneBuckets.add(bucket);
    return result;
  }
  if (state.pass === 2 && (state.notBefore ?? 0) > now) return result;

  let after = state.after;
  let finished = false;
  let sawLegacy = state.sawLegacy === true;
  const firstTick = state.pass === 1 && state.after === null;
  // Reserve one call for saving progress.
  while (budget > 1) {
    // One list call, then per row at most one read, one marker write (two keys
    // in parallel, counted as two) and, in pass 1 until a legacy row is seen,
    // one marker check.
    const perRow = state.pass === 1 && !sawLegacy ? 4 : 3;
    const limit = Math.min(1000, Math.floor((budget - 2) / perRow));
    if (limit < 1) break;
    const page = await bucket.list({
      prefix: SCHEDULED_EMAILS_PREFIX,
      limit,
      ...(after ? { startAfter: after } : {}),
    });
    budget -= 1;

    const keys = page.objects.map((o) => o.key);
    for (let i = 0; i < keys.length; i += 25) {
      const chunk = keys.slice(i, i + 25);
      const rows = await Promise.all(
        chunk.map(async (key) => {
          const obj = await bucket.get(key);
          if (!obj) return null;
          try {
            return await obj.json<SequenceEmail>();
          } catch {
            return null;
          }
        }),
      );
      budget -= chunk.length;
      const pending = rows.filter(
        (row): row is SequenceEmail => indexable(row) && row.status === "pending",
      );
      if (state.pass === 1 && !sawLegacy) {
        // A sent row can only have been sent by an older version on pass 1's
        // first tick (this version's dispatch runs after the scan, and has not
        // run yet). On later ticks it may be one
        // of this version's own sends, so only a pending row without a marker
        // (which this version never writes) counts then.
        // Only `sent`: this version also writes `cancelled` rows outside the
        // cron (a user's cancel, a suppression, an enrolment rollback).
        if (firstTick && rows.some((row) => indexable(row) && row.status === "sent")) sawLegacy = true;
        else {
          const marked = await Promise.all(pending.map((row) => bucket.head(pendingKey(row))));
          budget -= pending.length;
          if (marked.some((m) => !m)) sawLegacy = true;
        }
      }
      await Promise.all(pending.map((row) => writeIndexMarkers(bucket, row)));
      budget -= pending.length * 2;
      result.scanned += chunk.length;
      result.indexed += pending.length;
      after = chunk[chunk.length - 1] ?? after;
    }

    // `startAfter` paging, not the list cursor: it survives between ticks, and
    // a page is fully processed before `after` moves past it.
    if (!page.truncated) {
      finished = true;
      break;
    }
  }

  let next: IndexState;
  if (!finished) {
    next = { ...state, after, ...(sawLegacy ? { sawLegacy: true } : {}) };
  } else if (state.pass === 1 && !sawLegacy) {
    // Every row pass 1 saw was written by this version (or there were none:
    // a new install). No older version has written here, so the verification
    // pass has nothing to find and the index is ready now. Without this, a
    // new install would defer every completion for a day.
    next = { pass: 2, after: null, done: true };
  } else if (state.pass === 1) {
    next = { pass: 2, after: null, notBefore: now + VERIFY_PASS_DELAY_SECONDS };
  } else {
    next = { pass: 2, after: null, done: true };
  }
  await bucket.put(INDEX_STATE_KEY, JSON.stringify(next));

  result.ready = stateIsReady(next);
  if (result.ready) doneBuckets.add(bucket);
  return result;
}

/**
 * The pending steps of one enrollment, read through its markers.
 *
 * Markers are deleted on the way when their row is no longer pending. A marker
 * whose row does not exist yet may belong to a row still being written
 * (`enrollPerson` writes every step's markers, then the rows, then the
 * enrollment), so within ORPHAN_MARKER_GRACE_MS it is kept and reported in
 * `writing`. Callers deciding "is anything left?" must count it as pending.
 */
async function pendingEmailsOfEnrollment(
  bucket: R2Bucket,
  enrollmentId: string,
): Promise<SequenceEmail[] & { writing?: number }> {
  const prefix = `${PENDING_PREFIX}${enrollmentId}/`;
  const objects: { key: string; uploaded?: Date }[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix, limit: 1000, cursor });
    for (const o of page.objects) objects.push({ key: o.key, uploaded: o.uploaded });
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  const rows = await Promise.all(
    objects.map(async (o) => ({ ...o, row: await readScheduledEmail(bucket, o.key.slice(prefix.length)) })),
  );

  const nowMs = Date.now();
  const pending: SequenceEmail[] & { writing?: number } = [];
  let writing = 0;
  const stale: string[] = [];
  for (const { key, uploaded, row } of rows) {
    if (row && row.status === "pending" && row.enrollmentId === enrollmentId) pending.push(row);
    else if (!row && (uploaded ? nowMs - new Date(uploaded).getTime() : Infinity) <= ORPHAN_MARKER_GRACE_MS) writing += 1;
    else stale.push(key);
  }
  // Cleanup only: a failed delete must not stop a cancel or a completion
  // check (the markers are re-checked against their rows next time).
  if (stale.length > 0) {
    await bucket.delete(stale).catch((e) =>
      console.error(`sequence index: could not remove stale markers of ${enrollmentId}:`, (e as Error).message),
    );
  }
  pending.sort((a, b) => a.scheduledAt - b.scheduledAt);
  pending.writing = writing;
  return pending;
}

// ==================== Sequences CRUD ====================

export async function listSequences(bucket: R2Bucket): Promise<Sequence[]> {
  const sequences = await listJsonUnderPrefix<Sequence>(
    bucket,
    SEQUENCES_PREFIX
  );

  // Sort by updatedAt descending
  return sequences.sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function getSequence(
  bucket: R2Bucket,
  id: string
): Promise<Sequence | null> {
  const obj = await bucket.get(sequenceKey(id));
  if (!obj) return null;
  return obj.json<Sequence>();
}

export async function createSequence(
  bucket: R2Bucket,
  data: { name: string; steps: SequenceStep[] }
): Promise<Sequence> {
  const { name, steps } = data;
  const id = crypto.randomUUID();
  const now = Math.floor(Date.now() / 1000);
  
  // Ensure steps are properly ordered
  const orderedSteps = steps.map((step, idx) => ({
    ...step,
    order: idx + 1,
  }));
  
  const sequence: Sequence = {
    id,
    name,
    steps: orderedSteps,
    createdAt: now,
    updatedAt: now,
  };
  
  await bucket.put(sequenceKey(id), JSON.stringify(sequence));
  return sequence;
}

export async function updateSequence(
  bucket: R2Bucket,
  id: string,
  data: { name?: string; steps?: SequenceStep[] }
): Promise<Sequence | null> {
  const existing = await getSequence(bucket, id);
  if (!existing) return null;
  
  let steps = existing.steps;
  if (data.steps !== undefined) {
    // Ensure steps are properly ordered
    steps = data.steps.map((step, idx) => ({
      ...step,
      order: idx + 1,
    }));
  }
  
  const updated: Sequence = {
    ...existing,
    ...(data.name !== undefined && { name: data.name }),
    steps,
    updatedAt: Math.floor(Date.now() / 1000),
  };
  
  await bucket.put(sequenceKey(id), JSON.stringify(updated));
  return updated;
}

export async function deleteSequence(
  bucket: R2Bucket,
  id: string
): Promise<boolean> {
  const existing = await bucket.head(sequenceKey(id));
  if (!existing) return false;
  
  // Also cancel all active enrollments for this sequence
  const enrollments = await listEnrollments(bucket, id);
  for (const enrollment of enrollments) {
    if (enrollment.status === "active") {
      await cancelEnrollment(bucket, enrollment.id);
    }
  }
  
  await bucket.delete(sequenceKey(id));
  return true;
}

// ==================== Enrollments ====================

export async function listEnrollments(
  bucket: R2Bucket,
  sequenceId?: string
): Promise<SequenceEnrollment[]> {
  const all = await listJsonUnderPrefix<SequenceEnrollment>(
    bucket,
    ENROLLMENTS_PREFIX
  );

  const enrollments = sequenceId
    ? all.filter((enrollment) => enrollment.sequenceId === sequenceId)
    : all;
  
  // Sort by enrolledAt descending
  return enrollments.sort((a, b) => b.enrolledAt - a.enrolledAt);
}

export async function getEnrollment(
  bucket: R2Bucket,
  id: string
): Promise<SequenceEnrollment | null> {
  const obj = await bucket.get(enrollmentKey(id));
  if (!obj) return null;
  return obj.json<SequenceEnrollment>();
}

export async function getPersonEnrollment(
  bucket: R2Bucket,
  personId: string
): Promise<SequenceEnrollment | null> {
  const all = await listJsonUnderPrefix<SequenceEnrollment>(
    bucket,
    ENROLLMENTS_PREFIX
  );

  return (
    all.find(
      (enrollment) =>
        enrollment.personId === personId && enrollment.status === "active"
    ) ?? null
  );
}

export async function enrollPerson(
  bucket: R2Bucket,
  data: {
    sequenceId: string;
    personId: string;
    personEmail: string;
    personName: string | null;
    fromAddress: string;
    variables?: Record<string, string>;
    skipSteps?: number[];
    delayOverrides?: Record<string, number>;
  }
): Promise<{ enrollment: SequenceEnrollment; scheduledEmails: SequenceEmail[] }> {
  const {
    sequenceId,
    personId,
    personEmail,
    personName,
    fromAddress,
    variables = {},
    skipSteps = [],
    delayOverrides = {},
  } = data;
  
  // Check if person is already enrolled in an active sequence
  const existingEnrollment = await getPersonEnrollment(bucket, personId);
  if (existingEnrollment) {
    throw new Error("Person is already enrolled in an active sequence");
  }
  
  // Get the sequence
  const sequence = await getSequence(bucket, sequenceId);
  if (!sequence) {
    throw new Error("Sequence not found");
  }
  
  const now = Math.floor(Date.now() / 1000);
  const enrollmentId = crypto.randomUUID();
  
  // Create enrollment
  const enrollment: SequenceEnrollment = {
    id: enrollmentId,
    sequenceId,
    personId,
    personEmail,
    personName,
    fromAddress,
    status: "active",
    variables,
    enrolledAt: now,
    cancelledAt: null,
  };
  
  // Create scheduled emails for each step
  const scheduledEmails: SequenceEmail[] = [];
  let cumulativeDelay = 0;
  
  for (const step of sequence.steps) {
    if (skipSteps.includes(step.order)) continue;
    
    // Check for delay override
    const delayHours = delayOverrides[step.order.toString()] ?? step.delayHours;
    cumulativeDelay += delayHours;
    
    const scheduledEmail: SequenceEmail = {
      id: crypto.randomUUID(),
      enrollmentId,
      stepOrder: step.order,
      templateSlug: step.templateSlug,
      scheduledAt: now + cumulativeDelay * 3600, // Convert hours to seconds
      status: "pending",
      sentAt: null,
      sentEmailId: null,
    };
    
    scheduledEmails.push(scheduledEmail);
  }

  // Order: every step's markers, then every row, then the enrollment.
  // - Markers before rows: a crash between them leaves a marker without a
  //   pending row (cleaned up by the dispatcher), never a pending row the
  //   dispatcher cannot find.
  // - Enrollment last: a crash before it leaves no active enrollment, so the
  //   person is not stuck as "already enrolled". The dispatcher leaves a due
  //   step whose enrollment it cannot read alone for ENROLLING_GRACE_SECONDS
  //   (see sequence-dispatch.ts), so a zero-delay first step waits for the
  //   enrollment instead of being cancelled or sent before the rest of the
  //   sequence exists; after that it is an orphan and is cancelled.
  let rowsWritten = 0;
  try {
    for (const scheduledEmail of scheduledEmails) await writeIndexMarkers(bucket, scheduledEmail);
    for (const scheduledEmail of scheduledEmails) {
      await bucket.put(scheduledEmailKey(scheduledEmail.id), JSON.stringify(scheduledEmail));
      rowsWritten += 1;
    }
    await bucket.put(enrollmentKey(enrollmentId), JSON.stringify(enrollment));
  } catch (e) {
    // Nothing is active yet. Cancel the rows that were written and drop every
    // marker, best effort, so a retry starts clean; then report the error.
    for (const scheduledEmail of scheduledEmails.slice(0, rowsWritten)) {
      await bucket
        .put(scheduledEmailKey(scheduledEmail.id), JSON.stringify({ ...scheduledEmail, status: "cancelled" }))
        .catch((err) => console.error(`sequence enroll: could not cancel ${scheduledEmail.id}:`, (err as Error).message));
    }
    for (const scheduledEmail of scheduledEmails) await removeIndexMarkersQuietly(bucket, scheduledEmail);
    throw e;
  }

  return { enrollment, scheduledEmails };
}

export async function cancelEnrollment(
  bucket: R2Bucket,
  enrollmentId: string
): Promise<boolean> {
  const enrollment = await getEnrollment(bucket, enrollmentId);
  if (!enrollment) return false;
  
  // Update enrollment status
  const updated: SequenceEnrollment = {
    ...enrollment,
    status: "cancelled",
    cancelledAt: Math.floor(Date.now() / 1000),
  };
  await bucket.put(enrollmentKey(enrollmentId), JSON.stringify(updated));
  
  // Cancel all pending scheduled emails. Once the index is complete, every
  // pending row has a `sequence-pending/<enrollmentId>/` marker, so only this
  // enrollment's rows are read. Before that (first ticks after an upgrade) the
  // old full scan is the only way to be sure none is missed.
  const emails = (await dueIndexReady(bucket))
    ? await pendingEmailsOfEnrollment(bucket, enrollmentId)
    : await listScheduledEmails(bucket, enrollmentId);
  for (const email of emails) {
    if (email.status === "pending") {
      const updatedEmail: SequenceEmail = {
        ...email,
        status: "cancelled",
      };
      await bucket.put(scheduledEmailKey(email.id), JSON.stringify(updatedEmail));
      // Best effort: the row is the truth and now says cancelled. A marker
      // left behind is removed by the dispatcher without sending, and a throw
      // here would leave this enrollment's later rows (and the caller's later
      // enrollments, for stop-on-reply) uncancelled.
      await removeIndexMarkersQuietly(bucket, email);
    }
  }
  
  return true;
}

// ==================== Scheduled Emails ====================

/**
 * Cancel one scheduled step without touching the rest of the enrollment.
 *
 * The dispatcher uses this for a step it can never send — a deleted template, or
 * a step belonging to an enrollment that was cancelled without its steps being
 * updated. Leaving such a row pending would make it a permanent retry: every
 * tick would pick it up, fail the same way, and log the same error.
 *
 * Returns false when the id is unknown or the step is no longer pending, so a
 * sent message can't be walked back.
 */
export async function cancelScheduledEmail(
  bucket: R2Bucket,
  emailId: string
): Promise<boolean> {
  const obj = await bucket.get(scheduledEmailKey(emailId));
  if (!obj) return false;

  const email = await obj.json<SequenceEmail>();
  if (email.status !== "pending") return false;

  const updated: SequenceEmail = { ...email, status: "cancelled" };
  await bucket.put(scheduledEmailKey(emailId), JSON.stringify(updated));
  await removeIndexMarkersQuietly(bucket, email);
  return true;
}

export async function listScheduledEmails(
  bucket: R2Bucket,
  enrollmentId?: string
): Promise<SequenceEmail[]> {
  const all = await listJsonUnderPrefix<SequenceEmail>(
    bucket,
    SCHEDULED_EMAILS_PREFIX
  );

  const emails = enrollmentId
    ? all.filter((email) => email.enrollmentId === enrollmentId)
    : all;
  
  // Sort by scheduledAt ascending
  return emails.sort((a, b) => a.scheduledAt - b.scheduledAt);
}

/**
 * Pending steps that are due now, oldest first, at most `limit` of them.
 *
 * Reads `sequence-due/` rather than every row: one list call, then one read
 * per due marker. Cost follows the number of due steps, not the number of
 * steps ever scheduled. Each marker is checked against its row, so a stale
 * marker is never sent. Stale markers are deleted:
 *   - the row is sent or cancelled: its markers are deleted;
 *   - the row was rescheduled (its due key changed): the right markers are
 *     written, then the old one is deleted;
 *   - the row does not exist: the marker is deleted once it is older than
 *     ORPHAN_MARKER_GRACE_MS (see there for why not at once).
 *
 * Rows written before the index existed are found only once `ensureDueIndex`
 * has reached them; the dispatcher runs that first.
 */
export async function getPendingEmails(
  bucket: R2Bucket,
  options: { limit?: number; now?: number } = {},
): Promise<SequenceEmail[]> {
  const limit = Math.max(1, options.limit ?? 25);
  const nowMs = options.now !== undefined ? options.now * 1000 : Date.now();
  const now = Math.floor(nowMs / 1000);

  // Pages of twice the batch, so a few stale or not-quite-due markers at the
  // head of the index don't shrink the batch. Stale markers sort ahead of newer
  // due steps (a rollback to an older version can leave many: it sends rows
  // without deleting their markers), so keep paging past them within one tick,
  // up to MAX_DUE_KEYS_PER_TICK keys, rather than spending whole ticks only
  // cleaning. Each page read is one list call plus one read per due key.
  const pageSize = Math.min(1000, limit * 2);
  const candidates: { key: string; emailId: string; uploaded?: Date }[] = [];
  const malformed: string[] = [];
  let after: string | undefined;
  let examined = 0;
  const rows: { key: string; emailId: string; uploaded?: Date; row: SequenceEmail | null }[] = [];
  for (;;) {
    const page = await bucket.list({ prefix: DUE_PREFIX, limit: pageSize, ...(after ? { startAfter: after } : {}) });
    let reachedFuture = false;
    const pageCandidates: typeof candidates = [];
    for (const object of page.objects) {
      const parsed = parseDueKey(object.key);
      if (!parsed) {
        malformed.push(object.key);
        continue;
      }
      // Keys sort by time, so on real R2 everything after the first future key
      // is also in the future. Filtering instead of breaking keeps that true
      // for callers that don't sort.
      if (parsed.at > now) {
        reachedFuture = true;
        continue;
      }
      pageCandidates.push({ key: object.key, emailId: parsed.emailId, uploaded: object.uploaded });
    }
    candidates.push(...pageCandidates);
    rows.push(
      ...(await Promise.all(
        pageCandidates.map(async (c) => ({ ...c, row: await readScheduledEmail(bucket, c.emailId) })),
      )),
    );
    examined += page.objects.length;
    after = page.objects[page.objects.length - 1]?.key;
    const usable = rows.filter((r) => r.row && r.row.status === "pending").length;
    if (!page.truncated || reachedFuture || usable >= limit || examined >= MAX_DUE_KEYS_PER_TICK || !after) break;
  }

  const due: SequenceEmail[] = [];
  const staleKeys: string[] = [...malformed];
  const cleanup: Promise<unknown>[] = [];
  for (const { key, emailId, uploaded, row } of rows) {
    if (!row || !indexable(row) || row.id !== emailId) {
      const age = uploaded ? nowMs - new Date(uploaded).getTime() : Infinity;
      if (age > ORPHAN_MARKER_GRACE_MS) staleKeys.push(key);
      continue;
    }
    if (row.status !== "pending") {
      // Sent or cancelled by a path that stopped before deleting its markers.
      staleKeys.push(key, pendingKey(row));
      continue;
    }
    if (dueKey(row) !== key) {
      // Markers first, then delete the old one, so the row is never unindexed.
      cleanup.push(writeIndexMarkers(bucket, row).then(() => bucket.delete(key)));
      if (row.scheduledAt > now) continue;
    }
    // A sub-second `scheduledAt` can floor to a key that is due before the row is.
    // A rescheduled row can have two due markers in this window; it is returned
    // once, or the dispatcher would send it twice in one tick.
    if (row.scheduledAt <= now && !due.some((d) => d.id === row.id)) due.push(row);
  }

  if (staleKeys.length > 0) cleanup.push(bucket.delete([...new Set(staleKeys)]));
  // Cleanup failing must not stop a send; it is retried on the next tick.
  await Promise.all(cleanup.map((p) => p.catch(() => undefined)));

  return due.sort((a, b) => a.scheduledAt - b.scheduledAt).slice(0, limit);
}

/**
 * Mark a step sent, and complete the enrollment if no step is left pending.
 *
 * Order matters. The row is rewritten as `sent` before its markers are
 * deleted. A crash in between leaves a marker for a sent row, which
 * `getPendingEmails` deletes without sending. The reverse order could leave a
 * pending row with no marker, and that step would never go out.
 */
export async function markEmailSent(
  bucket: R2Bucket,
  emailId: string,
  sentEmailId: string
): Promise<SequenceEmail | null> {
  const obj = await bucket.get(scheduledEmailKey(emailId));
  if (!obj) return null;

  const email = await obj.json<SequenceEmail>();
  const updated: SequenceEmail = {
    ...email,
    status: "sent",
    sentAt: Math.floor(Date.now() / 1000),
    sentEmailId,
  };

  // During the backfill the completion check is deferred (see below). Its
  // marker goes BEFORE the row turns terminal, so the usual crash between the
  // two writes cannot lose it. A recheck for a row that then fails to save is
  // harmless (the check finds the step still pending).
  const indexReady = await dueIndexReady(bucket);
  if (!indexReady) {
    // One marker per enrollment. Several steps of one enrollment can be sent in
    // the same tick (zero-delay steps, overdue rows), and R2 rate-limits writes
    // to one object name to about one a second, so skip the put when the key
    // is already there. A failure here must not stop the row being marked
    // sent (the message has gone out; a pending row would be sent again), so
    // it is logged: the enrollment then stays active until it is cancelled or
    // a later send of it writes the marker.
    const recheckKey = `${RECHECK_PREFIX}${email.enrollmentId}`;
    try {
      if (!(await bucket.head(recheckKey))) await bucket.put(recheckKey, "");
    } catch (e) {
      console.error(`sequence index: could not defer completion for ${email.enrollmentId}:`, (e as Error).message);
    }
  }

  await bucket.put(scheduledEmailKey(emailId), JSON.stringify(updated));
  // Not fatal: the message has gone out and the row says so. A marker left
  // behind is deleted by `getPendingEmails` without sending, and throwing here
  // would only skip the completion check below.
  await removeIndexMarkers(bucket, email).catch((e) =>
    console.error(`sequence index: could not remove markers for ${emailId}:`, (e as Error).message),
  );

  // Check if this was the last email in the sequence. Until the backfill is
  // done, "no pending markers" does not prove "no pending rows", and the only
  // exact answer is a scan of every row; that scan, once per send, is what
  // pushed the old cron past the subrequest limit. So the check is deferred
  // to `completeDeferredEnrollments` (marker written above). The enrollment
  // stays `active` until the backfill's verification pass is done (about a
  // day after the update), which only delays re-enrolling the person.
  if (indexReady) await completeIfNoPendingSteps(bucket, email.enrollmentId);

  return updated;
}

/**
 * Mark an active enrollment completed when none of its steps is pending.
 * "Every step sent or cancelled" is the same as "no step pending", which the
 * enrollment's own markers answer. Only valid once `dueIndexReady` is true.
 */
async function completeIfNoPendingSteps(bucket: R2Bucket, enrollmentId: string): Promise<void> {
  const enrollment = await getEnrollment(bucket, enrollmentId);
  if (!enrollment || enrollment.status !== "active") return;
  const left = await pendingEmailsOfEnrollment(bucket, enrollmentId);
  // A step still being written counts as left.
  if (left.length > 0 || (left.writing ?? 0) > 0) return;
  const completedEnrollment: SequenceEnrollment = { ...enrollment, status: "completed" };
  await bucket.put(enrollmentKey(enrollment.id), JSON.stringify(completedEnrollment));
}

/**
 * Run the completion checks `markEmailSent` put off during the backfill.
 *
 * Does nothing until the index is complete. Then it handles up to `limit`
 * enrollments per call, at about five R2 calls each, and deletes each marker
 * after its check. A crash before the delete only repeats a check, which is
 * harmless. Returns how many markers were processed.
 */
export async function completeDeferredEnrollments(
  bucket: R2Bucket,
  options: { limit?: number } = {},
): Promise<number> {
  if (!(await dueIndexReady(bucket))) return 0;
  // Few per tick: each check reads every pending marker of its enrollment, so
  // the cost follows sequence length, not this count. Run after the sends.
  const page = await bucket.list({ prefix: RECHECK_PREFIX, limit: options.limit ?? 5 });
  for (const { key } of page.objects) {
    await completeIfNoPendingSteps(bucket, key.slice(RECHECK_PREFIX.length));
    await bucket.delete(key);
  }
  return page.objects.length;
}

// ==================== Helpers ====================

export interface EnrollmentWithDetails extends SequenceEnrollment {
  totalSteps: number;
  sentSteps: number;
}

export async function getEnrollmentWithDetails(
  bucket: R2Bucket,
  enrollmentId: string
): Promise<EnrollmentWithDetails | null> {
  const enrollment = await getEnrollment(bucket, enrollmentId);
  if (!enrollment) return null;
  
  const emails = await listScheduledEmails(bucket, enrollmentId);
  const totalSteps = emails.length;
  const sentSteps = emails.filter((e) => e.status === "sent").length;
  
  return {
    ...enrollment,
    totalSteps,
    sentSteps,
  };
}

export async function listEnrollmentsWithDetails(
  bucket: R2Bucket,
  sequenceId: string
): Promise<EnrollmentWithDetails[]> {
  const enrollments = await listEnrollments(bucket, sequenceId);
  const results: EnrollmentWithDetails[] = [];
  
  for (const enrollment of enrollments) {
    const emails = await listScheduledEmails(bucket, enrollment.id);
    const totalSteps = emails.length;
    const sentSteps = emails.filter((e) => e.status === "sent").length;
    
    results.push({
      ...enrollment,
      totalSteps,
      sentSteps,
    });
  }
  
  return results;
}

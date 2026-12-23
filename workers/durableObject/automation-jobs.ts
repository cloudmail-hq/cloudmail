/**
 * Jobs a rule decided on for a stored message (migration 59): forwards,
 * notifications and tickets.
 *
 * A job row is written in the same transaction as the message, so a message
 * stored is a forward recorded, however the handler ends. The mailbox runs due
 * jobs right after the insert and again from its alarm, with retries.
 *
 * Plain functions over `DurableObjectState`; the sending is in MailboxDO.
 */

/** Waits before the second, third and fourth attempts. */
export const JOB_RETRY_MS = [60_000, 5 * 60_000, 15 * 60_000] as const;
/** Attempts before a job is given up. */
export const JOB_MAX_ATTEMPTS = JOB_RETRY_MS.length + 1;
/** Finished jobs are kept this long, for the rule's history. */
export const JOB_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
/** A job claimed this long ago without a result is tried again (its runner died). */
export const JOB_STALE_RUNNING_MS = 10 * 60_000;
/** Jobs run per pass. Each is one send, so this stays well under the subrequest limit. */
export const JOB_BATCH = 10;

export type JobKind = "forward" | "notify" | "ticket";
export type JobStatus = "pending" | "running" | "done" | "failed" | "skipped";

export interface AutomationJob {
	id: string;
	emailId: string;
	ruleId: string | null;
	kind: JobKind;
	target: string;
	status: JobStatus;
	attempts: number;
	nextAt: number;
	lastError: string | null;
}

interface Row {
	id: string;
	email_id: string;
	rule_id: string | null;
	kind: string;
	target: string;
	status: string;
	attempts: number;
	next_at: number;
	last_error: string | null;
}

function toJob(row: Row): AutomationJob {
	return {
		id: row.id,
		emailId: row.email_id,
		ruleId: row.rule_id,
		kind: row.kind === "notify" || row.kind === "ticket" ? row.kind : "forward",
		target: row.target,
		status: row.status as JobStatus,
		attempts: Number(row.attempts),
		nextAt: Number(row.next_at),
		lastError: row.last_error,
	};
}

/**
 * One job per message, kind and target, so a redelivered message cannot queue
 * a second forward. Event rules add a scope (the event, and for bounces the
 * ledger row), so "sent" and "bounced" on one message are two notifications.
 */
export function jobId(emailId: string, kind: JobKind, target: string, scope?: string): string {
	return scope ? `${emailId}:${kind}:${target}:${scope}` : `${emailId}:${kind}:${target}`;
}

/**
 * A ticket job's scope: the address that routed the message here, which keeps
 * conversations apart in the ticket connection (a group's copies share one).
 * For a message with no Message-ID, also its received event id, which every
 * group copy shares (`inboundEventId`), so the copies are still known as one
 * message. Carried in the job's id, like an event job's event, so no column
 * is needed.
 */
export function ticketJobScope(deliveredTo: string, receivedId?: string | null): string {
	return `${receivedId ? `evt=${receivedId}:` : ""}to=${deliveredTo.trim().toLowerCase()}`;
}

/** What a ticket job was queued with: the delivered-to address and, without a Message-ID, the received event id. */
export function ticketJobSource(jobIdValue: string, target: string): { deliveredTo: string | null; receivedId: string | null } {
	const marker = `:ticket:${target}:`;
	const at = jobIdValue.indexOf(marker);
	const scope = at === -1 ? null : /^(?:evt=(evt_recv_[0-9a-f]{32}):)?to=(.+)$/.exec(jobIdValue.slice(at + marker.length));
	return { deliveredTo: scope?.[2] ?? null, receivedId: scope?.[1] ?? null };
}

/** Record jobs for a stored message. Call inside the insert's transaction. */
export function writeJobs(
	ctx: DurableObjectState,
	emailId: string,
	jobs: readonly { kind: JobKind; target: string; ruleId: string | null; scope?: string }[],
	now: number,
	scope?: string,
): number {
	let written = 0;
	for (const job of jobs) {
		written += ctx.storage.sql.exec(
			`INSERT OR IGNORE INTO automation_jobs (id, email_id, rule_id, kind, target, status, attempts, next_at, created_at, updated_at)
			 VALUES (?1, ?2, ?3, ?4, ?5, 'pending', 0, ?6, ?6, ?6)`,
			jobId(emailId, job.kind, job.target, job.scope ?? scope),
			emailId,
			job.ruleId,
			job.kind,
			job.target,
			now,
		).rowsWritten;
	}
	return written;
}

/** Claim due jobs (and ones whose runner died), oldest first. */
export function claimDueJobs(ctx: DurableObjectState, now: number, limit = JOB_BATCH): AutomationJob[] {
	const rows = ctx.storage.sql
		.exec(
			`SELECT * FROM automation_jobs
			  WHERE (status = 'pending' AND next_at <= ?1)
			     OR (status = 'running' AND updated_at <= ?2)
			  ORDER BY next_at ASC LIMIT ?3`,
			now,
			now - JOB_STALE_RUNNING_MS,
			limit,
		)
		.toArray() as unknown as Row[];
	for (const row of rows) {
		ctx.storage.sql.exec(
			`UPDATE automation_jobs SET status = 'running', attempts = attempts + 1, updated_at = ? WHERE id = ?`,
			now,
			row.id,
		);
	}
	return rows.map((row) => ({ ...toJob(row), status: "running", attempts: Number(row.attempts) + 1 }));
}

/**
 * File a job's result. `retry` schedules the next attempt, or fails the job
 * when it has had them all. `skipped` means it was refused for a reason a
 * retry cannot change (an unconfirmed address, a loop).
 */
export function finishJob(
	ctx: DurableObjectState,
	job: Pick<AutomationJob, "id" | "attempts">,
	result: { outcome: "done" | "skipped" | "retry" | "failed"; error?: string | null },
	now: number,
): JobStatus {
	let status: JobStatus;
	let nextAt = now;
	if (result.outcome === "retry") {
		if (job.attempts >= JOB_MAX_ATTEMPTS) {
			status = "failed";
		} else {
			status = "pending";
			nextAt = now + JOB_RETRY_MS[Math.min(job.attempts, JOB_RETRY_MS.length) - 1];
		}
	} else {
		status = result.outcome;
	}
	ctx.storage.sql.exec(
		`UPDATE automation_jobs SET status = ?, next_at = ?, last_error = ?, updated_at = ? WHERE id = ?`,
		status,
		nextAt,
		result.error ? String(result.error).slice(0, 500) : null,
		now,
		job.id,
	);
	return status;
}

/** When the next job is due, or null. Stale running jobs count as due after their grace. */
export function nextJobAt(ctx: DurableObjectState): number | null {
	const row = ctx.storage.sql
		.exec(
			`SELECT MIN(at) AS at FROM (
			   SELECT next_at AS at FROM automation_jobs WHERE status = 'pending'
			   UNION ALL
			   SELECT updated_at + ?1 AS at FROM automation_jobs WHERE status = 'running'
			 )`,
			JOB_STALE_RUNNING_MS,
		)
		.toArray()[0] as { at: number | null } | undefined;
	return row?.at == null ? null : Number(row.at);
}

/** Drop finished jobs older than {@link JOB_KEEP_MS}. */
export function pruneJobs(ctx: DurableObjectState, now: number): void {
	ctx.storage.sql.exec(
		`DELETE FROM automation_jobs WHERE status IN ('done', 'failed', 'skipped') AND updated_at < ?`,
		now - JOB_KEEP_MS,
	);
}

export function jobsForEmail(ctx: DurableObjectState, emailId: string): AutomationJob[] {
	return (ctx.storage.sql.exec(`SELECT * FROM automation_jobs WHERE email_id = ? ORDER BY created_at ASC`, emailId).toArray() as unknown as Row[]).map(toJob);
}

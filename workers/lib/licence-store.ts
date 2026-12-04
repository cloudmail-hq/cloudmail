/**
 * Licence state in the global AuthDO (migration `0025_licence`): this
 * deployment's `deployment_id` and the signed token the licence server
 * issued for it. One row. Beside it, the free trial's signed dates
 * (migrations `0032_licence_trial`, `0033_licence_trial_checks`).
 *
 * The licence KEY is never stored: it is sent once to the licence server on
 * activation (and deactivation) and dropped. Only the token it buys is kept.
 */

import type { AuthSql, AuthTransaction } from "../auth/store-core";

export interface LicenceRecord {
	deploymentId: string;
	token: string | null;
	/** Unix seconds, from the server's `refresh_after`. */
	refreshAfter: number | null;
	/** Unix seconds of the last successful activation or refresh. */
	lastRefreshAt: number | null;
	lastAttemptAt: number | null;
	/** Consecutive failed refreshes. */
	failureCount: number;
	/**
	 * A terminal answer from the licence server (`revoked`, `expired`,
	 * `payment_required`, `invalid_token`, `token_expired`), which locks the
	 * app whatever the token says. Cleared by the next successful activation
	 * or refresh.
	 */
	serverStatus: string | null;
	/** The server's `reason` alongside it, e.g. `key_replaced`. */
	serverReason: string | null;
	/**
	 * The free trial: the licence server's signed statement of its dates
	 * (migration `0032_licence_trial`). Null until the server has answered.
	 * Kept after a licence is activated, so a deactivated deployment does not
	 * look like one that never had a trial.
	 */
	trialToken: string | null;
	/** Unix seconds: the last time the app asked the licence server about the trial, whatever the answer. */
	trialCheckedAt: number | null;
	/**
	 * Whether the latest trial check (`trialCheckedAt`) has a row in
	 * `licence_trial_checks` (migration 0033). False when this Durable Object
	 * ran an earlier build at the time and wrote none.
	 */
	trialCheckTracked: boolean;
	/** Unix seconds: when the newest tracked trial check that has not ended started. Null when none is running. */
	trialCheckOpenSince: number | null;
	updatedAt: number;
}

function toRecord(row: Record<string, unknown>): LicenceRecord {
	const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
	const str = (v: unknown) => (v === null || v === undefined ? null : String(v));
	return {
		deploymentId: String(row.deployment_id),
		token: str(row.token),
		refreshAfter: num(row.refresh_after),
		lastRefreshAt: num(row.last_refresh_at),
		lastAttemptAt: num(row.last_attempt_at),
		failureCount: Number(row.failure_count ?? 0),
		serverStatus: str(row.server_status),
		serverReason: str(row.server_reason),
		trialToken: str(row.trial_token),
		trialCheckedAt: num(row.trial_checked_at),
		trialCheckTracked: Number(row.trial_check_tracked ?? 0) > 0,
		trialCheckOpenSince: num(row.trial_check_open_since),
		updatedAt: Number(row.updated_at),
	};
}

export class LicenceStore {
	constructor(
		private readonly sql: AuthSql,
		private readonly transaction: AuthTransaction,
	) {}

	private read(): LicenceRecord | null {
		const row = this.sql
			.exec(
				`SELECT l.*, t.token AS trial_token, t.checked_at AS trial_checked_at,
				        (SELECT COUNT(*) FROM licence_trial_checks c WHERE c.started_at = t.checked_at) AS trial_check_tracked,
				        (SELECT MAX(c.started_at) FROM licence_trial_checks c WHERE c.finished_at IS NULL) AS trial_check_open_since
				   FROM licence l LEFT JOIN licence_trial t ON t.id = l.id WHERE l.id = 'default'`,
			)
			.toArray()[0];
		return row ? toRecord(row) : null;
	}

	/** The licence server answered: keep its signed statement of the trial's dates, and end check `attempt`. */
	storeTrialToken(token: string, now: number, attempt?: string | null): LicenceRecord | null {
		this.sql.exec(
			`INSERT INTO licence_trial (id, token, checked_at, updated_at) VALUES ('default', ?, ?, ?)
			 ON CONFLICT (id) DO UPDATE SET token = excluded.token, checked_at = excluded.checked_at, updated_at = excluded.updated_at`,
			token,
			now,
			now,
		);
		if (attempt) this.endTrialCheck(attempt, now);
		return this.read();
	}

	/**
	 * The app is about to ask about the trial: note the time, and that this
	 * check is running. A statement it already holds is kept. A Worker isolate
	 * still on an earlier build passes no `attempt` id and never ends its check:
	 * it gets a row of its own that nobody ends, so a request waits for it until
	 * TRIAL_IN_FLIGHT_SECONDS have passed, as before.
	 */
	recordTrialCheck(now: number, attempt?: string | null): LicenceRecord | null {
		this.sql.exec(
			`INSERT INTO licence_trial (id, token, checked_at, updated_at) VALUES ('default', NULL, ?, ?)
			 ON CONFLICT (id) DO UPDATE SET checked_at = excluded.checked_at, updated_at = excluded.updated_at`,
			now,
			now,
		);
		this.sql.exec(`DELETE FROM licence_trial_checks WHERE started_at < ?`, now - 3600);
		this.sql.exec(
			`INSERT OR IGNORE INTO licence_trial_checks (attempt, started_at) VALUES (?, ?)`,
			attempt || `untracked:${crypto.randomUUID()}`,
			now,
		);
		return this.read();
	}

	/** Check `attempt` ended with no usable answer. Ends that check only. */
	finishTrialCheck(now: number, attempt: string): LicenceRecord | null {
		this.endTrialCheck(attempt, now);
		return this.read();
	}

	private endTrialCheck(attempt: string, now: number): void {
		this.sql.exec(`UPDATE licence_trial_checks SET finished_at = ? WHERE attempt = ? AND finished_at IS NULL`, now, attempt);
	}

	/**
	 * The row, creating it (with a fresh `deployment_id`) on first use. The
	 * id is generated once and never changes: the licence server binds every
	 * token to it.
	 */
	get(now: number, newId: () => string): LicenceRecord {
		return this.transaction(() => {
			const existing = this.read();
			if (existing) return existing;
			this.sql.exec(
				`INSERT INTO licence (id, deployment_id, failure_count, updated_at) VALUES ('default', ?, 0, ?)`,
				newId(),
				now,
			);
			return this.read()!;
		});
	}

	/** A successful activation or refresh: new token, failures cleared. */
	storeToken(token: string, refreshAfter: number | null, now: number): LicenceRecord | null {
		this.sql.exec(
			`UPDATE licence SET token = ?, refresh_after = ?, last_refresh_at = ?, last_attempt_at = ?,
			   failure_count = 0, server_status = NULL, server_reason = NULL, updated_at = ?
			 WHERE id = 'default'`,
			token,
			refreshAfter,
			now,
			now,
			now,
		);
		return this.read();
	}

	/**
	 * A failed refresh. The old token is kept. `serverStatus` is set only for
	 * a terminal answer; a network error or 5xx leaves it untouched.
	 */
	recordFailure(now: number, serverStatus: string | null, serverReason: string | null): LicenceRecord | null {
		if (serverStatus) {
			this.sql.exec(
				`UPDATE licence SET failure_count = failure_count + 1, last_attempt_at = ?, server_status = ?,
				   server_reason = ?, updated_at = ? WHERE id = 'default'`,
				now,
				serverStatus,
				serverReason,
				now,
			);
		} else {
			this.sql.exec(
				`UPDATE licence SET failure_count = failure_count + 1, last_attempt_at = ?, updated_at = ? WHERE id = 'default'`,
				now,
				now,
			);
		}
		return this.read();
	}

	/** Deactivated: the token goes, the deployment id stays. */
	clearToken(now: number): LicenceRecord | null {
		this.sql.exec(
			`UPDATE licence SET token = NULL, refresh_after = NULL, failure_count = 0, server_status = NULL,
			   server_reason = NULL, updated_at = ? WHERE id = 'default'`,
			now,
		);
		return this.read();
	}

	/**
	 * Claim the refresh slot: true when no attempt was made in the last
	 * `minIntervalSeconds` (all times here are Unix seconds), so the cron and
	 * a boot check in several isolates don't
	 * all call the licence server at once.
	 */
	claimRefresh(now: number, minIntervalSeconds: number): boolean {
		return this.transaction(() => {
			const row = this.read();
			if (!row) return false;
			if (row.lastAttemptAt !== null && now - row.lastAttemptAt < minIntervalSeconds) return false;
			this.sql.exec(`UPDATE licence SET last_attempt_at = ? WHERE id = 'default'`, now);
			return true;
		});
	}
}

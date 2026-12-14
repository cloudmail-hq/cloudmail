/**
 * Per-zone cursor for the delivery reconciler (`./email-reconciler.ts`), kept
 * in the global AuthDO's `meta` key/value table next to the usage budget's
 * last-run stamp. `meta` is created by `AuthStore` on every start, so this
 * needs no migration: a deployment upgrading in place simply has no row yet,
 * and the reconciler treats a missing row as "run the full window".
 *
 * One row per zone, key `delivery_reconcile:<zoneTag>`, value JSON
 * `{ "hwm": <ms>, "fullSweepAt": <ms> }`:
 *
 * - `hwm`: every provider event with `datetime <= hwm` that the analytics API
 *   had ingested when it was fetched has been applied to its mailbox.
 * - `fullSweepAt`: when the last successful full-window sweep finished
 *   fetching (its `now`), for the once-a-day safety net.
 *
 * Pure SQL over the AuthDO's database so it is testable on `node:sqlite`.
 */

export interface CursorSql {
	exec(query: string, ...bindings: unknown[]): { toArray(): any[] };
}
export type CursorTransaction = <T>(fn: () => T) => T;

export interface DeliveryReconcileCursor {
	/** Epoch ms; null when no window has been applied yet. */
	hwm: number | null;
	/** Epoch ms; null when no full sweep has completed yet. */
	fullSweepAt: number | null;
}

const KEY_PREFIX = "delivery_reconcile:";

function finiteOrNull(v: unknown): number | null {
	return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null;
}

function parse(value: unknown): DeliveryReconcileCursor {
	try {
		const raw = JSON.parse(String(value)) as Record<string, unknown>;
		return { hwm: finiteOrNull(raw?.hwm), fullSweepAt: finiteOrNull(raw?.fullSweepAt) };
	} catch {
		// A corrupt row reads as missing, which means a full sweep: the safe side.
		return { hwm: null, fullSweepAt: null };
	}
}

export class DeliveryReconcileCursorStore {
	constructor(
		private readonly sql: CursorSql,
		private readonly transaction: CursorTransaction,
	) {}

	get(zoneTag: string): DeliveryReconcileCursor {
		const row = this.sql.exec(`SELECT value FROM meta WHERE key = ?`, KEY_PREFIX + zoneTag).toArray()[0];
		return row ? parse(row.value) : { hwm: null, fullSweepAt: null };
	}

	/**
	 * Record a successfully applied window. Both fields only move forward.
	 *
	 * Two cron ticks can overlap (a slow tick outlives the next one's start).
	 * Both read the same cursor and each fetches a window that starts at or
	 * before it, so whichever finishes last must not pull the cursor back to its
	 * older `end`: taking the max keeps it monotonic. A tick that failed never
	 * calls this, so the cursor stays where the last fully-applied window left it.
	 */
	advance(zoneTag: string, hwm: number, fullSweepAt: number | null): DeliveryReconcileCursor {
		return this.transaction(() => {
			const current = this.get(zoneTag);
			const next: DeliveryReconcileCursor = {
				hwm: Math.max(current.hwm ?? 0, finiteOrNull(hwm) ?? 0) || null,
				fullSweepAt: Math.max(current.fullSweepAt ?? 0, finiteOrNull(fullSweepAt) ?? 0) || null,
			};
			this.sql.exec(
				`INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
				KEY_PREFIX + zoneTag,
				JSON.stringify(next),
			);
			return next;
		});
	}
}

/**
 * Per-provider circuit breaker for AI calls.
 *
 * ## Design
 *
 * State lives in each isolate (a `Map` per provider id), because the calls
 * that need protecting (DO alarms, the agent, request handlers) run in many
 * isolates and a per-call round trip to shared storage would cost more than
 * the failures it saves. On top of that, one lightweight shared flag:
 *
 * - When an isolate opens a provider's breaker it writes
 *   `ai/breaker/<id>.json` = `{ openUntil, failure, rev }` to R2.
 * - An isolate whose local breaker is closed reads that flag at most once per
 *   `SHARED_FLAG_TTL_MS` per provider, and treats an unexpired flag as open.
 *
 * So one isolate's discovery that a gateway is down reaches the others within
 * about 30 s, at the cost of one R2 read per provider per isolate per 30 s and
 * one write per opening. The flag is advisory: a missing or stale one only
 * means a few extra failed calls, and it opens nothing after `openUntil`.
 *
 * The file is also how the settings pages know why a gateway fails, whichever
 * isolate they run in. So it stays after `openUntil`, until a call succeeds;
 * and a model the gateway doesn't know is written down at the first failure,
 * though it opens nothing by itself: other models may work. `failure` is a kind
 * and a status, never the gateway's text (shared/ai-gateway-failure.ts).
 *
 * `rev` is the provider's `updatedAt`. After an administrator saves a change,
 * such as a new key, what was learned about the old one no longer counts. That
 * includes calls still under way: their verdicts name the old `rev` and are dropped.
 *
 * ## States
 *
 * - closed: calls pass. `failureThreshold` consecutive failures (or one
 *   auth failure, 401/403) open it.
 * - open: calls fail fast with `AiCircuitOpenError` until `openUntil`.
 * - half-open: after `openUntil`, exactly one trial call passes; the rest fail
 *   fast while it runs. Success closes the breaker, failure re-opens it for
 *   another `openMs`. A trial that never reports back is given up on after
 *   `openMs`, so a lost verdict cannot hold the breaker shut. A streamed call
 *   is judged when its stream ends (see the router's middleware).
 *
 * The router applies this to gateway providers only. Workers AI is the
 * in-network default and keeps today's behaviour: every call is attempted.
 */

import { gatewayFailure, parseGatewayFailure, type GatewayFailure } from "../../shared/ai-gateway-failure";

export const BREAKER_FAILURE_THRESHOLD = 5;
export const BREAKER_OPEN_MS = 5 * 60_000;
export const SHARED_FLAG_TTL_MS = 30_000;
/** The shared file is advisory, so a call never waits longer than this for it to be written. */
export const FLAG_WRITE_TIMEOUT_MS = 2_000;
const FLAG_PREFIX = "ai/breaker/";

/** Resolves when the work is done, has failed, or has taken too long. */
function bounded(work: Promise<void>): Promise<void> {
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, FLAG_WRITE_TIMEOUT_MS);
		void work
			.catch(() => {})
			.then(() => {
				clearTimeout(timer);
				resolve();
			});
	});
}

export class AiCircuitOpenError extends Error {
	constructor(
		readonly providerId: string,
		/** Why it is paused, when known. */
		readonly failure: GatewayFailure | null = null,
	) {
		super(`AI provider ${providerId} is paused after repeated failures`);
		this.name = "AiCircuitOpenError";
	}
}

export type BreakerState = "closed" | "open" | "half-open";

interface Entry {
	failures: number;
	openUntil: number;
	trialInFlight: boolean;
	trialStartedAt: number;
	flagCheckedAt: number;
	/** Why the last call failed; null after a success. */
	failure: GatewayFailure | null;
	/** The failure in the shared file, as far as this isolate knows. */
	flagged: GatewayFailure | null;
	/** The provider's `updatedAt` this entry is about. */
	rev: string | undefined;
}

export interface BreakerFlag {
	/** Epoch ms; 0 when the breaker did not open. */
	openUntil: number;
	failure: GatewayFailure | null;
}

/** Shared storage for the cross-isolate flag. */
export interface BreakerFlagStore {
	read(providerId: string): Promise<BreakerFlag | null>;
	write(providerId: string, flag: BreakerFlag): Promise<void>;
	/** Remove the flag if it still holds `seen`: another isolate may have written a newer failure. */
	clear(providerId: string, seen: GatewayFailure): Promise<void>;
}

/** The flags of a provider as saved at `rev` (its `updatedAt`); a flag about another version of it is ignored. */
export function r2BreakerFlags(bucket: Pick<R2Bucket, "get" | "put" | "delete"> | undefined | null, rev?: string): BreakerFlagStore | null {
	if (!bucket || typeof bucket.get !== "function" || typeof bucket.put !== "function") return null;
	const key = (id: string) => `${FLAG_PREFIX}${id}.json`;
	const read = async (id: string): Promise<BreakerFlag | null> => {
		const obj = await bucket.get(key(id));
		if (!obj) return null;
		const v = (await obj.json()) as { openUntil?: unknown; failure?: unknown; rev?: unknown } | null;
		if (typeof v?.openUntil !== "number") return null;
		// A file from an older release has no `rev`: `openUntil` is all it says.
		if ("rev" in v && (v.rev ?? undefined) !== rev) return null;
		return { openUntil: v.openUntil, failure: parseGatewayFailure(v.failure) };
	};
	return {
		read,
		async write(id, flag) {
			await bucket.put(key(id), JSON.stringify({ ...flag, rev: rev ?? null }));
		},
		async clear(id, seen) {
			const now = (await read(id))?.failure;
			if (now && now.at === seen.at && now.kind === seen.kind && now.model === seen.model) await bucket.delete(key(id));
		},
	};
}

/** True for errors that mean the credentials are wrong, not that the provider is busy. */
function isAuthFailure(e: unknown): boolean {
	const status = (e as { statusCode?: unknown; status?: unknown } | null)?.statusCode ?? (e as { status?: unknown } | null)?.status;
	return status === 401 || status === 403;
}

export class CircuitBreaker {
	readonly #entries = new Map<string, Entry>();
	readonly #threshold: number;
	readonly #openMs: number;
	readonly #now: () => number;

	constructor(options: { failureThreshold?: number; openMs?: number; now?: () => number } = {}) {
		this.#threshold = options.failureThreshold ?? BREAKER_FAILURE_THRESHOLD;
		this.#openMs = options.openMs ?? BREAKER_OPEN_MS;
		this.#now = options.now ?? Date.now;
	}

	#entry(id: string): Entry {
		let e = this.#entries.get(id);
		if (!e) {
			e = { failures: 0, openUntil: 0, trialInFlight: false, trialStartedAt: 0, flagCheckedAt: -Infinity, failure: null, flagged: null, rev: undefined };
			this.#entries.set(id, e);
		}
		return e;
	}

	/** Start afresh when the provider was changed since the last call. */
	configured(id: string, rev: string | undefined): void {
		const e = this.#entries.get(id);
		if (e && e.rev !== rev) this.#entries.delete(id);
		this.#entry(id).rev = rev;
	}

	/** Why the last call failed, or null when it succeeded. */
	failureOf(id: string): GatewayFailure | null {
		return this.#entries.get(id)?.failure ?? null;
	}

	/** What this isolate knows, for when the shared file can't be read. */
	flag(id: string): BreakerFlag | null {
		const e = this.#entries.get(id);
		return e && (e.openUntil !== 0 || e.flagged) ? { openUntil: e.openUntil, failure: e.failure ?? e.flagged } : null;
	}

	state(id: string): BreakerState {
		const e = this.#entries.get(id);
		if (!e || e.openUntil === 0) return "closed";
		return this.#now() < e.openUntil ? "open" : "half-open";
	}

	/** Whether a call made with the settings of `rev` says nothing about the ones in use now. */
	#outdated(id: string, rev: string | undefined): boolean {
		return rev !== undefined && this.#entry(id).rev !== undefined && this.#entry(id).rev !== rev;
	}

	/**
	 * Ask to make one call. Throws `AiCircuitOpenError` when the call must not
	 * be made. Every admitted call must be followed by `success`, `failure` or
	 * `release`, with the same `rev`.
	 */
	async admit(id: string, flags?: BreakerFlagStore | null, rev?: string): Promise<{ trial: boolean }> {
		if (this.#outdated(id, rev)) return { trial: false };
		const e = this.#entry(id);
		const now = this.#now();
		if (e.openUntil === 0 && flags && now - e.flagCheckedAt >= SHARED_FLAG_TTL_MS) {
			e.flagCheckedAt = now;
			try {
				const flag = await flags.read(id);
				e.flagged = flag?.failure ?? null;
				if (flag && flag.openUntil > now) {
					e.openUntil = flag.openUntil;
					e.failure = flag.failure;
				}
			} catch {
				// Advisory only.
			}
		}
		const state = this.state(id);
		if (state === "closed") return { trial: false };
		// A trial that never reported back (its isolate work was cut off, say)
		// must not hold the breaker shut forever: after `openMs`, try again.
		if (e.trialInFlight && now - e.trialStartedAt >= this.#openMs) e.trialInFlight = false;
		if (state === "open" || e.trialInFlight) throw new AiCircuitOpenError(id, e.failure);
		e.trialInFlight = true; // half-open: this call is the trial
		e.trialStartedAt = now;
		return { trial: true };
	}

	/**
	 * An admitted call ended without a verdict (the caller abandoned it). Frees
	 * the half-open slot if that call was the trial; any other call has nothing
	 * to free, and must not free someone else's trial.
	 */
	release(id: string, admitted: { trial: boolean }, rev?: string): void {
		if (admitted.trial && !this.#outdated(id, rev)) this.#entry(id).trialInFlight = false;
	}

	/** The state changes at once; the promise is the shared file's. It never rejects, and ends in time whatever the storage does. */
	success(id: string, flags?: BreakerFlagStore | null, model: string | null = null, rev?: string): Promise<void> {
		if (this.#outdated(id, rev)) return Promise.resolve();
		const e = this.#entry(id);
		e.failures = 0;
		e.openUntil = 0;
		e.trialInFlight = false;
		e.failure = null;
		// One model working says nothing about another that the gateway doesn't know.
		if (!e.flagged || !flags || (e.flagged.kind === "unknown-model" && e.flagged.model !== model)) return Promise.resolve();
		const seen = e.flagged;
		e.flagged = null;
		return bounded(flags.clear(id, seen));
	}

	/** As `success`. */
	failure(id: string, error?: unknown, flags?: BreakerFlagStore | null, model: string | null = null, rev?: string): Promise<void> {
		if (this.#outdated(id, rev)) return Promise.resolve();
		const e = this.#entry(id);
		const wasTrial = e.trialInFlight;
		const failure = gatewayFailure(error, model, this.#now());
		e.trialInFlight = false;
		e.failures++;
		e.failure = failure;
		const opens = wasTrial || e.failures >= this.#threshold || isAuthFailure(error);
		if (opens) e.openUntil = this.#now() + this.#openMs;
		const news = failure.kind === "unknown-model" && !(e.flagged?.kind === "unknown-model" && e.flagged.model === model);
		if (!flags || (!opens && !news)) return Promise.resolve();
		e.flagged = failure;
		return bounded(flags.write(id, { openUntil: e.openUntil, failure }));
	}

	/** Test hook. */
	reset(): void {
		this.#entries.clear();
	}
}

/** The isolate's breaker, shared by every router call. */
export const aiBreaker = new CircuitBreaker();

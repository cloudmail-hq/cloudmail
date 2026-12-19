/**
 * Pushing the automation gate (`shared/automation-gate.ts`) from the registry
 * (WebhookDO) to every mailbox, a chunk at a time.
 *
 * A chunk is at most {@link GATE_PUSH_BATCH} mailboxes, so one invocation stays
 * under the Workers Free plan's 50 subrequests together with the R2 listing.
 * Mailboxes are visited in address order and the position is kept, so a
 * deployment with many mailboxes finishes over several alarms, and a failure
 * retries from the first mailbox that did not answer.
 *
 * A mailbox that misses a push loses nothing: it keeps recording its events
 * and asks the registry again within a day (`GATE_STALE_MS`).
 */

import type { AutomationGate } from "../../shared/automation-gate";

/** Mailboxes told per invocation. */
export const GATE_PUSH_BATCH = 40;
/** Waits after failed chunks in a row (then the last one repeats). */
export const GATE_PUSH_RETRY_MS = [60_000, 5 * 60_000, 15 * 60_000] as const;

export interface GatePushState {
	/** The gate epoch being pushed. */
	epoch: number;
	/** Last mailbox (in address order) that has it; null before the first. */
	after: string | null;
	done: boolean;
	/** Failed chunks in a row. */
	failures: number;
	/** When the next chunk may run (ms). */
	nextAt: number;
}

export interface GateTarget {
	applyAutomationGate(gate: AutomationGate): Promise<unknown>;
}

export function startGatePush(epoch: number, now: number): GatePushState {
	return { epoch, after: null, done: false, failures: 0, nextAt: now };
}

export function parseGatePushState(raw: unknown): GatePushState | null {
	if (!raw || typeof raw !== "object") return null;
	const s = raw as Record<string, unknown>;
	if (typeof s.epoch !== "number" || typeof s.done !== "boolean" || typeof s.failures !== "number" || typeof s.nextAt !== "number") {
		return null;
	}
	if (s.after !== null && typeof s.after !== "string") return null;
	return { epoch: s.epoch, after: s.after as string | null, done: s.done, failures: s.failures, nextAt: s.nextAt };
}

/** Whether a chunk should run now. */
export function gatePushDue(state: GatePushState | null, now: number): boolean {
	return !!state && !state.done && state.nextAt <= now;
}

/**
 * Tell the next chunk of mailboxes. Returns the new state; never throws (a
 * listing failure counts as a failed chunk).
 */
export async function pushGateChunk(
	state: GatePushState,
	gate: AutomationGate,
	deps: {
		listMailboxes: () => Promise<string[]>;
		target: (mailbox: string) => GateTarget;
		now: number;
		batch?: number;
	},
): Promise<GatePushState> {
	const failed = (): GatePushState => {
		const failures = state.failures + 1;
		const wait = GATE_PUSH_RETRY_MS[Math.min(failures, GATE_PUSH_RETRY_MS.length) - 1];
		return { ...state, failures, nextAt: deps.now + wait };
	};
	let all: string[];
	try {
		// Exactly as stored: the id names the mailbox's Durable Object.
		all = [...new Set(await deps.listMailboxes())].sort();
	} catch (e) {
		console.error("automation gate: listing mailboxes failed:", (e as Error).message);
		return failed();
	}
	const remaining = state.after === null ? all : all.filter((m) => m > state.after!);
	const chunk = remaining.slice(0, deps.batch ?? GATE_PUSH_BATCH);
	if (chunk.length === 0) return { ...state, done: true, failures: 0 };

	const results = await Promise.allSettled(chunk.map(async (mailbox) => deps.target(mailbox).applyAutomationGate(gate)));
	let after = state.after;
	for (let i = 0; i < chunk.length; i++) {
		if (results[i].status !== "fulfilled") {
			console.error(
				`automation gate: ${chunk[i]} did not take epoch ${gate.epoch}:`,
				((results[i] as PromiseRejectedResult).reason as Error)?.message,
			);
			return { ...failed(), after };
		}
		after = chunk[i];
	}
	const done = remaining.length <= chunk.length;
	return { epoch: state.epoch, after, done, failures: 0, nextAt: deps.now };
}

/**
 * Waiting for new mail on behalf of a device (Ping, and Sync with `Wait` or
 * `HeartbeatInterval`).
 *
 * The device sends a request and expects no answer until something changes or
 * its interval runs out. That is how a phone gets mail "pushed" over plain
 * HTTP.
 *
 * The wait runs in the Worker, not in the mailbox's Durable Object. A Durable
 * Object is billed for every second a request stays open inside it, so holding
 * the request there would cost a full object-second per waiting phone, around
 * the clock. Instead:
 *
 * - the Worker opens a WebSocket to the mailbox object, which accepts it with
 *   the hibernation API. An idle socket costs nothing, and the object sends
 *   one byte down it whenever mail changes (`MailboxDO.fetch`);
 * - as a backstop the Worker also asks the object "anything for this device?"
 *   at a slow interval, which catches anything the signal missed. If the
 *   socket cannot be opened, the same check runs more often and is the whole
 *   mechanism.
 *
 * The credential is checked again once a minute, so a revoked app password
 * stops a waiting request instead of being answered up to a quarter of an
 * hour later.
 */

import type { ChangeCheck } from "../../durableObject/eas-commands";
import type { EasContext } from "./context";

/** Longest a device may ask to wait, in seconds. Longer requests are told this limit. */
export const EAS_MAX_WAIT_SECONDS = 900;
/** Shortest heartbeat accepted, in seconds. */
export const EAS_MIN_WAIT_SECONDS = 60;

/** Backstop check interval while the change signal is connected. */
const SIGNALLED_CHECK_MS = 120_000;
/** Check interval when there is no change signal. */
const POLL_CHECK_MS = 15_000;
/** After a signal, changes that arrive together are picked up in one check. */
const SETTLE_MS = 400;
const REVALIDATE_MS = 60_000;

/** A live connection to the mailbox that reports "something changed". */
export interface ChangeSignal {
	/** Resolves `true` when a change is signalled, `false` after `ms` or once the connection is gone. */
	next(ms: number): Promise<boolean>;
	/** False once the connection has closed; the caller then polls. */
	readonly open: boolean;
	close(): void;
}

export interface WaitOutcome extends ChangeCheck {
	/** The credential stopped being valid while waiting. */
	revoked: boolean;
}

/**
 * Wait until one of `folders` has something for the device, a folder turns
 * out to be gone, the credential is revoked, or `seconds` pass.
 */
export async function waitForChanges(ctx: EasContext, folders: string[], seconds: number): Promise<WaitOutcome> {
	const none: WaitOutcome = { changed: [], missing: [], revoked: false };
	const deadline = ctx.now() + Math.min(Math.max(seconds, 0), EAS_MAX_WAIT_SECONDS) * 1000;
	let signal: ChangeSignal | null = null;
	try {
		signal = ctx.subscribe ? await ctx.subscribe().catch(() => null) : null;
		let lastValidated = ctx.now();
		for (;;) {
			// Checked first, and after the signal is connected, so a change that
			// landed in between is not missed.
			const check = await ctx.stub.easCheckChanges(ctx.deviceKey, folders, ctx.now());
			if (check.changed.length > 0 || check.missing.length > 0) return { ...check, revoked: false };

			const remaining = deadline - ctx.now();
			if (remaining <= 0) return none;
			if (ctx.now() - lastValidated >= REVALIDATE_MS) {
				// A check that cannot be made counts as a failed one: the device
				// signs in again on its next request.
				const valid = await ctx.revalidate().catch(() => false);
				if (!valid) return { ...none, revoked: true };
				lastValidated = ctx.now();
			}
			const live = signal?.open === true;
			const step = Math.min(remaining, live ? SIGNALLED_CHECK_MS : POLL_CHECK_MS, REVALIDATE_MS);
			if (live) {
				if (await signal!.next(step)) await ctx.sleep(Math.min(SETTLE_MS, Math.max(deadline - ctx.now(), 0)));
			} else {
				await ctx.sleep(step);
			}
		}
	} catch (e) {
		// A failed check must not turn a quiet wait into an error the device
		// shows. Answer "nothing changed"; the device asks again.
		console.error("ActiveSync wait ended early:", (e as Error).message);
		return none;
	} finally {
		signal?.close();
	}
}

/**
 * Open the change signal: a WebSocket to the mailbox object. Null when the
 * object refuses (too many watchers) or the upgrade fails.
 */
export async function openChangeSignal(stub: { fetch(request: Request): Promise<Response> }): Promise<ChangeSignal | null> {
	const response = await stub.fetch(new Request("https://mailbox/eas/watch", { headers: { Upgrade: "websocket" } }));
	const socket = (response as Response & { webSocket?: WebSocket | null }).webSocket;
	if (response.status !== 101 || !socket) return null;
	socket.accept();

	let open = true;
	let pending = false;
	let wake: (() => void) | null = null;
	const fire = () => {
		const w = wake;
		wake = null;
		w?.();
	};
	socket.addEventListener("message", () => {
		pending = true;
		fire();
	});
	const closed = () => {
		open = false;
		fire();
	};
	socket.addEventListener("close", closed);
	socket.addEventListener("error", closed);

	return {
		get open() {
			return open;
		},
		async next(ms: number): Promise<boolean> {
			if (!pending && open) {
				await new Promise<void>((resolve) => {
					const timer = setTimeout(resolve, ms);
					wake = () => {
						clearTimeout(timer);
						resolve();
					};
				});
				wake = null;
			}
			const had = pending;
			pending = false;
			return had;
		},
		close() {
			open = false;
			try {
				socket.close(1000, "done");
			} catch {
				/* already closed */
			}
		},
	};
}

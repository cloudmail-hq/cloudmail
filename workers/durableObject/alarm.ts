/**
 * Setting the mailbox's one alarm.
 *
 * A Durable Object has a single alarm, shared here by snoozes, scheduled
 * sends, reminders, imports and the AI queues. Every caller wants the same
 * rule: set the alarm when none is recorded, or when the new time is earlier
 * than the recorded one, so a far-off snooze never pushes back a send that is
 * due in a minute.
 *
 * That rule alone leaves two ways for a mailbox to stop doing timed work:
 *
 * - A recorded alarm time that is already in the past, and that the platform
 *   is not going to deliver, is "earlier" than every new request, so nothing
 *   ever replaces it. Seen in local development after the server had been
 *   down past an alarm time.
 * - No alarm at all while work is waiting. The platform clears an alarm whose
 *   handler failed through all its retries, and nothing sets one again until
 *   something new is scheduled.
 *
 * So a recorded alarm that is well overdue is treated as absent, here and
 * once when the mailbox object starts ({@link checkAlarmAtStart}), and at
 * start a missing alarm is set again when a deadline is waiting. Both are
 * called a rescue below.
 *
 * ## Why a rescue cannot send twice
 *
 * It only ever sets the alarm. What the handler then does is decided by the
 * rows it finds: a scheduled send is claimed (`sending`) in one statement
 * before the provider is called and is never taken again, so one more run of
 * the handler, or one run beside a slow delivery, sends nothing more. The
 * platform does not run two handlers of one object at the same time.
 *
 * ## Why a rescue cannot loop
 *
 * A new alarm gets a new run and a new set of platform retries. A handler
 * that fails every time (a message that crashes it, a limit it always hits)
 * would otherwise be rescued again and again, each time for seven more runs,
 * where the platform had deliberately given up. So rescues are counted in
 * storage and spaced out: the first at once, then no sooner than 5, 10, 20
 * minutes and so on after the one before, up to {@link RESCUE_MAX_WAIT_MS}.
 * A rescue that has to wait is not skipped: the alarm is set for the moment
 * it becomes due, so a mailbox whose fault has been fixed starts again by
 * itself and does not depend on someone opening it at the right time.
 * Spacing holds back rescues only. A call that schedules new work for an
 * earlier time gets that time, as it would with no alarm recorded. The
 * count is cleared when a run of the handler reaches its end
 * ({@link alarmRunCompleted}), and it does not carry over to another version
 * of the app: after an update the first rescue is immediate again, since the
 * update may be what fixes the handler.
 *
 * ## A handler that fails every time
 *
 * What happens depends on whether a start gets to see the alarm overdue:
 *
 * - The platform retries a failed alarm six times, about two minutes of
 *   waiting in all, and each retry starts the object if the failure took it
 *   down. If the failing runs are slow (half a minute or more each), the
 *   alarm is over five minutes late by the last start, a rescue is scheduled,
 *   and the mailbox keeps trying at the spaced-out times above, for as long
 *   as it takes: at most about one round of retries every six hours.
 * - If the runs fail fast, the platform gives up before any start sees the
 *   alarm as overdue, and clears it. The mailbox then waits for its next
 *   start (any request, or the daily retention pass over every mailbox),
 *   where the start check finds work overdue with no alarm and rescues it.
 *
 * Either way the number of runs is bounded and the mailbox comes back once
 * the fault is gone; the second case can take up to a day with no visitor.
 *
 * ## One at a time
 *
 * Reading the alarm and then writing it are two steps, and callers do not
 * always wait for each other (a summary and an index entry are queued side by
 * side). Every function here runs in a per-object queue, so a later time can
 * never be written over an earlier one that was read at the same moment.
 */

import { APP_VERSION } from "../../shared/app-version";

/**
 * How far in the past a recorded alarm must be before it is given up on.
 *
 * While the platform retries a failed handler the recorded time stays where
 * it was, in the past. Counted retries wait 2 s, doubling, six times: about
 * two minutes, plus however long each run took. Five minutes leaves a normal
 * retry and a late delivery alone. It does not cover every case (slow runs,
 * failures the platform does not count), which is what the spacing of
 * rescues is for.
 */
export const STALE_ALARM_MS = 5 * 60_000;

/** A rescued alarm had work waiting, so its replacement runs this soon. */
export const STALE_ALARM_RERUN_MS = 1000;

/** The longest wait between two rescues of a mailbox whose handler never completes. */
export const RESCUE_MAX_WAIT_MS = 6 * 60 * 60_000;

/** Storage key: how many rescues since the handler last completed, and when the last one was. */
export const ALARM_RESCUE_KEY = "alarm:rescue";

interface RescueState {
	count: number;
	at: number;
	/** The app version that counted them. */
	version?: string;
}

function isStale(existing: number | null, now: number): existing is number {
	return existing !== null && existing < now - STALE_ALARM_MS;
}

/**
 * The time to set the alarm to, or null to keep the recorded one.
 *
 * `existing` is what `getAlarm()` returned, `when` the time the caller wants.
 * `rescueAt` is the earliest moment a rescue may run (now, unless rescues are
 * being spaced out). Pure, so the rule can be tested without a clock.
 */
export function alarmTimeToSet(existing: number | null, when: number, now: number, rescueAt = now): number | null {
	if (existing === null) return when;
	if (isStale(existing, now)) {
		// Overdue and not delivered. Whatever it was set for is still waiting, so
		// run at the next rescue even when this caller asked for a later time;
		// the handler sets the alarm again for whatever is left. A caller that
		// wants an earlier time gets it: that is new work being scheduled, which
		// spacing does not hold back.
		return Math.min(when, rescueAlarmTime(rescueAt, now));
	}
	return when < existing ? when : null;
}

/** The alarm time for a rescue that may run from `rescueAt`. */
function rescueAlarmTime(rescueAt: number, now: number): number {
	return Math.max(rescueAt, now) + STALE_ALARM_RERUN_MS;
}

/** How long after rescue number `count` the next one must wait. */
export function rescueWaitMs(count: number): number {
	if (count <= 0) return 0;
	return Math.min(STALE_ALARM_MS * 2 ** Math.min(count - 1, 20), RESCUE_MAX_WAIT_MS);
}

async function rescueState(ctx: DurableObjectState): Promise<RescueState | null> {
	const state = await ctx.storage.get<RescueState>(ALARM_RESCUE_KEY);
	if (!state || !Number.isFinite(state.count) || !Number.isFinite(state.at)) return null;
	// Counted by another version of the app: start again.
	return state.version === APP_VERSION ? state : null;
}

/**
 * The earliest moment the next rescue may run, and how many there have been.
 * Never further off than the longest wait, whatever is stored (a clock that
 * moved, a damaged entry). Reads only.
 */
async function nextRescue(ctx: DurableObjectState, now: number): Promise<{ at: number; count: number }> {
	const state = await rescueState(ctx);
	if (!state) return { at: now, count: 0 };
	// The last rescue has not had its turn yet: something else ran first
	// (new work scheduled for sooner). It is the same rescue, still to come,
	// so its slot is used again and it is not counted a second time.
	if (state.at > now) return { at: Math.min(state.at, now + RESCUE_MAX_WAIT_MS), count: state.count - 1 };
	const due = state.at + rescueWaitMs(state.count);
	return { at: Math.max(now, Math.min(due, now + RESCUE_MAX_WAIT_MS)), count: state.count };
}

/** Count a rescue whose alarm is set for `at`. */
async function recordRescue(ctx: DurableObjectState, count: number, at: number): Promise<void> {
	await ctx.storage.put(ALARM_RESCUE_KEY, { count: count + 1, at, version: APP_VERSION } satisfies RescueState);
}

function logRescue(what: string, at: number, now: number): void {
	const wait = at - now;
	console.warn(`alarm: ${what}; set a new one${wait > STALE_ALARM_RERUN_MS ? ` for ${Math.ceil(wait / 60_000)} min from now, after earlier ones did not finish` : ""}`);
}

const queues = new WeakMap<object, Promise<unknown>>();

/** Run `fn` after everything queued before it for this object. */
function inTurn<T>(ctx: DurableObjectState, fn: () => Promise<T>): Promise<T> {
	const before = queues.get(ctx) ?? Promise.resolve();
	const run = before.then(fn, fn);
	queues.set(
		ctx,
		run.catch(() => {}),
	);
	return run;
}

/** Point the alarm at `when` unless one is already due sooner. Replaces an alarm that is long overdue. */
export function armAlarm(ctx: DurableObjectState, when: number, now = Date.now()): Promise<void> {
	return inTurn(ctx, async () => {
		const existing = await ctx.storage.getAlarm();
		if (!isStale(existing, now)) {
			const at = alarmTimeToSet(existing, when, now);
			if (at !== null) await ctx.storage.setAlarm(at);
			return;
		}
		const rescue = await nextRescue(ctx, now);
		const at = alarmTimeToSet(existing, when, now, rescue.at) ?? rescueAlarmTime(rescue.at, now);
		// Counted as a rescue only when it is one: the caller's own, earlier
		// time is ordinary scheduling.
		if (at === rescueAlarmTime(rescue.at, now)) {
			logRescue(`the recorded alarm was ${Math.round((now - existing) / 60_000)} min overdue and not delivered`, at, now);
			await recordRescue(ctx, rescue.count, rescue.at);
		}
		await ctx.storage.setAlarm(at);
	});
}

/**
 * Called once when the mailbox object starts, so a mailbox that is only read,
 * and so never schedules anything, still gets its timed work back.
 *
 * `nextDeadline` gives the earliest waiting deadline (or null); it is asked
 * only when no alarm is recorded. It covers what the caller knows how to
 * look for (for a mailbox: scheduled sends, snoozes, reminders, summaries),
 * not every queue the handler drains. Returns what was done.
 */
export function checkAlarmAtStart(
	ctx: DurableObjectState,
	nextDeadline: () => number | null,
	now = Date.now(),
): Promise<"kept" | "replaced" | "set"> {
	return inTurn(ctx, async () => {
		const existing = await ctx.storage.getAlarm();
		if (existing !== null && !isStale(existing, now)) {
			// A rescue that an earlier version of the app set for later. The
			// update may be what fixes the handler, so it runs now instead of
			// waiting out spacing that was earned by the old code.
			if (existing > now + STALE_ALARM_RERUN_MS) {
				const stored = await ctx.storage.get<RescueState>(ALARM_RESCUE_KEY);
				if (stored && stored.version !== APP_VERSION && existing === stored.at + STALE_ALARM_RERUN_MS) {
					console.warn("alarm: a rescue set by an earlier version was waiting; running it now");
					await recordRescue(ctx, 0, now);
					await ctx.storage.setAlarm(now + STALE_ALARM_RERUN_MS);
					return "replaced";
				}
			}
			return "kept";
		}

		const deadline = existing === null ? nextDeadline() : null;
		if (existing === null && deadline === null) return "kept";

		// A deadline still ahead with no alarm: nothing was missed yet, and
		// setting the alarm for it is what any scheduling call would do.
		if (existing === null && deadline !== null && deadline > now) {
			await ctx.storage.setAlarm(deadline);
			return "set";
		}

		const rescue = await nextRescue(ctx, now);
		const at = rescueAlarmTime(rescue.at, now);
		logRescue(
			existing !== null
				? `the recorded alarm was ${Math.round((now - existing) / 60_000)} min overdue and not delivered`
				: "work is overdue and no alarm is set",
			at,
			now,
		);
		await recordRescue(ctx, rescue.count, rescue.at);
		await ctx.storage.setAlarm(at);
		return existing !== null ? "replaced" : "set";
	});
}

/**
 * The handler reached its end, so the mailbox's timed work is running again:
 * forget earlier rescues. Called at the end of every alarm run.
 */
export function alarmRunCompleted(ctx: DurableObjectState): Promise<void> {
	return inTurn(ctx, async () => {
		if ((await ctx.storage.get(ALARM_RESCUE_KEY)) !== undefined) await ctx.storage.delete(ALARM_RESCUE_KEY);
	});
}

/**
 * Remember the alarm that is set now, for work that clears it and may fail.
 * The returned function sets it again. The alarm run itself is the only one
 * that knows every kind of waiting work (imports and rule jobs too), so the
 * alarm from before is the one to give back, not a deadline worked out anew.
 */
export async function keepAlarm(ctx: DurableObjectState): Promise<() => Promise<void>> {
	const before = await ctx.storage.getAlarm().catch(() => null);
	return async () => {
		if (before !== null) await armAlarm(ctx, Math.max(before, Date.now() + STALE_ALARM_RERUN_MS));
	};
}

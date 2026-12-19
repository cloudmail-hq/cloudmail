/**
 * Event rules: rules whose trigger is an event on mail this mailbox sent
 * (sent, bounced, first opened, follow-up due). They can only notify, so all
 * they do here is record notify jobs, which the mailbox's job runner hands to
 * each connection's ConnectorDO as for incoming mail.
 *
 * Sent, bounced and opened come from the delivery ledger through a cursor of
 * their own (`rules:ledger-cursor`). The cursor exists only while the mailbox
 * has an enabled event rule; it starts at the newest row when the first one
 * appears, so a new rule never replays history, and it is dropped when the
 * last one goes. A mailbox with no event rules reads nothing.
 *
 * Follow-up due comes from the follow-up alarm, which hands over the
 * reminders it fired (see ./followups.ts).
 */

import { evaluateRules, isEventTrigger, prepareRuleMessage, type Rule, type RuleEventTrigger } from "../../shared/rules";
import * as automationJobs from "./automation-jobs";
import * as rules from "./rules";
import { ruleMessageForEmail } from "./rules-preview";

export const RULES_CURSOR_KEY = "rules:ledger-cursor";

/** Ledger rows read per pass. */
const BATCH = 200;

/** The ledger's event types that start a rule, and the trigger each starts. */
const LEDGER_TRIGGERS: Readonly<Record<string, RuleEventTrigger>> = {
	sent: "sent",
	bounced: "bounced",
	opened: "opened",
};

/**
 * Start the cursor at the newest ledger row when the mailbox has an event
 * rule and no cursor yet. Called when a rule is saved, so the first event
 * after it counts (starting lazily, on the next ledger write, would skip it).
 */
export async function startCursorIfNeeded(ctx: DurableObjectState): Promise<void> {
	if (!eventRules(ctx).some((rule) => rule.trigger !== "followup_due")) return;
	if ((await ctx.storage.get(RULES_CURSOR_KEY)) !== undefined) return;
	const newest = ctx.storage.sql.exec(`SELECT COALESCE(MAX(id), 0) AS id FROM delivery_events`).toArray()[0] as { id: number };
	await ctx.storage.put(RULES_CURSOR_KEY, Number(newest.id));
}

/**
 * The event an event job was queued for, from its id's scope
 * (`<email>:notify:<target>:<event>[:<recipient>]`), and for a bounce the
 * recipient that bounced. Null for a job about incoming mail.
 */
export function eventFromJobId(id: string): { event: RuleEventTrigger; recipient: string | null } | null {
	const parts = id.split(":");
	if (parts.length < 4 || parts[1] !== "notify") return null;
	const event = parts[3] as RuleEventTrigger;
	if (!isEventTrigger(event)) return null;
	const rest = parts.slice(4).join(":");
	return { event, recipient: event === "bounced" && rest.includes("@") ? rest : null };
}

/** Enabled rules with an event trigger. */
export function eventRules(ctx: DurableObjectState): Rule[] {
	return rules.getEnabledRules(ctx).filter((rule) => isEventTrigger(rule.trigger));
}

/** Run `rulesForEvent` on one message and record its notify jobs. Returns jobs written. */
function applyRules(
	ctx: DurableObjectState,
	eventRulesList: Rule[],
	emailId: string,
	event: RuleEventTrigger,
	scope: string,
	mailbox: string | null,
	now: number,
): number {
	const relevant = eventRulesList.filter((rule) => rule.trigger === event);
	if (relevant.length === 0) return 0;
	const found = ruleMessageForEmail(ctx, emailId, mailbox);
	if (!found) return 0;
	const outcome = evaluateRules(relevant, prepareRuleMessage({ ...found.message, event }));
	const jobs = outcome.jobs.filter((job) => job.type === "notify").map((job) => ({ kind: "notify" as const, target: job.target, ruleId: job.ruleId }));
	if (jobs.length === 0) return 0;
	const written = automationJobs.writeJobs(ctx, emailId, jobs, now, scope);
	if (written > 0) {
		const runs = outcome.matchedRuleIds.map((ruleId) => ({ ruleId, actions: jobs.filter((j) => j.ruleId === ruleId).map((j) => `notify:${j.target}`) }));
		rules.recordRuleRuns(ctx, runs, { id: emailId, subject: found.subject, sender: found.sender }, now);
	}
	return written;
}

/**
 * Read new ledger rows and run the event rules on them. Returns the notify
 * jobs written (the caller starts the job runner when there are any).
 */
export async function runLedgerRules(ctx: DurableObjectState, mailbox: string | null, now: number = Date.now()): Promise<number> {
	const list = eventRules(ctx).filter((rule) => rule.trigger !== "followup_due");
	if (list.length === 0) {
		if ((await ctx.storage.get(RULES_CURSOR_KEY)) !== undefined) await ctx.storage.delete(RULES_CURSOR_KEY);
		return 0;
	}
	let cursor = (await ctx.storage.get<number>(RULES_CURSOR_KEY)) ?? null;
	if (cursor === null) {
		// Normally started when the rule was saved (startCursorIfNeeded). If it
		// is missing anyway, start from now: never replay history.
		const newest = ctx.storage.sql.exec(`SELECT COALESCE(MAX(id), 0) AS id FROM delivery_events`).toArray()[0] as { id: number };
		await ctx.storage.put(RULES_CURSOR_KEY, Number(newest.id));
		return 0;
	}
	let written = 0;
	for (;;) {
		const rows = ctx.storage.sql
			.exec(
				`SELECT id, email_id, event_type, recipient FROM delivery_events
				  WHERE id > ?1 AND event_type IN ('sent', 'bounced', 'opened')
				  ORDER BY id ASC LIMIT ?2`,
				cursor,
				BATCH,
			)
			.toArray() as { id: number; email_id: string; event_type: string; recipient: string | null }[];
		if (rows.length === 0) break;
		for (const row of rows) {
			const event = LEDGER_TRIGGERS[row.event_type];
			if (!event) continue;
			if (event === "opened") {
				// The first open only: a message opened ten times notifies once.
				const earlier = ctx.storage.sql
					.exec(`SELECT 1 FROM delivery_events WHERE email_id = ?1 AND event_type = 'opened' AND id < ?2 LIMIT 1`, row.email_id, row.id)
					.toArray();
				if (earlier.length > 0) continue;
			}
			// Sent and opened happen once per message; a bounce once per recipient
			// (the DSN and the provider may both report one bounce).
			const bounced = (row.recipient ?? "").trim().toLowerCase();
			const scope = event === "bounced" ? `bounced:${bounced.includes("@") ? bounced : `row${row.id}`}` : event;
			written += applyRules(ctx, list, row.email_id, event, scope, mailbox, now);
		}
		cursor = Number(rows[rows.length - 1].id);
		await ctx.storage.put(RULES_CURSOR_KEY, cursor);
		if (rows.length < BATCH) break;
	}
	return written;
}

/** Run `followup_due` rules on reminders that just fired. Returns jobs written. */
export function runFollowupRules(
	ctx: DurableObjectState,
	mailbox: string | null,
	fired: readonly { emailId: string; dueAt: string }[],
	now: number = Date.now(),
): number {
	if (fired.length === 0) return 0;
	const list = eventRules(ctx).filter((rule) => rule.trigger === "followup_due");
	if (list.length === 0) return 0;
	let written = 0;
	// A reminder set again fires again: scope by its due time, one firing's identity.
	for (const reminder of fired) {
		written += applyRules(ctx, list, reminder.emailId, "followup_due", `followup_due:${reminder.dueAt.replace(/\D/g, "")}`, mailbox, now);
	}
	return written;
}

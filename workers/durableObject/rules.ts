/**
 * Storage for inbound filter rules, and for the two smaller pieces of inbound
 * state that shape delivery: muted conversations and the auto-reply log.
 *
 * The interesting logic — what a rule matches and what it does — lives in
 * `shared/rules.ts` and is pure. This module only reads and writes rows, plus
 * the one thing that genuinely needs storage: deciding whether an auto-reply
 * has already gone to this correspondent recently.
 *
 * Plain functions over `DurableObjectState`, matching ./bulk.ts and
 * ./features.ts. `MailboxDO` keeps thin delegating methods because only class
 * methods are reachable over RPC.
 */

import {
	MAX_RULE_CLAUSES,
	MAX_RULE_HEAVY_CONDITIONS,
	MAX_RULE_UNLESS,
	MAX_RULE_VALUE_LENGTH,
	MAX_RULES,
	RULE_TRIGGERS,
	heavyConditionCount,
	validateAction,
	validateCondition,
	validateTriggerActions,
	type Rule,
	type RuleAction,
	type RuleCondition,
	type RuleTrigger,
} from "../../shared/rules";

interface RuleRow {
	id: string;
	name: string;
	enabled: number;
	sort_order: number;
	match_type: string;
	conditions: string;
	actions: string;
	stop_processing: number;
	created_at: string;
	updated_at: string;
	/** From `rule_meta` (migration 59); null for a rule written before it. */
	trigger?: string | null;
	unless_json?: string | null;
}

export class RuleLimitError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "RuleLimitError";
	}
}

/**
 * Parse a stored rule.
 *
 * A rule whose JSON no longer parses is returned disabled with no clauses
 * rather than thrown away: dropping it silently would make a mailbox's mail
 * quietly stop being filed, while a visible dead rule can be fixed.
 */
function toRule(row: RuleRow): Rule {
	let conditions: RuleCondition[] = [];
	let actions: RuleAction[] = [];
	let corrupt = false;

	try {
		const parsed = JSON.parse(row.conditions);
		if (Array.isArray(parsed)) conditions = parsed;
		else corrupt = true;
	} catch {
		corrupt = true;
	}

	try {
		const parsed = JSON.parse(row.actions);
		if (Array.isArray(parsed)) actions = parsed;
		else corrupt = true;
	} catch {
		corrupt = true;
	}

	let unless: RuleCondition[] = [];
	if (row.unless_json) {
		try {
			const parsed = JSON.parse(row.unless_json);
			if (Array.isArray(parsed)) unless = parsed;
			else corrupt = true;
		} catch {
			corrupt = true;
		}
	}
	const trigger: RuleTrigger = RULE_TRIGGERS.includes(row.trigger as RuleTrigger) ? (row.trigger as RuleTrigger) : "received";

	return {
		id: row.id,
		name: row.name,
		enabled: !corrupt && row.enabled === 1,
		sort_order: row.sort_order,
		match_type: row.match_type === "any" ? "any" : "all",
		conditions,
		actions,
		stop_processing: row.stop_processing === 1,
		trigger,
		unless,
	};
}

const RULE_COLUMNS = `r.id, r.name, r.enabled, r.sort_order, r.match_type, r.conditions, r.actions,
			        r.stop_processing, r.created_at, r.updated_at, m.trigger, m.unless_json`;

export function getRules(ctx: DurableObjectState): Rule[] {
	const rows = ctx.storage.sql
		.exec(
			`SELECT ${RULE_COLUMNS}
			   FROM rules r LEFT JOIN rule_meta m ON m.rule_id = r.id
			  ORDER BY r.sort_order ASC, r.created_at ASC`,
		)
		.toArray() as unknown as RuleRow[];

	return rows.map(toRule);
}

/** Only the rules worth evaluating on an inbound message. */
export function getEnabledRules(ctx: DurableObjectState): Rule[] {
	return getRules(ctx).filter(
		(rule) => rule.enabled && rule.conditions.length > 0,
	);
}

export function getRule(ctx: DurableObjectState, id: string): Rule | null {
	const rows = ctx.storage.sql
		.exec(
			`SELECT ${RULE_COLUMNS}
			   FROM rules r LEFT JOIN rule_meta m ON m.rule_id = r.id WHERE r.id = ?`,
			id,
		)
		.toArray() as unknown as RuleRow[];

	return rows.length > 0 ? toRule(rows[0]) : null;
}

/**
 * Reject clause lists that would make inbound evaluation unbounded.
 *
 * Rules run on the delivery path, so a mailbox with a thousand rules each
 * carrying a megabyte of pattern would turn every inbound message into a
 * timeout. These limits are far above real usage.
 */
function assertClausesWithinLimits(
	conditions: RuleCondition[],
	actions: RuleAction[],
	unless: RuleCondition[] = [],
): void {
	if (unless.length > MAX_RULE_UNLESS) {
		throw new RuleLimitError(`A rule may have at most ${MAX_RULE_UNLESS} unless conditions`);
	}
	for (const condition of [...conditions, ...unless]) {
		const problem = validateCondition(condition);
		if (problem) throw new RuleLimitError(problem);
	}
	for (const action of actions) {
		const problem = validateAction(action);
		if (problem) throw new RuleLimitError(problem);
	}
	if (conditions.length > MAX_RULE_CLAUSES) {
		throw new RuleLimitError(
			`A rule may have at most ${MAX_RULE_CLAUSES} conditions`,
		);
	}
	if (actions.length > MAX_RULE_CLAUSES) {
		throw new RuleLimitError(
			`A rule may have at most ${MAX_RULE_CLAUSES} actions`,
		);
	}
	for (const condition of conditions) {
		if ((condition.value ?? "").length > MAX_RULE_VALUE_LENGTH) {
			throw new RuleLimitError(
				`Condition values are limited to ${MAX_RULE_VALUE_LENGTH} characters`,
			);
		}
	}
}

export interface RuleInput {
	name: string;
	enabled?: boolean;
	match_type?: "all" | "any";
	conditions: RuleCondition[];
	actions: RuleAction[];
	stop_processing?: boolean;
	sort_order?: number;
	trigger?: RuleTrigger;
	unless?: RuleCondition[];
}

/**
 * Body and header conditions across the mailbox's rules, with `replacing`
 * swapped for `next`, must stay within {@link MAX_RULE_HEAVY_CONDITIONS}.
 */
function assertHeavyWithinLimit(ctx: DurableObjectState, next: Pick<Rule, "conditions" | "unless">, replacing?: string): void {
	const others = getRules(ctx).filter((rule) => rule.id !== replacing);
	if (heavyConditionCount([...others, next]) > MAX_RULE_HEAVY_CONDITIONS) {
		throw new RuleLimitError(
			`A mailbox's rules may have at most ${MAX_RULE_HEAVY_CONDITIONS} body or header conditions in total`,
		);
	}
}

function writeMeta(ctx: DurableObjectState, id: string, trigger: RuleTrigger, unless: RuleCondition[]): void {
	ctx.storage.sql.exec(
		`INSERT INTO rule_meta (rule_id, trigger, unless_json) VALUES (?1, ?2, ?3)
		 ON CONFLICT(rule_id) DO UPDATE SET trigger = ?2, unless_json = ?3`,
		id,
		trigger,
		JSON.stringify(unless),
	);
}

export function createRule(ctx: DurableObjectState, input: RuleInput): Rule {
	const count = (
		ctx.storage.sql.exec(`SELECT COUNT(*) AS n FROM rules`).one() as {
			n: number;
		}
	).n;
	if (count >= MAX_RULES) {
		throw new RuleLimitError(`A mailbox may have at most ${MAX_RULES} rules`);
	}
	assertClausesWithinLimits(input.conditions, input.actions, input.unless ?? []);
	assertHeavyWithinLimit(ctx, { conditions: input.conditions, unless: input.unless ?? [] });
	const pairing = validateTriggerActions(input.trigger ?? "received", input.actions);
	if (pairing) throw new RuleLimitError(pairing);

	const id = crypto.randomUUID();
	// New rules land at the end of the list, which is where someone adding one
	// expects it: existing behaviour keeps precedence.
	const nextOrder =
		input.sort_order ??
		((
			ctx.storage.sql
				.exec(`SELECT COALESCE(MAX(sort_order), -1) AS m FROM rules`)
				.one() as { m: number }
		).m +
			1);

	ctx.storage.sql.exec(
		`INSERT INTO rules (id, name, enabled, sort_order, match_type, conditions,
		                    actions, stop_processing)
		 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
		id,
		input.name.trim() || "Untitled rule",
		input.enabled === false ? 0 : 1,
		nextOrder,
		input.match_type === "any" ? "any" : "all",
		JSON.stringify(input.conditions),
		JSON.stringify(input.actions),
		input.stop_processing ? 1 : 0,
	);
	writeMeta(ctx, id, input.trigger ?? "received", input.unless ?? []);

	const created = getRule(ctx, id);
	if (!created) throw new Error("createRule: row vanished after insert");
	return created;
}

export function updateRule(
	ctx: DurableObjectState,
	id: string,
	patch: Partial<RuleInput>,
): Rule | null {
	const current = getRule(ctx, id);
	if (!current) return null;
	if (patch.trigger !== undefined || patch.actions) {
		const pairing = validateTriggerActions(patch.trigger ?? current.trigger ?? "received", patch.actions ?? current.actions);
		if (pairing) throw new RuleLimitError(pairing);
	}
	if (patch.conditions || patch.actions || patch.unless) {
		assertClausesWithinLimits(patch.conditions ?? [], patch.actions ?? [], patch.unless ?? []);
		assertHeavyWithinLimit(
			ctx,
			{ conditions: patch.conditions ?? current.conditions, unless: patch.unless ?? current.unless ?? [] },
			id,
		);
	}
	if (patch.trigger !== undefined || patch.unless !== undefined) {
		writeMeta(ctx, id, patch.trigger ?? current.trigger ?? "received", patch.unless ?? current.unless ?? []);
	}

	const assignments: string[] = [];
	const values: (string | number)[] = [];
	const set = (column: string, value: string | number) => {
		assignments.push(`${column} = ?${values.length + 1}`);
		values.push(value);
	};

	if (patch.name !== undefined) set("name", patch.name.trim() || "Untitled rule");
	if (patch.enabled !== undefined) set("enabled", patch.enabled ? 1 : 0);
	if (patch.match_type !== undefined) {
		set("match_type", patch.match_type === "any" ? "any" : "all");
	}
	if (patch.conditions !== undefined) {
		set("conditions", JSON.stringify(patch.conditions));
	}
	if (patch.actions !== undefined) set("actions", JSON.stringify(patch.actions));
	if (patch.stop_processing !== undefined) {
		set("stop_processing", patch.stop_processing ? 1 : 0);
	}
	if (patch.sort_order !== undefined) set("sort_order", patch.sort_order);

	if (assignments.length > 0) {
		assignments.push(`updated_at = datetime('now')`);
		ctx.storage.sql.exec(
			`UPDATE rules SET ${assignments.join(", ")} WHERE id = ?${values.length + 1}`,
			...values,
			id,
		);
	}

	return getRule(ctx, id);
}

export function deleteRule(ctx: DurableObjectState, id: string): boolean {
	const deleted = ctx.storage.sql.exec(`DELETE FROM rules WHERE id = ?`, id).rowsWritten > 0;
	ctx.storage.sql.exec(`DELETE FROM rule_meta WHERE rule_id = ?`, id);
	return deleted;
}

// ── Rule runs ──────────────────────────────────────────────────────

/** Matches kept per mailbox, newest first. */
export const RULE_RUNS_KEPT = 200;

export interface RuleRun {
	ruleId: string;
	emailId: string;
	subject: string | null;
	sender: string | null;
	/** What the rule asked for, as action types (with targets for jobs). */
	actions: string[];
	at: string;
}

/**
 * Record which rules matched a stored message. Called inside the insert's
 * transaction. Only matches are kept: recording every non-match would write a
 * row per rule per message. "Why didn't it fire" is answered by `rule test`.
 */
export function recordRuleRuns(
	ctx: DurableObjectState,
	runs: { ruleId: string; actions: string[] }[],
	email: { id: string; subject: string | null; sender: string | null },
	now: number,
): void {
	if (runs.length === 0) return;
	for (const run of runs.slice(0, MAX_RULES)) {
		ctx.storage.sql.exec(
			`INSERT INTO rule_runs (rule_id, email_id, subject, sender, actions_json, at) VALUES (?, ?, ?, ?, ?, ?)`,
			run.ruleId,
			email.id,
			(email.subject ?? "").slice(0, 200),
			email.sender,
			JSON.stringify(run.actions.slice(0, MAX_RULE_CLAUSES)),
			now,
		);
	}
	ctx.storage.sql.exec(
		`DELETE FROM rule_runs WHERE id <= (SELECT id FROM rule_runs ORDER BY id DESC LIMIT 1 OFFSET ?)`,
		RULE_RUNS_KEPT,
	);
}

export function listRuleRuns(ctx: DurableObjectState, ruleId: string, limit = 50): RuleRun[] {
	const rows = ctx.storage.sql
		.exec(
			`SELECT rule_id, email_id, subject, sender, actions_json, at FROM rule_runs
			  WHERE rule_id = ? ORDER BY id DESC LIMIT ?`,
			ruleId,
			Math.min(Math.max(Math.floor(limit) || 50, 1), RULE_RUNS_KEPT),
		)
		.toArray() as { rule_id: string; email_id: string; subject: string | null; sender: string | null; actions_json: string; at: number }[];
	return rows.map((row) => {
		let actions: string[] = [];
		try {
			const parsed = JSON.parse(row.actions_json);
			if (Array.isArray(parsed)) actions = parsed.map(String);
		} catch {
			// a damaged row still says that the rule matched
		}
		return {
			ruleId: row.rule_id,
			emailId: row.email_id,
			subject: row.subject,
			sender: row.sender,
			actions,
			at: new Date(Number(row.at)).toISOString(),
		};
	});
}

/**
 * Rewrite the order of the whole list.
 *
 * Takes the full id sequence rather than a move instruction so the client can
 * present drag-and-drop without the server having to reason about gaps, and so
 * a stale id simply drops out instead of corrupting the order.
 */
export function reorderRules(ctx: DurableObjectState, ids: unknown): number {
	if (!Array.isArray(ids)) return 0;

	const known = new Set(getRules(ctx).map((rule) => rule.id));
	let order = 0;
	let updated = 0;

	for (const id of ids) {
		if (typeof id !== "string" || !known.has(id)) continue;
		ctx.storage.sql.exec(
			`UPDATE rules SET sort_order = ?1, updated_at = datetime('now') WHERE id = ?2`,
			order,
			id,
		);
		order += 1;
		updated += 1;
	}

	return updated;
}

// ── Muted conversations ────────────────────────────────────────────

export function isThreadMuted(
	ctx: DurableObjectState,
	threadId: string | null | undefined,
): boolean {
	if (!threadId) return false;
	return (
		ctx.storage.sql
			.exec(`SELECT 1 FROM muted_threads WHERE thread_id = ?`, threadId)
			.toArray().length > 0
	);
}

export function muteThread(ctx: DurableObjectState, threadId: string): void {
	ctx.storage.sql.exec(
		`INSERT OR IGNORE INTO muted_threads (thread_id) VALUES (?)`,
		threadId,
	);
}

export function unmuteThread(ctx: DurableObjectState, threadId: string): boolean {
	return (
		ctx.storage.sql.exec(
			`DELETE FROM muted_threads WHERE thread_id = ?`,
			threadId,
		).rowsWritten > 0
	);
}

export function listMutedThreads(ctx: DurableObjectState): string[] {
	return (
		ctx.storage.sql
			.exec(`SELECT thread_id FROM muted_threads ORDER BY created_at DESC`)
			.toArray() as unknown as { thread_id: string }[]
	).map((row) => row.thread_id);
}

// ── Auto-reply bookkeeping ─────────────────────────────────────────

/**
 * How long before the same correspondent may receive another auto-reply.
 *
 * Four days matches what other mail providers use: long enough that a
 * back-and-forth does not generate a wall of identical notices, short enough
 * that someone writing next week still learns you are away.
 */
export const AUTO_REPLY_COOLDOWN_MS = 4 * 24 * 60 * 60 * 1000;

/**
 * Claim the right to auto-reply to an address.
 *
 * Returns true at most once per cooldown window, and records the send in the
 * same call. Doing both together is what stops two messages arriving in the
 * same second from each deciding they are the first.
 */
export function claimAutoReply(
	ctx: DurableObjectState,
	recipient: string,
	now: Date = new Date(),
): boolean {
	const key = recipient.trim().toLowerCase();
	if (!key) return false;

	const rows = ctx.storage.sql
		.exec(
			`SELECT last_sent_at FROM auto_reply_log WHERE recipient = ?`,
			key,
		)
		.toArray() as unknown as { last_sent_at: string }[];

	if (rows.length > 0) {
		const last = Date.parse(rows[0].last_sent_at);
		if (
			Number.isFinite(last) &&
			now.getTime() - last < AUTO_REPLY_COOLDOWN_MS
		) {
			return false;
		}
	}

	ctx.storage.sql.exec(
		`INSERT INTO auto_reply_log (recipient, last_sent_at) VALUES (?1, ?2)
		 ON CONFLICT(recipient) DO UPDATE SET last_sent_at = ?2`,
		key,
		now.toISOString(),
	);

	return true;
}

// ── Rule template replies ──────────────────────────────────────────

/** One template reply per sender per rule in this window. */
export const RULE_REPLY_COOLDOWN_MS = 24 * 60 * 60 * 1000;

/**
 * Claim the right to send a rule's template reply to an address: true at
 * most once per {@link RULE_REPLY_COOLDOWN_MS}, recorded in the same call so
 * two messages at once cannot both win.
 */
export function claimRuleReply(ctx: DurableObjectState, ruleId: string, recipient: string, now: number = Date.now()): boolean {
	const key = recipient.trim().toLowerCase();
	if (!key || !ruleId) return false;
	const row = ctx.storage.sql
		.exec(`SELECT last_sent_at FROM rule_reply_log WHERE rule_id = ? AND recipient = ?`, ruleId, key)
		.toArray()[0] as { last_sent_at: number } | undefined;
	if (row && now - Number(row.last_sent_at) < RULE_REPLY_COOLDOWN_MS) return false;
	ctx.storage.sql.exec(
		`INSERT INTO rule_reply_log (rule_id, recipient, last_sent_at) VALUES (?1, ?2, ?3)
		 ON CONFLICT(rule_id, recipient) DO UPDATE SET last_sent_at = ?3`,
		ruleId,
		key,
		now,
	);
	return true;
}

/** Undo a claim whose send was refused before anything left (see `claimRuleReply`). */
export function releaseRuleReply(ctx: DurableObjectState, ruleId: string, recipient: string): void {
	ctx.storage.sql.exec(`DELETE FROM rule_reply_log WHERE rule_id = ? AND recipient = ?`, ruleId, recipient.trim().toLowerCase());
}

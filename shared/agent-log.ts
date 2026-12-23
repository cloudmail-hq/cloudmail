/**
 * Grouping the agent chat log for display.
 *
 * Every inbound email the agent auto-drafts for appends two messages to the
 * chat: a user-role "[Auto-triggered] New email from …" line and the agent's
 * one-line outcome. On a busy mailbox those pairs buried the actual
 * conversation, rendered as if the operator had typed them. The panel now
 * collapses each consecutive run of them into one quiet summary row
 * ("Agent drafted 3 replies"), which this module computes.
 *
 * The same rows are also the assistant's history. `historyForModel` decides what
 * of them a later turn gets: what the assistant did and said, not the mail itself.
 *
 * Pure and structural (no `ai` import) so it is unit-tested in Node.
 */

export const AUTO_TRIGGER_PREFIX = "[Auto-triggered]";

export interface LogPart {
	type: string;
	text?: string;
}

export interface LogMessage {
	id: string;
	role: string;
	parts: readonly LogPart[];
	metadata?: unknown;
}

/** Kept on both rows of an automatic draft: marks them, and lets a later turn find the email. */
export interface AutoRunMetadata {
	autoRun: { emailId: string };
}

export type AutoOutcome = "drafted" | "blocked" | "handled";

/** One auto-triggered email and what the agent did about it. */
export interface AutoRun<M extends LogMessage = LogMessage> {
	trigger: M;
	replies: M[];
	sender: string | null;
	subject: string | null;
	outcome: AutoOutcome;
}

export type AgentLogItem<M extends LogMessage = LogMessage> =
	| { kind: "message"; message: M }
	| { kind: "auto"; id: string; runs: AutoRun<M>[] };

function firstText(message: LogMessage): string {
	for (const part of message.parts) {
		if (part.type === "text" && typeof part.text === "string" && part.text.trim()) return part.text;
	}
	return "";
}

export function isAutoTrigger(message: LogMessage): boolean {
	return message.role === "user" && firstText(message).trimStart().startsWith(AUTO_TRIGGER_PREFIX);
}

const TRIGGER_RE = /^\s*\[Auto-triggered\]\s*New email from\s+(.+?):\s*"([\s\S]*)"\s*$/;

/** Sender and subject out of the trigger line, when it has the usual shape. */
export function parseTrigger(message: LogMessage): { sender: string | null; subject: string | null } {
	const m = TRIGGER_RE.exec(firstText(message));
	return m ? { sender: m[1]!.trim(), subject: m[2]! } : { sender: null, subject: null };
}

function hasDraftTool(message: LogMessage): boolean {
	return message.parts.some(
		(p) => p.type === "tool-draft_reply" || p.type === "tool-draft_email",
	);
}

/** What the agent's replies to one trigger amount to. */
export function autoOutcome(replies: readonly LogMessage[]): AutoOutcome {
	const text = replies.map(firstText).join("\n");
	if (/blocked auto-draft/i.test(text)) return "blocked";
	if (replies.some(hasDraftTool) || /^\s*Created draft reply/im.test(text)) return "drafted";
	return "handled";
}

/**
 * Display items for a chat log.
 *
 * An auto trigger owns the assistant messages directly after it. Consecutive
 * runs merge into one `auto` item; any operator-typed message ends the run.
 */
export function groupAgentLog<M extends LogMessage>(messages: readonly M[]): AgentLogItem<M>[] {
	const items: AgentLogItem<M>[] = [];
	let current: AutoRun<M> | null = null;
	let group: { kind: "auto"; id: string; runs: AutoRun<M>[] } | null = null;

	const closeRun = () => {
		if (current) {
			current.outcome = autoOutcome(current.replies);
			current = null;
		}
	};

	for (const message of messages) {
		if (isAutoTrigger(message)) {
			closeRun();
			current = { trigger: message, replies: [], ...parseTrigger(message), outcome: "handled" };
			if (!group) {
				group = { kind: "auto", id: `auto-${message.id}`, runs: [] };
				items.push(group);
			}
			group.runs.push(current);
			continue;
		}
		if (current && message.role !== "user") {
			current.replies.push(message);
			continue;
		}
		closeRun();
		group = null;
		items.push({ kind: "message", message });
	}
	closeRun();
	return items;
}

export interface AutoSummary {
	drafted: number;
	blocked: number;
	handled: number;
	total: number;
}

export function summarizeRuns(runs: readonly AutoRun[]): AutoSummary {
	const s: AutoSummary = { drafted: 0, blocked: 0, handled: 0, total: runs.length };
	for (const r of runs) s[r.outcome] += 1;
	return s;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** "Agent drafted 3 replies", "Agent handled 2 new emails · 1 blocked". */
export function autoSummaryLabel(runs: readonly AutoRun[]): string {
	const s = summarizeRuns(runs);
	const head =
		s.drafted > 0
			? `Agent drafted ${plural(s.drafted, "reply", "replies")}`
			: `Agent handled ${plural(s.total, "new email", "new emails")}`;
	const extra: string[] = [];
	// Only spell out the rest when the head did not already count them.
	if (s.drafted > 0 && s.handled > 0) extra.push(`${s.handled} without a draft`);
	if (s.blocked > 0) extra.push(`${s.blocked} blocked`);
	return extra.length ? `${head} · ${extra.join(" · ")}` : head;
}

/** Email ids named in one note; more than this is a list nobody asks about. */
const MAX_NOTED_IDS = 20;

/** The assistant's tools that return mail. */
const MAIL_TOOLS: ReadonlySet<string> = new Set(["tool-get_email", "tool-get_thread", "tool-list_emails", "tool-search_emails"]);

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const matches = (pattern: RegExp) => (value: unknown) => typeof value === "string" && pattern.test(value);
const isShort = (value: unknown) => typeof value === "string" && value.length <= 200;

/** An id this app made for an email. */
const isMailId = matches(/^[\w-]{1,64}$/);
/** For a conversation id: that can be a Message-ID the sender chose, so only our own form passes. */
const isUuid = matches(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i);
const isSwitch = (value: unknown) => typeof value === "boolean" || typeof value === "number";

/**
 * The fields of earlier tool calls and results that a later turn keeps, with
 * the form each must have. Everything else is left out: subjects, names,
 * addresses, bodies, and whatever a tool returns in the future.
 */
const KEPT_FIELDS: Record<string, (value: unknown) => boolean> = {
	id: isMailId,
	emailId: isMailId,
	originalEmailId: isMailId,
	draftId: isMailId,
	thread_id: isUuid,
	threadId: isUuid,
	date: matches(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/),
	read: isSwitch,
	starred: isSwitch,
	limit: isSwitch,
	page: isSwitch,
	status: matches(/^[a-z_]{1,20}$/),
	folder: isShort,
	folderId: isShort,
	query: isShort,
	error: isShort,
};

/**
 * The fields that may stay. The model writes the input of a call, so in a turn
 * with flagged mail only ids in our own form are left of its words.
 */
function kept(value: unknown, flagged: boolean): Record<string, unknown> {
	if (!isRecord(value)) return {};
	return Object.fromEntries(
		Object.entries(value).filter(([key, field]) => {
			const test = Object.hasOwn(KEPT_FIELDS, key) ? KEPT_FIELDS[key] : undefined;
			if (!test?.(field)) return false;
			return !flagged || (test !== isShort && (test !== isMailId || isUuid(field)));
		}),
	);
}

function autoRunId(message: LogMessage): string | null {
	const run = isRecord(message.metadata) ? message.metadata.autoRun : null;
	return isRecord(run) && isMailId(run.emailId) ? (run.emailId as string) : null;
}

/**
 * Whether an automatic draft wrote this row. Rows from before `AutoRunMetadata`
 * are known by the `content` copy that only they carry: what the operator types
 * and what is streamed back have parts alone.
 */
function isAutoRow(message: LogMessage): boolean {
	return autoRunId(message) !== null || typeof (message as { content?: unknown }).content === "string";
}

function autoRunNote(total: number, ids: readonly string[]): string {
	const one = total === 1;
	const note = `${AUTO_TRIGGER_PREFIX} ${one ? "A new email" : `${total} new emails`} arrived and you handled ${one ? "it" : "them"} without the operator. Any reply you wrote is in Drafts.`;
	return ids.length > 0 ? `${note} Latest email IDs, oldest first: ${ids.slice(-MAX_NOTED_IDS).join(", ")}. Read one with get_email before you talk about it.` : note;
}

type ToolPart = LogPart & { state?: string; input?: unknown; output?: unknown; toolCallId?: string; callProviderMetadata?: unknown };

const MAIL_LEFT_OUT = "Mail read in an earlier turn is not kept. Read it again before you use what it says. The order here may differ from the order in your answer.";
const DRAFT_LEFT_OUT = "The text of the draft is not kept. Read it with get_email and the draftId.";
const FLAGGED_LEFT_OUT = "[Left out: in this turn you read mail that looked like it contained instructions aimed at you. The operator can still see your answer. Read the mail again if they ask about it.]";

/** A finished tool call, rebuilt from the fields that may stay. */
function keptToolPart(part: ToolPart, flagged: boolean): LogPart {
	const { type, toolCallId, state, output, callProviderMetadata } = part;
	const call = { type, toolCallId, state, input: kept(part.input, flagged), ...(callProviderMetadata ? { callProviderMetadata } : {}) };
	if (state === "output-error") return { ...call, errorText: "The call failed." } as LogPart;
	if (!MAIL_TOOLS.has(type) || (isRecord(output) && typeof output.error === "string")) {
		const own = kept(output, flagged);
		return { ...call, output: type.startsWith("tool-draft_") && own.draftId ? { ...own, note: DRAFT_LEFT_OUT } : own } as LogPart;
	}
	const rows = Array.isArray(output) ? output : isRecord(output) && Array.isArray(output.messages) ? output.messages : [output];
	return { ...call, output: { note: MAIL_LEFT_OUT, emails: rows.map((row) => kept(row, flagged)).filter((row) => row.id) } } as LogPart;
}

/** What a later turn keeps of an earlier answer: its text, its steps and its tool calls without the mail. */
function withoutMail<M extends LogMessage>(message: M, parts: readonly LogPart[] = message.parts): M {
	const isTool = (part: LogPart) => part.type.startsWith("tool-");
	const flagged = parts.some((part) => isTool(part) && isRecord((part as ToolPart).output) && ((part as ToolPart).output as Record<string, unknown>).injection_suspected === true);
	const out = parts.flatMap((part): LogPart[] => {
		if (isTool(part)) return /^output-(available|error)$/.test((part as ToolPart).state ?? "") ? [keptToolPart(part as ToolPart, flagged)] : [];
		// The answer may repeat what the flagged mail said.
		if (part.type === "text") return flagged ? [] : [{ type: "text", text: part.text ?? "" }];
		return part.type === "step-start" ? [part] : [];
	});
	return { ...message, parts: flagged ? [...out, { type: "step-start" }, { type: "text", text: FLAGGED_LEFT_OUT }] : out };
}

/**
 * The stored chat as a new turn may see it.
 *
 * Mail is checked for instructions aimed at the model in the turn that reads
 * it, and a hit takes the restricted tools away for that turn only. So the mail
 * must not outlive the turn. What changes:
 *
 * - **Automatic drafts.** The trigger row carries the sender's address and
 *   subject under the `user` role, and the reply can be text the model wrote
 *   from the email. They become a note, put in front of the operator's next
 *   message, or of the one still waiting for its answer. The note names the
 *   emails by id where the rows have it (`AutoRunMetadata`).
 * - **Tool calls** keep the fields in `KEPT_FIELDS`. Reasoning goes.
 * - **A turn in which the check flagged mail** loses its answer as well.
 *
 * The assistant's answers in other turns stay, and those can quote mail. This
 * works on what is read, not on what is stored, so rows from before it existed
 * are covered and the panel keeps showing the full log.
 */
export function historyForModel<M extends LogMessage>(messages: readonly M[]): M[] {
	const out: M[] = [];
	let total = 0;
	let ids: string[] = [];

	const withNote = (message: M): M => {
		if (total === 0) return message;
		const [first, ...rest] = message.parts;
		const note = autoRunNote(total, ids);
		[total, ids] = [0, []];
		// One text part: some adapters join parts without a space, others send a list.
		return { ...message, parts: first?.type === "text" ? [{ ...first, text: `${note}\n\n${first.text ?? ""}` }, ...rest] : [{ type: "text", text: note }, ...message.parts] };
	};

	for (const message of messages) {
		if (message.role === "user") {
			if (isAutoTrigger(message) && isAutoRow(message)) {
				const id = autoRunId(message);
				total += 1;
				if (id) ids.push(id);
			} else {
				out.push(withNote(message));
			}
			continue;
		}
		// An automatic draft writes one text part. The storage limit drops single
		// rows, so this one can be here without its trigger. Parts after it are an
		// answer to the operator that the chat resumed on this row after a restart.
		const parts = isAutoRow(message) ? message.parts.slice(1) : message.parts;
		const rest = withoutMail(message, parts);
		if (rest.parts.some((part) => part.type !== "step-start")) out.push(rest);
	}
	if (total > 0) {
		const last = out.map((m) => m.role).lastIndexOf("user");
		if (last >= 0) out[last] = withNote(out[last]!);
	}
	return out;
}

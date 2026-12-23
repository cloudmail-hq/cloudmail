/**
 * Tickets in a ticket connection's ConnectorDO (GitHub Issues, Linear): one
 * ticket per conversation, each reply a comment, and no duplicates.
 *
 * Tables, local to the connection's object:
 *   - `tickets`: one per conversation, with its state (`pending`, `searching`,
 *     `creating`, `linked`, `failed`), its marker and client id (fixed when it
 *     is queued, before any call), and the remote issue once linked.
 *   - `ticket_links`: (scope, Message-ID) → ticket, where scope is the address
 *     the mail was delivered to. A message whose In-Reply-To or References
 *     names a linked Message-ID of the same scope is a reply: a comment.
 *     Group copies share their Message-ID (not their thread id), so they make
 *     one ticket; another delivered-to address makes another. Mail with no
 *     Message-ID is keyed by its received event id, which copies share too.
 *   - `ticket_jobs`: the work, `create` (one per ticket) or `comment`.
 *
 * Creates run as a small state machine, one outbound call per step:
 *   - search adapters (GitHub): `pending → creating` (written before the
 *     POST), then `linked`; after an ambiguous failure (a timeout, a reset, a
 *     5xx) the state stays `creating`, and the next step writes `searching`
 *     and lists issues carrying the marker label. None: it looks for the
 *     marker in the issues' text too, in case someone took the label off (a
 *     service that refuses that search leaves it to a person).
 *     Found: linked. None, once the create is {@link SEARCH_SETTLE_MS} old:
 *     back to `pending`. Anything less certain waits for the next attempt and
 *     never creates.
 *   - client-id adapters (Linear): every attempt names the same issue id, so
 *     a retry cannot make a second issue; "already exists" reads it back.
 * A crash at any point leaves a state that resumes at the right step.
 *
 * A ticket stays where it was created: the repository or team of its create is
 * written with it (`target`), and its searches and comments go there, whatever
 * the connection points at later. Issue #12 of one repository is somebody
 * else's issue in another.
 *
 * Comments are at least once, keyed by Message-ID: one that got a 2xx is
 * recorded and never sent again. A comment whose ticket is still being
 * created waits (up to {@link COMMENT_WAIT_MS}) instead of opening a second one.
 */

import { TICKET_TEXT_LIMIT, type ConnectionOptions, type TicketEvent } from "../../shared/adapters";
import { INBOUND_EVENT_ID_RE, webhookRetryDelayMs, WEBHOOK_MAX_ATTEMPTS, WEBHOOK_RETRY_AFTER_MAX_MS } from "../../shared/webhooks";
import { ticketMarker, uuidV5, type RemoteTicket, type SearchVerdict, type TicketAdapter, type TicketVerdict } from "./adapters/ticket";

/** A reply whose ticket is still being created waits this long, then fails (and is sent if the ticket links later). */
export const COMMENT_WAIT_MS = 60 * 60_000;
/** While it waits, it is looked at again this often (linking wakes it at once). */
export const COMMENT_WAIT_RECHECK_MS = 5 * 60_000;
/**
 * An empty search counts as "not created" only this long after the create
 * was sent: GitHub may still be finishing a create that timed out on our side.
 */
export const SEARCH_SETTLE_MS = 2 * 60_000;
/** Tickets (and their links) untouched this long are forgotten: a reply after that opens a new one. */
export const TICKET_KEEP_MS = 365 * 24 * 60 * 60_000;
/** Finished ticket jobs kept, newest first, for the history. */
export const TICKET_JOBS_KEPT = 500;
/** Tickets listed at most. */
export const TICKETS_LISTED = 200;

export const WAIT_TIMEOUT_REASON = "The ticket was still not created after an hour.";
/**
 * A create whose outcome is unknown, on a connection whose issues lose their
 * marker label: no search can tell whether it worked, so a person must look.
 */
export const MARKER_DROPPED_REASON =
	"GitHub did not say whether it opened the issue, and this token cannot set labels, so CloudMail cannot check for a duplicate. Look in the repository before pressing Retry.";
/** A create whose outcome is unknown, where the service refuses the search that would tell. */
export const SEARCH_REFUSED_REASON =
	"GitHub did not say whether it opened the issue, and it refused to let this token search for it, so CloudMail cannot check for a duplicate. Look in the repository before pressing Retry.";
/**
 * A create whose outcome is unknown, in a repository the connection has moved
 * away from and can no longer read: no search can tell, so a person must look.
 */
export const OLD_PLACE_UNCHECKED_REASON = (place: string) =>
	`CloudMail cannot check whether the issue was opened in ${place}, where this connection pointed before. Look there before pressing Retry, which opens the issue where the connection points now.`;
/** A reply whose issue is somewhere the connection's credential can no longer write. */
export const OLD_PLACE_REPLY_REASON = (place: string, error: string) =>
	`This conversation's issue is in ${place}, where this connection pointed before, and the credential cannot comment there: ${error}`;
/** Retry of a ticket whose create was already cleaned up. */
export const TOO_OLD_REASON = "This ticket is too old to try again. Open the issue by hand if it is still needed.";
export const TICKET_FAILED_REASON = "The ticket for this conversation was not created.";

export type TicketState = "pending" | "searching" | "creating" | "linked" | "failed";

export interface TicketSummary {
	id: string;
	state: TicketState;
	/** `#12`, `ENG-42`; null until linked. */
	remoteKey: string | null;
	url: string | null;
	subject: string;
	mailbox: string;
	deliveredTo: string;
	lastError: string | null;
	comments: { sent: number; pending: number; failed: number };
	createdAt: string;
	updatedAt: string;
}

interface TicketRow {
	id: string;
	scope: string;
	mailbox: string;
	subject: string;
	state: string;
	marker: string;
	client_id: string;
	create_job_id: string;
	remote_id: string | null;
	remote_key: string | null;
	url: string | null;
	maybe_created: number;
	create_sent_at: number | null;
	/** JSON of the options (repository or team) the last create was sent with; null before the first one. */
	target: string | null;
	/** The connection's revision at the last create, and whether issues were known to lose their label then. */
	create_revision: string | null;
	create_marker_dropped: number;
	/** 1: a person was asked to look in the repository, so Retry creates without searching. */
	look_first: number;
	last_error: string | null;
	created_at: number;
	updated_at: number;
}

export interface TicketJobRow {
	id: string;
	ticket_id: string;
	kind: string;
	message_id: string;
	mailbox: string;
	payload: string;
	status: string;
	attempts: number;
	next_at: number;
	last_status: number | null;
	last_error: string | null;
	remote_id: string | null;
	created_at: number;
	updated_at: number;
	window_at: number | null;
}

type Sql = DurableObjectStorage["sql"];

/** What one step means for the drain around it. */
type StepResult =
	/** Nothing went out (a waiting comment, a job that could only fail). */
	| { kind: "idle" }
	| { kind: "sent" }
	/** The credential, repository or team was refused: pause the connection. */
	| { kind: "auth"; status: number; error: string }
	/** The service asked us to wait: everything waits. */
	| { kind: "rate"; ms: number };

/** `calls`: the requests the step sent, failed ones included: each is a subrequest. */
export type StepOutcome = StepResult & { calls: number };

/** What a step needs from its connection, all read by the drain. */
export interface StepContext {
	adapter: TicketAdapter;
	secret: string;
	options: ConnectionOptions;
	mailboxes: string[] | null;
	/** The connection's revision (`updatedAt`): facts learned about it are kept per revision. */
	revision: string;
	/** One outbound request, with the drain's timeout and host check. Throws on a network failure. */
	send(request: Request): Promise<{ status: number; headers: Headers; body: string }>;
	/** Strip the credential out of a message before it is stored. */
	scrub(text: string): string;
	now(): number;
}

/** Thrown by a step's `send` when the adapter asked for a host it may not call: refused for good, not retried. */
export class HostNotAllowedError extends Error {
	override name = "HostNotAllowedError";
	constructor() {
		super("The adapter tried to call a host it may not.");
	}
}

/** A request that could not be built (a connection setting is missing): refused, not retried. */
class BuildError extends Error {
	override name = "BuildError";
}

function build(make: () => Request): Request {
	try {
		return make();
	} catch (e) {
		throw new BuildError((e as Error).message || "The request could not be built");
	}
}

/**
 * A thrown send: a request refused before it left (never retried), or a
 * timeout or reset after it may have arrived (ambiguous).
 */
function thrownVerdict(e: unknown): TicketVerdict {
	if (e instanceof HostNotAllowedError || e instanceof BuildError) return { kind: "reject", status: 0, error: (e as Error).message };
	return { kind: "retry", status: 0, error: (e as Error)?.message || "request failed", retryAfterMs: null, ambiguous: true };
}

/**
 * One request, following a single redirect to the same host: a renamed or
 * transferred GitHub repository answers its old name with the new address of
 * the same issues. `ctx.send` refuses any host but the adapter's own.
 */
async function sendOnce(ctx: StepContext, make: () => Request): Promise<{ status: number; headers: Headers; body: string }> {
	const request = build(make);
	const again = request.clone();
	const answer = await ctx.send(request);
	const location = [301, 302, 307, 308].includes(answer.status) ? answer.headers.get("location") : null;
	if (!location) return answer;
	const next = new URL(location, request.url);
	if (next.origin !== new URL(request.url).origin) return answer;
	const body = again.method === "GET" ? undefined : await again.text();
	return ctx.send(new Request(next, { method: again.method, headers: again.headers, body }));
}

/** Where a ticket's issue is (or may be): the options its create was sent with, or the connection's own before that. */
function placeOf(ticket: TicketRow, ctx: StepContext): { options: ConnectionOptions; moved: boolean; name: string } {
	const options = ticket.target ? (JSON.parse(ticket.target) as ConnectionOptions) : ctx.options;
	const name = options.repo ?? options.teamId ?? "another place";
	const moved = name.toLowerCase() !== (ctx.options.repo ?? ctx.options.teamId ?? "").toLowerCase();
	return { options, moved, name };
}

async function hashHex(text: string, chars = 24): Promise<string> {
	const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
	return [...hash].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, chars);
}

function iso(ms: number): string {
	return new Date(Number(ms)).toISOString();
}

/** The parts of an event kept once its job is done: no message text. */
function trimmedPayload(payload: string): string {
	try {
		const event = JSON.parse(payload) as Partial<TicketEvent>;
		return JSON.stringify({ mailbox: event.mailbox, emailId: event.emailId, subject: event.subject, messageId: event.messageId });
	} catch {
		return "{}";
	}
}

/** A checked event from a mailbox, or null. It crosses an RPC boundary, so its shape is not trusted. */
function cleanEvent(raw: unknown): TicketEvent | null {
	if (!raw || typeof raw !== "object") return null;
	const e = raw as Record<string, unknown>;
	const str = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : "");
	const mailbox = str(e.mailbox, 320).trim().toLowerCase();
	const emailId = str(e.emailId, 200);
	if (!mailbox || !emailId) return null;
	const id = (v: unknown) => {
		const s = typeof v === "string" ? v.trim().replace(/^<+/, "").replace(/>+$/, "").toLowerCase() : "";
		return s && s.length <= 500 && !/\s/.test(s) ? s : null;
	};
	return {
		mailbox,
		emailId,
		deliveredTo: str(e.deliveredTo, 320).trim().toLowerCase() || mailbox,
		messageId: id(e.messageId),
		receivedId: typeof e.receivedId === "string" && INBOUND_EVENT_ID_RE.test(e.receivedId) ? e.receivedId : null,
		inReplyTo: id(e.inReplyTo),
		references: (Array.isArray(e.references) ? e.references : []).map(id).filter((x): x is string => !!x).slice(-50),
		rule: typeof e.rule === "string" ? e.rule.slice(0, 120) : null,
		subject: str(e.subject, 500),
		from: str(e.from, 320),
		fromName: typeof e.fromName === "string" ? e.fromName.slice(0, 200) : null,
		text: str(e.text, TICKET_TEXT_LIMIT),
		receivedAt: str(e.receivedAt, 40) || new Date().toISOString(),
		link: typeof e.link === "string" && /^https:\/\//.test(e.link) ? e.link.slice(0, 2000) : null,
	};
}

export class TicketQueue {
	constructor(private readonly sql: Sql) {}

	ensureSchema(): void {
		this.sql.exec(`CREATE TABLE IF NOT EXISTS tickets (
			id TEXT PRIMARY KEY,
			scope TEXT NOT NULL,
			mailbox TEXT NOT NULL,
			subject TEXT NOT NULL DEFAULT '',
			state TEXT NOT NULL DEFAULT 'pending',
			marker TEXT NOT NULL,
			client_id TEXT NOT NULL,
			create_job_id TEXT NOT NULL,
			remote_id TEXT,
			remote_key TEXT,
			url TEXT,
			-- 1 once a create may have reached the service without an answer we could read.
			maybe_created INTEGER NOT NULL DEFAULT 0,
			create_sent_at INTEGER,
			-- Where the last create went (JSON options): searches and comments go there, not where the connection points now.
			target TEXT,
			create_revision TEXT,
			create_marker_dropped INTEGER NOT NULL DEFAULT 0,
			look_first INTEGER NOT NULL DEFAULT 0,
			last_error TEXT,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL
		)`);
		this.sql.exec(`CREATE INDEX IF NOT EXISTS idx_tickets_updated ON tickets (updated_at)`);
		this.sql.exec(`CREATE TABLE IF NOT EXISTS ticket_links (
			scope TEXT NOT NULL,
			message_id TEXT NOT NULL,
			ticket_id TEXT NOT NULL,
			at INTEGER NOT NULL,
			PRIMARY KEY (scope, message_id)
		)`);
		this.sql.exec(`CREATE INDEX IF NOT EXISTS idx_ticket_links_ticket ON ticket_links (ticket_id)`);
		this.sql.exec(`CREATE TABLE IF NOT EXISTS ticket_jobs (
			id TEXT PRIMARY KEY,
			ticket_id TEXT NOT NULL,
			kind TEXT NOT NULL,
			message_id TEXT NOT NULL,
			mailbox TEXT NOT NULL,
			payload TEXT NOT NULL,
			status TEXT NOT NULL DEFAULT 'pending',
			attempts INTEGER NOT NULL DEFAULT 0,
			next_at INTEGER NOT NULL,
			last_status INTEGER,
			last_error TEXT,
			remote_id TEXT,
			created_at INTEGER NOT NULL,
			updated_at INTEGER NOT NULL,
			window_at INTEGER
		)`);
		this.sql.exec(`CREATE INDEX IF NOT EXISTS idx_ticket_jobs_due ON ticket_jobs (status, next_at)`);
		this.sql.exec(`CREATE INDEX IF NOT EXISTS idx_ticket_jobs_ticket ON ticket_jobs (ticket_id)`);
		// Facts about the connection learned from answers, such as whether its issues keep their marker label.
		this.sql.exec(`CREATE TABLE IF NOT EXISTS ticket_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
	}

	/**
	 * Whether this connection's new issues lose their marker label (GitHub, an
	 * account that cannot push). Learned for one revision of the connection:
	 * a new token or repository (a new `updatedAt`) starts from not knowing.
	 */
	markerDropped(revision: string): boolean {
		const value = (this.sql.exec(`SELECT value FROM ticket_meta WHERE key = 'marker_dropped'`).toArray()[0] as { value?: string } | undefined)?.value;
		return value === `1:${revision}`;
	}

	/** Record what an answer showed about the marker label, for this revision of the connection. */
	setMarkerDropped(dropped: boolean, revision: string): void {
		this.sql.exec(
			`INSERT INTO ticket_meta (key, value) VALUES ('marker_dropped', ?1) ON CONFLICT(key) DO UPDATE SET value = ?1`,
			`${dropped ? "1" : "0"}:${revision}`,
		);
		// Only the newest revision is kept above, so a create already sent with
		// this one keeps the fact itself: its search proves nothing either.
		if (dropped) this.sql.exec(`UPDATE tickets SET create_marker_dropped = 1 WHERE create_revision = ? AND state != 'linked'`, revision);
	}

	// ── Queueing ───────────────────────────────────────────────────

	/**
	 * Take messages from mailboxes. A message already known (same scope and
	 * Message-ID: a group copy, a repeated hand-off) is ignored. A reply to a
	 * known message becomes a comment on its ticket; anything else opens one.
	 */
	async enqueue(raw: unknown[], now: number, connectionId = ""): Promise<{ queued: number }> {
		// Every hash first, so the writes below run without an await between them.
		const prepared: { event: TicketEvent; scope: string; messageId: string; key: string; marker: string; clientId: string }[] = [];
		for (const item of raw.slice(0, 50)) {
			const event = cleanEvent(item);
			if (!event) continue;
			const scope = event.deliveredTo;
			// Mail with no Message-ID cannot be replied to by id: it is its own
			// conversation, one for all group copies (they share the received event id).
			const messageId = event.messageId ?? (event.receivedId ? `received:${event.receivedId}` : `email:${event.mailbox}:${event.emailId}`);
			// The connection is part of every id, so two connections never share an issue id or marker.
			const key = await hashHex(`${connectionId}\n${scope}\n${messageId}`);
			const createJobId = `new:${key}`;
			prepared.push({ event, scope, messageId, key, marker: await ticketMarker(createJobId), clientId: await uuidV5(createJobId) });
		}
		// A conversation quiet for a year is forgotten before the lookups below, not
		// after: the alarm that prunes may not have run since.
		this.forgetOld(now);
		let queued = 0;
		for (const { event, scope, messageId, key, marker, clientId } of prepared) {
			if (this.sql.exec(`SELECT 1 AS x FROM ticket_links WHERE scope = ? AND message_id = ?`, scope, messageId).toArray().length > 0) continue;
			const parent = this.parentTicket(scope, event);
			const payload = JSON.stringify(event);
			if (parent) {
				this.sql.exec(
					`INSERT OR IGNORE INTO ticket_jobs (id, ticket_id, kind, message_id, mailbox, payload, status, attempts, next_at, created_at, updated_at)
					 VALUES (?, ?, 'comment', ?, ?, ?, 'pending', 0, ?, ?, ?)`,
					`cmt:${key}`,
					parent,
					messageId,
					event.mailbox,
					payload,
					now,
					now,
					now,
				);
				this.sql.exec(`UPDATE tickets SET updated_at = ? WHERE id = ?`, now, parent);
				this.link(scope, messageId, parent, now);
			} else {
				const ticketId = `tkt_${key.slice(0, 20)}`;
				const createJobId = `new:${key}`;
				// The marker and the client id are written here, before any call.
				this.sql.exec(
					`INSERT OR IGNORE INTO tickets (id, scope, mailbox, subject, state, marker, client_id, create_job_id, created_at, updated_at)
					 VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)`,
					ticketId,
					scope,
					event.mailbox,
					event.subject.slice(0, 200),
					marker,
					clientId,
					createJobId,
					now,
					now,
				);
				this.sql.exec(
					`INSERT OR IGNORE INTO ticket_jobs (id, ticket_id, kind, message_id, mailbox, payload, status, attempts, next_at, created_at, updated_at)
					 VALUES (?, ?, 'create', ?, ?, ?, 'pending', 0, ?, ?, ?)`,
					createJobId,
					ticketId,
					messageId,
					event.mailbox,
					payload,
					now,
					now,
					now,
				);
				this.link(scope, messageId, ticketId, now);
			}
			queued++;
		}
		return { queued };
	}

	/** The ticket a message replies to: its In-Reply-To first, then References, newest first. */
	private parentTicket(scope: string, event: TicketEvent): string | null {
		const candidates = [event.inReplyTo, ...[...event.references].reverse()].filter((x, i, all): x is string => !!x && all.indexOf(x) === i);
		for (const id of candidates) {
			const row = this.sql
				.exec(`SELECT l.ticket_id AS t FROM ticket_links l JOIN tickets t ON t.id = l.ticket_id WHERE l.scope = ? AND l.message_id = ?`, scope, id)
				.toArray()[0] as { t: string } | undefined;
			if (row) return row.t;
		}
		return null;
	}

	private link(scope: string, messageId: string, ticketId: string, now: number): void {
		this.sql.exec(`INSERT OR IGNORE INTO ticket_links (scope, message_id, ticket_id, at) VALUES (?, ?, ?, ?)`, scope, messageId, ticketId, now);
	}

	// ── Due work ───────────────────────────────────────────────────

	due(now: number, limit: number): TicketJobRow[] {
		return this.sql
			.exec(`SELECT * FROM ticket_jobs WHERE status = 'pending' AND next_at <= ? ORDER BY next_at ASC LIMIT ?`, now, limit)
			.toArray() as unknown as TicketJobRow[];
	}

	job(id: string): TicketJobRow | null {
		return (this.sql.exec(`SELECT * FROM ticket_jobs WHERE id = ?`, id).toArray()[0] as unknown as TicketJobRow) ?? null;
	}

	ticket(id: string): TicketRow | null {
		return (this.sql.exec(`SELECT * FROM tickets WHERE id = ?`, id).toArray()[0] as unknown as TicketRow) ?? null;
	}

	/** Claim a due job for `ms`, so an overlapping drain cannot run it too. */
	claim(id: string, now: number, ms: number): boolean {
		return this.sql.exec(`UPDATE ticket_jobs SET next_at = ? WHERE id = ? AND status = 'pending' AND next_at <= ?`, now + ms, id, now).rowsWritten > 0;
	}

	/** Give a claim back, due now. */
	release(id: string, now: number): void {
		this.sql.exec(`UPDATE ticket_jobs SET next_at = ? WHERE id = ? AND status = 'pending'`, now, id);
	}

	/**
	 * A job that needs no call: a comment whose ticket is not linked (it
	 * waits, or fails with the ticket), or a job whose ticket is gone.
	 * Returns true when it was handled here.
	 */
	settleWithoutCall(row: TicketJobRow, now: number): boolean {
		const ticket = this.ticket(row.ticket_id);
		if (!ticket) {
			this.finish(row, "failed", now, { error: "The ticket is gone." });
			return true;
		}
		if (row.kind === "create") {
			if (ticket.state === "linked") {
				this.finish(row, "done", now, {});
				return true;
			}
			if (ticket.state === "failed") {
				this.finish(row, "failed", now, { error: ticket.last_error ?? TICKET_FAILED_REASON });
				return true;
			}
			return false;
		}
		if (ticket.state === "linked") return false;
		if (ticket.state === "failed") {
			this.finish(row, "failed", now, { error: TICKET_FAILED_REASON });
			return true;
		}
		// Still being created: wait, without an attempt, up to an hour.
		if (now - Number(row.created_at) >= COMMENT_WAIT_MS) {
			this.finish(row, "failed", now, { error: WAIT_TIMEOUT_REASON });
		} else {
			this.sql.exec(
				`UPDATE ticket_jobs SET next_at = ?, updated_at = ? WHERE id = ?`,
				Math.min(Number(row.created_at) + COMMENT_WAIT_MS, now + COMMENT_WAIT_RECHECK_MS),
				now,
				row.id,
			);
		}
		return true;
	}

	/**
	 * One step of a job, with at most one outbound call (two for Linear's
	 * "already exists", which reads the issue back). Call after
	 * {@link settleWithoutCall} said it needs a call.
	 */
	async step(row: TicketJobRow, ctx: StepContext): Promise<StepOutcome> {
		let calls = 0;
		const send: StepContext["send"] = (request) => {
			calls++;
			return ctx.send(request);
		};
		return { ...(await this.runStep(row, { ...ctx, send })), calls };
	}

	private async runStep(row: TicketJobRow, ctx: StepContext): Promise<StepResult> {
		const now = ctx.now();
		const ticket = this.ticket(row.ticket_id);
		if (!ticket) return { kind: "idle" };
		let event: TicketEvent;
		try {
			event = JSON.parse(row.payload) as TicketEvent;
		} catch {
			this.finish(row, "failed", now, { error: "The queued message could not be read." });
			if (row.kind === "create") this.failTicket(ticket.id, now, "The queued message could not be read.");
			return { kind: "idle" };
		}
		// Checked at send time: the connection's mailboxes may have been narrowed since.
		if (ctx.mailboxes !== null && !ctx.mailboxes.includes(String(event.mailbox).toLowerCase())) {
			const error = `This connection no longer covers ${event.mailbox}.`;
			this.finish(row, "failed", now, { error });
			if (row.kind === "create") this.failTicket(ticket.id, now, error);
			return { kind: "idle" };
		}
		return row.kind === "create" ? this.createStep(row, ticket, event, ctx) : this.commentStep(row, ticket, event, ctx);
	}

	private async createStep(row: TicketJobRow, ticket: TicketRow, event: TicketEvent, ctx: StepContext): Promise<StepResult> {
		const { adapter } = ctx;
		if (adapter.dedup === "search" && (ticket.state === "creating" || ticket.state === "searching")) {
			// A create may have gone through: look for its marker before anything else.
			this.setState(ticket.id, "searching", ctx.now());
			return this.searchStep(row, ticket, ctx);
		}

		// `pending` (or, for a client-id adapter, any state): create. The state is
		// written before the call, so a crash during it resumes by searching.
		// `maybe_created` goes up with the state: if the object dies mid-call, a
		// later Retry searches first. A clear "not created" answer puts it back.
		const maybeBefore = Number(ticket.maybe_created) === 1 ? 1 : 0;
		this.sql.exec(
			`UPDATE tickets SET state = 'creating', maybe_created = 1, create_sent_at = ?, target = ?, create_revision = ?, create_marker_dropped = ?, look_first = 0, updated_at = ?
			  WHERE id = ?`,
			ctx.now(),
			JSON.stringify(ctx.options),
			ctx.revision,
			this.markerDropped(ctx.revision) ? 1 : 0,
			ctx.now(),
			ticket.id,
		);
		let verdict: TicketVerdict;
		try {
			const answer = await sendOnce(ctx, () => adapter.create(event, ctx.secret, ctx.options, { marker: ticket.marker, clientId: ticket.client_id }));
			verdict = adapter.parseCreate(answer.status, answer.headers, answer.body, { marker: ticket.marker });
			if (verdict.kind === "exists" && adapter.readBack && adapter.parseReadBack) {
				const read = await ctx.send(build(() => adapter.readBack!(ctx.secret, ctx.options, ticket.client_id)));
				verdict = adapter.parseReadBack(read.status, read.headers, read.body);
			}
		} catch (e) {
			// A timeout or a reset: the service may have acted on it.
			verdict = thrownVerdict(e);
		}
		if (verdict.kind === "exists") verdict = { kind: "retry", status: 0, error: "The issue exists but could not be read back", retryAfterMs: null, ambiguous: true };

		const now = ctx.now();
		switch (verdict.kind) {
			case "ok":
				if (verdict.markerDropped !== undefined) this.setMarkerDropped(verdict.markerDropped, ctx.revision);
				this.linkTicket(ticket.id, verdict.ticket, now);
				this.finish(row, "done", now, { status: 200 });
				return { kind: "sent" };
			case "auth":
				// Not created: back to pending, held with the paused connection.
				this.sql.exec(`UPDATE tickets SET maybe_created = ? WHERE id = ?`, maybeBefore, ticket.id);
				this.setState(ticket.id, "pending", now, ctx.scrub(verdict.error));
				this.recordError(row, now, verdict.status, ctx.scrub(verdict.error));
				return { kind: "auth", status: verdict.status, error: verdict.error };
			case "reject":
				// Refused: this attempt made nothing (an earlier unclear one still may have).
				this.sql.exec(`UPDATE tickets SET maybe_created = ? WHERE id = ?`, maybeBefore, ticket.id);
				this.finish(row, "failed", now, { status: verdict.status, error: ctx.scrub(verdict.error) });
				this.failTicket(ticket.id, now, ctx.scrub(verdict.error));
				return { kind: "sent" };
			case "retry": {
				if (verdict.ambiguous) {
					// Maybe created: stay `creating`, so the next step searches (or, for a client id, names the same issue).
					this.sql.exec(`UPDATE tickets SET last_error = ?, updated_at = ? WHERE id = ?`, ctx.scrub(verdict.error), now, ticket.id);
				} else {
					this.sql.exec(`UPDATE tickets SET maybe_created = ? WHERE id = ?`, maybeBefore, ticket.id);
					this.setState(ticket.id, "pending", now, ctx.scrub(verdict.error));
				}
				return this.retryLater(row, ticket.id, verdict.status, ctx.scrub(verdict.error), verdict.retryAfterMs, now);
			}
		}
	}

	private async searchStep(row: TicketJobRow, ticket: TicketRow, ctx: StepContext): Promise<StepResult> {
		const { adapter } = ctx;
		if (!adapter.search || !adapter.parseSearch) return { kind: "idle" };
		// Look where the create went, not where the connection points now.
		const place = placeOf(ticket, ctx);
		const look = async (make: () => Request, parse: NonNullable<TicketAdapter["parseSearch"]>): Promise<SearchVerdict> => {
			try {
				const answer = await sendOnce(ctx, make);
				return parse(answer.status, answer.headers, answer.body, ticket.marker);
			} catch (e) {
				// Whatever went wrong, it is not an answer: search again later, create nothing.
				return { kind: "inconclusive", status: 0, error: (e as Error).message || "request failed", retryAfterMs: null };
			}
		};
		const settledAt = ticket.create_sent_at === null ? 0 : Number(ticket.create_sent_at) + SEARCH_SETTLE_MS;
		// Decided once, before looking: a "none" is believed only when every lookup
		// of this step, the text search included, began after the create settled.
		const settled = ctx.now() >= settledAt;
		let verdict = await look(() => adapter.search!(ctx.secret, place.options, ticket.marker), adapter.parseSearch);
		// Before a "none" is believed: someone may have taken the label off the
		// issue, and its text still carries the marker.
		if (verdict.kind === "none" && adapter.searchText && adapter.parseSearchText && settled) {
			verdict = await look(() => adapter.searchText!(ctx.secret, place.options, ticket.marker), adapter.parseSearchText);
		}
		const now = ctx.now();
		switch (verdict.kind) {
			case "found":
				this.linkTicket(ticket.id, verdict.ticket, now);
				this.finish(row, "done", now, { status: 200 });
				return { kind: "sent" };
			case "none": {
				if (!settled) {
					// Too soon to be sure: look again once the create has settled. Not an attempt.
					this.sql.exec(`UPDATE ticket_jobs SET next_at = ?, updated_at = ? WHERE id = ?`, settledAt, now, row.id);
					return { kind: "sent" };
				}
				// The label was known to be lost when the create went out, or was seen lost since with the same credential.
				if (Number(ticket.create_marker_dropped) === 1 || this.markerDropped(ticket.create_revision ?? ctx.revision)) {
					// The issue would not carry the label, so "none" proves nothing: a person must look.
					this.askToLook(row, ticket.id, now, 200, MARKER_DROPPED_REASON);
					return { kind: "sent" };
				}
				// Not created: the next step creates it, at once.
				this.setState(ticket.id, "pending", now);
				this.sql.exec(`UPDATE ticket_jobs SET next_at = ?, updated_at = ? WHERE id = ?`, now, now, row.id);
				return { kind: "sent" };
			}
			case "refused":
				// No search will ever tell, and creating on a guess could make a second issue: a person must look.
				this.askToLook(row, ticket.id, now, verdict.status, place.moved ? OLD_PLACE_UNCHECKED_REASON(place.name) : SEARCH_REFUSED_REASON);
				return { kind: "sent" };
			case "auth":
				if (place.moved && verdict.status !== 401) {
					// The connection works; it just cannot read the old place. Pausing it would stop every other ticket.
					this.askToLook(row, ticket.id, now, verdict.status, OLD_PLACE_UNCHECKED_REASON(place.name));
					return { kind: "sent" };
				}
				this.recordError(row, now, verdict.status, ctx.scrub(verdict.error));
				return { kind: "auth", status: verdict.status, error: verdict.error };
			case "inconclusive":
				// Stay `searching`: the next attempt searches again, and nothing is created meanwhile.
				this.sql.exec(`UPDATE tickets SET last_error = ?, updated_at = ? WHERE id = ?`, ctx.scrub(verdict.error), now, ticket.id);
				return this.retryLater(row, ticket.id, verdict.status, ctx.scrub(verdict.error), verdict.retryAfterMs, now);
		}
	}

	/** Its issue may exist and no search can tell: fail it, and let the person's Retry create without searching. */
	private askToLook(row: TicketJobRow, ticketId: string, now: number, status: number, reason: string): void {
		this.finish(row, "failed", now, { status, error: reason });
		this.failTicket(ticketId, now, reason);
		this.sql.exec(`UPDATE tickets SET look_first = 1 WHERE id = ?`, ticketId);
	}

	private async commentStep(row: TicketJobRow, ticket: TicketRow, event: TicketEvent, ctx: StepContext): Promise<StepResult> {
		const { adapter } = ctx;
		const remote: RemoteTicket = { remoteId: ticket.remote_id ?? "", remoteKey: ticket.remote_key ?? "", url: ticket.url };
		// The issue number only means something where the issue was created.
		const place = placeOf(ticket, ctx);
		let verdict: TicketVerdict;
		try {
			const clientId = await uuidV5(row.id);
			const answer = await sendOnce(ctx, () => adapter.comment(event, ctx.secret, place.options, remote, { clientId }));
			verdict = adapter.parseComment(answer.status, answer.headers, answer.body);
		} catch (e) {
			verdict = thrownVerdict(e);
		}
		if (verdict.kind === "auth" && place.moved && verdict.status !== 401) {
			// The credential was changed for another repository: this reply fails, the connection goes on.
			verdict = { kind: "reject", status: verdict.status, error: OLD_PLACE_REPLY_REASON(place.name, verdict.error) };
		}
		const now = ctx.now();
		switch (verdict.kind) {
			case "ok":
			case "exists":
				// Recorded at once: a comment that was accepted is never sent again.
				this.finish(row, "done", now, { status: 200, remoteId: verdict.kind === "ok" ? verdict.ticket.remoteId || null : null });
				this.sql.exec(`UPDATE tickets SET updated_at = ? WHERE id = ?`, now, ticket.id);
				return { kind: "sent" };
			case "auth":
				this.recordError(row, now, verdict.status, ctx.scrub(verdict.error));
				return { kind: "auth", status: verdict.status, error: verdict.error };
			case "reject":
				this.finish(row, "failed", now, { status: verdict.status, error: ctx.scrub(verdict.error) });
				return { kind: "sent" };
			case "retry":
				return this.retryLater(row, null, verdict.status, ctx.scrub(verdict.error), verdict.retryAfterMs, now);
		}
	}

	/** Schedule the next attempt, or give up (failing the ticket too for a create). */
	private retryLater(row: TicketJobRow, ticketId: string | null, status: number, error: string, retryAfter: number | null, now: number): StepResult {
		// A rate limit is the service pacing us, not a failure: it costs no attempt.
		const attempts = status === 429 || (retryAfter !== null && status === 403) ? Number(row.attempts) : Number(row.attempts) + 1;
		const backoff = webhookRetryDelayMs(Math.max(attempts, 1));
		const wait = retryAfter !== null ? Math.min(Math.max(retryAfter, 1000), WEBHOOK_RETRY_AFTER_MAX_MS) : backoff;
		if (attempts >= WEBHOOK_MAX_ATTEMPTS || wait === null) {
			this.sql.exec(`UPDATE ticket_jobs SET attempts = ? WHERE id = ?`, attempts, row.id);
			this.finish(row, "failed", now, { status: status || null, error });
			if (ticketId) this.failTicket(ticketId, now, error);
			return { kind: "sent" };
		}
		this.sql.exec(
			`UPDATE ticket_jobs SET attempts = ?, next_at = ?, last_status = ?, last_error = ?, updated_at = ? WHERE id = ?`,
			attempts,
			now + wait,
			status || null,
			error,
			now,
			row.id,
		);
		return retryAfter !== null ? { kind: "rate", ms: wait } : { kind: "sent" };
	}

	private recordError(row: TicketJobRow, now: number, status: number, error: string): void {
		this.sql.exec(`UPDATE ticket_jobs SET last_status = ?, last_error = ?, updated_at = ? WHERE id = ?`, status || null, error, now, row.id);
	}

	private finish(row: TicketJobRow, status: "done" | "failed", now: number, info: { status?: number | null; error?: string; remoteId?: string | null }): void {
		this.sql.exec(
			`UPDATE ticket_jobs SET status = ?, last_status = COALESCE(?, last_status), last_error = ?, remote_id = COALESCE(?, remote_id),
			        attempts = attempts + CASE WHEN ? = 'done' THEN 1 ELSE 0 END, payload = CASE WHEN ? = 'done' THEN ? ELSE payload END, updated_at = ?
			  WHERE id = ?`,
			status,
			info.status ?? null,
			info.error ?? null,
			info.remoteId ?? null,
			status,
			status,
			trimmedPayload(row.payload),
			now,
			row.id,
		);
	}

	private setState(ticketId: string, state: TicketState, now: number, error?: string): void {
		this.sql.exec(
			`UPDATE tickets SET state = ?, last_error = COALESCE(?, last_error), updated_at = ? WHERE id = ?`,
			state,
			error ?? null,
			now,
			ticketId,
		);
	}

	/** Linked: record the issue, and send the replies that were waiting for it. */
	private linkTicket(ticketId: string, remote: RemoteTicket, now: number): void {
		this.sql.exec(
			`UPDATE tickets SET state = 'linked', remote_id = ?, remote_key = ?, url = ?, last_error = NULL, updated_at = ? WHERE id = ?`,
			remote.remoteId,
			remote.remoteKey,
			remote.url,
			now,
			ticketId,
		);
		this.sql.exec(
			`UPDATE ticket_jobs SET status = 'pending', next_at = ?, last_error = NULL, updated_at = ?,
			        attempts = CASE WHEN status = 'failed' THEN 0 ELSE attempts END,
			        window_at = CASE WHEN status = 'failed' THEN ? ELSE window_at END
			  WHERE ticket_id = ? AND kind = 'comment' AND (status = 'pending' OR (status = 'failed' AND last_error IN (?, ?)))`,
			now,
			now,
			now,
			ticketId,
			WAIT_TIMEOUT_REASON,
			TICKET_FAILED_REASON,
		);
	}

	/** Failed: its waiting replies fail too (a retry of the ticket brings them back). */
	private failTicket(ticketId: string, now: number, error: string): void {
		this.sql.exec(`UPDATE tickets SET state = 'failed', last_error = ?, updated_at = ? WHERE id = ?`, error, now, ticketId);
		this.sql.exec(
			`UPDATE ticket_jobs SET status = 'failed', last_error = ?, updated_at = ? WHERE ticket_id = ? AND kind = 'comment' AND status = 'pending'`,
			TICKET_FAILED_REASON,
			now,
			ticketId,
		);
	}

	/** Fail every pending job: this connection cannot open tickets (it is a chat connection). */
	failAll(now: number, error: string): void {
		this.sql.exec(`UPDATE ticket_jobs SET status = 'failed', last_error = ?, updated_at = ? WHERE status = 'pending'`, error, now);
		this.sql.exec(`UPDATE tickets SET state = 'failed', last_error = ?, updated_at = ? WHERE state != 'linked'`, error, now);
	}

	// ── History and retry ──────────────────────────────────────────

	list(limit = 50, covered: string[] | null = null): TicketSummary[] {
		const n = Math.min(Math.max(Math.floor(limit) || 50, 1), TICKETS_LISTED);
		// The mailboxes are part of the query: rows the caller may not see must not use up the limit.
		const rows = (
			covered === null
				? this.sql.exec(`SELECT * FROM tickets ORDER BY updated_at DESC LIMIT ?`, n)
				: this.sql.exec(
						`SELECT * FROM tickets WHERE LOWER(mailbox) IN (SELECT value FROM json_each(?)) ORDER BY updated_at DESC LIMIT ?`,
						JSON.stringify(covered.map((m) => m.toLowerCase())),
						n,
					)
		).toArray() as unknown as TicketRow[];
		return rows.map((row) => this.summary(row));
	}

	summary(row: TicketRow): TicketSummary {
		const counts = this.sql
			.exec(`SELECT status, COUNT(*) AS n FROM ticket_jobs WHERE ticket_id = ? AND kind = 'comment' GROUP BY status`, row.id)
			.toArray() as { status: string; n: number }[];
		const count = (status: string) => Number(counts.find((c) => c.status === status)?.n ?? 0);
		const state = (["pending", "searching", "creating", "linked", "failed"] as const).find((s) => s === row.state) ?? "pending";
		return {
			id: row.id,
			state,
			remoteKey: row.remote_key,
			url: row.url,
			subject: row.subject,
			mailbox: row.mailbox,
			deliveredTo: row.scope,
			lastError: state === "linked" && count("failed") > 0 ? this.failedReplyError(row.id) : row.last_error,
			comments: { sent: count("done"), pending: count("pending"), failed: count("failed") },
			createdAt: iso(row.created_at),
			updatedAt: iso(row.updated_at),
		};
	}

	/** Why the newest failed reply of a linked ticket was not added. Gone once a retry sends it. */
	private failedReplyError(ticketId: string): string | null {
		const row = this.sql
			.exec(`SELECT last_error FROM ticket_jobs WHERE ticket_id = ? AND kind = 'comment' AND status = 'failed' ORDER BY updated_at DESC, id LIMIT 1`, ticketId)
			.toArray()[0] as { last_error: string | null } | undefined;
		return row?.last_error ?? null;
	}

	/**
	 * Try a failed ticket again: a create that may have reached the service
	 * searches first. For a linked ticket, its failed replies are sent again.
	 * A ticket that failed because no search could tell whether its issue
	 * exists (`look_first`) is created at once: the person was asked to look
	 * first. Returns the ticket; `refused` when it cannot be tried
	 * again (its create was cleaned up); null when there is none (or it is not
	 * the caller's to see).
	 */
	retry(id: string, now: number, covered: string[] | null): TicketSummary | { refused: string; ticket: TicketSummary } | null {
		const ticket = this.ticket(id);
		if (!ticket) return null;
		if (covered !== null && !covered.includes(String(ticket.mailbox).toLowerCase())) return null;
		if (ticket.state === "failed") {
			if (!this.job(ticket.create_job_id)) {
				// Nothing left to run: say so, rather than a "pending" that never moves.
				this.sql.exec(`UPDATE tickets SET last_error = ?, updated_at = ? WHERE id = ?`, TOO_OLD_REASON, now, id);
				return { refused: TOO_OLD_REASON, ticket: this.summary(this.ticket(id)!) };
			}
			const searchFirst = Number(ticket.maybe_created) === 1 && Number(ticket.look_first) !== 1;
			this.sql.exec(`UPDATE tickets SET state = ?, updated_at = ? WHERE id = ?`, searchFirst ? "searching" : "pending", now, id);
			// A new window and a full set of attempts: the person asked for it.
			this.sql.exec(
				`UPDATE ticket_jobs SET status = 'pending', attempts = 0, next_at = ?, window_at = ?, updated_at = ? WHERE id = ? AND status = 'failed'`,
				now,
				now,
				now,
				ticket.create_job_id,
			);
			this.sql.exec(
				`UPDATE ticket_jobs SET status = 'pending', attempts = 0, next_at = ?, window_at = ?, updated_at = ?
				  WHERE ticket_id = ? AND kind = 'comment' AND status = 'failed' AND last_error = ?`,
				now,
				now,
				now,
				id,
				TICKET_FAILED_REASON,
			);
		} else if (ticket.state === "linked") {
			this.sql.exec(
				`UPDATE ticket_jobs SET status = 'pending', attempts = 0, next_at = ?, window_at = ?, updated_at = ?
				  WHERE ticket_id = ? AND kind = 'comment' AND status = 'failed'`,
				now,
				now,
				now,
				id,
			);
		}
		return this.summary(this.ticket(id)!);
	}

	// ── Upkeep (called by the drain) ───────────────────────────────

	/** Forget tickets with no mail for {@link TICKET_KEEP_MS} and no work left. */
	private forgetOld(now: number): void {
		const old = this.sql.exec(`SELECT id FROM tickets WHERE updated_at < ?`, now - TICKET_KEEP_MS).toArray() as { id: string }[];
		for (const { id } of old) {
			if (this.sql.exec(`SELECT 1 AS x FROM ticket_jobs WHERE ticket_id = ? AND status = 'pending'`, id).toArray().length > 0) continue;
			this.sql.exec(`DELETE FROM ticket_links WHERE ticket_id = ?`, id);
			this.sql.exec(`DELETE FROM ticket_jobs WHERE ticket_id = ?`, id);
			this.sql.exec(`DELETE FROM tickets WHERE id = ?`, id);
		}
	}

	prune(now: number, maxAgeMs: number): void {
		// Gave up after the delivery window, like notifications.
		const stale = this.sql
			.exec(`SELECT * FROM ticket_jobs WHERE status = 'pending' AND COALESCE(window_at, created_at) < ?`, now - maxAgeMs)
			.toArray() as unknown as TicketJobRow[];
		for (const row of stale) {
			// Failed a moment ago with its ticket: keep that reason, which is what a Retry of the ticket brings back.
			if (this.job(row.id)?.status !== "pending") continue;
			this.finish(row, "failed", now, { error: "Not sent within 3 days" });
			if (row.kind === "create") this.failTicket(row.ticket_id, now, "Not created within 3 days");
		}
		this.forgetOld(now);
		// Finished jobs beyond the newest 500 go, except the failed jobs of a ticket
		// that is not linked: its create is what Retry runs again, and its waiting
		// replies are what a late link sends. They go with the ticket after a year.
		this.sql.exec(
			`DELETE FROM ticket_jobs WHERE id IN
			   (SELECT j.id FROM ticket_jobs j LEFT JOIN tickets t ON t.id = j.ticket_id
			     WHERE j.status != 'pending' AND NOT (j.status = 'failed' AND t.id IS NOT NULL AND t.state != 'linked')
			     ORDER BY j.updated_at DESC LIMIT -1 OFFSET ?)`,
			TICKET_JOBS_KEPT,
		);
	}
}

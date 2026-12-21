/**
 * Linear: an issue per conversation, a comment per reply. A preview adapter
 * (see shared/adapters.ts): built and tested, not offered until it passes a
 * live check.
 *
 * GraphQL at https://api.linear.app/graphql with a personal API key in the
 * `Authorization` header as it is (no `Bearer`).
 *   - create:    issueCreate(input: {id, teamId, title, description})
 *   - read back: issue(id) { id identifier url }
 *   - comment:   commentCreate(input: {id, issueId, body})
 *   - check:     viewer { id } and team(id) { name key }
 *
 * No duplicates: the create names the issue's id itself (a UUID v5 of the
 * job's id), so a retry after an ambiguous failure names the same issue, and
 * Linear's "already exists" counts as created; the issue is then read back
 * for its key and URL. Comments name their id the same way.
 *
 * Limits: 2,500 requests an hour per key (a `RATELIMITED` error, with
 * `X-RateLimit-Requests-Reset` in epoch milliseconds).
 */

import type { ConnectionOptions, TicketEvent } from "../../../shared/adapters";
import { clip } from "./index";
import { commentBody, retryAfterMs, ticketBody, ticketTitle, type RemoteTicket, type TicketAdapter, type TicketVerdict } from "./ticket";

export const LINEAR_API = "https://api.linear.app/graphql";

export const ISSUE_CREATE = `mutation CloudMailIssueCreate($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { id identifier url } } }`;
export const ISSUE_READ = `query CloudMailIssue($id: String!) { issue(id: $id) { id identifier url } }`;
export const COMMENT_CREATE = `mutation CloudMailCommentCreate($input: CommentCreateInput!) { commentCreate(input: $input) { success comment { id url } } }`;
export const CHECK = `query CloudMailCheck($teamId: String!) { viewer { id } team(id: $teamId) { id name key } }`;

function request(secret: string, query: string, variables: Record<string, unknown>): Request {
	return new Request(LINEAR_API, {
		method: "POST",
		headers: { Authorization: secret, "Content-Type": "application/json", "User-Agent": "CloudMail" },
		body: JSON.stringify({ query, variables }),
	});
}

interface GraphQLError {
	message?: unknown;
	extensions?: { code?: unknown; type?: unknown; userPresentableMessage?: unknown };
}

interface Parsed {
	data: Record<string, unknown> | null;
	errors: GraphQLError[];
}

function parse(body: string): Parsed | null {
	try {
		const parsed = JSON.parse(body) as { data?: unknown; errors?: unknown };
		return {
			data: parsed.data && typeof parsed.data === "object" ? (parsed.data as Record<string, unknown>) : null,
			errors: Array.isArray(parsed.errors) ? (parsed.errors as GraphQLError[]) : [],
		};
	} catch {
		return null;
	}
}

function errorMessage(errors: GraphQLError[], status: number, body: string): string {
	const first = errors[0];
	const text =
		(typeof first?.extensions?.userPresentableMessage === "string" && first.extensions.userPresentableMessage) ||
		(typeof first?.message === "string" && first.message) ||
		body;
	return clip(String(text), 200) || `HTTP ${status}`;
}

function codes(errors: GraphQLError[]): string {
	return errors.map((e) => `${String(e.extensions?.code ?? "")} ${String(e.extensions?.type ?? "")} ${String(e.message ?? "")}`).join(" | ");
}

/** How long a rate limit asks us to wait. */
function rateLimitWait(h: Headers, now = Date.now()): number | null {
	const after = retryAfterMs(h.get("retry-after"), now);
	if (after !== null) return after;
	const reset = Number(h.get("x-ratelimit-requests-reset"));
	return Number.isFinite(reset) && reset > 0 ? Math.max(0, reset - now) : null;
}

const ALREADY_EXISTS = /already exists|duplicate (key|id|entity)|unique constraint|conflict/i;

/**
 * The answers every call shares. `mayExist`: a create with a client id, where
 * "already exists" means our earlier attempt worked.
 */
function classify(status: number, h: Headers, body: string, mayExist: boolean): { verdict: TicketVerdict } | { parsed: Parsed } {
	const parsed = parse(body);
	const errors = parsed?.errors ?? [];
	const seen = codes(errors);
	if (status === 429 || /RATELIMITED/i.test(seen)) {
		return { verdict: { kind: "retry", status, error: errorMessage(errors, status, body), retryAfterMs: rateLimitWait(h), ambiguous: false } };
	}
	if (status === 401 || status === 403 || /AUTHENTICATION_ERROR|FORBIDDEN/i.test(seen)) {
		return { verdict: { kind: "auth", status, error: errorMessage(errors, status, body) } };
	}
	if (errors.length > 0) {
		if (mayExist && ALREADY_EXISTS.test(seen)) return { verdict: { kind: "exists" } };
		// A team that is gone, or not the key's: a person must fix the connection.
		if (/team/i.test(seen) && /not found|ENTITY_NOT_FOUND|does not exist/i.test(seen)) {
			return { verdict: { kind: "auth", status, error: errorMessage(errors, status, body) } };
		}
		if (status >= 500) return { verdict: { kind: "retry", status, error: errorMessage(errors, status, body), retryAfterMs: null, ambiguous: true } };
		if (/INTERNAL/i.test(seen)) return { verdict: { kind: "retry", status, error: errorMessage(errors, status, body), retryAfterMs: null, ambiguous: true } };
		return { verdict: { kind: "reject", status, error: errorMessage(errors, status, body) } };
	}
	if (status < 200 || status >= 300 || !parsed) {
		return {
			verdict: { kind: "retry", status, error: errorMessage(errors, status, body), retryAfterMs: retryAfterMs(h.get("retry-after")), ambiguous: status >= 500 || status < 300 },
		};
	}
	return { parsed };
}

function issueFrom(value: unknown): RemoteTicket | null {
	const issue = value as { id?: unknown; identifier?: unknown; url?: unknown } | null;
	if (!issue || typeof issue.id !== "string") return null;
	return { remoteId: issue.id, remoteKey: typeof issue.identifier === "string" ? issue.identifier : issue.id, url: typeof issue.url === "string" ? issue.url : null };
}

export const linearAdapter: TicketAdapter = {
	type: "linear",
	dedup: "client_id",

	create(event: TicketEvent, secret: string, options: ConnectionOptions, ctx): Request {
		if (!options.teamId) throw new Error("This Linear connection has no team. Set the team id.");
		return request(secret, ISSUE_CREATE, {
			input: { id: ctx.clientId, teamId: options.teamId, title: ticketTitle(event), description: ticketBody(event, ctx.marker) },
		});
	},

	parseCreate(status: number, h: Headers, body: string): TicketVerdict {
		const read = classify(status, h, body, true);
		if ("verdict" in read) return read.verdict;
		const result = read.parsed.data?.issueCreate as { success?: unknown; issue?: unknown } | undefined;
		const ticket = issueFrom(result?.issue);
		if (result?.success === true && ticket) return { kind: "ok", ticket };
		// Answered without the issue: read it back by its id (a retry names the same one anyway).
		return { kind: "exists" };
	},

	readBack(secret: string, _options: ConnectionOptions, clientId: string): Request {
		return request(secret, ISSUE_READ, { id: clientId });
	},

	parseReadBack(status: number, h: Headers, body: string): TicketVerdict {
		const read = classify(status, h, body, false);
		if ("verdict" in read) {
			// Not there after all: the create did not happen, so creating again (same id) is safe.
			if (read.verdict.kind === "reject") return { kind: "retry", status, error: read.verdict.error, retryAfterMs: null, ambiguous: false };
			return read.verdict;
		}
		const ticket = issueFrom(read.parsed.data?.issue);
		return ticket ? { kind: "ok", ticket } : { kind: "retry", status, error: "Linear has no issue with that id yet", retryAfterMs: null, ambiguous: false };
	},

	comment(event: TicketEvent, secret: string, _options: ConnectionOptions, ticket: RemoteTicket, ctx): Request {
		return request(secret, COMMENT_CREATE, { input: { id: ctx.clientId, issueId: ticket.remoteId, body: commentBody(event) } });
	},

	parseComment(status: number, h: Headers, body: string): TicketVerdict {
		const read = classify(status, h, body, true);
		if ("verdict" in read) {
			// The comment we named exists already: an earlier attempt worked.
			if (read.verdict.kind === "exists") return { kind: "ok", ticket: { remoteId: "", remoteKey: "comment", url: null } };
			return read.verdict;
		}
		const result = read.parsed.data?.commentCreate as { success?: unknown; comment?: { id?: unknown; url?: unknown } } | undefined;
		if (result?.success !== true) return { kind: "retry", status, error: "Linear did not confirm the comment", retryAfterMs: null, ambiguous: true };
		const id = typeof result.comment?.id === "string" ? result.comment.id : "";
		return { kind: "ok", ticket: { remoteId: id, remoteKey: "comment", url: typeof result.comment?.url === "string" ? result.comment.url : null } };
	},

	check(secret: string, options: ConnectionOptions): Request {
		return request(secret, CHECK, { teamId: options.teamId ?? "" });
	},

	parseCheck(status: number, h: Headers, body: string) {
		const read = classify(status, h, body, false);
		if ("verdict" in read) {
			const v = read.verdict;
			if (v.kind === "auth") return { ok: false as const, status: v.status, error: v.error.includes("team") ? v.error : `Linear refused the key or the team: ${v.error}` };
			if (v.kind === "ok" || v.kind === "exists") return { ok: true as const, detail: "Can reach Linear." };
			return { ok: false as const, status: v.status, error: v.error };
		}
		const team = read.parsed.data?.team as { name?: unknown; key?: unknown } | null | undefined;
		if (!team) return { ok: false as const, status, error: "The key works, but that team was not found." };
		return { ok: true as const, detail: `Can reach the team ${String(team.name ?? "")}${team.key ? ` (${String(team.key)})` : ""}. No issue was created.` };
	},
};

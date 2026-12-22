/**
 * GitHub Issues: an issue per conversation, a comment per reply.
 *
 * REST v3 on api.github.com with a fine-grained personal access token
 * (Issues: read and write, on one repository), `Authorization: Bearer`.
 *   - create:  POST /repos/{owner}/{repo}/issues  {title, body, labels: [marker]}
 *   - search:  GET  /repos/{owner}/{repo}/issues?labels=<marker>&state=all
 *              GET  /search/issues?q="<marker>" in:body repo:{owner}/{repo}
 *   - comment: POST /repos/{owner}/{repo}/issues/{number}/comments  {body}
 *   - check:   GET  /repos/{owner}/{repo}
 *
 * GitHub has no idempotency key, so the issue carries a marker: the label
 * `cm-<hash>` and a footer line in its body. After an ambiguous failure the
 * connection lists issues with that label (the issues list reads the
 * database, not the search index) before it creates again. When none has it,
 * GitHub's search looks for the footer line, for an issue whose label was
 * taken off by hand.
 *
 * Limits: 80 content-creating requests a minute and 500 an hour; a primary
 * limit answers 403 or 429 with `x-ratelimit-remaining: 0` and
 * `x-ratelimit-reset` (epoch seconds), a secondary one with `retry-after`.
 */

import type { ConnectionOptions, TicketEvent } from "../../../shared/adapters";
import { clip } from "./index";
import {
	commentBody,
	errorText,
	retryAfterMs,
	ticketBody,
	ticketTitle,
	type RemoteTicket,
	type SearchVerdict,
	type TicketAdapter,
	type TicketVerdict,
} from "./ticket";

const API = "https://api.github.com";

function repoPath(options: ConnectionOptions): string {
	const repo = options.repo ?? "";
	const [owner, name] = repo.split("/");
	if (!owner || !name) throw new Error("This GitHub connection has no repository. Set one (owner/name).");
	return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
}

function headers(secret: string, json: boolean): Record<string, string> {
	return {
		Authorization: `Bearer ${secret}`,
		Accept: "application/vnd.github+json",
		"X-GitHub-Api-Version": "2022-11-28",
		"User-Agent": "CloudMail",
		...(json ? { "Content-Type": "application/json" } : {}),
	};
}

/** How long a rate limit asks us to wait: `retry-after`, else until `x-ratelimit-reset`. */
function rateLimitWait(h: Headers, now = Date.now()): number | null {
	const after = retryAfterMs(h.get("retry-after"), now);
	if (after !== null) return after;
	const reset = Number(h.get("x-ratelimit-reset"));
	return Number.isFinite(reset) && reset > 0 ? Math.max(0, reset * 1000 - now) : null;
}

function isRateLimit(status: number, h: Headers, body: string): boolean {
	if (status === 429) return true;
	return status === 403 && (h.get("retry-after") !== null || h.get("x-ratelimit-remaining") === "0" || /rate limit/i.test(body));
}

/** The answers every call shares; null when the caller reads a 2xx itself. */
function classifyError(status: number, h: Headers, body: string, what: "create" | "comment"): TicketVerdict | null {
	if (status >= 200 && status < 300) return null;
	const error = errorText(body, status);
	if (isRateLimit(status, h, body)) return { kind: "retry", status, error, retryAfterMs: rateLimitWait(h), ambiguous: false };
	if (status === 401) return { kind: "auth", status, error };
	// A locked conversation refuses comments; a deleted issue is gone (410). Neither is the credential's fault.
	if (what === "comment" && ((status === 403 && /locked/i.test(body)) || status === 410)) return { kind: "reject", status, error };
	// 403: the token lacks Issues: write; 404: the repository is gone or the token cannot see it; 410: issues are off.
	if (status === 403 || status === 404 || status === 410) return { kind: "auth", status, error };
	if (status === 400 || status === 413 || status === 422) return { kind: "reject", status, error };
	// A 5xx may come after GitHub acted on the request.
	return { kind: "retry", status, error, retryAfterMs: retryAfterMs(h.get("retry-after")), ambiguous: status >= 500 };
}

function issueFrom(value: unknown): RemoteTicket | null {
	const issue = value as { number?: unknown; html_url?: unknown } | null;
	if (!issue || typeof issue.number !== "number") return null;
	return { remoteId: String(issue.number), remoteKey: `#${issue.number}`, url: typeof issue.html_url === "string" ? issue.html_url : null };
}

/** The oldest issue in a list from GitHub (pull requests left out). */
function firstIssue(list: unknown[]): SearchVerdict {
	const issues = list
		.filter((x) => x && typeof x === "object" && !("pull_request" in (x as object)))
		.map(issueFrom)
		.filter((x): x is RemoteTicket => x !== null)
		.sort((a, b) => Number(a.remoteId) - Number(b.remoteId));
	return issues[0] ? { kind: "found", ticket: issues[0] } : { kind: "none" };
}

/**
 * The issue named by an answer that did not parse (cut, or odd): its own
 * `html_url` ends with its number, and the issue's own fields come before any
 * nested object's in GitHub's answer.
 */
function issueFromText(body: string): RemoteTicket | null {
	const m = /"html_url"\s*:\s*"(https:\/\/github\.com\/[^"\s]+\/issues\/(\d+))"/.exec(body);
	return m ? { remoteId: m[2]!, remoteKey: `#${m[2]}`, url: m[1]! } : null;
}

export const githubAdapter: TicketAdapter = {
	type: "github",
	dedup: "search",

	create(event: TicketEvent, secret: string, options: ConnectionOptions, ctx): Request {
		return new Request(`${API}${repoPath(options)}/issues`, {
			method: "POST",
			headers: headers(secret, true),
			body: JSON.stringify({ title: ticketTitle(event), body: ticketBody(event, ctx.marker), labels: [ctx.marker] }),
		});
	},

	parseCreate(status: number, h: Headers, body: string, ctx?: { marker: string }): TicketVerdict {
		const failed = classifyError(status, h, body, "create");
		if (failed) return failed;
		let ticket: RemoteTicket | null = null;
		let labels: unknown;
		try {
			const parsed = JSON.parse(body) as { labels?: unknown };
			ticket = issueFrom(parsed);
			labels = parsed?.labels;
		} catch {
			ticket = issueFromText(body);
		}
		// Created, but which issue is unknown: the search finds it by its marker.
		if (!ticket) return { kind: "retry", status, error: "GitHub's answer could not be read", retryAfterMs: null, ambiguous: true };
		// GitHub drops labels on a new issue, without an error, when the token's account cannot push.
		const markerDropped =
			!!ctx && Array.isArray(labels) && !labels.some((l) => (typeof l === "string" ? l : (l as { name?: unknown })?.name) === ctx.marker);
		// Known only when the answer listed the labels: true (dropped) or false (kept).
		return ctx && Array.isArray(labels) ? { kind: "ok", ticket, markerDropped } : { kind: "ok", ticket };
	},

	search(secret: string, options: ConnectionOptions, marker: string): Request {
		return new Request(`${API}${repoPath(options)}/issues?labels=${encodeURIComponent(marker)}&state=all&per_page=10`, {
			method: "GET",
			headers: headers(secret, false),
		});
	},

	parseSearch(status: number, h: Headers, body: string): SearchVerdict {
		if (status >= 200 && status < 300) {
			let list: unknown;
			try {
				list = JSON.parse(body);
			} catch {
				return { kind: "inconclusive", status, error: "GitHub's answer could not be read", retryAfterMs: null };
			}
			if (!Array.isArray(list)) return { kind: "inconclusive", status, error: "GitHub's answer was not a list", retryAfterMs: null };
			return firstIssue(list);
		}
		const error = errorText(body, status);
		if (isRateLimit(status, h, body)) return { kind: "inconclusive", status, error, retryAfterMs: rateLimitWait(h) };
		if (status === 401 || status === 403 || status === 404 || status === 410) return { kind: "auth", status, error };
		return { kind: "inconclusive", status, error, retryAfterMs: retryAfterMs(h.get("retry-after")) };
	},

	searchText(secret: string, options: ConnectionOptions, marker: string): Request {
		const repo = repoPath(options).slice("/repos/".length);
		const q = `"${marker}" in:body repo:${repo} is:issue`;
		return new Request(`${API}/search/issues?q=${encodeURIComponent(q)}&per_page=10`, { method: "GET", headers: headers(secret, false) });
	},

	parseSearchText(status: number, h: Headers, body: string, marker?: string): SearchVerdict {
		if (status >= 200 && status < 300) {
			let found: { incomplete_results?: unknown; items?: unknown };
			try {
				found = JSON.parse(body) as typeof found;
			} catch {
				return { kind: "inconclusive", status, error: "GitHub's answer could not be read", retryAfterMs: null };
			}
			if (!Array.isArray(found?.items)) return { kind: "inconclusive", status, error: "GitHub's answer was not a list", retryAfterMs: null };
			// Search matches words loosely: only an issue whose text has the marker is ours.
			const verdict = firstIssue(found.items.filter((x) => !!marker && String((x as { body?: unknown } | null)?.body ?? "").includes(marker)));
			if (verdict.kind === "none" && found.incomplete_results === true) {
				return { kind: "inconclusive", status, error: "GitHub's search did not finish", retryAfterMs: null };
			}
			return verdict;
		}
		const error = errorText(body, status);
		if (isRateLimit(status, h, body)) return { kind: "inconclusive", status, error, retryAfterMs: rateLimitWait(h) };
		// 401 is the token's fault; any other 4xx means this token cannot search here, which proves nothing about the issue.
		if (status === 401) return { kind: "auth", status, error };
		if (status >= 400 && status < 500) return { kind: "refused", status, error };
		return { kind: "inconclusive", status, error, retryAfterMs: retryAfterMs(h.get("retry-after")) };
	},

	comment(event: TicketEvent, secret: string, options: ConnectionOptions, ticket: RemoteTicket): Request {
		if (!/^\d+$/.test(ticket.remoteId)) throw new Error("The linked GitHub issue has no number");
		return new Request(`${API}${repoPath(options)}/issues/${ticket.remoteId}/comments`, {
			method: "POST",
			headers: headers(secret, true),
			body: JSON.stringify({ body: commentBody(event) }),
		});
	},

	parseComment(status: number, h: Headers, body: string): TicketVerdict {
		const failed = classifyError(status, h, body, "comment");
		if (failed) return failed;
		let id = "";
		let url: string | null = null;
		try {
			const parsed = JSON.parse(body) as { id?: unknown; html_url?: unknown };
			if (typeof parsed.id === "number" || typeof parsed.id === "string") id = String(parsed.id);
			if (typeof parsed.html_url === "string") url = parsed.html_url;
		} catch {
			// a 2xx is what counts: the comment exists
		}
		return { kind: "ok", ticket: { remoteId: id, remoteKey: id ? `comment ${id}` : "comment", url } };
	},

	check(secret: string, options: ConnectionOptions): Request {
		return new Request(`${API}${repoPath(options)}`, { method: "GET", headers: headers(secret, false) });
	},

	parseCheck(status: number, h: Headers, body: string) {
		if (status >= 200 && status < 300) {
			try {
				const repo = JSON.parse(body) as {
					full_name?: unknown;
					has_issues?: unknown;
					private?: unknown;
					permissions?: { admin?: unknown; maintain?: unknown; push?: unknown; triage?: unknown };
				};
				if (repo.has_issues === false) return { ok: false as const, status: 409, error: "Issues are turned off in this repository. Turn them on in its settings." };
				const lines = [`Can reach ${typeof repo.full_name === "string" ? repo.full_name : "the repository"}. No issue was created.`];
				// Tickets copy email text into the repository.
				if (repo.private === false) lines.push("This repository is public: anyone can read the tickets, including the text of the emails.");
				// GitHub keeps labels on a new issue only for people who can push (or triage); without them a ticket that may be a duplicate cannot be checked.
				const p = repo.permissions;
				const markerDropped = !!p && typeof p === "object" && !p.admin && !p.maintain && !p.push && !p.triage;
				if (markerDropped) {
					lines.push(
						"This token's account cannot set labels on new issues, so if GitHub ever does not answer clearly, CloudMail cannot check for a duplicate issue. Give the account write access to the repository to avoid that.",
					);
				}
				return { ok: true as const, detail: lines.join(" "), ...(markerDropped ? { markerDropped: true } : {}) };
			} catch {
				return { ok: true as const, detail: "Can reach the repository. No issue was created." };
			}
		}
		if (isRateLimit(status, h, body)) return { ok: false as const, status, error: "GitHub asked us to wait. Try again in a minute." };
		if (status === 401) return { ok: false as const, status, error: "GitHub refused the token." };
		if (status === 404 || status === 403) return { ok: false as const, status, error: "The repository was not found, or the token cannot see it. Check the name and the token's repository access." };
		return { ok: false as const, status, error: clip(errorText(body, status), 200) };
	},
};

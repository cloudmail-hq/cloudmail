/**
 * Why an AI gateway's calls fail, in words an administrator can act on.
 *
 * `gatewayFailure` reduces an error to a kind, an HTTP status and the model
 * asked for. That is all that is stored or shown: never the gateway's own
 * text, which can quote the key or the request (mail).
 */

import type { AiRole } from "./ai-providers";
import { ROLE_LABELS } from "./ai-gateway";
import { LICENCE_REQUIRED_MESSAGE } from "./licence";

export const GATEWAY_FAILURE_KINDS = ["key-refused", "unknown-model", "unreachable", "limited", "key-unreadable", "error"] as const;
export type GatewayFailureKind = (typeof GATEWAY_FAILURE_KINDS)[number];

export interface GatewayFailure {
	kind: GatewayFailureKind;
	/** The HTTP status the gateway answered with, if it answered. */
	status: number | null;
	/** The model the failed call asked for. */
	model: string | null;
	/** Epoch ms. */
	at: number;
}

interface ErrorLike {
	name?: unknown;
	message?: unknown;
	statusCode?: unknown;
	status?: unknown;
	code?: unknown;
	lastError?: unknown;
}

/** The error of the last try, out of the AI SDK's wrapper for retried calls. */
export function lastGatewayError(e: unknown): unknown {
	const err = e as ErrorLike | null;
	return err?.name === "AI_RetryError" && err.lastError ? err.lastError : e;
}

/** Gateways word it differently, and some send it as a 400, 401 or 403. */
const MODEL_REFUSED =
	/\b(?:unknown|invalid|no such|unsupported) model\b|\bmodel\b.{0,120}?(?:not[ _]found|does(?: not|n't) exist|is not (?:a )?valid|not available)|\baccess (?:to )?(?:the )?model\b/i;

export function gatewayFailure(error: unknown, model: string | null, at: number): GatewayFailure {
	const err = lastGatewayError(error) as ErrorLike | null | undefined;
	const raw = typeof err?.statusCode === "number" ? err.statusCode : typeof err?.status === "number" ? err.status : null;
	// A 2xx means that the answer could not be read; the number would mislead.
	const status = raw !== null && raw >= 300 ? raw : null;
	const of = (kind: GatewayFailureKind): GatewayFailure => ({ kind, status, model, at });

	if (status === null) {
		if (raw !== null) return of("error");
		const noAnswer = err?.name === "GatewayFetchError" || err?.name === "AbortError" || err?.name === "TimeoutError" || err?.name === "AiTimeoutError";
		return of(noAnswer ? "unreachable" : "error");
	}
	const says = String(err?.message ?? "").slice(0, 1_000);
	if (status === 404 || (status < 500 && status !== 429 && MODEL_REFUSED.test(says))) return of("unknown-model");
	if (status === 401 || status === 403) return of("key-refused");
	if (status === 402 || status === 429) return of("limited");
	return of("error");
}

/** A stored failure, or null when it is not one. */
export function parseGatewayFailure(raw: unknown): GatewayFailure | null {
	const v = raw as Partial<GatewayFailure> | null | undefined;
	if (!v || typeof v !== "object" || !GATEWAY_FAILURE_KINDS.includes(v.kind as GatewayFailureKind) || typeof v.at !== "number") return null;
	return {
		kind: v.kind as GatewayFailureKind,
		status: typeof v.status === "number" ? v.status : null,
		model: typeof v.model === "string" ? v.model : null,
		at: v.at,
	};
}

// ── Wording ────────────────────────────────────────────────────────

type Reason = Pick<GatewayFailure, "kind" | "status" | "model">;

/** What the gateway does wrong, to follow its name: "refuses the key (HTTP 401)". */
export function failureClause({ kind, status, model }: Reason): string {
	const http = status === null ? "" : ` (HTTP ${status})`;
	switch (kind) {
		case "key-refused":
			return `refuses the key${http}`;
		case "unknown-model":
			return `doesn't offer the model ${model ?? "it was asked for"}${http}`;
		case "unreachable":
			return "can't be reached or doesn't answer in time";
		case "limited":
			return `is over its limit or out of credit${http}`;
		case "key-unreadable":
			return "can't be used: its stored key can't be read";
		case "error":
			return status === null ? "gives answers that can't be used" : `answers with an error${http}`;
	}
}

/** What to do about it. `here` is for the AI providers page itself. */
export function failureFix(kind: GatewayFailureKind, here = false): string {
	const where = here ? "" : " in Settings → AI providers";
	switch (kind) {
		case "key-refused":
			return `Enter a new key${where}.`;
		case "unknown-model":
			return `Choose another model${where}, or check the gateway's address.`;
		case "unreachable":
			return `Check that the gateway is running, and its address${where}.`;
		case "limited":
			return "Check your plan or credit with the gateway.";
		case "key-unreadable":
			return `Enter the key again${where}. This happens when AUTH_SECRET was changed.`;
		case "error":
			return `Check the gateway's own logs, or use another provider${where}.`;
	}
}

/** Features whose failed call is not made again on Workers AI, whatever the fallback setting. */
const NEVER_FALL_BACK: readonly AiRole[] = ["agent_chat", "auto_draft", "nudge", "embeddings"];

/** What the failure means for the features that use the gateway. */
export function failureEffect(roles: readonly AiRole[], fallback: boolean, everything: boolean): string {
	const stopped = fallback ? roles.filter((r) => NEVER_FALL_BACK.includes(r)) : roles;
	const names = stopped.map((r) => ROLE_LABELS[r]).join(", ");
	if (!fallback && everything) return "AI features don't work until this is fixed.";
	const off = names ? `These don't work until this is fixed: ${names}.` : "";
	if (!fallback || stopped.length === roles.length) return off;
	return `Workers AI stands in for now.${off ? ` ${off}` : ""}`;
}

const CANT_ANSWER = "The assistant can't answer because";
/** The active gateway has no usable model for the assistant. */
export const ASSISTANT_UNAVAILABLE_MESSAGE = "AI provider unavailable. An administrator can check Settings → AI providers.";

/** What the assistant answers instead of a reply. Anyone with the mailbox reads this, not only administrators. */
export function assistantFailureMessage(failure: Reason, paused: boolean): string {
	const why = failure.kind === "unknown-model" ? "doesn't offer the model that the assistant uses" : failureClause({ ...failure, status: null });
	const lead = `${CANT_ANSWER} the AI gateway ${failure.kind === "error" ? "answers with an error" : why}.`;
	const wait = paused ? " Calls to it are paused and tried again every 5 minutes." : "";
	const next =
		failure.kind === "key-refused" || failure.kind === "unknown-model"
			? " An administrator can fix this in Settings → AI providers."
			: `${paused ? "" : " Try again in a few minutes."} If this stays, an administrator can look in Settings → System status.`;
	return lead + wait + next;
}

/** The panel's text for a failed turn: ours as written. Anything else is a transport's, such as "WebSocket closed mid-stream". */
export function assistantErrorText(message: string): string {
	const ours = message.startsWith(CANT_ANSWER) || message === ASSISTANT_UNAVAILABLE_MESSAGE || message === LICENCE_REQUIRED_MESSAGE;
	return ours ? message : "The assistant couldn't answer. Try again.";
}

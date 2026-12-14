/**
 * The link that opens one held send in the app: the approvals page with that
 * approval selected, which shows the message inside its conversation with
 * Approve and Reject on it (and Edit, for a single pending message).
 *
 * Shared by the held-send response (REST, MCP, the CLI and SDKs read it as
 * `approval_url`), approval records, the MCP pending-send reads, push and the
 * approval email. Its own module so `tools.ts` can build it without importing
 * the approval rule.
 */

import { trackingBaseUrl } from "./tracking-send";
import type { Env } from "../types";

/** The app path that opens one approval. A signed-out visitor is sent to sign in and brought back here. */
export function approvalPath(mailboxId: string, id: string): string {
	return `/mail/${encodeURIComponent(mailboxId)}/approvals?id=${encodeURIComponent(id)}`;
}

/** `value` as an http(s) origin, or null. */
function httpOrigin(value: string | null | undefined): string | null {
	if (!value) return null;
	try {
		const url = new URL(value);
		return url.protocol === "https:" || url.protocol === "http:" ? url.origin : null;
	} catch {
		return null;
	}
}

/**
 * The absolute link a person opens to decide on a held send.
 *
 * The deployment's own origin comes first: `APP_URL`, then the origin recorded
 * from signed-in browser sessions. That is the host a reviewer signs in on, and
 * an agent may well have called an API host they have no passkey for.
 * `callerOrigin`, the host the agent reached the deployment on, is used only
 * when neither is known yet, so a fresh deployment still hands back a link
 * someone can click instead of a bare path. Relative only when all three are
 * missing, so it never names another host.
 */
export async function approvalUrl(env: Env, mailboxId: string, id: string, callerOrigin?: string | null): Promise<string> {
	return `${await approvalBase(env, callerOrigin)}${approvalPath(mailboxId, id)}`;
}

/** The origin approval links are built on, by the order `approvalUrl` describes; "" when none is known. */
export async function approvalBase(env: Env, callerOrigin?: string | null): Promise<string> {
	return (await trackingBaseUrl(env)) ?? httpOrigin(callerOrigin) ?? "";
}

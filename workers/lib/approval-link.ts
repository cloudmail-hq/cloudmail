/**
 * The link that opens one held send in the app: the approvals page with that
 * approval selected, which shows the message inside its conversation with
 * Approve, Edit and Reject on it.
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

/**
 * The absolute link a person opens to decide on a held send.
 *
 * Built on `origin`, the host the caller reached the deployment on, when there
 * is one; otherwise on `APP_URL` or the recorded deployment origin. Relative
 * only when none of those is known, so it never names another host.
 */
export async function approvalUrl(env: Env, mailboxId: string, id: string, origin?: string | null): Promise<string> {
	const base = (await trackingBaseUrl(env, origin ?? null)) ?? "";
	return `${base}${approvalPath(mailboxId, id)}`;
}

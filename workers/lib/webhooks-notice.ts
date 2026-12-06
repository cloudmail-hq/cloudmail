/**
 * Tell people when a webhook endpoint is in trouble, by email and Web Push.
 *
 * Three moments, each once per streak (the store decides when; a "failing"
 * notice that reached nobody because a send failed is tried again):
 *
 * - `failing`: every attempt has failed for an hour. Retries continue.
 * - `disabled`: switched off (410 Gone, or three days of failures).
 * - `paused`: its owner lost access; an administrator must adopt it.
 *
 * The owner and the administrators hear about the first two; only the
 * administrators about a pause, since only they can adopt. The message names
 * the endpoint, the host it posts to and the receiver's last error. Never the
 * full URL (Slack, Zapier and Jira Automation URLs carry their own token) and
 * never anything from the mail.
 *
 * System mail from the auth sender, like the approval notice. Never throws.
 */

import type { Env } from "../types";
import type { AuthUser } from "../auth/types";
import { resolveAuthEmailSender, resolveAuthMode } from "../auth/config";
import { sendEmail } from "../email-sender";
import { listGrants, normalizeAddress, parseAdminEmails } from "./authz";
import { deploymentOrigin } from "./deployment-origin";
import { escapeHtml } from "./email-helpers";
import { preSendOrThrow } from "./pre-send";
import { pushToUsers } from "./push";
import type { WebhookEndpoint } from "./webhooks-store";
import { webhookTroublePayload } from "../../shared/push-policy";

export type WebhookTrouble = "failing" | "disabled" | "paused";

export const WEBHOOK_SETTINGS_PATH = "/settings/webhooks";

/** More than this many recipients is a misconfiguration, not an audience. */
const MAX_RECIPIENTS = 10;

const ADDRESS_RE = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;

function oneLine(value: string, max: number): string {
	const clean = value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
	return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

/** The host only: the path and query of a chat or automation URL are its credential. */
export function webhookHost(url: string): string {
	try {
		return new URL(url).host;
	} catch {
		return "(invalid URL)";
	}
}

export interface WebhookNoticeInput {
	endpoint: WebhookEndpoint;
	trouble: WebhookTrouble;
	/** The receiver's last error, as the delivery log shows it. */
	lastError: string | null;
}

/** Subject, text and HTML. Pure; exported for tests. */
export function buildWebhookNotice(input: WebhookNoticeInput & { url: string | null }) {
	// Only an http(s) link goes in the message, whatever the origin lookup returned.
	const url = input.url && /^https?:\/\//i.test(input.url) ? input.url : null;
	const name = oneLine(input.endpoint.name, 100);
	const host = webhookHost(input.endpoint.url);
	const covers = input.endpoint.mailboxes === null ? "every mailbox" : input.endpoint.mailboxes.join(", ");
	const error = input.lastError ? oneLine(input.lastError, 200) : null;
	const headline =
		input.trouble === "failing"
			? `Every delivery to the webhook "${name}" has failed for over an hour. It keeps retrying for up to three days.`
			: input.trouble === "disabled"
				? `The webhook "${name}" was switched off. Events for it are no longer queued.`
				: `The webhook "${name}" is paused: the person it runs for no longer has settings access to every mailbox it covers. An administrator can adopt it to resume deliveries, or delete it.`;
	const subject = oneLine(
		input.trouble === "failing"
			? `Webhook failing: ${name}`
			: input.trouble === "disabled"
				? `Webhook switched off: ${name}`
				: `Webhook paused: ${name}`,
		160,
	);
	const lines = [
		headline,
		"",
		`Posts to: ${host}`,
		`Covers: ${covers}`,
		...(error ? [`Last error: ${error}`] : []),
		...(input.endpoint.disabledReason && input.trouble === "disabled" ? [`Reason: ${oneLine(input.endpoint.disabledReason, 200)}`] : []),
		"",
		...(url ? ["Open the webhook settings:", url] : ["Open Settings -> Webhooks."]),
	];
	const e = escapeHtml;
	const html = `<!doctype html>
<html><body style="margin:0;padding:24px;background:#f6f6f6;font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;color:#1a1a1a;">
<div style="max-width:520px;margin:0 auto;background:#ffffff;border-radius:8px;padding:24px;">
<p style="margin:0 0 16px;font-size:14px;line-height:1.5;">${e(headline)}</p>
<p style="margin:0 0 4px;font-size:14px;"><strong>Posts to:</strong> ${e(host)}</p>
<p style="margin:0 0 4px;font-size:14px;"><strong>Covers:</strong> ${e(covers)}</p>
${error ? `<p style="margin:0 0 4px;font-size:14px;"><strong>Last error:</strong> ${e(error)}</p>` : ""}
${url ? `<p style="margin:16px 0 0;"><a href="${e(url)}" style="display:inline-block;padding:10px 16px;background:#1B4BC4;color:#ffffff;text-decoration:none;border-radius:6px;font-size:14px;font-weight:600;">Open webhook settings</a></p>` : ""}
</div></body></html>`;
	return { subject, text: lines.join("\n"), html };
}

/** The AuthDO calls used here. */
interface NoticeAuthStore {
	listUsers(): Promise<AuthUser[]>;
}

export interface WebhookNoticeDeps {
	send?: typeof sendEmail;
	origin?: string | null;
	/** Replaces the recipient lookup (tests). */
	recipients?: (input: WebhookNoticeInput) => Promise<string[]>;
	push?: typeof pushToUsers;
}

/**
 * Who hears about it: administrators (`ADMIN_EMAILS`, admin grants, the
 * password-mode owner account), plus the endpoint's owner unless it was
 * paused. Disabled accounts are left out.
 */
export async function webhookNoticeRecipients(env: Env, input: WebhookNoticeInput): Promise<string[]> {
	const out = new Set<string>();
	for (const email of parseAdminEmails(env.ADMIN_EMAILS)) out.add(email);
	try {
		for (const grant of await listGrants(env.BUCKET, "user")) {
			if (grant.role === "admin") out.add(normalizeAddress(grant.id));
		}
	} catch (e) {
		console.error("webhook notice: reading grants failed:", (e as Error).message);
	}
	let disabled = new Set<string>();
	if (resolveAuthMode(env) === "password") {
		try {
			const ns = env.AUTH_STORE as unknown as DurableObjectNamespace;
			const users = await (ns.get(ns.idFromName("global")) as unknown as NoticeAuthStore).listUsers();
			for (const user of users) if (user.isOwner && !user.disabled) out.add(normalizeAddress(user.email));
			disabled = new Set(users.filter((u) => u.disabled).map((u) => normalizeAddress(u.email)));
		} catch (e) {
			console.error("webhook notice: listing users failed:", (e as Error).message);
		}
	}
	const owner = input.endpoint.createdBy ? normalizeAddress(input.endpoint.createdBy) : null;
	// The owner goes first, so the cap never drops the person most likely to fix it.
	const ordered = owner && input.trouble !== "paused" ? [owner, ...[...out].filter((a) => a !== owner)] : [...out];
	return ordered.filter((a) => ADDRESS_RE.test(a) && !disabled.has(a)).slice(0, MAX_RECIPIENTS);
}

/** What a notice did. */
export interface WebhookNoticeResult {
	/** People emailed. */
	emailed: number;
	/** Push notifications the push services accepted. */
	pushed: number;
	/** Something was tried and failed: an email, the push, or the setup before them. */
	failed: boolean;
}

/** Reached somebody by email or push. */
export function noticeReached(result: WebhookNoticeResult): boolean {
	return result.emailed + result.pushed > 0;
}

/**
 * Worth sending again: it reached nobody because something failed. A notice
 * that reached nobody because there is nobody to tell, or no sender and no
 * push subscription, would do the same next time.
 */
export function noticeWorthRetrying(result: WebhookNoticeResult): boolean {
	return !noticeReached(result) && result.failed;
}

/** Email and push everyone who should know. Never throws. */
export async function notifyWebhookTrouble(
	env: Env,
	input: WebhookNoticeInput,
	deps: WebhookNoticeDeps = {},
): Promise<WebhookNoticeResult> {
	const result: WebhookNoticeResult = { emailed: 0, pushed: 0, failed: false };
	try {
		const recipients = await (deps.recipients ?? ((i) => webhookNoticeRecipients(env, i)))(input);
		if (recipients.length === 0) return result;
		const origin = deps.origin !== undefined ? deps.origin : await deploymentOrigin(env).catch(() => null);
		const url = origin ? `${origin}${WEBHOOK_SETTINGS_PATH}` : null;

		try {
			const push = await (deps.push ?? pushToUsers)(
				env,
				recipients,
				webhookTroublePayload({ endpointId: input.endpoint.id, name: input.endpoint.name, trouble: input.trouble, path: WEBHOOK_SETTINGS_PATH }),
			);
			result.pushed = push.sent;
			if (push.failed > 0) result.failed = true;
		} catch (e) {
			result.failed = true;
			console.error("webhook notice push failed:", (e as Error).message);
		}

		const from = resolveAuthEmailSender(env);
		if (!from) return result;
		const content = buildWebhookNotice({ ...input, url });
		const headers = { "Auto-Submitted": "auto-generated", "X-Auto-Response-Suppress": "All" };
		for (const to of recipients) {
			try {
				const gate = await preSendOrThrow(env, {
					kind: "system",
					from: from.email,
					mailboxId: null,
					to,
					text: content.text,
					html: content.html,
					headers,
					actor: { via: "system" },
				});
				await (deps.send ?? sendEmail)(
					env,
					{ to, from: from.name ? { email: from.email, name: from.name } : from.email, subject: content.subject, text: content.text, html: content.html, headers },
					gate.clearance,
				);
				result.emailed += 1;
			} catch (e) {
				result.failed = true;
				console.error("webhook notice email failed:", (e as Error).message);
			}
		}
	} catch (e) {
		result.failed = true;
		console.error("webhook notice failed:", (e as Error).message);
	}
	return result;
}

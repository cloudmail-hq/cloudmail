/**
 * Mail about forward addresses (see ../../shared/forward-addresses.ts):
 *
 * - the confirmation email to a new forward address, with its link;
 * - security notices to the mailbox's people when an address is added or
 *   confirmed, and the one-time notice for a forward that was kept from
 *   before addresses were confirmed ("grandfathered").
 *
 * The notices go to administrators, the owner account and everyone granted
 * the mailbox, by push and by email from the deployment's sender address, in
 * the same way as webhook notices (./webhooks-notice.ts). Never throws.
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
import { forwardConfirmUrl } from "../../shared/forward-addresses";
import { readMailboxSettings } from "./triage";

export type ForwardNoticeKind = "added" | "confirmed" | "grandfathered";

const MAX_RECIPIENTS = 20;
const ADDRESS_RE = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;
const AUTO_HEADERS = { "Auto-Submitted": "auto-generated", "X-Auto-Response-Suppress": "All" } as const;

/** Where a mailbox's forwarding is switched off. */
export function forwardingSettingsPath(mailbox: string): string {
	return `/mail/${encodeURIComponent(mailbox)}/settings/general`;
}

/** The notice's words. Plain, one action. */
export function buildForwardNotice(input: { kind: ForwardNoticeKind; mailbox: string; target: string; url: string | null }) {
	const { kind, mailbox, target, url } = input;
	const subject =
		kind === "grandfathered"
			? `Forwarding is on for ${mailbox}`
			: kind === "added"
				? `New forward address for ${mailbox}`
				: `Forward address confirmed for ${mailbox}`;
	const lines =
		kind === "grandfathered"
			? [
					`Mail sent to ${mailbox} is forwarded to ${target}.`,
					"This was set up before CloudMail began confirming forward addresses, so it keeps working as before. New forward addresses now have to be confirmed from the address itself.",
				]
			: kind === "added"
				? [`Someone asked to forward mail from ${mailbox} to ${target}. Nothing is forwarded until that address confirms.`]
				: [`${target} confirmed. Mail to ${mailbox} can now be forwarded there.`];
	const action =
		kind === "grandfathered"
			? "If you didn't set this up, turn forwarding off in this mailbox's settings"
			: "If this wasn't you or someone you trust, remove it in this mailbox's settings";
	const text = [...lines, "", url ? `${action}: ${url}` : `${action}.`].join("\n");
	const html = [
		...lines.map((l) => `<p>${escapeHtml(l)}</p>`),
		url ? `<p>${escapeHtml(action)}: <a href="${escapeHtml(url)}">${escapeHtml(url)}</a></p>` : `<p>${escapeHtml(action)}.</p>`,
	].join("\n");
	return { subject, text, html, pushTitle: subject, pushBody: lines[0] };
}

/** The confirmation email sent to the forward address itself. */
export function buildForwardConfirmation(input: { mailbox: string; target: string; url: string }) {
	const subject = `Confirm forwarding from ${input.mailbox}`;
	const lines = [
		`${input.mailbox} wants to forward mail to this address (${input.target}).`,
		"If you expected this, open the link and press Confirm. The link works for 7 days.",
		"If you didn't expect it, ignore this email and nothing will be forwarded.",
	];
	const text = [...lines.slice(0, 2), input.url, "", lines[2]].join("\n");
	const html = [
		`<p>${escapeHtml(lines[0])}</p>`,
		`<p>${escapeHtml(lines[1])}</p>`,
		`<p><a href="${escapeHtml(input.url)}">${escapeHtml(input.url)}</a></p>`,
		`<p>${escapeHtml(lines[2])}</p>`,
	].join("\n");
	return { subject, text, html };
}

interface NoticeAuthStore {
	listUsers(): Promise<Pick<AuthUser, "email" | "isOwner" | "disabled">[]>;
}

/** Administrators, the owner account and everyone granted this mailbox. */
export async function forwardNoticeRecipients(env: Env, mailbox: string): Promise<string[]> {
	const out = new Set<string>();
	for (const email of parseAdminEmails(env.ADMIN_EMAILS)) out.add(email);
	try {
		for (const grant of await listGrants(env.BUCKET, "user")) {
			if (grant.role === "admin" || grant.mailboxes.includes(mailbox)) out.add(normalizeAddress(grant.id));
		}
	} catch (e) {
		console.error("forward notice: reading grants failed:", (e as Error).message);
	}
	let disabled = new Set<string>();
	if (resolveAuthMode(env) === "password") {
		try {
			const ns = env.AUTH_STORE as unknown as DurableObjectNamespace;
			const users = await (ns.get(ns.idFromName("global")) as unknown as NoticeAuthStore).listUsers();
			for (const user of users) if (user.isOwner && !user.disabled) out.add(normalizeAddress(user.email));
			disabled = new Set(users.filter((u) => u.disabled).map((u) => normalizeAddress(u.email)));
		} catch (e) {
			console.error("forward notice: listing users failed:", (e as Error).message);
		}
	}
	return [...out].filter((a) => ADDRESS_RE.test(a) && !disabled.has(a)).slice(0, MAX_RECIPIENTS);
}

export interface ForwardNoticeDeps {
	recipients?: (mailbox: string) => Promise<string[]>;
	origin?: string | null;
	push?: typeof pushToUsers;
	send?: typeof sendEmail;
}

/** Tell the mailbox's people about a forward address. Returns how many were emailed. Never throws. */
export async function notifyForwardChange(
	env: Env,
	input: { kind: ForwardNoticeKind; mailbox: string; target: string },
	deps: ForwardNoticeDeps = {},
): Promise<{ emailed: number; pushed: number }> {
	const result = { emailed: 0, pushed: 0 };
	try {
		const recipients = await (deps.recipients ?? ((m) => forwardNoticeRecipients(env, m)))(input.mailbox);
		if (recipients.length === 0) return result;
		const origin = deps.origin !== undefined ? deps.origin : await deploymentOrigin(env).catch(() => null);
		const path = forwardingSettingsPath(input.mailbox);
		const content = buildForwardNotice({ ...input, url: origin ? `${origin}${path}` : null });
		try {
			const push = await (deps.push ?? pushToUsers)(env, recipients, {
				v: 1,
				kind: "forwarding",
				title: content.pushTitle.slice(0, 120),
				body: content.pushBody.slice(0, 240),
				tag: `forwarding:${input.mailbox}:${input.target}:${input.kind}`,
				url: path,
			});
			result.pushed = push.sent;
		} catch (e) {
			console.error("forward notice push failed:", (e as Error).message);
		}
		const from = resolveAuthEmailSender(env);
		if (!from) return result;
		for (const to of recipients) {
			try {
				const gate = await preSendOrThrow(env, {
					kind: "system",
					from: from.email,
					mailboxId: null,
					to,
					text: content.text,
					html: content.html,
					headers: { ...AUTO_HEADERS },
					actor: { via: "system" },
				});
				await (deps.send ?? sendEmail)(
					env,
					{ to, from: from.name ? { email: from.email, name: from.name } : from.email, subject: content.subject, text: content.text, html: content.html, headers: { ...AUTO_HEADERS } },
					gate.clearance,
				);
				result.emailed += 1;
			} catch (e) {
				console.error("forward notice email failed:", (e as Error).message);
			}
		}
	} catch (e) {
		console.error("forward notice failed:", (e as Error).message);
	}
	return result;
}

/**
 * The one-time notice for a kept forward, then its outcome back to the
 * mailbox (`settle`), so a notice nobody received is tried again later.
 * Never throws.
 */
export async function notifyGrandfatheredForward(
	env: Env,
	input: { mailbox: string; target: string },
	settle: (delivered: boolean) => Promise<void>,
	deps: ForwardNoticeDeps = {},
): Promise<void> {
	const result = await notifyForwardChange(env, { kind: "grandfathered", ...input }, deps);
	try {
		await settle(result.emailed + result.pushed > 0);
	} catch (e) {
		console.error("forward notice: recording the outcome failed:", (e as Error).message);
	}
}

/**
 * Email the confirmation link to a new forward address, from the mailbox
 * itself, the way a forward would arrive. Throws when it could not be sent,
 * so the caller can say so.
 */
export async function sendForwardConfirmation(
	env: Env,
	input: { mailbox: string; mailboxName?: string | null; target: string; token: string },
	deps: { origin?: string | null; send?: typeof sendEmail } = {},
): Promise<void> {
	const origin = deps.origin !== undefined ? deps.origin : await deploymentOrigin(env);
	if (!origin) throw new Error("The app's address is not known yet, so no confirmation link can be made. Open the app once, then try again.");
	const content = buildForwardConfirmation({ mailbox: input.mailbox, target: input.target, url: forwardConfirmUrl(origin, input.mailbox, input.token) });
	const gate = await preSendOrThrow(env, {
		kind: "system",
		from: input.mailbox,
		mailboxId: input.mailbox,
		to: input.target,
		text: content.text,
		html: content.html,
		headers: { ...AUTO_HEADERS },
		actor: { via: "system" },
	});
	await (deps.send ?? sendEmail)(
		env,
		{
			to: input.target,
			from: input.mailboxName ? { email: input.mailbox, name: input.mailboxName } : input.mailbox,
			subject: content.subject,
			text: content.text,
			html: content.html,
			headers: { ...AUTO_HEADERS },
		},
		gate.clearance,
	);
}

/**
 * Ask a new forward address to confirm: send it the link and tell the
 * mailbox's people. Returns the address's status and, when the email could not
 * be sent, why.
 */
export async function requestForwardConfirmation(
	env: Env,
	stub: { requestForwardAddress(a: string, by: string | null): Promise<{ address: string; token: string | null; status: string }> },
	mailboxId: string,
	address: string,
	requestedBy: string | null,
	waitUntil: (p: Promise<unknown>) => void,
): Promise<{ address: string; status: string; confirmation_error?: string }> {
	const requested = await stub.requestForwardAddress(address, requestedBy);
	if (!requested.token) return { address: requested.address, status: requested.status };
	const settings = await readMailboxSettings(env, mailboxId);
	let confirmationError: string | undefined;
	try {
		await sendForwardConfirmation(env, { mailbox: mailboxId, mailboxName: settings.fromName || null, target: requested.address, token: requested.token });
	} catch (e) {
		confirmationError = (e as Error).message;
	}
	waitUntil(notifyForwardChange(env, { kind: "added", mailbox: mailboxId, target: requested.address }));
	return { address: requested.address, status: requested.status, ...(confirmationError ? { confirmation_error: confirmationError } : {}) };
}

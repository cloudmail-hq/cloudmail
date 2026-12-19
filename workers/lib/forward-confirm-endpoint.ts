/**
 * PUBLIC: `/forward-confirm/:mailbox/:token`, the link in a forward
 * confirmation email (see ../../shared/forward-addresses.ts).
 *
 * The person at the forward address has no session here, so the random token
 * in the path is the whole credential. GET shows a page with a Confirm button
 * and changes nothing: mail scanners and link previews open links on their
 * own, and must not be able to confirm a forward. POST confirms, then tells
 * the mailbox's people.
 */

import type { Env } from "../types";
import { escapeHtml } from "./email-helpers";
import { isForwardToken } from "../../shared/forward-addresses";
import { notifyForwardChange } from "./forward-notice";

interface ConfirmStub {
	forwardAddressForToken(token: string): Promise<string | null>;
	confirmForwardAddress(token: string): Promise<string | null>;
}

function page(title: string, body: string, status = 200): Response {
	const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; font: 16px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; background: #f7f7f8; color: #1f2937; }
  main { max-width: 28rem; margin: 12vh 1rem 0; padding: 2rem 1.5rem; background: #fff; border: 1px solid #e5e7eb; border-radius: 12px; }
  h1 { font-size: 1.25rem; margin: 0 0 .5rem; }
  p { margin: 0 0 1rem; color: #4b5563; overflow-wrap: anywhere; }
  button { min-height: 44px; padding: 0 1.25rem; border: 0; border-radius: 8px; background: #2563eb; color: #fff; font: inherit; font-weight: 600; cursor: pointer; }
  @media (min-width: 30rem) { main { margin-inline: auto; } }
  @media (prefers-color-scheme: dark) { body { background: #111827; color: #f3f4f6; } main { background: #1f2937; border-color: #374151; } p { color: #d1d5db; } }
</style>
</head>
<body><main>${body}</main></body>
</html>`;
	return new Response(html, {
		status,
		headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
	});
}

function invalid(): Response {
	return page(
		"Link not valid",
		`<h1>This link is not valid</h1><p>It may have expired, been used already, or been copied incompletely. Ask for a new one from the mailbox's settings.</p>`,
		404,
	);
}

async function stubFor(env: Env, mailbox: string): Promise<ConfirmStub | null> {
	const address = mailbox.trim().toLowerCase();
	if (!/^[^\s@/]+@[^\s@/]+$/.test(address)) return null;
	if (!(await env.BUCKET.head(`mailboxes/${address}.json`))) return null;
	return env.MAILBOX.get(env.MAILBOX.idFromName(address)) as unknown as ConfirmStub;
}

/** `GET`: the page with the button. Records nothing. */
export async function handleForwardConfirmPage(mailbox: string, token: string, env: Env): Promise<Response> {
	if (!isForwardToken(token)) return invalid();
	const stub = await stubFor(env, mailbox);
	const target = stub ? await stub.forwardAddressForToken(token).catch(() => null) : null;
	if (!target) return invalid();
	return page(
		"Confirm forwarding",
		`<h1>Confirm forwarding</h1>
<p>Mail sent to <strong>${escapeHtml(mailbox.toLowerCase())}</strong> will be forwarded to <strong>${escapeHtml(target)}</strong>.</p>
<form method="post"><button type="submit">Confirm</button></form>`,
	);
}

/** `POST`: confirm, then tell the mailbox's people in the background. */
export async function handleForwardConfirmPost(
	mailbox: string,
	token: string,
	env: Env,
	waitUntil: (p: Promise<unknown>) => void,
): Promise<Response> {
	if (!isForwardToken(token)) return invalid();
	const stub = await stubFor(env, mailbox);
	const target = stub ? await stub.confirmForwardAddress(token).catch(() => null) : null;
	if (!target) return invalid();
	const address = mailbox.trim().toLowerCase();
	waitUntil(notifyForwardChange(env, { kind: "confirmed", mailbox: address, target }));
	return page(
		"Forwarding confirmed",
		`<h1>Forwarding confirmed</h1><p>Mail from <strong>${escapeHtml(address)}</strong> can now be forwarded to <strong>${escapeHtml(target)}</strong>. You can close this page.</p>`,
	);
}

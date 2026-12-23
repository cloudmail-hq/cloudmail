/**
 * Calendar mail: answering an invitation (RSVP), sending invitations for an
 * event made in the app, and reading answers that come back.
 *
 * Outbound messages are iMIP (RFC 6047): a short text and HTML body, plus the
 * iTIP object (`shared/itip.ts`) as a `text/calendar; method=…` attachment.
 * They go through the same `preSend` gate as every other send (licence, caps,
 * suppressions, provider limits) and are filed in Sent like a reply.
 *
 * An answer is a person replying to their own invitation: the route that
 * calls `sendRsvp` is session-only. Invitations can also be sent with an API
 * token, so they carry a hold payload: under the mailbox's agent-approval
 * policy they wait for a person like any other token send, and approving
 * sends exactly the composed message (`./held-send.ts`).
 */

import { sendEmail } from "../email-sender";
import { Folders } from "../../shared/folders";
import { REPLY_LABELS, attendeeAddresses, readComponents, base64Utf8, buildReply, mergeInvitation, organizerOf, readReply, sequenceOf, setPartstat, withMethod, type ReplyStatus } from "../../shared/itip";
import { extractCalendarObject, stripMethod } from "../../shared/calendar-events";
import { eventsOf, parseICalendar, prop, setProp, writeICalendar } from "../../shared/icalendar";
import { storeAttachments } from "./attachments";
import { buildOutgoingHeaders, generateMessageId, recordDelivery } from "./email-helpers";
import { isUnconfirmedProviderError } from "./provider-send";
import { describeSendError } from "../../shared/send-errors";
import type { HoldPayload } from "./agent-send-gate";
import { preSend, type QuotaStub, type SendActor } from "./pre-send";
import { readMailboxSettings } from "./triage";
import { domainOfAddress } from "./zones";
import type { Env } from "../types";
import type { EventRow } from "../durableObject/calendar";

export interface CalendarMailStub {
	createEmail(folder: string, email: Record<string, unknown>, attachments: unknown[]): Promise<unknown>;
	recordDelivery(emailId: string, outcome: unknown): Promise<unknown>;
	calEventsByUid(uid: string): Promise<EventRow[]>;
	calPutEvent(calendarId: string, name: string, ics: string, pre: { ifMatch?: string[] | null; ifNoneMatchAny?: boolean }): Promise<{ status: string; id?: string; etag?: string }>;
	calDefaultCalendarId(): Promise<string>;
}

export type CalendarSendResult =
	| { ok: true; emailId: string; eventId: string | null; held?: false; /** The answer was sent, but the event is not in the calendar. */ notStored?: boolean }
	/** A rule held the send for a person's approval; nothing was sent yet. */
	| { ok: true; held: true; emailId: null; eventId: string | null; response: Record<string, unknown> | null }
	| { ok: false; status: number; error: string; code: string; /** Guests not invited yet, to send again with `attendees`. */ remaining?: string[] };

/** Most recipients one message may have (`shared/send-validation.ts`). */
export const MAX_INVITE_RECIPIENTS = 50;

function escapeHtml(text: string): string {
	return text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function whenText(ics: string): string {
	const info = extractCalendarObject(ics, "UTC");
	if (!info.ok) return "";
	const start = new Date(info.info.start.ms);
	if (info.info.start.allDay) return start.toISOString().slice(0, 10);
	return `${start.toISOString().replace("T", " ").slice(0, 16)} UTC`;
}

interface SendCalendarInput {
	env: Env;
	stub: CalendarMailStub;
	mailboxId: string;
	actor: SendActor;
	to: string[];
	subject: string;
	lines: string[];
	ics: string;
	method: "REPLY" | "REQUEST" | "CANCEL";
	inReplyTo?: string | null;
	references?: string[];
	threadId?: string | null;
	/** Where tracking links would point; held sends keep it for the replay. */
	trackingBaseUrl?: string | null;
}

/** Send one iMIP message from the mailbox and file it in Sent. */
async function sendCalendarMessage(input: SendCalendarInput): Promise<CalendarSendResult> {
	const { env, stub, mailboxId } = input;
	const settings = await readMailboxSettings(env, mailboxId);
	const from = settings.fromName ? { email: mailboxId, name: settings.fromName } : mailboxId;
	const text = input.lines.join("\n\n");
	const html = input.lines.map((l) => `<p>${escapeHtml(l)}</p>`).join("");
	const filename = input.method === "REPLY" ? "reply.ics" : input.method === "CANCEL" ? "cancel.ics" : "invite.ics";
	const attachments = [
		{ content: base64Utf8(input.ics), filename, type: `text/calendar; charset=utf-8; method=${input.method}`, disposition: "attachment" as const },
	];
	const headers = buildOutgoingHeaders({ inReplyTo: input.inReplyTo ?? null, references: input.references ?? [] });
	const hold: HoldPayload = {
		composed: [
			{
				kind: "transactional",
				to: input.to,
				from,
				subject: input.subject,
				html,
				text,
				headers,
				rawAttachments: attachments,
				row: { threadId: input.threadId ?? null, inReplyTo: input.inReplyTo ?? null, references: input.references ?? [], rawHeaders: null },
				trackingBaseUrl: input.trackingBaseUrl ?? null,
				// An invitation is not marketing: never tracked.
				track: false,
				ask: false,
			},
		],
	};
	const gate = await preSend(
		env,
		{
			kind: "transactional",
			from: mailboxId,
			mailboxId,
			to: input.to,
			html,
			text,
			attachments,
			headers,
			actor: input.actor,
			hold: { action: "send_email", subject: input.subject, payload: hold },
		},
		{ quota: () => stub as unknown as QuotaStub },
	);
	if (!gate.ok) {
		if (gate.outcome === "hold_for_approval") return { ok: true, held: true, emailId: null, eventId: null, response: gate.response };
		return { ok: false, status: gate.status, error: gate.error, code: gate.code };
	}
	if (gate.to.length === 0) return { ok: false, status: 422, error: "Every recipient is on the suppression list", code: "all_suppressed" };

	const { messageId, outgoingMessageId } = generateMessageId(domainOfAddress(mailboxId));
	const stored = await storeAttachments(env.BUCKET, messageId, attachments);
	const sentAt = new Date().toISOString();
	await stub.createEmail(
		Folders.SENT,
		{
			id: messageId,
			subject: input.subject,
			sender: mailboxId,
			recipient: gate.to.join(", ").toLowerCase(),
			cc: null,
			bcc: null,
			date: sentAt,
			body: html,
			in_reply_to: input.inReplyTo ?? null,
			email_references: input.references?.length ? JSON.stringify(input.references) : null,
			thread_id: input.threadId ?? messageId,
			message_id: outgoingMessageId,
			delivery_status: "queued",
			raw_headers: JSON.stringify([
				{ key: "from", value: typeof from === "string" ? from : `${from.name} <${from.email}>` },
				{ key: "to", value: gate.to.join(", ") },
				{ key: "subject", value: input.subject },
				{ key: "date", value: sentAt },
				...(input.inReplyTo ? [{ key: "in-reply-to", value: `<${input.inReplyTo}>` }] : []),
			]),
		},
		stored,
	);
	try {
		const result = await sendEmail(env, { sendTag: messageId, to: gate.to, from, subject: input.subject, html, text, attachments, headers }, gate.clearance);
		await recordDelivery(stub, messageId, { sent: result });
	} catch (e) {
		console.error("Calendar message delivery failed:", (e as Error).message);
		await recordDelivery(stub, messageId, { thrown: e, ask: false });
		// A provider that may still deliver it (a timeout) leaves it in flight,
		// as the Sent row says; a refusal is not a send.
		if (!isUnconfirmedProviderError(e)) {
			return { ok: false, status: 502, error: `The message could not be sent: ${describeSendError(e)}`, code: "send_failed" };
		}
	}
	return { ok: true, emailId: messageId, eventId: null };
}

export interface RsvpInput {
	env: Env;
	stub: CalendarMailStub;
	mailboxId: string;
	actor: SendActor;
	/** The invitation's iCalendar text, as received. */
	invitation: string;
	status: ReplyStatus;
	comment?: string;
	/** The message the invitation came in, for threading. */
	original: { message_id: string | null; id: string; thread_id: string | null; email_references: string | null; subject: string };
	now: Date;
}

/**
 * Answer an invitation: send a REPLY to the organiser, and keep the event in
 * the calendar with this mailbox's answer (a decline keeps it too, marked
 * declined, as Google and Apple do, so a later update still finds it).
 */
export async function sendRsvp(input: RsvpInput): Promise<CalendarSendResult> {
	const { stub, mailboxId } = input;
	const organizer = organizerOf(input.invitation);
	if (!organizer) return { ok: false, status: 400, error: "The invitation names no organiser to answer", code: "no_organizer" };
	const reply = buildReply(input.invitation, mailboxId, input.status, input.now, input.comment);
	if (!reply) return { ok: false, status: 400, error: "This mailbox is not an attendee of the invitation", code: "not_attendee" };

	let references: string[] = [];
	try {
		references = input.original.email_references ? (JSON.parse(input.original.email_references) as string[]) : [];
	} catch {
		references = [];
	}
	const parent = input.original.message_id;
	const extracted = extractCalendarObject(input.invitation, "UTC");
	const summary = extracted.ok ? extracted.info.summary || "the event" : "the event";
	const result = await sendCalendarMessage({
		env: input.env,
		stub,
		mailboxId,
		actor: input.actor,
		to: [organizer],
		subject: `${REPLY_LABELS[input.status]}: ${summary}`,
		lines: [
			`${mailboxId} has ${input.status === "TENTATIVE" ? "tentatively accepted" : input.status.toLowerCase()} the invitation to ${summary}${whenText(input.invitation) ? ` (${whenText(input.invitation)})` : ""}.`,
			...(input.comment?.trim() ? [input.comment.trim()] : []),
		],
		ics: reply,
		method: "REPLY",
		inReplyTo: parent,
		references: parent ? [...references, parent] : references,
		threadId: input.original.thread_id ?? input.original.id,
	});
	if (!result.ok || result.held) return result;
	const eventId = await keepAnswer(stub, mailboxId, input.invitation, input.status);
	// The reply went out; say so when the calendar could not keep the event.
	if (!eventId) return { ...result, eventId: null, notStored: true };
	return { ...result, eventId };
}

/** Set this mailbox's PARTSTAT on each component the invitation carried, and only those. */
function answerIn(stored: string, invitation: string, mailboxId: string, status: ReplyStatus): string | null {
	const components = readComponents(invitation);
	if (components.length === 0) return setPartstat(stored, mailboxId, status);
	let text = stored;
	let changed = false;
	for (const c of components) {
		const next = setPartstat(text, mailboxId, status, c.recurrenceId, c.params);
		if (next) {
			text = next;
			changed = true;
		}
	}
	return changed ? text : null;
}

/**
 * Keep the answered event in the calendar, with this mailbox's PARTSTAT.
 * Merged into the stored copy when there is one: an occurrence answer adds or
 * replaces only that occurrence, and an invitation older than the stored
 * event changes nothing but the answer.
 */
export async function keepAnswer(stub: CalendarMailStub, mailboxId: string, invitation: string, status: ReplyStatus): Promise<string | null> {
	const extracted = extractCalendarObject(invitation, "UTC");
	if (!extracted.ok) return null;
	const uid = extracted.info.uid;
	const from = organizerOf(invitation);
	for (let attempt = 0; attempt < 3; attempt += 1) {
		const all = await stub.calEventsByUid(uid);
		// Only the same organiser's event takes an invitation's details: a UID
		// someone else knows must not let them rewrite another person's meeting.
		const existing = all.find((e) => organizerOf(e.ics) === from) ?? (all.length ? null : undefined);
		if (existing === null) return null;
		const calendarId = existing?.calendar_id ?? (await stub.calDefaultCalendarId());
		const name = existing?.name ?? `${uid.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120)}.ics`;
		const merged = existing ? (mergeInvitation(existing.ics, invitation) ?? existing.ics) : stripMethod(invitation);
		// The answer is to what the invitation names: the series, or one occurrence.
		const own = answerIn(merged, invitation, mailboxId, status) ?? merged;
		const put = await stub.calPutEvent(calendarId, name, own, existing ? { ifMatch: [existing.etag] } : { ifNoneMatchAny: true });
		if (put.status === "created" || put.status === "updated") return put.id ?? null;
		if (put.status !== "precondition_failed") return null;
	}
	return null;
}

export interface InviteInput {
	env: Env;
	stub: CalendarMailStub;
	mailboxId: string;
	actor: SendActor;
	event: EventRow;
	method: "REQUEST" | "CANCEL";
	/** Only these attendees; default every attendee. */
	only?: string[];
	now: Date;
	trackingBaseUrl?: string | null;
}

/** Send invitations (or a cancellation) for an event this mailbox organises. */
export async function sendInvitations(input: InviteInput): Promise<CalendarSendResult> {
	const organizer = organizerOf(input.event.ics);
	if (organizer !== input.mailboxId.toLowerCase()) {
		return { ok: false, status: 409, error: "Only the organiser sends invitations for an event", code: "not_organizer" };
	}
	// `only` narrows the guest list (a retry after a partial send); it never
	// adds someone who is not on the event now.
	const guests = attendeeAddresses(input.event.ics, true);
	const recipients = (input.only?.length ? [...new Set(input.only.map((a) => a.toLowerCase()))].filter((a) => guests.includes(a)) : guests).filter((a) => a !== organizer);
	if (recipients.length === 0) return { ok: false, status: 400, error: "The event has no attendees to invite", code: "no_attendees" };
	const ics = withMethod(input.event.ics, input.method, input.now);
	if (!ics) return { ok: false, status: 400, error: "The event could not be read", code: "invalid" };
	const summary = input.event.summary || "Event";
	const when = whenText(input.event.ics);
	// One message holds at most 50 recipients, so a large guest list goes in batches.
	// A send that needs approval holds one message for a person to review; the
	// whole guest list then goes in that one held send's batches when it fits,
	// and otherwise the person sees how many are left.
	// A cancellation is a newer revision. Once any of it is sent or held, the
	// stored event moves one past it, so an invitation sent later (the delete
	// failed, or the event is revived) is newer than the cancel and guests'
	// calendars do not ignore it.
	const keepCancelSequence = () => (input.method === "CANCEL" ? keepSequence(input.stub, input.event, sequenceOf(ics) + 1) : Promise.resolve());
	let last: CalendarSendResult | null = null;
	for (let i = 0; i < recipients.length; i += MAX_INVITE_RECIPIENTS) {
		const batch = recipients.slice(i, i + MAX_INVITE_RECIPIENTS);
		const result = await sendInviteBatch(input, batch, ics, summary, when);
		// A refusal stops the rest; a batch already sent stays sent. `remaining`
		// names who was not reached, to send again with `attendees` set to them.
		if (!result.ok) {
			if (i === 0) return result;
			await keepCancelSequence();
			return { ...result, error: `${result.error} (${i} of ${recipients.length} were already invited)`, remaining: recipients.slice(i) };
		}
		if (result.held) {
			// Held for approval: stop here, so one action never leaves several approvals behind.
			// A held cancellation will carry this SEQUENCE once approved, so it is kept now.
			await keepCancelSequence();
			const left = recipients.slice(i + batch.length);
			if (left.length === 0) return result;
			return {
				ok: false,
				status: 409,
				code: "approval_batch",
				error: `The first ${i + batch.length} invitations are waiting for approval. Approve them, then send to the other ${left.length}: one message holds at most ${MAX_INVITE_RECIPIENTS} guests.`,
				remaining: left,
			};
		}
		last = result;
	}
	await keepCancelSequence();
	return last!;
}

/** Raise each stored component's SEQUENCE past the cancellation that went out: to at least `to`, and two past its own. */
async function keepSequence(stub: CalendarMailStub, event: EventRow, to: number): Promise<void> {
	// Read again and retry when the event changed meanwhile (an answer came
	// in, a phone edited it): the bump must land or a later invitation is ignored.
	let current: EventRow | undefined = event;
	for (let attempt = 0; attempt < 3 && current; attempt += 1) {
		const root = parseICalendar(current.ics);
		if (!root) return;
		let changed = false;
		for (const e of eventsOf(root)) {
			const now = Number.parseInt(prop(e, "SEQUENCE")?.value ?? "0", 10) || 0;
			// The cancel mailed each component at its own SEQUENCE + 1, so each is
			// stored one past that: an occurrence already above the series too.
			const target = Math.max(to, now + 2);
			if (now < target) {
				setProp(e, "SEQUENCE", String(target));
				changed = true;
			}
		}
		if (!changed) return;
		try {
			const put = await stub.calPutEvent(current.calendar_id, current.name, writeICalendar(root), { ifMatch: [current.etag] });
			if (put.status === "created" || put.status === "updated") return;
			if (put.status !== "precondition_failed") break;
		} catch (e) {
			console.error("Could not keep the cancellation's SEQUENCE:", (e as Error).message);
			return;
		}
		current = (await stub.calEventsByUid(event.uid)).find((e) => e.id === event.id);
	}
	console.error("Could not keep the cancellation's SEQUENCE for", event.id);
}

function sendInviteBatch(input: InviteInput, to: string[], ics: string, summary: string, when: string): Promise<CalendarSendResult> {
	return sendCalendarMessage({
		env: input.env,
		stub: input.stub,
		mailboxId: input.mailboxId,
		actor: input.actor,
		trackingBaseUrl: input.trackingBaseUrl ?? null,
		to,
		subject: input.method === "CANCEL" ? `Cancelled: ${summary}` : `Invitation: ${summary}${when ? ` @ ${when}` : ""}`,
		lines: [
			input.method === "CANCEL"
				? `${input.mailboxId} has cancelled ${summary}${when ? ` (${when})` : ""}.`
				: `${input.mailboxId} invites you to ${summary}${when ? ` (${when})` : ""}.`,
			...(input.event.location ? [`Where: ${input.event.location}`] : []),
		],
		ics,
		method: input.method,
	});
}

/**
 * Apply inbound REPLYs to the events this mailbox organises: each answer sets
 * that attendee's PARTSTAT. A reply is believed only for an attendee already on
 * the event and only from that attendee's own address, so a third party cannot
 * mark someone else as attending. Returns how many events changed.
 */
export async function applyInboundReplies(stub: CalendarMailStub, mailboxId: string, sender: string, ics: string): Promise<number> {
	let changed = 0;
	const from = sender.trim().toLowerCase();
	for (const answer of readReply(ics)) {
		if (answer.attendee !== from) continue;
		for (const first of await stub.calEventsByUid(answer.uid)) {
			// Two answers can arrive at once: on an etag clash, read again and retry.
			for (let attempt = 0, event: EventRow | undefined = first; attempt < 3 && event; attempt += 1) {
				if (organizerOf(event.ics) !== mailboxId.toLowerCase()) break;
				// A guest of the series, or (for an occurrence answer) of any occurrence.
				if (!attendeeAddresses(event.ics, answer.recurrenceId !== null).includes(answer.attendee)) break;
				// An answer to an older revision does not count (RFC 5546 §2.1.5).
				if (answer.sequence < sequenceOf(event.ics, answer.recurrenceId, answer.recurrenceParams)) break;
				const updated = setPartstat(event.ics, answer.attendee, answer.partstat, answer.recurrenceId, answer.recurrenceParams);
				if (!updated) break;
				const put = await stub.calPutEvent(event.calendar_id, event.name, updated, { ifMatch: [event.etag] });
				if (put.status === "updated") {
					changed += 1;
					break;
				}
				if (put.status !== "precondition_failed") break;
				const id = event.id;
				event = (await stub.calEventsByUid(answer.uid)).find((e) => e.id === id);
			}
		}
	}
	return changed;
}

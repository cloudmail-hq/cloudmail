/**
 * MeetingResponse ([MS-ASCMD] 2.2.1.11): a phone accepts, tentatively accepts
 * or declines a meeting, either from the invitation in its inbox
 * (`CollectionId` a mail folder, `RequestId` the message) or from the event
 * in its calendar (`CollectionId` a calendar folder, `RequestId` the event).
 *
 * The event is kept in the calendar with this mailbox's answer. Whether the
 * server also mails the METHOD:REPLY depends on the protocol: up to 14.1 (all
 * this server offers) a phone mails the reply itself, through SendMail or
 * SmartReply, so the answer is only recorded. A 16.x `SendResponse` asks the
 * server to send it, the same reply the web app's Accept button sends
 * (`../calendar-mail.ts`), through the normal send checks and filed in Sent.
 */

import { childText, childrenOf, el, type EasNode } from "../../../shared/eas/wbxml";
import { extractCalendarObject } from "../../../shared/calendar-events";
import { attendeeAddresses, setPartstat, type ReplyStatus } from "../../../shared/itip";
import { isPimFolder, pimFolderOf } from "../../durableObject/eas-pim";
import { attachmentKey } from "../attachments";
import { keepAnswer, sendRsvp, type CalendarMailStub } from "../calendar-mail";
import { sendAttributionFor } from "../authz";
import type { SendActor } from "../pre-send";
import type { EasContext } from "./context";
import { commonErrorFor, wbxmlResponse } from "./http";

const MR = "MeetingResponse";
const MAX_REQUESTS = 50;
const MAX_ICS_BYTES = 512 * 1024;

const STATUS_OF: Record<string, ReplyStatus> = { "1": "ACCEPTED", "2": "TENTATIVE", "3": "DECLINED" };

interface Answer {
	requestId: string;
	/** 1 ok, 2 the request is not a meeting or not found, 3 server error. */
	status: 1 | 2 | 3;
	calendarId?: string;
}

/** The invitation's iCalendar text in a message, if it has one. */
async function invitationIn(ctx: EasContext, emailId: string): Promise<{ ics: string; email: Record<string, unknown> } | null> {
	const email = (await ctx.stub.getEmail?.(emailId)) as (Record<string, unknown> & { attachments?: { id: string; mimetype?: string; filename?: string; size?: number }[] }) | null;
	if (!email) return null;
	const part = email.attachments?.find((a) => {
		const base = a.mimetype?.split(";")[0]?.trim().toLowerCase();
		return base === "text/calendar" || base === "application/ics" || /\.ics$/i.test(a.filename ?? "");
	});
	if (!part || (part.size ?? 0) > MAX_ICS_BYTES) return null;
	const object = await ctx.env.BUCKET.get(attachmentKey(emailId, part.id, part.filename ?? ""));
	return object ? { ics: await object.text(), email } : null;
}

async function answerOne(ctx: EasContext, node: EasNode): Promise<Answer> {
	const requestId = childText(node, `${MR}:RequestId`)?.trim() ?? "";
	const collection = childText(node, `${MR}:CollectionId`)?.trim() ?? "";
	const status = STATUS_OF[childText(node, `${MR}:UserResponse`)?.trim() ?? ""];
	if (!requestId || !status) return { requestId, status: 2 };
	// SendResponse exists from 16.0 only. Clients on 12.1 to 14.1 (all this
	// server offers) mail the reply themselves through SendMail or SmartReply,
	// so without it the answer is only recorded; the organiser hears once.
	const send = childrenOf(node, `${MR}:SendResponse`).length > 0 && childText(node, `${MR}:SendResponse`)?.trim() !== "0";
	// Sending the reply speaks as the mailbox: the same check SendMail makes.
	if (send && !sendAttributionFor(ctx.identity.principal, ctx.mailboxId)) return { requestId, status: 3 };
	const stub = ctx.stub as unknown as CalendarMailStub;
	const actor: SendActor = { principal: ctx.identity.principal, credential: { method: "app_password" }, via: "rest" };

	if (isPimFolder(collection)) {
		// From the calendar: the stored event is the invitation.
		const event = (await ctx.stub.calEventById?.(requestId)) as { ics: string; calendar_id: string; name: string; etag: string } | null;
		if (!event || pimFolderOf(collection)?.collection !== event.calendar_id) return { requestId, status: 2 };
		if (send) {
			const result = await sendRsvp({
				env: ctx.env,
				stub,
				mailboxId: ctx.mailboxId,
				actor,
				invitation: event.ics,
				status,
				original: { id: requestId, message_id: null, thread_id: null, email_references: null, subject: "" },
				now: new Date(ctx.now()),
			});
			if (!result.ok) return { requestId, status: result.status === 400 ? 2 : 3 };
			return { requestId, status: 1, calendarId: requestId };
		}
		// Not on the guest list (an alias, someone else's address): nothing to answer.
		if (!attendeeAddresses(event.ics, true).includes(ctx.mailboxId.toLowerCase())) return { requestId, status: 2 };
		const own = setPartstat(event.ics, ctx.mailboxId, status);
		if (own) {
			if (!ctx.stub.calPutEvent) return { requestId, status: 3 };
			const put = await ctx.stub.calPutEvent(event.calendar_id, event.name, own, { ifMatch: [event.etag] });
			if (put.status !== "updated" && put.status !== "created") return { requestId, status: 3 };
		}
		return { requestId, status: 1, calendarId: requestId };
	}

	// From the inbox: the message's calendar part.
	const found = await invitationIn(ctx, requestId);
	if (!found) return { requestId, status: 2 };
	if (send) {
		const result = await sendRsvp({
			env: ctx.env,
			stub,
			mailboxId: ctx.mailboxId,
			actor,
			invitation: found.ics,
			status,
			original: {
				id: requestId,
				message_id: (found.email.message_id as string | null) ?? null,
				thread_id: (found.email.thread_id as string | null) ?? null,
				email_references: (found.email.email_references as string | null) ?? null,
				subject: String(found.email.subject ?? ""),
			},
			now: new Date(ctx.now()),
		});
		if (!result.ok) return { requestId, status: result.status === 400 ? 2 : 3 };
		return { requestId, status: 1, ...(result.eventId ? { calendarId: result.eventId } : {}) };
	}
	// Record the answer without telling the organiser, the same way the web
	// app's Accept keeps it: the invitation's details merged in (a moved time),
	// the answer set only on what it names (one occurrence or the series), and
	// only into the same organiser's event.
	if (!extractCalendarObject(found.ics, "UTC").ok || !ctx.stub.calEventsByUid || !ctx.stub.calPutEvent || !ctx.stub.calDefaultCalendarId) return { requestId, status: 2 };
	if (!attendeeAddresses(found.ics, true).includes(ctx.mailboxId.toLowerCase())) return { requestId, status: 2 };
	const eventId = await keepAnswer(stub, ctx.mailboxId, found.ics, status);
	if (!eventId) return { requestId, status: 3 };
	return { requestId, status: 1, calendarId: eventId };
}

export async function handleMeetingResponse(ctx: EasContext, body: EasNode | null): Promise<Response> {
	const requests = body && body.tag === `${MR}:MeetingResponse` ? childrenOf(body, `${MR}:Request`) : [];
	if (requests.length === 0 || requests.length > MAX_REQUESTS) {
		return commonErrorFor(ctx.info, "invalidXml", "MeetingResponse needs between 1 and 50 requests.");
	}
	// Answering speaks for the mailbox, and changes its calendar.
	if (!ctx.caps.organise) return commonErrorFor(ctx.info, "accessDenied", "This account may not answer invitations for this mailbox.");
	const results: EasNode[] = [];
	for (const r of requests) {
		const a: Answer = await answerOne(ctx, r).catch((e): Answer => {
			console.error("MeetingResponse failed:", (e as Error).message);
			return { requestId: childText(r, `${MR}:RequestId`)?.trim() ?? "", status: 3 as const };
		});
		results.push(
			el(`${MR}:Result`, [
				el(`${MR}:RequestId`, a.requestId),
				el(`${MR}:Status`, String(a.status)),
				a.calendarId ? el(`${MR}:CalendarId`, a.calendarId) : null,
			]),
		);
	}
	return wbxmlResponse(el(`${MR}:MeetingResponse`, results));
}

/**
 * Send one message with its copy in Sent stored first.
 *
 * Stored first, because of what can happen while the provider is asked: its
 * report can come before its answer and needs the row to be counted, and the
 * answer may never come. The message is then in Sent, marked as not known, and
 * the mailbox asks a person about it. A clear refusal takes the copy out again:
 * nothing went out, and the caller says so.
 */

import type { Env } from "../types";
import type { TransportSendResult } from "./mail-transport";
import { Folders } from "../../shared/folders";
import { attachmentKey, storeAttachments } from "./attachments";
import { recordDelivery, type DeliveryRecorder } from "./email-helpers";
import { mayHaveBeenSent } from "./provider-send";

type SentStub = DeliveryRecorder & {
	createEmail(folder: string, email: any, attachments: any[]): Promise<unknown>;
	messageSent(id: string): Promise<unknown>;
	deleteEmail(id: string, options: { permanent?: boolean }): Promise<{ attachmentKeys?: string[] } | null>;
};

export async function sendWithCopy(
	env: Pick<Env, "BUCKET">,
	stub: SentStub,
	copy: {
		/** The Sent row, without its delivery fields. */
		row: { id: string } & Record<string, unknown>;
		attachments?: Parameters<typeof storeAttachments>[2];
		/** False: one of many alike; only mark it when the outcome is not known. */
		ask?: boolean;
	},
	send: () => Promise<TransportSendResult>,
): Promise<TransportSendResult> {
	const { id } = copy.row;
	const stored = await storeAttachments(env.BUCKET, id, copy.attachments);
	try {
		await stub.createEmail(Folders.SENT, { ...copy.row, message_id: null, delivery_status: "queued", not_sent_yet: true }, stored);
	} catch (e) {
		await dropFiles(env, stored.map((a) => attachmentKey(id, a.id, a.filename)));
		throw e;
	}
	let sent: TransportSendResult;
	try {
		sent = await send();
	} catch (e) {
		if (mayHaveBeenSent(e)) {
			await recordDelivery(stub, id, { thrown: e, ...(copy.ask === false ? { ask: false } : {}) });
			await restartReminder(stub, id);
		} else {
			await removeCopy(env, stub, id, e);
		}
		throw e;
	}
	await recordDelivery(stub, id, { sent });
	await restartReminder(stub, id);
	return sent;
}

async function removeCopy(env: Pick<Env, "BUCKET">, stub: SentStub, id: string, refusal: unknown): Promise<void> {
	try {
		const removed = await stub.deleteEmail(id, { permanent: true });
		await dropFiles(env, removed?.attachmentKeys ?? []);
	} catch (e) {
		console.error(`could not take back the copy of ${id}, which was not sent:`, (e as Error).message);
		// It stays, so it has to say that it was refused.
		await recordDelivery(stub, id, { thrown: refusal });
	}
}

async function dropFiles(env: Pick<Env, "BUCKET">, keys: string[]): Promise<void> {
	if (keys.length === 0) return;
	try {
		await env.BUCKET.delete(keys);
	} catch (e) {
		console.error("could not remove the files of a message that was not sent:", (e as Error).message);
	}
}

/**
 * Not before the send: a refused reply must leave the conversation's reminder
 * as it was. Never throws: the message is out, whatever happens here.
 */
async function restartReminder(stub: SentStub, id: string): Promise<void> {
	try {
		await stub.messageSent(id);
	} catch (e) {
		console.error(`the reminder of ${id}'s conversation could not be started over:`, (e as Error).message);
	}
}

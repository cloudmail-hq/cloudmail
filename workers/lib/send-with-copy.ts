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
import { storeAttachments } from "./attachments";
import { recordDelivery, type DeliveryRecorder } from "./email-helpers";
import { mayHaveBeenSent } from "./provider-send";

type SentStub = DeliveryRecorder & {
	createEmail(folder: string, email: any, attachments: any[]): Promise<unknown>;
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
	await stub.createEmail(Folders.SENT, { ...copy.row, message_id: null, delivery_status: "queued" }, stored);
	let sent: TransportSendResult;
	try {
		sent = await send();
	} catch (e) {
		if (mayHaveBeenSent(e)) {
			await recordDelivery(stub, id, { thrown: e, ...(copy.ask === false ? { ask: false } : {}) });
		} else {
			await removeCopy(env, stub, id);
		}
		throw e;
	}
	await recordDelivery(stub, id, { sent });
	return sent;
}

async function removeCopy(env: Pick<Env, "BUCKET">, stub: SentStub, id: string): Promise<void> {
	try {
		const removed = await stub.deleteEmail(id, { permanent: true });
		if (removed?.attachmentKeys?.length) await env.BUCKET.delete(removed.attachmentKeys);
	} catch (e) {
		console.error(`could not take back the copy of ${id}, which was not sent:`, (e as Error).message);
	}
}

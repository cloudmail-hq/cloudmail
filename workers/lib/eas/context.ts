/**
 * What every ActiveSync command handler is given: the request, who is asking,
 * and the one mailbox they may reach.
 *
 * Handlers never look at the credential again. `caps` is the whole answer to
 * "may this device do that", worked out once from the app password's grant.
 */

import type { FolderChange, FolderChangeResult, FolderSyncResult } from "../../durableObject/eas";
import type { ChangeCheck, MoveRequest, MoveResult } from "../../durableObject/eas-commands";
import type { EasCaps, EasCollectionRequest, EasCollectionResult, EasItem } from "../../durableObject/eas-sync";
import type { PimSyncRequest, PimSyncResult } from "../../durableObject/eas-pim";
import type { Env } from "../../types";
import type { EasIdentity } from "./auth";
import type { EasRequestInfo } from "./http";
import type { ChangeSignal } from "./wait";

/** The MailboxDO methods the handlers call. The real stub and the test double both fit. */
export interface EasStub {
	/** Contacts lookup for ResolveRecipients; absent on test doubles that do not need it. */
	calSearchContacts?(
		query: string,
		bookIds: string[],
		limit: number,
		offset: number,
	): Promise<{ contacts: { fn: string; emails: string }[]; total: number }>;
	easTouch(meta: {
		deviceId: string;
		deviceType?: string | null;
		userAgent?: string | null;
		version?: string | null;
		appPasswordId?: string | null;
		now: number;
	}): Promise<unknown>;
	easFolderSync(deviceId: string, key: string): Promise<FolderSyncResult>;
	easFolderChange(deviceId: string, key: string, change: FolderChange): Promise<FolderChangeResult>;
	easSync(
		deviceId: string,
		requests: EasCollectionRequest[],
		caps: EasCaps,
		now: number,
		globalWindow?: number | null,
	): Promise<EasCollectionResult[]>;
	easCheckChanges(deviceId: string, folderIds: string[], now: number): Promise<ChangeCheck>;
	/** Calendars and address books (`workers/durableObject/eas-pim.ts`). Absent on test doubles that only do mail. */
	easSyncPim?(deviceId: string, requests: PimSyncRequest[], caps: EasCaps, now: number): Promise<PimSyncResult[]>;
	easEventFolder?(eventId: string): Promise<string | null>;
	calEventById?(id: string): Promise<unknown>;
	calPutEvent?(calendarId: string, name: string, ics: string, pre: { ifMatch?: string[] | null; ifNoneMatchAny?: boolean }): Promise<{ status: string; id?: string; etag?: string }>;
	calEventsByUid?(uid: string): Promise<unknown[]>;
	calDefaultCalendarId?(): Promise<string>;
	getEmail?(id: string): Promise<unknown>;
	easEstimate(
		deviceId: string,
		folderId: string,
		key: string,
		filterType: number | null,
		now: number,
	): Promise<{ status: 1 | 2 | 3 | 4; estimate: number }>;
	easMove(deviceId: string, moves: MoveRequest[], caps: EasCaps, now: number): Promise<MoveResult[]>;
	easFetchItem(id: string, bodyLimit?: number): Promise<EasItem | null>;
	easFetchItems(ids: string[], bodyLimit: number): Promise<EasItem[]>;
	easAttachment(
		emailId: string,
		attachmentId: string,
	): Promise<{ key: string; filename: string; mimetype: string; size: number } | null>;
	easAttachments(
		emailId: string,
	): Promise<{ id: string; key: string; filename: string; mimetype: string; size: number; contentId: string | null; inline: boolean }[]>;
	easEmptyFolder(
		folderId: string,
		caps: EasCaps,
	): Promise<{ ok: boolean; reason?: "forbidden" | "not_trash" | "not_found"; deleted: number; attachmentKeys: string[] }>;
	easSetDeviceInfo(deviceId: string, info: Record<string, string>): Promise<void>;
	easSetSlot(deviceId: string, slot: "ping" | "sync_request", value: unknown): Promise<void>;
	easGetSlots(deviceId: string): Promise<{ ping: unknown; syncRequest: unknown }>;
	easClaimSend(deviceId: string, clientId: string, now: number): Promise<boolean>;
	easReleaseSend(deviceId: string, clientId: string): Promise<void>;
	searchEmails(options: { query: string; folder?: string; page?: number; limit?: number }): Promise<unknown[]>;
	countSearchResults(options: { query: string; folder?: string }): Promise<number>;
	getEmailByRef(ref: string): Promise<unknown>;
	// Sending (./send.ts): the same mailbox methods the web app's send routes use.
	createEmail(folder: string, email: Record<string, unknown>, attachments: unknown[]): Promise<unknown>;
	markThreadRead(threadId: string): Promise<unknown>;
	recordDelivery(emailId: string, outcome: never): Promise<unknown>;
	checkSendRateLimit(): Promise<string | null>;
}

export interface EasContext {
	env: Env;
	request: Request;
	info: EasRequestInfo;
	identity: EasIdentity;
	mailboxId: string;
	stub: EasStub;
	/**
	 * The key this device's state is kept under: the app password and the
	 * device id together. A device id is chosen by the client, so on its own it
	 * would let one person with access to a shared mailbox reset or read the
	 * sync state of someone else's phone.
	 */
	deviceKey: string;
	caps: EasCaps;
	now: () => number;
	waitUntil: (promise: Promise<unknown>) => void;
	/** Sleep, for the long-poll loop. Injected so tests do not wait. */
	sleep: (ms: number) => Promise<void>;
	/** Whether the credential is still valid; asked during a long wait. */
	revalidate: () => Promise<boolean>;
	/** Connect to the mailbox's change signal (`./wait.ts`). Absent or null means poll. */
	subscribe?: () => Promise<ChangeSignal | null>;
	/** The deployment's directory; injected by tests, loaded from R2 and the AuthDO otherwise. */
	directory?: () => Promise<import("../directory").DirectoryEntry[]>;
}

export function deviceKeyFor(appPasswordId: string, deviceId: string): string {
	return `${appPasswordId}:${deviceId}`;
}

/** Delete attachment blobs of destroyed messages. Never throws. */
export async function deleteBlobs(bucket: R2Bucket, keys: string[]): Promise<void> {
	for (let i = 0; i < keys.length; i += 500) {
		await bucket.delete(keys.slice(i, i + 500)).catch((e) => console.error("attachment cleanup failed:", (e as Error).message));
	}
}

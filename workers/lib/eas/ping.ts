/**
 * The Ping command ([MS-ASCMD] 2.2.1.13): "tell me when one of these folders
 * has something new". The device holds the request open; the answer names the
 * folders to sync, or says the interval ran out.
 *
 * The folder list and the interval are remembered per device, so a later Ping
 * may send only what changed, or nothing at all.
 */

import { child, childText, childrenOf, el, type EasNode } from "../../../shared/eas/wbxml";
import { EAS_ID_MAX } from "../../durableObject/eas";
import type { EasContext } from "./context";
import { httpError, wbxmlResponse } from "./http";
import { EAS_MAX_WAIT_SECONDS, EAS_MIN_WAIT_SECONDS, waitForChanges } from "./wait";

const P = "Ping";

/** Folders one Ping may watch. */
export const MAX_PING_FOLDERS = 50;

interface StoredPing {
	seconds: number;
	folders: string[];
}

function isStoredPing(value: unknown): value is StoredPing {
	const v = value as StoredPing | null;
	return !!v && typeof v.seconds === "number" && Array.isArray(v.folders) && v.folders.every((f) => typeof f === "string");
}

function status(code: number, extra: (EasNode | null)[] = []): Response {
	return wbxmlResponse(el(`${P}:Ping`, [el(`${P}:Status`, String(code)), ...extra]));
}

export async function handlePing(ctx: EasContext, body: EasNode | null): Promise<Response> {
	const slots = await ctx.stub.easGetSlots(ctx.deviceKey);
	const stored = isStoredPing(slots.ping) ? slots.ping : null;

	let seconds = stored?.seconds ?? null;
	let folders = stored?.folders ?? null;

	if (body) {
		if (body.tag !== `${P}:Ping`) return status(4);
		const interval = childText(body, `${P}:HeartbeatInterval`);
		const list = child(body, `${P}:Folders`);
		if (interval === undefined && !list) return status(4);
		if (interval !== undefined) {
			if (!/^\d{1,9}$/.test(interval.trim())) return status(4);
			seconds = Number(interval.trim());
		}
		if (list) {
			const seen = new Set<string>();
			const mail: string[] = [];
			for (const f of childrenOf(list, `${P}:Folder`)) {
				const id = childText(f, `${P}:Id`)?.trim() ?? "";
				const klass = childText(f, `${P}:Class`)?.trim() ?? "";
				// The same folder twice, or one without an id or class, is a syntax error.
				if (!id || id.length > EAS_ID_MAX || !klass || seen.has(id)) return status(4);
				seen.add(id);
				// Mail, calendars and address books are served; other classes never change here.
				if (klass === "Email" || klass === "Calendar" || klass === "Contacts") mail.push(id);
			}
			if (seen.size > MAX_PING_FOLDERS) return status(6, [el(`${P}:MaxFolders`, String(MAX_PING_FOLDERS))]);
			folders = mail;
		}
	}

	// Both must have been sent at least once.
	if (seconds === null || folders === null) return status(3);
	if (seconds < EAS_MIN_WAIT_SECONDS) return status(5, [el(`${P}:HeartbeatInterval`, String(EAS_MIN_WAIT_SECONDS))]);
	if (seconds > EAS_MAX_WAIT_SECONDS) return status(5, [el(`${P}:HeartbeatInterval`, String(EAS_MAX_WAIT_SECONDS))]);

	if (!stored || stored.seconds !== seconds || stored.folders.join("\n") !== folders.join("\n")) {
		await ctx.stub.easSetSlot(ctx.deviceKey, "ping", { seconds, folders } satisfies StoredPing);
	}

	const outcome = await waitForChanges(ctx, folders, seconds);
	if (outcome.revoked) return httpError(401, "Sign in again.", { "WWW-Authenticate": 'Basic realm="Mail", charset="UTF-8"' });
	// A watched folder is gone: the device's folder list is out of date.
	if (outcome.missing.length > 0) return status(7);
	if (outcome.changed.length > 0) {
		return status(2, [el(`${P}:Folders`, outcome.changed.map((id) => el(`${P}:Folder`, id)))]);
	}
	return status(1);
}

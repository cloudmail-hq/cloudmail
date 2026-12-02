/**
 * The folder commands: FolderSync, FolderCreate, FolderUpdate, FolderDelete,
 * and GetItemEstimate and MoveItems, which work in terms of folders.
 *
 * Element shapes and status numbers are from [MS-ASCMD] 2.2.1.3 to 2.2.1.6,
 * 2.2.1.9 and 2.2.1.12.
 */

import { child, childText, childrenOf, el, type EasNode } from "../../../shared/eas/wbxml";
import { EAS_ID_MAX } from "../../durableObject/eas";
import { EAS_MAX_FILTER_TYPE } from "../../durableObject/eas-sync";
import { auditActorRole, credentialDetail, recordAudit } from "../audit";
import type { EasContext } from "./context";
import { capabilityHeaders, commonErrorFor, wbxmlResponse } from "./http";

const FH = "FolderHierarchy";

function folderNode(tag: "Add" | "Update", f: { id: string; parent: string; name: string; type: number }): EasNode {
	return el(`${FH}:${tag}`, [
		el(`${FH}:ServerId`, f.id),
		el(`${FH}:ParentId`, f.parent),
		el(`${FH}:DisplayName`, f.name),
		el(`${FH}:Type`, String(f.type)),
	]);
}

export async function handleFolderSync(ctx: EasContext, body: EasNode | null): Promise<Response> {
	const key = body && body.tag === `${FH}:FolderSync` ? childText(body, `${FH}:SyncKey`) : undefined;
	if (key === undefined) return wbxmlResponse(el(`${FH}:FolderSync`, [el(`${FH}:Status`, "10")]));

	const result = await ctx.stub.easFolderSync(ctx.deviceKey, key.trim());
	if (result.status !== 1) return wbxmlResponse(el(`${FH}:FolderSync`, [el(`${FH}:Status`, String(result.status))]));

	const count = result.adds.length + result.updates.length + result.deletes.length;
	const root = el(`${FH}:FolderSync`, [
		el(`${FH}:Status`, "1"),
		el(`${FH}:SyncKey`, result.key),
		el(`${FH}:Changes`, [
			el(`${FH}:Count`, String(count)),
			...result.updates.map((f) => folderNode("Update", f)),
			...result.deletes.map((id) => el(`${FH}:Delete`, [el(`${FH}:ServerId`, id)])),
			...result.adds.map((f) => folderNode("Add", f)),
		]),
	]);
	// A full resync also restates what the server supports ([MS-ASHTTP] 3.2.5.1).
	return wbxmlResponse(root, key.trim() === "0" ? capabilityHeaders() : {});
}

/** FolderCreate types a device may ask for; the default-folder types are reserved. */
const USER_FOLDER_TYPES = new Set(["1", "12"]);

export async function handleFolderChange(
	ctx: EasContext,
	body: EasNode | null,
	command: "FolderCreate" | "FolderUpdate" | "FolderDelete",
): Promise<Response> {
	const top = `${FH}:${command}`;
	const fail = (status: number) => wbxmlResponse(el(top, [el(`${FH}:Status`, String(status))]));
	if (!body || body.tag !== top) return fail(10);
	const key = childText(body, `${FH}:SyncKey`)?.trim();
	if (!key) return fail(10);
	// Folders are part of how the mailbox is organised.
	if (!ctx.caps.organise) return commonErrorFor(ctx.info, "accessDenied", "This account may not change folders in this mailbox.");

	const serverId = childText(body, `${FH}:ServerId`)?.trim();
	const parent = childText(body, `${FH}:ParentId`)?.trim() ?? "0";
	const name = childText(body, `${FH}:DisplayName`);
	let result;
	if (command === "FolderCreate") {
		const type = childText(body, `${FH}:Type`)?.trim();
		if (name === undefined || !type) return fail(10);
		// Only mail folders exist here; a calendar or contacts folder cannot be made.
		if (!USER_FOLDER_TYPES.has(type)) return fail(10);
		result = await ctx.stub.easFolderChange(ctx.deviceKey, key, { kind: "create", name, parent });
	} else if (command === "FolderUpdate") {
		if (!serverId || name === undefined) return fail(10);
		result = await ctx.stub.easFolderChange(ctx.deviceKey, key, { kind: "update", id: serverId, name, parent });
		// FolderUpdate reports a built-in folder as 2, FolderDelete as 3.
		if (result.status === 3) return fail(2);
	} else {
		if (!serverId) return fail(10);
		result = await ctx.stub.easFolderChange(ctx.deviceKey, key, { kind: "delete", id: serverId });
	}
	if (result.status !== 1) return fail(result.status);

	ctx.waitUntil(
		recordAudit(ctx.env.BUCKET, {
			action: "mailbox.settings",
			actor: ctx.identity.principal.identity?.id ?? null,
			actorRole: auditActorRole(ctx.identity.principal, ctx.mailboxId),
			mailboxId: ctx.mailboxId,
			detail: { change: `folder_${command.slice(6).toLowerCase()}`, folder: result.serverId ?? "", ...credentialDetail(ctx.identity.principal) },
		}),
	);
	return wbxmlResponse(
		el(top, [
			el(`${FH}:Status`, "1"),
			el(`${FH}:SyncKey`, result.key),
			command === "FolderCreate" && result.serverId ? el(`${FH}:ServerId`, result.serverId) : null,
		]),
	);
}

// ── GetItemEstimate ────────────────────────────────────────────────

const IE = "ItemEstimate";
const MAX_ESTIMATE_COLLECTIONS = 100;

export async function handleGetItemEstimate(ctx: EasContext, body: EasNode | null): Promise<Response> {
	const collections = body && body.tag === `${IE}:GetItemEstimate` ? child(body, `${IE}:Collections`) : undefined;
	const list = collections ? childrenOf(collections, `${IE}:Collection`) : [];
	if (list.length === 0 || list.length > MAX_ESTIMATE_COLLECTIONS) {
		return commonErrorFor(ctx.info, "invalidXml", "GetItemEstimate needs between 1 and 100 collections.");
	}
	const responses: EasNode[] = [];
	for (const c of list) {
		const folderId = childText(c, `${IE}:CollectionId`)?.trim() ?? "";
		const key = childText(c, "AirSync:SyncKey")?.trim() ?? "";
		// 12.1 puts FilterType on the collection; 14.x puts it in Options.
		const options = child(c, "AirSync:Options");
		const filterText = childText(c, "AirSync:FilterType") ?? (options ? childText(options, "AirSync:FilterType") : undefined);
		let filter: number | null = null;
		if (filterText !== undefined) {
			if (!/^\d{1,3}$/.test(filterText.trim())) return commonErrorFor(ctx.info, "invalidXml", "FilterType is not a number.");
			filter = Number(filterText.trim());
			if (filter > 8) return commonErrorFor(ctx.info, "invalidXml", "FilterType is out of range.");
			// Mail supports "all" and one day to one month.
			if (filter > EAS_MAX_FILTER_TYPE) return commonErrorFor(ctx.info, "serverError", "That FilterType does not apply to mail.");
		}
		if (!folderId || folderId.length > EAS_ID_MAX || !key) {
			responses.push(el(`${IE}:Response`, [el(`${IE}:Status`, "2")]));
			continue;
		}
		const r = await ctx.stub.easEstimate(ctx.deviceKey, folderId, key, filter, ctx.now());
		responses.push(
			el(`${IE}:Response`, [
				el(`${IE}:Status`, String(r.status)),
				el(`${IE}:Collection`, [
					el(`${IE}:CollectionId`, folderId),
					r.status === 1 ? el(`${IE}:Estimate`, String(r.estimate)) : null,
				]),
			]),
		);
	}
	return wbxmlResponse(el(`${IE}:GetItemEstimate`, responses));
}

// ── MoveItems ──────────────────────────────────────────────────────

const MV = "Move";
const MAX_MOVES = 200;

export async function handleMoveItems(ctx: EasContext, body: EasNode | null): Promise<Response> {
	const moves = body && body.tag === `${MV}:MoveItems` ? childrenOf(body, `${MV}:Move`) : [];
	if (moves.length === 0 || moves.length > MAX_MOVES) {
		return commonErrorFor(ctx.info, "invalidXml", "MoveItems needs between 1 and 200 moves.");
	}
	const parsed = moves.map((m) => ({
		id: childText(m, `${MV}:SrcMsgId`)?.trim() ?? "",
		from: childText(m, `${MV}:SrcFldId`)?.trim() ?? "",
		// More than one destination for a move is refused as a whole (status 5).
		to: childrenOf(m, `${MV}:DstFldId`).length === 1 ? (childText(m, `${MV}:DstFldId`)?.trim() ?? "") : "",
		tooMany: childrenOf(m, `${MV}:DstFldId`).length > 1,
	}));
	if (parsed.some((m) => m.tooMany)) return wbxmlResponse(el(`${MV}:MoveItems`, [el(`${MV}:Status`, "5")]));

	const valid = parsed.filter((m) => m.id && m.from && m.to);
	const results = valid.length ? await ctx.stub.easMove(ctx.deviceKey, valid, ctx.caps, ctx.now()) : [];
	let at = 0;
	const responses = parsed.map((m) => {
		if (!m.id || !m.from || !m.to) {
			return el(`${MV}:Response`, [el(`${MV}:SrcMsgId`, m.id), el(`${MV}:Status`, m.to ? "1" : "2")]);
		}
		const r = results[at++]!;
		return el(`${MV}:Response`, [
			el(`${MV}:SrcMsgId`, m.id),
			el(`${MV}:Status`, String(r.status)),
			r.status === 3 && r.newId ? el(`${MV}:DstMsgId`, r.newId) : null,
		]);
	});
	const binned = valid.filter((m, i) => m.to === "trash" && results[i]?.status === 3).length;
	if (binned > 0) {
		ctx.waitUntil(
			recordAudit(ctx.env.BUCKET, {
				action: "mail.delete",
				actor: ctx.identity.principal.identity?.id ?? null,
				actorRole: auditActorRole(ctx.identity.principal, ctx.mailboxId),
				mailboxId: ctx.mailboxId,
				detail: { messages: binned, ...credentialDetail(ctx.identity.principal) },
			}),
		);
	}
	return wbxmlResponse(el(`${MV}:MoveItems`, responses));
}

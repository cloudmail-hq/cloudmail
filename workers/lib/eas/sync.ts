/**
 * The Sync command ([MS-ASCMD] 2.2.1.21): the device sends what it changed
 * and asks what changed here, for one or more folders at once.
 *
 * This file reads the request, hands the work to the mailbox, and writes the
 * answer. The rules about keys, windows and lost answers are in
 * `workers/durableObject/eas-commands.ts`.
 *
 * Three request forms are handled:
 *
 * - a full request, with every folder listed;
 * - a `Partial` request, which names only what differs from the last one;
 * - an empty request (no body), which means "the same as last time". The last
 *   request's shape is remembered per device for these two.
 *
 * With `Wait` or `HeartbeatInterval` the device asks to be answered only when
 * something changes. The wait happens here in the Worker, checking the mailbox
 * at intervals, so the mailbox's Durable Object is free between checks.
 */

import { child, childText, childrenOf, el, has, type EasNode } from "../../../shared/eas/wbxml";
import { EAS_ID_MAX } from "../../durableObject/eas";
import { EAS_CURRENT_KEY, EAS_MAX_SYNC_BODY_CHARS } from "../../durableObject/eas-commands";
import {
	EAS_MAX_FILTER_TYPE,
	EAS_MAX_WINDOW,
	type EasClientOp,
	type EasCollectionRequest,
	type EasCollectionResult,
	type EasItem,
	type EasStoredOptions,
} from "../../durableObject/eas-sync";
import { auditActorRole, credentialDetail, recordAudit } from "../audit";
import { deleteBlobs, type EasContext } from "./context";
import { bodyContextFor, type MimeBudget } from "./fetch";
import { emptyResponse, httpError, wbxmlResponse } from "./http";
import {
	EasProtocolError,
	bodyLoadChars,
	flagProperties,
	itemProperties,
	parseBodyOptions,
	parseItemChange,
	type BodyOptions,
} from "./item";
import { EAS_MAX_WAIT_SECONDS, EAS_MIN_WAIT_SECONDS, waitForChanges } from "./wait";

const AS = "AirSync";

/** Folders one Sync may name. */
export const MAX_SYNC_COLLECTIONS = 30;
/** Attachment bytes one Sync answer may read to send messages as MIME. */
const MAX_SYNC_MIME_ATTACHMENT_BYTES = 12 * 1024 * 1024;
/** Add, Change, Delete and Fetch commands one Sync may carry ([MS-ASCMD] 3.1.5.10). */
export const MAX_SYNC_COMMANDS = 200;

/** What is remembered of a device's last Sync request, for Partial and empty ones. */
interface StoredSync {
	collections: { id: string; windowSize: number; deletesAsMoves: boolean; getChanges: boolean }[];
	waitSeconds: number;
	globalWindow: number | null;
}

interface ParsedCollection {
	req: EasCollectionRequest;
	/** Body options for this request: the ones just sent, else the stored ones (filled in after the sync). */
	body: BodyOptions | null;
	status?: number;
}

function syncStatus(status: number, extra: (EasNode | null)[] = []): Response {
	return wbxmlResponse(el(`${AS}:Sync`, [el(`${AS}:Status`, String(status)), ...extra]));
}

function isStoredSync(value: unknown): value is StoredSync {
	const v = value as StoredSync | null;
	return !!v && Array.isArray(v.collections) && typeof v.waitSeconds === "number";
}

function bodyOptionsOf(options: EasStoredOptions | null): BodyOptions {
	return { preferences: options?.prefs ?? [], mimeSupport: options?.mimeSupport ?? 0 };
}

function number(text: string | undefined, max: number): number | null {
	if (text === undefined) return null;
	return /^\d{1,9}$/.test(text.trim()) ? Math.min(Number(text.trim()), max) : null;
}

/** Read one `Options` element into what is stored for the folder. Throws on a protocol error. */
function parseOptions(options: EasNode): EasStoredOptions {
	const body = parseBodyOptions(options);
	const filterText = childText(options, `${AS}:FilterType`);
	const filter = filterText === undefined ? 0 : number(filterText, 255);
	if (filter === null || filter > EAS_MAX_FILTER_TYPE) throw new EasProtocolError("bad FilterType");
	return {
		filterType: filter,
		loadChars: bodyLoadChars(body, EAS_MAX_SYNC_BODY_CHARS),
		prefs: body.preferences,
		mimeSupport: body.mimeSupport,
	};
}

/** The device's commands for one folder. Throws on a protocol error. */
function parseCommands(commands: EasNode | undefined, itemErrors: { kind: "change"; id: string; status: number }[]): EasClientOp[] {
	const ops: EasClientOp[] = [];
	if (!commands) return ops;
	for (const node of commands.children ?? []) {
		const id = childText(node, `${AS}:ServerId`)?.trim() ?? "";
		const validId = id.length > 0 && id.length <= EAS_ID_MAX;
		if (node.tag === `${AS}:Change`) {
			if (!validId) throw new EasProtocolError("Change without ServerId");
			try {
				ops.push({ kind: "change", id, ...parseItemChange(child(node, `${AS}:ApplicationData`)) });
			} catch (e) {
				if (!(e instanceof EasProtocolError)) throw e;
				// A bad value in one item fails that item, not the request.
				itemErrors.push({ kind: "change", id, status: 6 });
			}
		} else if (node.tag === `${AS}:Delete`) {
			if (!validId) throw new EasProtocolError("Delete without ServerId");
			ops.push({ kind: "delete", id });
		} else if (node.tag === `${AS}:Fetch`) {
			if (!validId) throw new EasProtocolError("Fetch without ServerId");
			ops.push({ kind: "fetch", id });
		} else if (node.tag === `${AS}:Add`) {
			// Mail is never added through Sync in these versions ([MS-ASCMD] 2.2.3.7.2).
			throw new EasProtocolError("Add is not supported for mail");
		} else {
			throw new EasProtocolError("unknown command");
		}
	}
	if (ops.length + itemErrors.length === 0) throw new EasProtocolError("empty Commands");
	return ops;
}

function boolean(node: EasNode, tag: string, whenAbsent: boolean): boolean {
	if (!has(node, tag)) return whenAbsent;
	const text = childText(node, tag)?.trim() ?? "";
	// An empty element means true ([MS-ASDTYPE] 2.1).
	return text === "" || text === "1";
}

export async function handleSync(ctx: EasContext, body: EasNode | null): Promise<Response> {
	const slots = await ctx.stub.easGetSlots(ctx.deviceKey);
	const stored = isStoredSync(slots.syncRequest) ? slots.syncRequest : null;
	const v121 = ctx.info.version === "12.1";

	let parsed: ParsedCollection[] = [];
	let waitSeconds = 0;
	let globalWindow: number | null = null;
	const itemErrors = new Map<string, { kind: "change"; id: string; status: number }[]>();

	if (!body) {
		// Empty request: repeat the last one.
		if (!stored || stored.collections.length === 0) return syncStatus(13);
		parsed = stored.collections.map((c) => ({
			req: { folderId: c.id, syncKey: EAS_CURRENT_KEY, getChanges: c.getChanges, windowSize: c.windowSize, deletesAsMoves: c.deletesAsMoves, ops: [] },
			body: null,
		}));
		waitSeconds = stored.waitSeconds;
		globalWindow = stored.globalWindow;
	} else {
		if (body.tag !== `${AS}:Sync`) return syncStatus(4);
		const partial = has(body, `${AS}:Partial`);
		const collectionsNode = child(body, `${AS}:Collections`);
		const list = collectionsNode ? childrenOf(collectionsNode, `${AS}:Collection`) : [];
		if (!partial && list.length === 0) return syncStatus(4);
		if (partial && !stored) return syncStatus(13);
		if (partial && !collectionsNode && !has(body, `${AS}:Wait`) && !has(body, `${AS}:HeartbeatInterval`) && !has(body, `${AS}:WindowSize`)) {
			return syncStatus(4);
		}
		if (list.length > MAX_SYNC_COLLECTIONS) return syncStatus(15, [el(`${AS}:Limit`, String(MAX_SYNC_COLLECTIONS))]);

		// Wait is minutes, HeartbeatInterval seconds; never both.
		const hasWait = has(body, `${AS}:Wait`);
		const hasBeat = has(body, `${AS}:HeartbeatInterval`);
		if (hasWait && hasBeat) return syncStatus(4);
		if (hasBeat && v121) return syncStatus(4);
		if (hasWait) {
			const minutes = number(childText(body, `${AS}:Wait`), 100_000);
			if (minutes === null) return syncStatus(4);
			// Out of range: status 14 and the nearest value that is allowed.
			const maxMinutes = Math.floor(EAS_MAX_WAIT_SECONDS / 60);
			if (minutes < 1) return syncStatus(14, [el(`${AS}:Limit`, "1")]);
			if (minutes > maxMinutes) return syncStatus(14, [el(`${AS}:Limit`, String(maxMinutes))]);
			waitSeconds = minutes * 60;
		} else if (hasBeat) {
			const seconds = number(childText(body, `${AS}:HeartbeatInterval`), 10_000_000);
			if (seconds === null) return syncStatus(4);
			if (seconds < EAS_MIN_WAIT_SECONDS) return syncStatus(14, [el(`${AS}:Limit`, String(EAS_MIN_WAIT_SECONDS))]);
			if (seconds > EAS_MAX_WAIT_SECONDS) return syncStatus(14, [el(`${AS}:Limit`, String(EAS_MAX_WAIT_SECONDS))]);
			waitSeconds = seconds;
		} else if (partial && stored) {
			waitSeconds = stored.waitSeconds;
		}
		if (has(body, `${AS}:WindowSize`)) {
			const w = number(childText(body, `${AS}:WindowSize`), 100_000);
			if (w === null) return syncStatus(4);
			globalWindow = w === 0 || w > EAS_MAX_WINDOW ? EAS_MAX_WINDOW : w;
		} else if (partial && stored) {
			globalWindow = stored.globalWindow;
		}

		const seen = new Set<string>();
		let commandCount = 0;
		for (const c of list) {
			const folderId = childText(c, `${AS}:CollectionId`)?.trim() ?? "";
			const key = childText(c, `${AS}:SyncKey`)?.trim();
			if (!folderId || folderId.length > EAS_ID_MAX || key === undefined || key === "" || seen.has(folderId)) {
				return syncStatus(4);
			}
			seen.add(folderId);
			// Only mail is served. 12.1 names the class on the collection.
			const klass = childText(c, `${AS}:Class`)?.trim();
			if (klass && klass !== "Email") {
				parsed.push({ req: { folderId, syncKey: key, getChanges: false, windowSize: 0, deletesAsMoves: true, ops: [] }, body: null, status: 12 });
				continue;
			}
			const initial = key === "0";
			const getChanges = boolean(c, `${AS}:GetChanges`, !initial);
			// Asking for changes before the folder has a key is a protocol error.
			if (initial && getChanges) {
				parsed.push({ req: { folderId, syncKey: key, getChanges: false, windowSize: 0, deletesAsMoves: true, ops: [] }, body: null, status: 4 });
				continue;
			}
			const windowText = childText(c, `${AS}:WindowSize`);
			const w = windowText === undefined ? 100 : number(windowText, 100_000);
			if (w === null) return syncStatus(4);

			const errors: { kind: "change"; id: string; status: number }[] = [];
			let options: EasStoredOptions | null = null;
			let ops: EasClientOp[];
			try {
				const optionNodes = childrenOf(c, `${AS}:Options`);
				// A second Options block is for SMS, which is not served: the mail one is used.
				const mail = optionNodes.find((o) => (childText(o, `${AS}:Class`) ?? "Email") === "Email") ?? optionNodes[0];
				if (mail) options = parseOptions(mail);
				ops = parseCommands(child(c, `${AS}:Commands`), errors);
			} catch (e) {
				if (!(e instanceof EasProtocolError)) throw e;
				parsed.push({ req: { folderId, syncKey: key, getChanges: false, windowSize: 0, deletesAsMoves: true, ops: [] }, body: null, status: 4 });
				continue;
			}
			commandCount += ops.length + errors.length;
			if (errors.length) itemErrors.set(folderId, errors);
			parsed.push({
				req: {
					folderId,
					syncKey: key,
					getChanges,
					windowSize: w === 0 || w > EAS_MAX_WINDOW ? EAS_MAX_WINDOW : w,
					deletesAsMoves: boolean(c, `${AS}:DeletesAsMoves`, true),
					options,
					ops,
				},
				body: options ? bodyOptionsOf(options) : null,
			});
		}
		if (commandCount > MAX_SYNC_COMMANDS) return syncStatus(4);

		if (partial && stored) {
			// Folders the device did not name keep their settings and their key.
			for (const c of stored.collections) {
				if (seen.has(c.id)) continue;
				parsed.push({
					req: { folderId: c.id, syncKey: EAS_CURRENT_KEY, getChanges: c.getChanges, windowSize: c.windowSize, deletesAsMoves: c.deletesAsMoves, ops: [] },
					body: null,
				});
			}
		}
	}

	const runnable = parsed.filter((p) => p.status === undefined);
	const hasCommands = runnable.some((p) => p.req.ops.length > 0) || itemErrors.size > 0;
	const hasInitial = runnable.some((p) => p.req.syncKey === "0");
	const now = ctx.now();

	let results = runnable.length ? await ctx.stub.easSync(ctx.deviceKey, runnable.map((p) => p.req), ctx.caps, now, globalWindow) : [];
	afterSync(ctx, results);

	// Remember the shape of this request for a later Partial or empty one.
	if (body) {
		const next: StoredSync = {
			collections: runnable.map((p) => ({
				id: p.req.folderId,
				windowSize: p.req.windowSize,
				deletesAsMoves: p.req.deletesAsMoves,
				// After its first sync a folder is asked for changes like any other.
				getChanges: p.req.syncKey === "0" ? true : p.req.getChanges,
			})),
			waitSeconds,
			globalWindow,
		};
		if (JSON.stringify(next) !== JSON.stringify(stored)) await ctx.stub.easSetSlot(ctx.deviceKey, "sync_request", next);
	}

	const quiet = (list: EasCollectionResult[]) =>
		list.every(
			(r) =>
				r.status === 1 &&
				r.adds.length + r.changes.length + r.deletes.length + r.softDeletes.length + r.responses.length === 0,
		);
	const allOk = parsed.every((p) => p.status === undefined);

	// Wait for something to report, if the device asked to.
	if (waitSeconds > 0 && allOk && !hasCommands && !hasInitial && quiet(results)) {
		const folders = runnable.map((p) => p.req.folderId);
		const outcome = await waitForChanges(ctx, folders, waitSeconds);
		if (outcome.revoked) return httpError(401, "Sign in again.", { "WWW-Authenticate": 'Basic realm="Mail", charset="UTF-8"' });
		if (outcome.changed.length > 0 || outcome.missing.length > 0) {
			const again = runnable.map((p) => ({ ...p.req, syncKey: EAS_CURRENT_KEY, options: null }));
			results = await ctx.stub.easSync(ctx.deviceKey, again, ctx.caps, ctx.now(), globalWindow);
			afterSync(ctx, results);
		}
	}

	// Nothing to say and nothing asked: an empty answer ([MS-ASCMD] 2.2.1.21.2).
	if (allOk && !hasCommands && !hasInitial && quiet(results) && results.every((r, i) => keyUnchanged(r, runnable[i]!.req))) {
		return emptyResponse();
	}

	const byFolder = new Map(results.map((r) => [r.folderId, r]));
	const budget: MimeBudget = { bytes: MAX_SYNC_MIME_ATTACHMENT_BYTES };
	const collections: EasNode[] = [];
	for (const p of parsed) {
		const r = byFolder.get(p.req.folderId);
		if (p.status !== undefined || !r) {
			const key = p.req.syncKey === EAS_CURRENT_KEY ? "0" : p.req.syncKey;
			collections.push(await collectionNode(ctx, p.req.folderId, key, p.status ?? 5, v121));
		} else if (r.status !== 1) {
			collections.push(await collectionNode(ctx, r.folderId, r.syncKey, r.status, v121));
		} else {
			const options = p.body ?? bodyOptionsOf(r.options);
			collections.push(
				await collectionNode(ctx, r.folderId, r.syncKey, 1, v121, { result: r, options, itemErrors: itemErrors.get(r.folderId) ?? [], budget }),
			);
		}
	}
	// A folder that no longer exists means the folder list is out of date.
	if (results.some((r) => r.status === 12) && results.every((r) => r.status === 12)) return syncStatus(12);
	return wbxmlResponse(el(`${AS}:Sync`, [el(`${AS}:Collections`, collections)]));
}

function keyUnchanged(result: EasCollectionResult, req: EasCollectionRequest): boolean {
	return req.syncKey === EAS_CURRENT_KEY || req.syncKey === result.syncKey;
}

/** Blob cleanup and the audit trail for what the device deleted. */
function afterSync(ctx: EasContext, results: EasCollectionResult[]): void {
	const keys = results.flatMap((r) => r.attachmentKeys);
	if (keys.length) ctx.waitUntil(deleteBlobs(ctx.env.BUCKET, keys));
	const trashed = results.reduce((n, r) => n + r.trashed, 0);
	const destroyed = results.reduce((n, r) => n + r.destroyed, 0);
	const actor = ctx.identity.principal.identity?.id ?? null;
	const actorRole = auditActorRole(ctx.identity.principal, ctx.mailboxId);
	const detail = credentialDetail(ctx.identity.principal);
	if (trashed > 0) {
		ctx.waitUntil(recordAudit(ctx.env.BUCKET, { action: "mail.delete", actor, actorRole, mailboxId: ctx.mailboxId, detail: { messages: trashed, ...detail } }));
	}
	if (destroyed > 0) {
		ctx.waitUntil(recordAudit(ctx.env.BUCKET, { action: "mail.destroy", actor, actorRole, mailboxId: ctx.mailboxId, detail: { messages: destroyed, ...detail } }));
	}
}

async function dataNode(ctx: EasContext, item: EasItem, options: BodyOptions, budget: MimeBudget): Promise<EasNode> {
	return el(`${AS}:ApplicationData`, itemProperties(item, await bodyContextFor(ctx, item, options, { budget })));
}

async function collectionNode(
	ctx: EasContext,
	folderId: string,
	syncKey: string,
	status: number,
	v121: boolean,
	content?: {
		result: EasCollectionResult;
		options: BodyOptions;
		itemErrors: { kind: "change"; id: string; status: number }[];
		budget: MimeBudget;
	},
): Promise<EasNode> {
	const head = [
		v121 ? el(`${AS}:Class`, "Email") : null,
		el(`${AS}:SyncKey`, syncKey),
		el(`${AS}:CollectionId`, folderId),
		el(`${AS}:Status`, String(status)),
	];
	if (!content) return el(`${AS}:Collection`, head);
	const { result, options, itemErrors, budget } = content;

	const commands: EasNode[] = [];
	for (const item of result.adds) {
		commands.push(el(`${AS}:Add`, [el(`${AS}:ServerId`, item.id), await dataNode(ctx, item, options, budget)]));
	}
	for (const c of result.changes) {
		commands.push(
			el(`${AS}:Change`, [
				el(`${AS}:ServerId`, c.id),
				c.full
					? await dataNode(ctx, c.item, options, budget)
					: el(`${AS}:ApplicationData`, flagProperties(c.item, c.readChanged, c.flagChanged)),
			]),
		);
	}
	for (const id of result.deletes) commands.push(el(`${AS}:Delete`, [el(`${AS}:ServerId`, id)]));
	for (const id of result.softDeletes) commands.push(el(`${AS}:SoftDelete`, [el(`${AS}:ServerId`, id)]));

	const responses: EasNode[] = itemErrors.map((e) =>
		el(`${AS}:Change`, [el(`${AS}:ServerId`, e.id), el(`${AS}:Status`, String(e.status))]),
	);
	for (const r of result.responses) {
		if (r.kind === "fetch") {
			responses.push(
				el(`${AS}:Fetch`, [
					el(`${AS}:ServerId`, r.id),
					el(`${AS}:Status`, String(r.status)),
					r.item ? await dataNode(ctx, r.item, options, budget) : null,
				]),
			);
		} else {
			responses.push(
				el(`${AS}:${r.kind === "change" ? "Change" : "Delete"}`, [
					el(`${AS}:ServerId`, r.id),
					el(`${AS}:Status`, String(r.status)),
				]),
			);
		}
	}
	return el(`${AS}:Collection`, [
		...head,
		commands.length ? el(`${AS}:Commands`, commands) : null,
		responses.length ? el(`${AS}:Responses`, responses) : null,
		result.moreAvailable ? el(`${AS}:MoreAvailable`) : null,
	]);
}

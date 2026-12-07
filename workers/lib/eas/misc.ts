/**
 * The smaller commands: Search, Settings, Provision and ResolveRecipients.
 *
 * - Search runs the app's own mail search for the device ([MS-ASCMD] 2.2.1.16).
 * - Settings answers who the user is, takes what the device says about
 *   itself, and shows the mailbox's automatic reply (2.2.1.18).
 * - Provision is the device asking for security policy. This server sets no
 *   policy on a phone (no forced PIN, no remote wipe), and says so in the
 *   form every client knows: a policy that requires nothing ([MS-ASPROV]).
 * - ResolveRecipients looks names up in the deployment's directory (its
 *   mailboxes and groups, `../directory.ts`) and the mailbox's own contacts
 *   (2.2.1.15). GAL search reads the directory too.
 */

import { child, childText, childrenOf, el, has, type EasNode } from "../../../shared/eas/wbxml";
import { parseStoredMailboxSettings } from "../../../shared/mailbox-settings";
import { bodyAsHtml, htmlToEmailText, isPlainTextBody } from "../../../shared/plain-text-html";
import { EAS_ID_MAX } from "../../durableObject/eas";
import { EAS_MAX_SYNC_BODY_CHARS } from "../../durableObject/eas-commands";
import { senderAddressesFor } from "../../routes/domains";
import { loadDirectory, searchDirectory, type DirectoryEntry } from "../directory";
import type { EasContext } from "./context";
import { bodyContextFor } from "./fetch";
import { commonErrorFor, wbxmlResponse } from "./http";
import { EasProtocolError, bodyLoadChars, clean, easDate, itemProperties, parseBodyOptions } from "./item";

// ── Search ─────────────────────────────────────────────────────────

const S = "Search";
const MAX_SEARCH_RESULTS = 100;

/** A `YYYY-MM-DD` date out of a dateTime value, or null. */
function dayOf(value: string | undefined): string | null {
	const date = value ? new Date(value.trim()) : null;
	return date && !Number.isNaN(date.getTime()) ? date.toISOString().slice(0, 10) : null;
}

export async function handleSearch(ctx: EasContext, body: EasNode | null): Promise<Response> {
	const answer = (storeStatus: number, extra: (EasNode | null)[] = []) =>
		wbxmlResponse(
			el(`${S}:Search`, [
				el(`${S}:Status`, "1"),
				el(`${S}:Response`, [el(`${S}:Store`, [el(`${S}:Status`, String(storeStatus)), ...extra])]),
			]),
		);
	const stores = body && body.tag === `${S}:Search` ? childrenOf(body, `${S}:Store`) : [];
	if (stores.length !== 1) return answer(2);
	const store = stores[0]!;
	const name = childText(store, `${S}:Name`)?.trim();
	if (name === "GAL") return searchGal(ctx, store, answer);
	// No document library: that search finds nothing.
	if (name === "DocumentLibrary" || name === "Document Library") return answer(1, [el(`${S}:Total`, "0")]);
	if (name !== "Mailbox") return answer(2);

	const query = child(store, `${S}:Query`);
	const and = query ? childrenOf(query, `${S}:And`) : [];
	if (!query || and.length !== 1) return answer(and.length > 1 ? 8 : 2);
	const terms = and[0]!;
	if (has(terms, `${S}:Or`) || has(terms, `${S}:ConversationId`)) return answer(8);

	const text = childrenOf(terms, `${S}:FreeText`).map((n) => n.text ?? "").join(" ").trim();
	const folders = childrenOf(terms, "AirSync:CollectionId")
		.map((n) => (n.text ?? "").trim())
		.filter((id) => id && id.length <= EAS_ID_MAX && /^[\w-]+$/.test(id));
	const classes = childrenOf(terms, "AirSync:Class").map((n) => (n.text ?? "").trim());
	if (classes.length > 0 && !classes.includes("Email")) return answer(1, [el(`${S}:Total`, "0")]);
	const after = dayOf(childText(child(terms, `${S}:GreaterThan`) ?? { tag: "" }, `${S}:Value`));
	const before = dayOf(childText(child(terms, `${S}:LessThan`) ?? { tag: "" }, `${S}:Value`));

	const options = child(store, `${S}:Options`);
	let bodyOptions;
	try {
		bodyOptions = parseBodyOptions(options);
	} catch (e) {
		if (!(e instanceof EasProtocolError)) throw e;
		return answer(2);
	}
	const rangeText = options ? childText(options, `${S}:Range`) : undefined;
	const range = /^\s*(\d{1,6})-(\d{1,6})\s*$/.exec(rangeText ?? "0-99");
	if (!range || Number(range[1]) > Number(range[2])) return answer(2);
	const start = Number(range[1]);
	const wanted = Number(range[2]) - start + 1;
	if (wanted > MAX_SEARCH_RESULTS) return answer(12);

	// The app's search grammar: several folders are an OR group.
	const scope = folders.length === 1 ? `in:${folders[0]}` : folders.length > 1 ? `{${folders.map((f) => `in:${f}`).join(" ")}}` : "";
	const full = [text.slice(0, 400), scope, after ? `after:${after}` : "", before ? `before:${before}` : ""].filter(Boolean).join(" ");
	if (!full) return answer(2);

	// The search is paged; ask for the page that holds `start`, and the next
	// one when the range runs past it.
	const limit = MAX_SEARCH_RESULTS;
	const page = Math.floor(start / limit) + 1;
	const offset = start % limit;
	const pages = offset + wanted > limit ? [page, page + 1] : [page];
	const [pageRows, total] = await Promise.all([
		Promise.all(pages.map((p) => ctx.stub.searchEmails({ query: full, page: p, limit }))),
		ctx.stub.countSearchResults({ query: full }),
	]);
	const ids = (pageRows.flat() as { id?: unknown }[])
		.map((row) => (typeof row.id === "string" ? row.id : ""))
		.filter(Boolean)
		.slice(offset, offset + wanted);
	const items = ids.length ? await ctx.stub.easFetchItems(ids, bodyLoadChars(bodyOptions, EAS_MAX_SYNC_BODY_CHARS)) : [];
	// No results in this range. Total stays the real count, so a device that
	// paged past the end still knows how many there are.
	if (items.length === 0) return answer(1, [el(`${S}:Result`), el(`${S}:Total`, String(total))]);

	const results: EasNode[] = [];
	for (const item of items) {
		results.push(
			el(`${S}:Result`, [
				el("AirSync:Class", "Email"),
				el(`${S}:LongId`, item.id),
				el("AirSync:CollectionId", item.folder_id),
				el(`${S}:Properties`, itemProperties(item, await bodyContextFor(ctx, item, bodyOptions))),
			]),
		);
	}
	return answer(1, [
		...results,
		el(`${S}:Range`, `${start}-${start + items.length - 1}`),
		el(`${S}:Total`, String(Math.max(total, start + items.length))),
	]);
}

// ── Settings ───────────────────────────────────────────────────────

const ST = "Settings";
const DEVICE_FIELDS = ["Model", "IMEI", "FriendlyName", "OS", "OSLanguage", "PhoneNumber", "UserAgent", "MobileOperator"];

/** What a device says about itself, from a `DeviceInformation` element. */
export function deviceInformation(node: EasNode | undefined): Record<string, string> | null {
	const set = node ? child(node, `${ST}:Set`) : undefined;
	if (!set) return null;
	const out: Record<string, string> = {};
	for (const field of DEVICE_FIELDS) {
		const value = childText(set, `${ST}:${field}`);
		// The phone number and IMEI identify a person's handset; they are not kept.
		if (value && field !== "PhoneNumber" && field !== "IMEI") out[field] = value;
	}
	return out;
}

async function oofGet(ctx: EasContext, bodyType: string): Promise<EasNode> {
	const object = await ctx.env.BUCKET.get(`mailboxes/${ctx.mailboxId}.json`);
	const reply = parseStoredMailboxSettings(object ? await object.json() : {}).autoReply;
	const timed = reply.enabled && !!reply.startsAt && !!reply.endsAt;
	const html = bodyType === "HTML";
	const message = html ? bodyAsHtml(reply.message) : isPlainTextBody(reply.message) ? reply.message : htmlToEmailText(reply.message);
	const audience = (tag: string) =>
		el(`${ST}:OofMessage`, [
			el(`${ST}:${tag}`),
			el(`${ST}:Enabled`, reply.enabled ? "1" : "0"),
			el(`${ST}:ReplyMessage`, clean(message, 8000)),
			el(`${ST}:BodyType`, html ? "HTML" : "Text"),
		]);
	return el(`${ST}:Get`, [
		el(`${ST}:OofState`, !reply.enabled ? "0" : timed ? "2" : "1"),
		timed ? el(`${ST}:StartTime`, easDate(reply.startsAt)) : null,
		timed ? el(`${ST}:EndTime`, easDate(reply.endsAt)) : null,
		audience("AppliesToInternal"),
		audience("AppliesToExternalKnown"),
		reply.knownSendersOnly ? null : audience("AppliesToExternalUnknown"),
	]);
}

async function userInformation(ctx: EasContext): Promise<EasNode> {
	const addresses = [ctx.mailboxId, ...(await senderAddressesFor(ctx.env, ctx.mailboxId)).filter((a) => a !== ctx.mailboxId)];
	const smtp = addresses.map((a) => el(`${ST}:SMTPAddress`, a));
	// 14.1 moved the addresses under an account ([MS-ASCMD] 2.2.3.56).
	if (ctx.info.version === "14.1") {
		return el(`${ST}:Get`, [
			el(`${ST}:Accounts`, [
				el(`${ST}:Account`, [
					ctx.identity.user.name ? el(`${ST}:UserDisplayName`, clean(ctx.identity.user.name, 512)) : null,
					el(`${ST}:EmailAddresses`, [...smtp, el(`${ST}:PrimarySmtpAddress`, ctx.mailboxId)]),
				]),
			]),
		]);
	}
	return el(`${ST}:Get`, [el(`${ST}:EmailAddresses`, smtp)]);
}

export async function handleSettings(ctx: EasContext, body: EasNode | null): Promise<Response> {
	const properties = body && body.tag === `${ST}:Settings` ? (body.children ?? []) : [];
	if (properties.length === 0) return wbxmlResponse(el(`${ST}:Settings`, [el(`${ST}:Status`, "2")]));

	const out: EasNode[] = [];
	for (const property of properties) {
		const name = property.tag.slice(ST.length + 1);
		const reply = (status: number, extra: (EasNode | null)[] = []) =>
			out.push(el(property.tag, [el(`${ST}:Status`, String(status)), ...extra]));
		if (name === "DeviceInformation") {
			const info = deviceInformation(property);
			if (!info) reply(2);
			else {
				await ctx.stub.easSetDeviceInfo(ctx.deviceKey, info);
				reply(1);
			}
		} else if (name === "UserInformation") {
			if (has(property, `${ST}:Get`)) reply(1, [await userInformation(ctx)]);
			else reply(2);
		} else if (name === "Oof") {
			const get = child(property, `${ST}:Get`);
			// Changing the automatic reply is a mailbox setting, which an app
			// password does not reach. It is changed in the web app.
			if (!get) reply(has(property, `${ST}:Set`) ? 5 : 2);
			else reply(1, [await oofGet(ctx, childText(get, `${ST}:BodyType`)?.trim() === "HTML" ? "HTML" : "Text")]);
		} else if (name === "DevicePassword") {
			// A recovery password for the device's own lock; none is kept.
			reply(7);
		} else if (name === "RightsManagementInformation") {
			reply(1, [el(`${ST}:Get`, [el("RightsManagement:RightsManagementTemplates")])]);
		} else {
			return wbxmlResponse(el(`${ST}:Settings`, [el(`${ST}:Status`, "2")]));
		}
	}
	return wbxmlResponse(el(`${ST}:Settings`, [el(`${ST}:Status`, "1"), ...out]));
}

// ── Provision ──────────────────────────────────────────────────────

const PR = "Provision";
const POLICY_TYPE = "MS-EAS-Provisioning-WBXML";

/**
 * A policy that requires nothing of the device, in the element order of the
 * Provision schema. Values follow Exchange's own defaults for an unrestricted
 * policy. Empty elements mean "not set".
 */
const OPEN_POLICY: [string, string][] = [
	["DevicePasswordEnabled", "0"],
	["AlphanumericDevicePasswordRequired", "0"],
	["PasswordRecoveryEnabled", "0"],
	["RequireStorageCardEncryption", "0"],
	["AttachmentsEnabled", "1"],
	["MinDevicePasswordLength", ""],
	["MaxInactivityTimeDeviceLock", ""],
	["MaxDevicePasswordFailedAttempts", ""],
	["MaxAttachmentSize", ""],
	["AllowSimpleDevicePassword", "1"],
	["DevicePasswordExpiration", ""],
	["DevicePasswordHistory", "0"],
	["AllowStorageCard", "1"],
	["AllowCamera", "1"],
	["RequireDeviceEncryption", "0"],
	["AllowUnsignedApplications", "1"],
	["AllowUnsignedInstallationPackages", "1"],
	["MinDevicePasswordComplexCharacters", "1"],
	["AllowWiFi", "1"],
	["AllowTextMessaging", "1"],
	["AllowPOPIMAPEmail", "1"],
	["AllowBluetooth", "2"],
	["AllowIrDA", "1"],
	["RequireManualSyncWhenRoaming", "0"],
	["AllowDesktopSync", "1"],
	["MaxCalendarAgeFilter", "0"],
	["AllowHTMLEmail", "1"],
	["MaxEmailAgeFilter", "0"],
	["MaxEmailBodyTruncationSize", "-1"],
	["MaxEmailHTMLBodyTruncationSize", "-1"],
	["RequireSignedSMIMEMessages", "0"],
	["RequireEncryptedSMIMEMessages", "0"],
	["RequireSignedSMIMEAlgorithm", "0"],
	["RequireEncryptionSMIMEAlgorithm", "0"],
	["AllowSMIMEEncryptionAlgorithmNegotiation", "2"],
	["AllowSMIMESoftCerts", "1"],
	["AllowBrowser", "1"],
	["AllowConsumerEmail", "1"],
	["AllowRemoteDesktop", "1"],
	["AllowInternetSharing", "1"],
];

/**
 * The policy keys for a device: a temporary one for the acknowledgement and
 * a final one after it. Nothing is enforced with them (no command is refused
 * for a missing key), so they are derived, not stored.
 */
export function policyKeys(deviceKey: string): { temporary: string; final: string } {
	const hash = (seed: number) => {
		let h = seed >>> 0;
		for (let i = 0; i < deviceKey.length; i++) {
			h ^= deviceKey.charCodeAt(i);
			h = Math.imul(h, 0x01000193) >>> 0;
		}
		return String(h === 0 ? 1 : h);
	};
	return { temporary: hash(0x811c9dc5), final: hash(0x01234567) };
}

export async function handleProvision(ctx: EasContext, body: EasNode | null): Promise<Response> {
	const top = (children: (EasNode | null)[]) => wbxmlResponse(el(`${PR}:Provision`, children));
	if (!body || body.tag !== `${PR}:Provision`) return top([el(`${PR}:Status`, "2")]);

	// 14.1 sends the device's description here instead of in Settings.
	const info = deviceInformation(child(body, `${ST}:DeviceInformation`));
	if (info) await ctx.stub.easSetDeviceInfo(ctx.deviceKey, info);
	const infoAnswer = info ? el(`${ST}:DeviceInformation`, [el(`${ST}:Status`, "1")]) : null;

	const policies = child(body, `${PR}:Policies`);
	const policy = policies ? child(policies, `${PR}:Policy`) : undefined;
	// An empty request, or a wipe acknowledgement: no wipe is ever pending here.
	if (!policy) return top([infoAnswer, el(`${PR}:Status`, "1")]);

	const type = childText(policy, `${PR}:PolicyType`)?.trim();
	if (!type) return top([infoAnswer, el(`${PR}:Status`, "2")]);
	const answer = (children: (EasNode | null)[]) =>
		top([
			infoAnswer,
			el(`${PR}:Status`, "1"),
			el(`${PR}:Policies`, [el(`${PR}:Policy`, [el(`${PR}:PolicyType`, type), ...children])]),
		]);
	if (type !== POLICY_TYPE) return answer([el(`${PR}:Status`, "3")]);

	const keys = policyKeys(ctx.deviceKey);
	const acknowledged = childText(policy, `${PR}:PolicyKey`)?.trim();
	if (acknowledged !== undefined) {
		// Phase two: the device confirms the policy it was sent.
		if (acknowledged !== keys.temporary) return answer([el(`${PR}:Status`, "5")]);
		return answer([el(`${PR}:Status`, "1"), el(`${PR}:PolicyKey`, keys.final)]);
	}
	return answer([
		el(`${PR}:Status`, "1"),
		el(`${PR}:PolicyKey`, keys.temporary),
		el(`${PR}:Data`, [el(`${PR}:EASProvisionDoc`, OPEN_POLICY.map(([name, value]) => el(`${PR}:${name}`, value)))]),
	]);
}

// ── ResolveRecipients ──────────────────────────────────────────────

const RR = "ResolveRecipients";

/** Most matches one ResolveRecipients `To` answers with. */
const MAX_RESOLVE_PER_TO = 20;

/** The directory, or an empty one if it cannot be read: a lookup must never fail a send. */
async function directoryOf(ctx: EasContext): Promise<DirectoryEntry[]> {
	try {
		return await (ctx.directory?.() ?? loadDirectory(ctx.env));
	} catch (e) {
		console.error("ActiveSync directory unavailable:", (e as Error).message);
		return [];
	}
}

/** Who a typed name or address means: directory entries, then the mailbox's contacts. */
async function resolveName(ctx: EasContext, directory: DirectoryEntry[], text: string, max: number): Promise<{ name: string; address: string }[]> {
	const out: { name: string; address: string }[] = [];
	const seen = new Set<string>();
	const add = (name: string, address: string) => {
		const a = address.toLowerCase();
		if (!a.includes("@") || seen.has(a) || out.length >= max) return;
		seen.add(a);
		out.push({ name: name || a, address: a });
	};
	for (const e of searchDirectory(directory, text, max)) add(e.name, e.address);
	if (out.length < max && ctx.stub.calSearchContacts) {
		try {
			const { contacts } = await ctx.stub.calSearchContacts(text, [], max, 0);
			for (const c of contacts) {
				for (const e of JSON.parse(c.emails || "[]") as { value: string }[]) add(c.fn, e.value);
			}
		} catch (e) {
			console.error("ActiveSync contact lookup failed:", (e as Error).message);
		}
	}
	return out;
}

export async function handleResolveRecipients(ctx: EasContext, body: EasNode | null): Promise<Response> {
	const to = body && body.tag === `${RR}:ResolveRecipients` ? childrenOf(body, `${RR}:To`) : [];
	if (to.length === 0 || to.length > 100) {
		if (ctx.info.version === "12.1" && to.length === 0) return commonErrorFor(ctx.info, "invalidXml", "ResolveRecipients needs a To.");
		return wbxmlResponse(el(`${RR}:ResolveRecipients`, [el(`${RR}:Status`, "5")]));
	}
	const options = body ? child(body, `${RR}:Options`) : undefined;
	const max = Math.min(Math.max(Number(options ? childText(options, `${RR}:MaxAmbiguousRecipients`) : "") || MAX_RESOLVE_PER_TO, 1), MAX_RESOLVE_PER_TO);
	const directory = await directoryOf(ctx);
	const responses: EasNode[] = [];
	for (const t of to) {
		const text = clean(t.text, 256);
		const found = text ? await resolveName(ctx, directory, text, max) : [];
		if (found.length === 0) {
			// 4: did not resolve to any entry; the device uses the address as typed.
			responses.push(el(`${RR}:Response`, [el(`${RR}:To`, text), el(`${RR}:Status`, "4")]));
			continue;
		}
		responses.push(
			el(`${RR}:Response`, [
				el(`${RR}:To`, text),
				// 2: ambiguous, more than one match; 1: resolved.
				el(`${RR}:Status`, found.length > 1 ? "2" : "1"),
				el(`${RR}:RecipientCount`, String(found.length)),
				...found.map((r) =>
					el(`${RR}:Recipient`, [
						el(`${RR}:Type`, "1"),
						el(`${RR}:DisplayName`, clean(r.name, 256)),
						el(`${RR}:EmailAddress`, r.address),
					]),
				),
			]),
		);
	}
	return wbxmlResponse(el(`${RR}:ResolveRecipients`, [el(`${RR}:Status`, "1"), ...responses]));
}

/** GAL search ([MS-ASCMD] 2.2.3.141): the directory, by name or address. */
async function searchGal(ctx: EasContext, store: EasNode, answer: (status: number, extra?: (EasNode | null)[]) => Response): Promise<Response> {
	const text = (childText(store, `${S}:Query`) ?? "").trim().slice(0, 200);
	if (!text) return answer(2);
	const options = child(store, `${S}:Options`);
	const rangeText = options ? childText(options, `${S}:Range`) : undefined;
	const range = /^\s*(\d{1,6})-(\d{1,6})\s*$/.exec(rangeText ?? "0-99");
	if (!range || Number(range[1]) > Number(range[2])) return answer(2);
	const start = Number(range[1]);
	const end = Math.min(Number(range[2]), start + MAX_SEARCH_RESULTS - 1);
	const all = searchDirectory(await directoryOf(ctx), text, 1000);
	const page = all.slice(start, end + 1);
	if (page.length === 0) return answer(1, [el(`${S}:Result`), el(`${S}:Total`, String(all.length))]);
	return answer(1, [
		...page.map((e) => {
			const [first, ...rest] = (e.name || "").split(" ");
			return el(`${S}:Result`, [
				el(`${S}:Properties`, [
					el("GAL:DisplayName", clean(e.name || e.address, 256)),
					el("GAL:Alias", e.address.split("@")[0]!),
					...(first ? [el("GAL:FirstName", clean(first, 128))] : []),
					...(rest.length ? [el("GAL:LastName", clean(rest.join(" "), 128))] : []),
					el("GAL:EmailAddress", e.address),
				]),
			]);
		}),
		el(`${S}:Range`, `${start}-${start + page.length - 1}`),
		el(`${S}:Total`, String(all.length)),
	]);
}

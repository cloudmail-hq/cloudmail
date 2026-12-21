/**
 * Connection operations shared by the REST routes (`workers/routes/connections.ts`)
 * and the MCP tools, so both check and record the same things.
 *
 * Authority is that of webhooks: a connection needs what an endpoint needs for
 * the mailboxes it covers (`canManageEndpoint`). Credentials are sealed here and
 * never returned.
 */

import type { Principal } from "./authz";
import { normalizeAddress } from "./authz";
import { auditActorRole, credentialDetail, recordAudit, type AuditAction } from "./audit";
import { canManageEndpoint, webhookStub } from "./webhooks";
import { connectionKeyMaterial, sealConnectionSecret } from "./connection-secrets";
import {
	ADAPTERS,
	adapterKind,
	adapterListed,
	checkAdapterSecret,
	cleanConnectionOptions,
	connectionSecretHint,
	isConnectionId,
	type AdapterType,
	type Connection,
	type NotifyEvent,
} from "../../shared/adapters";
import type { TicketSummary } from "./connector-tickets";

export type ServiceError = { ok: false; status: 403 | 404 | 409 | 422 | 502 | 503; error: string; code?: string };

export interface ConnectorClient {
	sendTest(e: NotifyEvent): Promise<{ ok: boolean; status: number | null; error: string | null }>;
	checkTickets(): Promise<{ ok: boolean; status: number | null; error: string | null; detail?: string }>;
	listTickets(limit?: number, covered?: string[] | null): Promise<TicketSummary[]>;
	retryTicket(id: string, covered?: string[] | null): Promise<TicketSummary | { refused: string; ticket: TicketSummary } | null>;
	listDeliveries(limit?: number): Promise<unknown[]>;
	retry(id: string, covered?: string[] | null): Promise<unknown | null>;
	pairChats(): Promise<{ ok: true; chats: { id: string; name: string; type: string }[] } | { ok: false; status: number | null; error: string }>;
}

export function connectorClient(env: unknown, id: string): ConnectorClient | null {
	const ns = (env as { CONNECTORS?: DurableObjectNamespace }).CONNECTORS;
	return ns ? (ns.get(ns.idFromName(id)) as unknown as ConnectorClient) : null;
}

/** Both bindings integrations need (WEBHOOKS for the registry, CONNECTORS for delivery). */
export function integrationsReady(env: Env): boolean {
	return Boolean(webhookStub(env) && (env as unknown as { CONNECTORS?: unknown }).CONNECTORS);
}

export function normalizeMailboxes(list: string[] | null): string[] | null {
	return list === null ? null : [...new Set(list.map((m) => normalizeAddress(m)))].sort();
}

/** One entry for the deployment, plus one per covered mailbox (at most 10), so each mailbox's log shows it. */
export async function auditConnection(
	env: { BUCKET: R2Bucket },
	waitUntil: ((p: Promise<unknown>) => void) | null,
	principal: Principal,
	action: AuditAction,
	target: string,
	detail: Record<string, string | number | boolean | null>,
	mailboxes: string[] | null,
): Promise<void> {
	for (const mailboxId of [null, ...(mailboxes ?? []).slice(0, 10)]) {
		const write = recordAudit(env.BUCKET, {
			action,
			actor: principal.identity?.id ?? null,
			actorRole: auditActorRole(principal, mailboxId),
			mailboxId,
			target,
			detail: { ...detail, ...credentialDetail(principal) },
		});
		if (waitUntil) waitUntil(write);
		else await write;
	}
}

/** A connection the principal may manage, or null (one you cannot manage is one you cannot see). */
export async function loadManagedConnection(env: Env, principal: Principal, id: string): Promise<Connection | null> {
	if (!isConnectionId(id)) return null;
	const connection = await webhookStub(env)!.getConnection(id);
	return connection && canManageEndpoint(principal, connection.mailboxes) ? connection : null;
}

export async function listManagedConnections(
	env: Env,
	principal: Principal,
	filter: { adapter?: string; mailbox?: string } = {},
): Promise<Connection[]> {
	const mailbox = filter.mailbox?.toLowerCase();
	const all = await webhookStub(env)!.listConnections();
	return all.filter(
		(x) =>
			canManageEndpoint(principal, x.mailboxes) &&
			(!filter.adapter || x.adapter === filter.adapter) &&
			(!mailbox || x.mailboxes === null || x.mailboxes.includes(mailbox)),
	);
}

export async function createConnectionFor(
	env: Env,
	principal: Principal,
	input: { adapter: AdapterType; name: string; mailboxes: string[] | null; secret: string; options?: unknown },
	waitUntil: ((p: Promise<unknown>) => void) | null,
): Promise<{ ok: true; connection: Connection } | ServiceError> {
	const mailboxes = normalizeMailboxes(input.mailboxes);
	if (!canManageEndpoint(principal, mailboxes)) {
		return { ok: false, status: 403, error: "You cannot make a connection for these mailboxes", code: "forbidden" };
	}
	// A preview adapter this deployment has not turned on is not offered at all.
	if (!adapterListed(input.adapter, env)) return { ok: false, status: 404, error: "Unknown adapter", code: "unknown_adapter" };
	const stub = webhookStub(env)!;
	const installed = (await stub.listAdapters()).find((a) => a.type === input.adapter)?.installed;
	if (!installed) {
		return {
			ok: false,
			status: 409,
			error: `${ADAPTERS[input.adapter].label} is not installed. An administrator installs it first.`,
			code: "adapter_not_installed",
		};
	}
	const checked = checkAdapterSecret(input.adapter, input.secret);
	if (!checked.ok) return { ok: false, status: 422, error: checked.error, code: "invalid_secret" };
	const options = cleanConnectionOptions(input.adapter, input.options);
	if (!options.ok) return { ok: false, status: 422, error: options.error, code: "invalid_options" };
	const id = `con_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
	const secretCt = await sealConnectionSecret(checked.secret, await connectionKeyMaterial(env), id);
	try {
		const connection = await stub.createConnection({
			id,
			adapter: input.adapter,
			name: input.name,
			mailboxes,
			secretCt,
			secretHint: connectionSecretHint(input.adapter, checked.secret),
			options: options.options,
			createdBy: principal.identity?.id ?? null,
			createdByKind: principal.identity?.kind === "service" ? "service" : "user",
			now: Date.now(),
		});
		await auditConnection(env, waitUntil, principal, "connection.create", id, { adapter: input.adapter, name: input.name }, mailboxes);
		return { ok: true, connection };
	} catch (e) {
		if ((e as Error).name === "ConnectionLimitError" || /at most/.test((e as Error).message)) {
			return { ok: false, status: 422, error: (e as Error).message, code: "too_many" };
		}
		// Removed while the credential was being sealed (the name may not survive the RPC).
		if ((e as Error).name === "AdapterNotInstalledError" || /is not installed/.test((e as Error).message)) {
			return {
				ok: false,
				status: 409,
				error: `${ADAPTERS[input.adapter].label} is not installed. An administrator installs it first.`,
				code: "adapter_not_installed",
			};
		}
		throw e;
	}
}

/**
 * Send a sample notification now and say what the service answered. A ticket
 * connection is checked instead (its credential and repository or team, with
 * a read-only call): a test never opens a ticket.
 */
export async function testConnection(
	env: Env,
	connection: Connection,
): Promise<{ ok: true; result: { ok: boolean; status: number | null; error: string | null; detail?: string } } | ServiceError> {
	if (connection.status !== "active") {
		return { ok: false, status: 409, error: `This connection is paused: ${connection.pausedReason ?? "fix it first"}`, code: "paused" };
	}
	if (adapterKind(connection.adapter) === "ticket") {
		return { ok: true, result: await connectorClient(env, connection.id)!.checkTickets() };
	}
	if (ADAPTERS[connection.adapter].needsPairing && !connection.options?.chatId) {
		return { ok: false, status: 409, error: "No chat is paired yet. Message the bot, then pair the chat.", code: "not_paired" };
	}
	const mailbox = connection.mailboxes?.[0] ?? "you@example.com";
	const result = await connectorClient(env, connection.id)!.sendTest({
		mailbox,
		emailId: "test",
		rule: "Test",
		subject: "Test notification from CloudMail",
		from: "sender@example.com",
		fromName: "A sender",
		snippet: "This is how a notification from a rule will look.",
		receivedAt: new Date().toISOString(),
		link: null,
	});
	return { ok: true, result };
}

export type TelegramChat = { id: string; name: string; type: string };

/**
 * Telegram: list the chats that wrote to the bot lately; with `chatId`, pair
 * that one, which must be in the list. (Someone who already knows a chat id
 * may also set `options.chatId` on create or update; the bot must be in that
 * chat for anything to arrive.) Pairing lifts a "pair a chat first" pause.
 */
export async function pairConnection(
	env: Env,
	principal: Principal,
	connection: Connection,
	chatId: string | undefined,
	waitUntil: ((p: Promise<unknown>) => void) | null,
): Promise<{ ok: true; chats: TelegramChat[]; connection: Connection } | (ServiceError & { chats?: TelegramChat[] })> {
	if (!ADAPTERS[connection.adapter].needsPairing) {
		return { ok: false, status: 422, error: `${ADAPTERS[connection.adapter].label} connections are not paired`, code: "not_pairable" };
	}
	const listed = await connectorClient(env, connection.id)!.pairChats();
	if (!listed.ok) {
		// A refused token is for a person to fix; a busy or unreachable Telegram passes.
		const transient = listed.status === null || listed.status === 429 || listed.status === 413 || listed.status >= 500;
		return transient
			? { ok: false, status: 503, error: listed.error, code: "pair_unavailable" }
			: { ok: false, status: 502, error: listed.error, code: "pair_failed" };
	}
	const wanted = chatId?.trim();
	if (!wanted) return { ok: true, chats: listed.chats, connection };
	const chat = listed.chats.find((x) => x.id === wanted);
	if (!chat) {
		return {
			ok: false,
			status: 422,
			error: "That chat has not written to the bot lately. Send it a message, then try again.",
			code: "chat_not_found",
			chats: listed.chats,
		};
	}
	let updated: Connection | null;
	try {
		updated = await webhookStub(env)!.updateConnection(connection.id, {
			options: { ...connection.options, chatId: chat.id, chatName: chat.name },
			now: Date.now(),
			ifUpdatedAt: connection.updatedAt,
		});
	} catch (e) {
		if ((e as Error)?.name === "ConnectionChangedError" || /changed meanwhile/.test(String((e as Error)?.message))) {
			return { ok: false, status: 409, error: "The connection changed meanwhile. Load it again.", code: "conflict" };
		}
		throw e;
	}
	if (!updated) return { ok: false, status: 404, error: "Connection not found" };
	await auditConnection(env, waitUntil, principal, "connection.update", connection.id, { adapter: connection.adapter, paired: true }, connection.mailboxes);
	return { ok: true, chats: listed.chats, connection: updated };
}

/** Recent tickets a ticket connection opened, for the mailboxes it covers now. */
export async function listConnectionTickets(env: Env, connection: Connection, limit = 50): Promise<TicketSummary[] | ServiceError> {
	if (adapterKind(connection.adapter) !== "ticket") {
		return { ok: false, status: 422, error: `${ADAPTERS[connection.adapter].label} connections do not open tickets`, code: "not_tickets" };
	}
	// Only mailboxes it covers now: one removed from it may be one the caller cannot manage.
	return connectorClient(env, connection.id)!.listTickets(Math.min(Math.max(Math.floor(limit) || 50, 1), 200), connection.mailboxes);
}

/** Try a failed ticket again now (a linked one: its failed replies). Null when there is no such ticket. */
export async function retryConnectionTicket(env: Env, connection: Connection, ticketId: string): Promise<TicketSummary | null | ServiceError> {
	if (adapterKind(connection.adapter) !== "ticket") {
		return { ok: false, status: 422, error: `${ADAPTERS[connection.adapter].label} connections do not open tickets`, code: "not_tickets" };
	}
	if (!/^tkt_[0-9a-f]{20}$/.test(ticketId)) return null;
	const retried = await connectorClient(env, connection.id)!.retryTicket(ticketId, connection.mailboxes);
	if (retried && "refused" in retried) return { ok: false, status: 409, error: retried.refused, code: "ticket_too_old" };
	return retried;
}

export function isServiceError(value: unknown): value is ServiceError {
	return !!value && typeof value === "object" && (value as { ok?: unknown }).ok === false && typeof (value as { status?: unknown }).status === "number";
}

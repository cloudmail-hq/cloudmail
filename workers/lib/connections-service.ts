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
	checkAdapterSecret,
	isConnectionId,
	secretHint,
	type AdapterType,
	type Connection,
	type NotifyEvent,
} from "../../shared/adapters";

export type ServiceError = { ok: false; status: 403 | 404 | 409 | 422; error: string; code?: string };

export interface ConnectorClient {
	sendTest(e: NotifyEvent): Promise<{ ok: boolean; status: number | null; error: string | null }>;
	listDeliveries(limit?: number): Promise<unknown[]>;
	retry(id: string, covered?: string[] | null): Promise<unknown | null>;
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
	input: { adapter: AdapterType; name: string; mailboxes: string[] | null; secret: string },
	waitUntil: ((p: Promise<unknown>) => void) | null,
): Promise<{ ok: true; connection: Connection } | ServiceError> {
	const mailboxes = normalizeMailboxes(input.mailboxes);
	if (!canManageEndpoint(principal, mailboxes)) {
		return { ok: false, status: 403, error: "You cannot make a connection for these mailboxes", code: "forbidden" };
	}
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
	const id = `con_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
	const secretCt = await sealConnectionSecret(checked.secret, await connectionKeyMaterial(env), id);
	try {
		const connection = await stub.createConnection({
			id,
			adapter: input.adapter,
			name: input.name,
			mailboxes,
			secretCt,
			secretHint: secretHint(checked.secret),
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

/** Send a sample notification now and say what the service answered. */
export async function testConnection(
	env: Env,
	connection: Connection,
): Promise<{ ok: true; result: { ok: boolean; status: number | null; error: string | null } } | ServiceError> {
	if (connection.status !== "active") {
		return { ok: false, status: 409, error: `This connection is paused: ${connection.pausedReason ?? "fix it first"}`, code: "paused" };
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

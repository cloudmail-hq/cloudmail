/**
 * `/api/v1/adapters` and `/api/v1/connections`: installable integrations.
 *
 * Mounted from `workers/index.ts` after the shared `/api/*` middleware. The
 * same authority as webhooks: installing or removing an adapter is for
 * administrators (with `webhooks:manage` on a scoped token); a connection
 * needs what an endpoint needs for the mailboxes it covers (see
 * `canManageEndpoint`). Credentials are write-only: sealed here, opened only
 * inside the connection's ConnectorDO, never returned.
 */

import { Hono, type Context, type MiddlewareHandler } from "hono";
import { z } from "zod";
import type { MailboxContext } from "../lib/mailbox";
import { canManageEndpoint, canManageWebhooks, webhookStub } from "../lib/webhooks";
import type { AuditAction } from "../lib/audit";
import { isAdminFor } from "../lib/authz";
import {
	adapterListed,
	checkAdapterSecret,
	cleanConnectionOptions,
	connectionSecretHint,
	isAdapterType,
	ADAPTERS,
	ADAPTER_TYPES,
	type AdapterType,
	type Connection,
	type ConnectionOptions,
} from "../../shared/adapters";
import {
	auditConnection,
	connectorClient,
	createConnectionFor,
	pairConnection,
	integrationsReady,
	isServiceError,
	listConnectionTickets,
	listManagedConnections,
	retryConnectionTicket,
	loadManagedConnection,
	normalizeMailboxes,
	testConnection,
} from "../lib/connections-service";
import { connectionKeyMaterial, sealConnectionSecret } from "../lib/connection-secrets";

type AppContext = Context<MailboxContext>;

export const connectionRoutes = new Hono<MailboxContext>();

const MailboxList = z.array(z.string().min(3).max(320)).min(1).max(100).nullable();

/** Plain per-adapter settings; checked per adapter by cleanConnectionOptions. */
const OptionsBody = z
	.object({
		chatId: z.string().max(40).optional(),
		chatName: z.string().max(100).optional(),
		repo: z.string().max(200).optional(),
		teamId: z.string().max(60).optional(),
	})
	.optional();

const CreateConnectionBody = z.object({
	adapter: z.enum(ADAPTER_TYPES as unknown as [string, ...string[]]),
	name: z.string().trim().min(1).max(100),
	mailboxes: MailboxList,
	secret: z.string().min(1).max(2000),
	options: OptionsBody,
});

const UpdateConnectionBody = z.object({
	name: z.string().trim().min(1).max(100).optional(),
	mailboxes: MailboxList.optional(),
	secret: z.string().min(1).max(2000).optional(),
	options: OptionsBody,
});

const PairBody = z.object({ chatId: z.string().max(40).optional() });

function waitUntilOf(c: AppContext): ((p: Promise<unknown>) => void) | null {
	try {
		const ctx = c.executionCtx;
		return (p) => ctx.waitUntil(p);
	} catch {
		return null;
	}
}

function audit(c: AppContext, action: AuditAction, target: string, detail: Record<string, string | number | boolean | null>, mailboxes: string[] | null) {
	return auditConnection(c.env, waitUntilOf(c), c.var.principal, action, target, detail, mailboxes);
}

/**
 * The gate, on these paths only: this router is mounted at `/api/v1`, so a
 * `"*"` middleware would also run for every `/api/v1` route registered after it.
 */
const gate: MiddlewareHandler<MailboxContext> = async (c, next) => {
	if (!canManageWebhooks(c.var.principal)) {
		return c.json({ error: "You do not have permission to manage integrations", code: "forbidden" }, 403);
	}
	if (!integrationsReady(c.env)) {
		return c.json({ error: "Integrations are not set up on this deployment (missing WEBHOOKS or CONNECTORS binding)" }, 503);
	}
	return next();
};

for (const path of ["/adapters", "/adapters/*", "/connections", "/connections/*"]) connectionRoutes.use(path, gate);

// ── Adapters ───────────────────────────────────────────────────────

/** The catalogue, with what is installed. Preview adapters only when the deployment turned them on. */
connectionRoutes.get("/adapters", async (c) => {
	const state = await webhookStub(c.env)!.listAdapters();
	return c.json(state.filter(({ type }) => adapterListed(type, c.env)).map(({ type, installed }) => ({ ...ADAPTERS[type], installed })));
});

connectionRoutes.post("/adapters/:type/install", async (c) => {
	const type = c.req.param("type");
	if (!isAdapterType(type) || !adapterListed(type, c.env)) return c.json({ error: "Unknown adapter", code: "unknown_adapter" }, 404);
	if (!isAdminFor(c.var.principal, "webhooks:manage") || c.var.principal.token?.mailboxes) {
		return c.json({ error: "Only an administrator can install an adapter (not with a mailbox-limited token)", code: "admin_required" }, 403);
	}
	await webhookStub(c.env)!.installAdapter(type, c.var.principal.identity?.id ?? null);
	await audit(c, "adapter.install", type, { adapter: type }, null);
	return c.json({ ...ADAPTERS[type], installed: true });
});

connectionRoutes.delete("/adapters/:type", async (c) => {
	const type = c.req.param("type");
	if (!isAdapterType(type)) return c.json({ error: "Unknown adapter", code: "unknown_adapter" }, 404);
	// Removing it deletes every connection made with it, so not with a mailbox-limited token.
	if (!isAdminFor(c.var.principal, "webhooks:manage") || c.var.principal.token?.mailboxes) {
		return c.json({ error: "Only an administrator can remove an adapter (not with a mailbox-limited token)", code: "admin_required" }, 403);
	}
	const { removed } = await webhookStub(c.env)!.uninstallAdapter(type);
	await audit(c, "adapter.remove", type, { adapter: type, connections: removed.length }, null);
	return c.json({ removed });
});

// ── Connections ────────────────────────────────────────────────────

/** Load a connection the caller may manage, or answer 404 (one you cannot manage is one you cannot see). */
async function loadConnection(c: AppContext, id: string): Promise<Connection | Response> {
	const connection = await loadManagedConnection(c.env, c.var.principal, id);
	return connection ?? c.json({ error: "Connection not found" }, 404);
}

connectionRoutes.get("/connections", async (c) => {
	return c.json(
		await listManagedConnections(c.env, c.var.principal, { adapter: c.req.query("adapter"), mailbox: c.req.query("mailbox") }),
	);
});

/** The JSON body, or null for an empty or malformed one (a 400, not a 500). */
async function jsonBody(c: AppContext): Promise<unknown | null> {
	try {
		return await c.req.json();
	} catch {
		return null;
	}
}

/** The store refused a write because the connection changed since it was read (the name may not survive the RPC). */
function isChanged(e: unknown): boolean {
	return (e as Error)?.name === "ConnectionChangedError" || /changed meanwhile/.test(String((e as Error)?.message));
}

const BAD_JSON = { error: "The request body must be JSON", code: "invalid_json" } as const;

connectionRoutes.post("/connections", async (c) => {
	const raw = await jsonBody(c);
	if (raw === null) return c.json(BAD_JSON, 400);
	const body = CreateConnectionBody.parse(raw);
	const created = await createConnectionFor(
		c.env,
		c.var.principal,
		{ adapter: body.adapter as AdapterType, name: body.name, mailboxes: body.mailboxes, secret: body.secret, options: body.options },
		waitUntilOf(c),
	);
	if (!created.ok) return c.json({ error: created.error, code: created.code }, created.status);
	return c.json(created.connection, 201);
});

connectionRoutes.get("/connections/:id", async (c) => {
	const found = await loadConnection(c, c.req.param("id"));
	return found instanceof Response ? found : c.json(found);
});

connectionRoutes.patch("/connections/:id", async (c) => {
	const found = await loadConnection(c, c.req.param("id"));
	if (found instanceof Response) return found;
	const raw = await jsonBody(c);
	if (raw === null) return c.json(BAD_JSON, 400);
	const body = UpdateConnectionBody.parse(raw);
	const mailboxes = body.mailboxes === undefined ? undefined : normalizeMailboxes(body.mailboxes);
	if (mailboxes !== undefined && !canManageEndpoint(c.var.principal, mailboxes)) {
		return c.json({ error: "You cannot make a connection for these mailboxes", code: "forbidden" }, 403);
	}
	let secretCt: string | undefined;
	let hint: string | undefined;
	if (body.secret !== undefined) {
		const checked = checkAdapterSecret(found.adapter, body.secret);
		if (!checked.ok) return c.json({ error: checked.error, code: "invalid_secret" }, 422);
		secretCt = await sealConnectionSecret(checked.secret, await connectionKeyMaterial(c.env), found.id);
		hint = connectionSecretHint(found.adapter, checked.secret);
	}
	let options: ConnectionOptions | undefined;
	if (body.options !== undefined) {
		const cleaned = cleanConnectionOptions(found.adapter, body.options);
		if (!cleaned.ok) return c.json({ error: cleaned.error, code: "invalid_options" }, 422);
		options = cleaned.options;
	} else if (body.secret !== undefined && ADAPTERS[found.adapter].needsPairing) {
		// A new bot was never paired with the old chat: pair again.
		options = {};
	}
	let updated: Connection | null;
	try {
		updated = await webhookStub(c.env)!.updateConnection(found.id, {
			name: body.name,
			mailboxes,
			secretCt,
			secretHint: hint,
			options,
			now: Date.now(),
			// Authorized against `found`: refuse if it changed meanwhile (its mailboxes may have grown).
			ifUpdatedAt: found.updatedAt,
		});
	} catch (e) {
		if (isChanged(e)) {
			return c.json({ error: "The connection changed meanwhile. Load it again.", code: "conflict" }, 409);
		}
		throw e;
	}
	await audit(c, "connection.update", found.id, { adapter: found.adapter, secret: body.secret !== undefined }, updated?.mailboxes ?? found.mailboxes);
	return updated ? c.json(updated) : c.json({ error: "Connection not found" }, 404);
});

connectionRoutes.delete("/connections/:id", async (c) => {
	const found = await loadConnection(c, c.req.param("id"));
	if (found instanceof Response) return found;
	try {
		// Authorized against `found`: refuse if it changed meanwhile (its mailboxes may have grown).
		await webhookStub(c.env)!.deleteConnection(found.id, found.updatedAt);
	} catch (e) {
		if (isChanged(e)) return c.json({ error: "The connection changed meanwhile. Load it again.", code: "conflict" }, 409);
		throw e;
	}
	await audit(c, "connection.delete", found.id, { adapter: found.adapter, name: found.name }, found.mailboxes);
	return c.body(null, 204);
});

/** Send a sample notification now and say what the service answered. */
connectionRoutes.post("/connections/:id/test", async (c) => {
	const found = await loadConnection(c, c.req.param("id"));
	if (found instanceof Response) return found;
	const tested = await testConnection(c.env, found);
	return tested.ok ? c.json(tested.result) : c.json({ error: tested.error, code: tested.code }, tested.status);
});

connectionRoutes.get("/connections/:id/deliveries", async (c) => {
	const found = await loadConnection(c, c.req.param("id"));
	if (found instanceof Response) return found;
	const limit = Number(c.req.query("limit") ?? 50);
	const deliveries = (await connectorClient(c.env, found.id)!.listDeliveries(Number.isFinite(limit) ? limit : 50)) as { mailbox?: string }[];
	// Only mailboxes it covers now: one removed from it may be one the caller cannot manage.
	const covered = found.mailboxes;
	return c.json(covered === null ? deliveries : deliveries.filter((d) => covered.includes(String(d.mailbox ?? "").toLowerCase())));
});

connectionRoutes.post("/connections/:id/deliveries/:deliveryId/retry", async (c) => {
	const found = await loadConnection(c, c.req.param("id"));
	if (found instanceof Response) return found;
	// Only for a mailbox it covers now (null: all mailboxes).
	const delivery = await connectorClient(c.env, found.id)!.retry(c.req.param("deliveryId"), found.mailboxes);
	return delivery ? c.json(delivery) : c.json({ error: "Delivery not found" }, 404);
});

/** Ticket connections: recent tickets, newest first (only for mailboxes the connection covers now). */
connectionRoutes.get("/connections/:id/tickets", async (c) => {
	const found = await loadConnection(c, c.req.param("id"));
	if (found instanceof Response) return found;
	const limit = Number(c.req.query("limit") ?? 50);
	const tickets = await listConnectionTickets(c.env, found, Number.isFinite(limit) ? limit : 50);
	if (isServiceError(tickets)) return c.json({ error: tickets.error, code: tickets.code }, tickets.status);
	return c.json(tickets);
});

/** Try a failed ticket again now; for a linked one, send its failed replies again. */
connectionRoutes.post("/connections/:id/tickets/:ticketId/retry", async (c) => {
	const found = await loadConnection(c, c.req.param("id"));
	if (found instanceof Response) return found;
	const ticket = await retryConnectionTicket(c.env, found, c.req.param("ticketId"));
	if (isServiceError(ticket)) return c.json({ error: ticket.error, code: ticket.code }, ticket.status);
	return ticket ? c.json(ticket) : c.json({ error: "Ticket not found" }, 404);
});

/**
 * Telegram: list the chats that wrote to the bot lately; with `chatId`, pair
 * that one (it must be in the list, so nobody can point a bot at a chat that
 * never wrote to it). Pairing lifts a "pair a chat first" pause.
 */
connectionRoutes.post("/connections/:id/pair", async (c) => {
	const found = await loadConnection(c, c.req.param("id"));
	if (found instanceof Response) return found;
	const raw = (await jsonBody(c)) ?? {};
	const body = PairBody.parse(raw);
	const paired = await pairConnection(c.env, c.var.principal, found, body.chatId, waitUntilOf(c));
	if (!paired.ok) return c.json({ error: paired.error, code: paired.code, ...(paired.chats ? { chats: paired.chats } : {}) }, paired.status);
	return c.json({ chats: paired.chats, connection: paired.connection });
});

/** An administrator takes over a connection paused because its owner lost access. */
connectionRoutes.post("/connections/:id/adopt", async (c) => {
	const found = await loadConnection(c, c.req.param("id"));
	if (found instanceof Response) return found;
	if (!isAdminFor(c.var.principal, "webhooks:manage")) {
		return c.json({ error: "Only an administrator can adopt a connection", code: "admin_required" }, 403);
	}
	const identity = c.var.principal.identity;
	let adopted: Connection | null;
	try {
		adopted = await webhookStub(c.env)!.adoptConnection(
			found.id,
			{
				id: identity?.id ?? null,
				kind: identity?.kind === "service" ? "service" : identity ? "user" : null,
			},
			found.updatedAt,
		);
	} catch (e) {
		if (isChanged(e)) return c.json({ error: "The connection changed meanwhile. Load it again.", code: "conflict" }, 409);
		throw e;
	}
	await audit(c, "connection.update", found.id, { adapter: found.adapter, adopted: true }, found.mailboxes);
	return adopted ? c.json(adopted) : c.json({ error: "Connection not found" }, 404);
});

/**
 * `/api/v1/webhooks`: manage outbound webhook endpoints and their deliveries.
 *
 * Mounted under `/api/v1/webhooks` from `workers/index.ts`, after the shared
 * `/api/*` middleware, so `c.var.principal` is already resolved and the request
 * is rate limited. Who may touch what is decided in `../lib/webhooks.ts`.
 *
 * The secret is returned exactly twice in its life: in the response that
 * creates the endpoint and in the one that rotates it. Every other read shows
 * only its last four characters.
 */

import { Hono, type Context } from "hono";
import { ZodError } from "zod";
import type { MailboxContext } from "../lib/mailbox";
import {
	CreateWebhookSchema,
	UpdateWebhookSchema,
	canManageEndpoint,
	canManageWebhooks,
	normalizeWebhookUrl,
	visibleEndpoints,
	webhookStub,
} from "../lib/webhooks";
import type { WebhookEndpoint } from "../lib/webhooks-store";
import { webhookHost } from "../lib/webhooks-notice";
import { auditActorRole, credentialDetail, recordAuditDeferred, type AuditAction } from "../lib/audit";
import { isAdminFor } from "../lib/authz";
import {
	WEBHOOK_EVENT_LABELS,
	WEBHOOK_EVENT_TYPES,
	WEBHOOK_MAX_ATTEMPTS,
	WEBHOOK_RETRY_DELAYS_MS,
	WEBHOOK_RETRY_JITTER,
	buildWebhookPayload,
	generateWebhookSecret,
	sampleEmailSummary,
} from "../../shared/webhooks";

type AppContext = Context<MailboxContext>;

export const webhooks = new Hono<MailboxContext>();

function zodMessage(err: ZodError): string {
	const issue = err.issues[0];
	if (!issue) return "Invalid request";
	const field = issue.path.join(".");
	return field ? `${field}: ${issue.message}` : issue.message;
}

async function readJson(c: AppContext): Promise<unknown> {
	try {
		return await c.req.json();
	} catch {
		return null;
	}
}

webhooks.use("*", async (c, next) => {
	if (!canManageWebhooks(c.var.principal)) {
		return c.json({ error: "You do not have permission to manage webhooks" }, 403);
	}
	if (!webhookStub(c.env)) {
		return c.json({ error: "Webhooks are not configured on this deployment (missing WEBHOOKS binding)" }, 503);
	}
	return next();
});

/** Mailbox-scoped copies of an entry, so a mailbox's own log shows its webhooks. */
const AUDIT_MAILBOX_COPIES = 10;

/**
 * Record a change to an endpoint: once in the deployment log, and once in the
 * log of each mailbox it covers. Names the host, never the full URL.
 */
async function auditWebhook(
	c: AppContext,
	action: AuditAction,
	endpoint: Pick<WebhookEndpoint, "id" | "name" | "url" | "mailboxes">,
	extra: Record<string, string | number | boolean | null> = {},
): Promise<void> {
	const principal = c.var.principal;
	const detail = {
		webhook: endpoint.id,
		name: endpoint.name,
		host: webhookHost(endpoint.url),
		mailboxes: endpoint.mailboxes === null ? "all" : endpoint.mailboxes.join(","),
		...extra,
		...credentialDetail(principal),
	};
	const scopes: (string | null)[] = [null, ...(endpoint.mailboxes ?? []).slice(0, AUDIT_MAILBOX_COPIES)];
	for (const mailboxId of scopes) {
		await recordAuditDeferred(c, {
			action,
			actor: principal.identity?.id ?? null,
			actorRole: auditActorRole(principal, mailboxId),
			mailboxId,
			target: endpoint.id,
			detail,
		});
	}
}

/** Load an endpoint the caller may manage, or answer for them. */
async function loadEndpoint(c: AppContext, id: string): Promise<WebhookEndpoint | Response> {
	const endpoint = await webhookStub(c.env)!.getEndpoint(id);
	// 404 either way: an endpoint you cannot manage is one you cannot see.
	if (!endpoint || !canManageEndpoint(c.var.principal, endpoint.mailboxes)) {
		return c.json({ error: "Webhook not found" }, 404);
	}
	return endpoint;
}

/** Event vocabulary and retry policy, so clients never hardcode them. */
webhooks.get("/events", (c) =>
	c.json({
		events: WEBHOOK_EVENT_TYPES.map((type) => ({ type, ...WEBHOOK_EVENT_LABELS[type] })),
		retry: { maxAttempts: WEBHOOK_MAX_ATTEMPTS, delaysMs: WEBHOOK_RETRY_DELAYS_MS, jitter: WEBHOOK_RETRY_JITTER },
	}),
);

webhooks.get("/", async (c) => {
	const all = await webhookStub(c.env)!.listEndpoints();
	return c.json({ webhooks: visibleEndpoints(c.var.principal, all) });
});

webhooks.post("/", async (c) => {
	const parsed = CreateWebhookSchema.safeParse(await readJson(c));
	if (!parsed.success) return c.json({ error: zodMessage(parsed.error) }, 400);
	const input = parsed.data;
	if (!canManageEndpoint(c.var.principal, input.mailboxes)) {
		return c.json(
			{
				error:
					input.mailboxes === null
						? "Only an administrator can create a webhook for every mailbox. Choose the mailboxes it covers."
						: "You need settings access to every mailbox this webhook covers",
			},
			403,
		);
	}
	const secret = generateWebhookSecret();
	const now = Date.now();
	const endpoint = await webhookStub(c.env)!.createEndpoint({
		name: input.name,
		url: normalizeWebhookUrl(input.url),
		secret,
		events: input.events,
		mailboxes: input.mailboxes,
		enabled: input.enabled,
		createdBy: c.var.principal.identity?.id ?? null,
		createdByKind: c.var.principal.identity?.kind ?? null,
		now,
	});
	await auditWebhook(c, "webhook.create", endpoint, { events: endpoint.events.join(","), enabled: endpoint.enabled });
	return c.json({ webhook: endpoint, secret }, 201);
});

/**
 * Which engine sends webhooks (design §7): `shard` (each endpoint has its own
 * queue, the default) or `legacy` (one shared queue, the way to roll back).
 * Administrators only, and not with a token limited to some mailboxes: it
 * changes every endpoint. Registered before `/:id` so "engine" is not an id.
 */
function engineAdmin(c: AppContext): Response | null {
	const principal = c.var.principal;
	if (!isAdminFor(principal, "webhooks:manage") || principal.token?.mailboxes) {
		return c.json({ error: "Only an administrator can see or change how webhooks are sent (not with a mailbox-limited token)", code: "admin_required" }, 403);
	}
	return null;
}

webhooks.get("/engine", async (c) => {
	const denied = engineAdmin(c);
	if (denied) return denied;
	return c.json({ engine: await webhookStub(c.env)!.getEngine() });
});

webhooks.put("/engine", async (c) => {
	const denied = engineAdmin(c);
	if (denied) return denied;
	const body = (await readJson(c)) as { target?: unknown } | null;
	const target = body?.target;
	if (target !== "shard" && target !== "legacy") {
		return c.json({ error: 'target: must be "shard" or "legacy"', code: "invalid_target" }, 400);
	}
	const engine = await webhookStub(c.env)!.setEngineTarget(target);
	const principal = c.var.principal;
	await recordAuditDeferred(c, {
		action: "webhook.engine",
		actor: principal.identity?.id ?? null,
		actorRole: auditActorRole(principal, null),
		mailboxId: null,
		detail: { target, ...credentialDetail(principal) },
	});
	return c.json({ engine });
});

/** Retry one delivery. Registered before `/:id` so "deliveries" is not an id. */
webhooks.post("/deliveries/:deliveryId/retry", async (c) => {
	const stub = webhookStub(c.env)!;
	const delivery = await stub.getDelivery(c.req.param("deliveryId"));
	if (!delivery) return c.json({ error: "Delivery not found" }, 404);
	const endpoint = await loadEndpoint(c, delivery.endpointId);
	if (endpoint instanceof Response) return c.json({ error: "Delivery not found" }, 404);
	const result = await stub.retryDelivery(delivery.id);
	if (!result) return c.json({ error: "Delivery not found" }, 404);
	await auditWebhook(c, "webhook.replay", endpoint, {
		delivery: delivery.id,
		event: delivery.eventType,
		...(result.outcome === "sent" ? {} : { outcome: `not sent (${result.outcome.replace(/_/g, " ")})` }),
	});
	// The owner check could not run (R2 or the auth store unreadable): nothing
	// was sent, and the caller should hear that rather than get the old row back.
	if (result.outcome === "owner_check_failed") {
		return c.json(
			{
				error: "Couldn't check that this webhook's owner still has access, so nothing was sent. Try again in a few minutes.",
				code: "owner_check_unavailable",
			},
			503,
		);
	}
	// The outcomes a 200 can carry; keep in step with WebhookRetryOutcome
	// (app/services/webhooks-api.ts) and the OpenAPI enum.
	const outcome: "sent" | "paused" | "locked" = result.outcome;
	return c.json({ delivery: result.delivery, outcome });
});

webhooks.get("/:id", async (c) => {
	const endpoint = await loadEndpoint(c, c.req.param("id"));
	if (endpoint instanceof Response) return endpoint;
	return c.json({ webhook: endpoint });
});

async function updateHandler(c: AppContext) {
	const endpoint = await loadEndpoint(c, c.req.param("id") ?? "");
	if (endpoint instanceof Response) return endpoint;
	const parsed = UpdateWebhookSchema.safeParse(await readJson(c));
	if (!parsed.success) return c.json({ error: zodMessage(parsed.error) }, 400);
	const patch = parsed.data;
	if (patch.mailboxes !== undefined && !canManageEndpoint(c.var.principal, patch.mailboxes)) {
		return c.json({ error: "You need settings access to every mailbox this webhook covers" }, 403);
	}
	const updated = await webhookStub(c.env)!.updateEndpoint(endpoint.id, {
		...patch,
		...(patch.url ? { url: normalizeWebhookUrl(patch.url) } : {}),
		now: Date.now(),
	});
	if (updated) {
		await auditWebhook(c, "webhook.update", updated, {
			changed: Object.keys(patch).sort().join(","),
			...(patch.url ? { previousHost: webhookHost(endpoint.url) } : {}),
			...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
		});
	}
	return c.json({ webhook: updated });
}

// PUT as well as PATCH: the rest of this API uses PUT for partial updates.
webhooks.patch("/:id", updateHandler);
webhooks.put("/:id", updateHandler);

webhooks.delete("/:id", async (c) => {
	const endpoint = await loadEndpoint(c, c.req.param("id"));
	if (endpoint instanceof Response) return endpoint;
	await webhookStub(c.env)!.deleteEndpoint(endpoint.id);
	await auditWebhook(c, "webhook.delete", endpoint);
	return c.json({ status: "deleted", id: endpoint.id });
});

/**
 * An administrator takes over an endpoint, usually one paused because its
 * owner lost access. From now on it runs on their authority, and held
 * deliveries go out. Admins only: a member cannot take over someone else's.
 */
webhooks.post("/:id/adopt", async (c) => {
	const endpoint = await loadEndpoint(c, c.req.param("id"));
	if (endpoint instanceof Response) return endpoint;
	const principal = c.var.principal;
	if (!isAdminFor(principal, "webhooks:manage")) {
		return c.json({ error: "Only an administrator can adopt a webhook" }, 403);
	}
	const identity = principal.identity;
	const adopted = await webhookStub(c.env)!.adoptEndpoint(
		endpoint.id,
		{ id: identity?.id ?? null, kind: identity?.kind ?? null },
		Date.now(),
	);
	if (!adopted) return c.json({ error: "Webhook not found" }, 404);
	await auditWebhook(c, "webhook.adopt", adopted, {
		previousOwner: endpoint.createdBy,
		wasPaused: endpoint.pausedAt !== null,
	});
	return c.json({ webhook: adopted });
});

webhooks.post("/:id/rotate-secret", async (c) => {
	const endpoint = await loadEndpoint(c, c.req.param("id"));
	if (endpoint instanceof Response) return endpoint;
	const secret = generateWebhookSecret();
	const updated = await webhookStub(c.env)!.rotateSecret(endpoint.id, secret, Date.now());
	await auditWebhook(c, "webhook.rotate_secret", endpoint);
	return c.json({ webhook: updated, secret });
});

webhooks.post("/:id/test", async (c) => {
	const endpoint = await loadEndpoint(c, c.req.param("id"));
	if (endpoint instanceof Response) return endpoint;
	const mailbox = endpoint.mailboxes?.[0] ?? "inbox@example.com";
	const eventId = `evt_test_${crypto.randomUUID().replace(/-/g, "")}`;
	const type = endpoint.events[0] ?? "message.received";
	const payload = buildWebhookPayload({
		id: eventId,
		type,
		createdAt: new Date().toISOString(),
		mailbox,
		data: sampleEmailSummary(mailbox),
		test: true,
	});
	const delivery = await webhookStub(c.env)!.sendTest(endpoint.id, {
		eventId,
		type,
		mailbox,
		payload: JSON.stringify(payload),
		now: Date.now(),
	});
	await auditWebhook(c, "webhook.test", endpoint, { status: delivery?.lastStatusCode ?? null });
	return c.json({ delivery });
});

webhooks.get("/:id/deliveries", async (c) => {
	const endpoint = await loadEndpoint(c, c.req.param("id"));
	if (endpoint instanceof Response) return endpoint;
	const limit = Number(c.req.query("limit") ?? 50);
	const deliveries = await webhookStub(c.env)!.listDeliveries(
		endpoint.id,
		Number.isFinite(limit) ? limit : 50,
	);
	return c.json({ deliveries });
});

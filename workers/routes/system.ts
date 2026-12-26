/**
 * Health and status.
 *
 *   GET /api/v1/health          public: { ok, version }. For uptime monitors;
 *                               does no work and reveals nothing else.
 *   GET /api/v1/system/status   admin: version plus a checklist of what this
 *                               deployment has and lacks (storage reachable,
 *                               secrets and limiters configured), each with
 *                               what to do about a failure.
 *   GET /api/v1/system/updates  admin: the version this deployment runs, the
 *                               newest release and the notes of every newer
 *                               one (./lib/updates.ts). `?refresh=1` asks again
 *                               instead of answering from the hour's cache.
 */

import { isVersion, updateRepository, type MigrationPage } from "../../shared/updates";
import { auditActorRole, recordAuditDeferred } from "../lib/audit";
import { dispatchUpdate, NotAccepted } from "../lib/update-workflow";
import { Hono, type Context } from "hono";
import { APP_VERSION } from "../../shared/app-version";
import { checkForInjection } from "../lib/ai";
import { aiAvailable, aiFor } from "../lib/ai-router";
import { gatewayStatus } from "../lib/ai-gateway-health";
import { requireAdmin, type MailboxContext } from "../lib/mailbox";
import { updateStatus } from "../lib/updates";
import type { Env } from "../types";

export interface StatusCheck {
	id: string;
	label: string;
	ok: boolean;
	/** Shown when `ok` is false: what is wrong and how to fix it. */
	detail: string | null;
	/** A failed `required` check means something is broken, not just missing. */
	required: boolean;
}

const CHECK_TIMEOUT_MS = 3_000;
/** The default scanner's own limit. One on a gateway may be allowed longer than a status page can wait. */
const INJECTION_CHECK_TIMEOUT_MS = 15_000;

async function timed<T>(work: Promise<T>, ms = CHECK_TIMEOUT_MS): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			work,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

function binding(env: Env, name: string): unknown {
	return (env as unknown as Record<string, unknown>)[name];
}

/** The checklist. Each probe is cheap and bounded; none changes anything. */
export async function systemChecks(env: Env): Promise<StatusCheck[]> {
	const checks: StatusCheck[] = [];

	let authOk = false;
	let authDetail: string | null = "The AUTH_STORE Durable Object binding is missing from wrangler.jsonc.";
	const ns = binding(env, "AUTH_STORE") as DurableObjectNamespace | undefined;
	if (ns) {
		try {
			await timed((ns.get(ns.idFromName("global")) as unknown as { getAuthEpoch(): Promise<number> }).getAuthEpoch());
			authOk = true;
			authDetail = null;
		} catch (e) {
			authDetail = `The account store didn't answer: ${(e as Error).message}. Check Worker logs.`;
		}
	}
	checks.push({ id: "auth_store", label: "Account store (Durable Object)", ok: authOk, detail: authDetail, required: true });

	let bucketOk = false;
	let bucketDetail: string | null = "The BUCKET R2 binding is missing.";
	if (env.BUCKET) {
		try {
			await timed(env.BUCKET.head("branding/branding.json"));
			bucketOk = true;
			bucketDetail = null;
		} catch (e) {
			bucketDetail = `R2 didn't answer: ${(e as Error).message}. Check the bucket exists and is bound.`;
		}
	}
	checks.push({ id: "bucket", label: "Mail storage (R2)", ok: bucketOk, detail: bucketDetail, required: true });

	const authSecret = typeof env.AUTH_SECRET === "string" && env.AUTH_SECRET.length >= 16;
	checks.push({
		id: "auth_secret",
		label: "AUTH_SECRET set",
		ok: authSecret,
		detail: authSecret
			? null
			: "Set the AUTH_SECRET secret (openssl rand -base64 32). Without it the key that encrypts two-factor secrets and stored tokens is kept next to them.",
		required: false,
	});

	const limiters = ["API_RATE_LIMITER", "AUTH_RATE_LIMITER", "MCP_RATE_LIMITER"].filter((n) => !binding(env, n));
	checks.push({
		id: "rate_limiters",
		label: "Rate limiting",
		ok: limiters.length === 0,
		detail: limiters.length === 0 ? null : `Missing ${limiters.join(", ")} in wrangler.jsonc "ratelimits"; requests are not rate limited.`,
		required: false,
	});

	checks.push({
		id: "semantic_index",
		label: "Semantic search (Vectorize)",
		ok: Boolean(binding(env, "SEMANTIC_INDEX")),
		detail: binding(env, "SEMANTIC_INDEX") ? null : "No SEMANTIC_INDEX binding: Ask and meaning-based search are off. Keyword search still works.",
		required: false,
	});

	checks.push({
		id: "workers_ai",
		label: "Workers AI",
		ok: Boolean(binding(env, "AI")),
		detail: binding(env, "AI") ? null : "No AI binding: summaries, triage and drafts are off unless an AI provider is configured.",
		required: false,
	});

	return checks;
}

/**
 * Whether the injection check's model answers, asked with an ordinary sentence.
 * A model that gives no clear answer makes every message suspicious, which
 * looks as if AI had stopped working, so the reason is shown here. One short
 * model call, on the status page only; null when no AI is configured.
 */
export async function injectionCheckStatus(env: Env): Promise<StatusCheck | null> {
	if (!aiAvailable(env)) return null;
	const { scan, by } = await timed(
		checkForInjection(aiFor(env, { feature: "safety" }), "Hello, could you send me the invoice for November again? Thank you."),
		INJECTION_CHECK_TIMEOUT_MS,
	).catch(() => ({ scan: "error" as const, by: null }));
	if (scan === "clean") {
		return {
			id: "injection_check",
			label: "Prompt-injection check",
			ok: by !== "fallback",
			detail:
				by === "fallback"
					? "The check's own model did not answer, so an older one stood in. It finds much less, so messages that agents send after reading mail wait for approval. If this stays, check Cloudflare's status page for Workers AI."
					: by === "chosen"
						? "The check runs on the model you chose. The built-in one is made for this and finds more. You can switch to it in Settings → AI providers."
						: null,
			required: false,
		};
	}
	return {
		id: "injection_check",
		label: "Prompt-injection check",
		ok: false,
		detail:
			scan === "error"
				? "The check failed or gave no answer. Until it works, new mail gets no AI labels or summaries, and messages that agents send can wait for approval. If this stays, check that your AI allowance isn't used up, then the model for the prompt-injection scanner in Settings → AI providers."
				: "Its AI model did not give the clear answer it was asked for, so mail counts as suspicious: no AI labels or summaries, and messages that agents send can wait for approval. Choose another model for the prompt-injection scanner in Settings → AI providers.",
		required: false,
	};
}

/** Its test calls take up to 10 s each, and the browser gives the whole page 30 s. */
const GATEWAY_CHECK_TIMEOUT_MS = 25_000;

/** Whether the active AI gateway answers. Null when none is active. It never keeps the other checks from the page. */
export async function gatewayCheckStatus(env: Env): Promise<StatusCheck | null> {
	try {
		const status = await timed(gatewayStatus(env), GATEWAY_CHECK_TIMEOUT_MS);
		return status && { id: "ai_gateway", ...status, required: false };
	} catch {
		return { id: "ai_gateway", label: "AI provider", ok: false, detail: "The check didn't finish. Reload the page to try again.", required: false };
	}
}

export const systemRoutes = new Hono<MailboxContext>();

systemRoutes.get("/api/v1/health", (c) => c.json({ ok: true, version: APP_VERSION }));

systemRoutes.get("/api/v1/system/status", requireAdmin, async (c) => {
	const [checks, gateway, injection] = await Promise.all([systemChecks(c.env), gatewayCheckStatus(c.env), injectionCheckStatus(c.env)]);
	if (gateway) checks.push(gateway);
	if (injection) checks.push(injection);
	return c.json({
		version: APP_VERSION,
		ok: checks.every((check) => check.ok || !check.required),
		checks,
	});
});

systemRoutes.get("/api/v1/system/updates", requireAdmin, async (c) => {
	const status = await updateStatus(c.env, { force: c.req.query("refresh") === "1" });
	c.header("cache-control", "no-store");
	const repository = updateRepository(c.env.CLOUDMAIL_UPDATE_REPOSITORY);
	return c.json({ ...status, repository, canPrepare: Boolean(repository && c.env.CLOUDMAIL_UPDATE_TOKEN?.trim() && browserAdmin(c)) });
});

function browserAdmin(c: Context<MailboxContext>) {
	return c.var.authMethod === "session" || (c.var.authMethod === "access" && c.var.accessIdentity?.kind === "user");
}

systemRoutes.post("/api/v1/system/updates/prepare", requireAdmin, async (c) => {
	if (!browserAdmin(c)) return c.json({ error: "Sign in as an administrator.", code: "session_required" }, 403);
	const repository = updateRepository(c.env.CLOUDMAIL_UPDATE_REPOSITORY);
	const token = c.env.CLOUDMAIL_UPDATE_TOKEN?.trim();
	if (!repository || !token) return c.json({ error: "Configure the GitHub update workflow first." }, 409);
	const body = await c.req.json().catch(() => null);
	if (!isVersion(body?.version) || body?.confirmed !== true) return c.json({ error: "Review the release and confirm your backup first." }, 400);
	const status = await updateStatus(c.env, { force: true });
	if (status.error || !status.updateAvailable || status.latest !== body.version) {
		return c.json({ error: "The release could not be confirmed. Check for updates again." }, 409);
	}
	const checks = await systemChecks(c.env);
	if (checks.some((check) => check.required && !check.ok)) return c.json({ error: "Fix the failures in System status before updating." }, 409);
	const ns = c.env.AUTH_STORE;
	const accounts = ns.get(ns.idFromName("global"));
	try {
		if (!await timed(accounts.claimUpdate())) {
			return c.json({ error: "An update was requested recently. Check Actions before retrying in two minutes." }, 409);
		}
		const runId = await dispatchUpdate(repository, token, body.version);
		recordAuditDeferred(c, {
			action: "system.update_requested", actor: c.var.principal.identity?.id ?? null,
			actorRole: auditActorRole(c.var.principal, null), mailboxId: null, detail: { version: body.version, runId },
		});
		return c.json({ version: body.version, runId }, 202);
	} catch (err) {
		if (err instanceof NotAccepted) {
			// GitHub refused it, so no run started: the next try needn't wait.
			await timed(accounts.releaseUpdate()).catch(() => {});
			return c.json({ error: "GitHub refused the update request. Check the repository name, the token's Actions permission and that the cloudmail update workflow is enabled." }, 502);
		}
		return c.json({ error: "Couldn't confirm the update request. Check GitHub Actions, the repository and token permissions before retrying." }, 502);
	}
});

// A cursor bounds work per request. Failed objects do not prevent other mailboxes from upgrading.
systemRoutes.post("/api/v1/system/updates/verify", requireAdmin, async (c) => {
	if (!browserAdmin(c)) return c.json({ error: "Sign in as an administrator.", code: "session_required" }, 403);
	const body = await c.req.json().catch(() => null);
	if (!isVersion(body?.version) || (body.cursor != null && (typeof body.cursor !== "string" || !body.cursor || body.cursor.length > 4096))) {
		return c.json({ error: "Invalid verification request." }, 400);
	}
	if (body.version !== APP_VERSION) return c.json({ error: "The deployment changed. Check the version and verify again." }, 409);
	try {
		const { AUTH_STORE, BUCKET, MAILBOX } = c.env;
		const accounts = AUTH_STORE.get(AUTH_STORE.idFromName("global"));
		if (await timed(accounts.verifiedSchemaVersion()) !== APP_VERSION) throw new Error("Account schema mismatch");
		const page = await timed(BUCKET.list({ prefix: "mailboxes/", limit: 10, cursor: body.cursor ?? undefined }));
		const ids = page.objects.map(({ key }) => /^mailboxes\/(.+)\.json$/.exec(key)?.[1]).filter((id): id is string => !!id);
		const failed: string[] = [];
		for (let i = 0; i < ids.length; i += 5) {
			await Promise.all(ids.slice(i, i + 5).map(async (id) => {
				try {
					const version = await timed(MAILBOX.get(MAILBOX.idFromName(id)).verifiedSchemaVersion());
					if (version === APP_VERSION) return;
				} catch { /* A timeout or failed constructor is retryable. */ }
				failed.push(id);
			}));
		}
		return c.json({ version: APP_VERSION, checked: ids.length, failed, cursor: page.truncated ? page.cursor : null } satisfies MigrationPage);
	} catch {
		return c.json({ error: "Couldn't verify accounts or list mailboxes. Check System status and Worker logs, then retry." }, 503);
	}
});

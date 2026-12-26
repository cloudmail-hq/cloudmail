/**
 * Whether the calls to an AI gateway succeed, and if not, why. For the settings
 * pages only: no mail feature waits for any of this.
 *
 * `gatewayHealth` reads what real calls left behind: the breaker's shared file
 * (./ai-breaker.ts), so every isolate gives the same answer. `gatewayStatus` is
 * the System status check. When that file has no pause to report, it asks the
 * gateway itself with one tiny fixed prompt per model in use, because a quiet
 * deployment has no recent calls to go by. What the test calls find is written
 * down for the AI providers page, but never pauses the gateway.
 */

import { AI_ROLES, providerModels, type AiProvider, type AiProvidersFile, type AiRole } from "../../shared/ai-providers";
import { activationProblems, checkRoleModel, effectiveModelId, ROLE_LABELS, scansOnWorkersAi } from "../../shared/ai-gateway";
import { failureClause, failureEffect, failureFix, gatewayFailure, type GatewayFailure } from "../../shared/ai-gateway-failure";
import { aiBreaker, CircuitBreaker, r2BreakerFlags, type BreakerFlag, type BreakerState } from "./ai-breaker";
import { factoryFromClient, loadGatewayClient, networkForGateways } from "./ai-gateway-factory";
import { getAiProvidersFile } from "./ai-providers-store";
import { probeModel, withTimeout } from "./ai-router";
import type { Env } from "../types";

/** A test call that takes longer counts as no answer: the page waits for it. */
const PROBE_TIMEOUT_MS = 10_000;
/** Workers opens six connections at a time; a seventh call would spend its time limit waiting. */
const PROBES_AT_ONCE = 6;

export interface GatewayHealth {
	state: BreakerState;
	/** Until when calls are paused, while they are. */
	openUntil: number | null;
	/** Why the last calls failed; null when they succeed, or none was made. */
	failure: GatewayFailure | null;
}

type Routing = AiProvidersFile["routing"];

/** The models the gateway serves, each with the features that use it. */
export function modelsInUse(provider: AiProvider, routing: Routing): Map<string, AiRole[]> {
	const out = new Map<string, AiRole[]>();
	const models = providerModels(provider);
	for (const role of AI_ROLES) {
		if (routing.workersAiExceptions.includes(role) || routing.disabledRoles.includes(role)) continue;
		const id = effectiveModelId(routing, role);
		// The router doesn't call a model that fails this check either.
		if (!id || !checkRoleModel(role, models.find((m) => m.id === id), provider.wire).ok) continue;
		out.set(id, [...(out.get(id) ?? []), role]);
	}
	return out;
}

/** The health of one provider, from its real calls. `routing` drops a complaint about a model nothing uses any more. */
export async function gatewayHealth(env: { BUCKET?: unknown }, provider: AiProvider, routing?: Routing): Promise<GatewayHealth> {
	const flags = r2BreakerFlags(env.BUCKET as R2Bucket | undefined, provider.updatedAt);
	let flag: BreakerFlag | null;
	try {
		flag = flags ? await flags.read(provider.id) : aiBreaker.flag(provider.id);
	} catch {
		flag = aiBreaker.flag(provider.id);
	}
	if (!flag) return { state: "closed", openUntil: null, failure: null };
	const { openUntil, failure } = flag;
	if (openUntil > Date.now()) return { state: "open", openUntil, failure };
	const outdated =
		failure?.kind === "unknown-model" &&
		!!routing &&
		!(routing.gatewayProviderId === provider.id && modelsInUse(provider, routing).has(failure.model ?? ""));
	if (!failure || outdated) return { state: "closed", openUntil: null, failure: null };
	return { state: openUntil > 0 ? "half-open" : "closed", openUntil: null, failure };
}

export interface GatewayStatus {
	label: string;
	ok: boolean;
	detail: string | null;
}

/** The System status check for the active gateway; null when none is active. */
export async function gatewayStatus(env: Env): Promise<GatewayStatus | null> {
	const file = await getAiProvidersFile(env.BUCKET, { fresh: true });
	const routing = file?.routing;
	const provider = file?.providers.find((p) => p.id === routing?.gatewayProviderId && p.enabled);
	if (!routing || !provider) return null;
	const used = modelsInUse(provider, routing);
	const everything = [...new Set([...used.values()].flat())];
	// Embeddings, or any other feature, can stay on Workers AI and go on working.
	const nothingElse = AI_ROLES.every((r) => routing.disabledRoles.includes(r) || everything.includes(r));
	// A model that was chosen and then left the gateway's list: the router doesn't call it.
	const unserved = activationProblems(provider, routing, providerModels(provider))
		.map((p) => p.role)
		.filter((r) => !routing.disabledRoles.includes(r) && !(r === "injection_scanner" && scansOnWorkersAi(routing)));
	const noModel = unserved.length > 0 ? `No usable model is chosen for: ${unserved.map((r) => ROLE_LABELS[r]).join(", ")}. Choose one in Settings → AI providers.` : "";

	const failing = (failures: readonly GatewayFailure[], paused: boolean): GatewayStatus => {
		// One model unknown stops only its features. Any other trouble is the gateway's.
		const roles = !paused && failures.every((f) => f.kind === "unknown-model") ? failures.flatMap((f) => used.get(f.model ?? "") ?? []) : everything;
		return {
			label: `AI provider (${provider.label})`,
			ok: false,
			detail: [
				`The gateway ${[...new Set(failures.map(failureClause))].join(", and ")}.`,
				paused ? "Calls to it are paused and tried again every 5 minutes." : "",
				failureEffect(roles, routing.fallbackToWorkersAi, nothingElse && roles.length === everything.length),
				...new Set(failures.map((f) => failureFix(f.kind))),
				noModel,
			]
				.filter(Boolean)
				.join(" "),
		};
	};

	const health = await gatewayHealth(env, provider, routing);
	const flags = r2BreakerFlags(env.BUCKET, provider.updatedAt);
	/** For the AI providers page, unless real calls have left a reason already. `openUntil: 0` pauses nothing. */
	const note = async (failure: GatewayFailure) => {
		if (!flags) return;
		try {
			// Read again: a real call may have paused the gateway while the test calls ran.
			if (!(await flags.read(provider.id))) await flags.write(provider.id, { openUntil: 0, failure });
		} catch {
			// Advisory only.
		}
	};
	if (health.state === "open") return failing([health.failure ?? { kind: "error", status: null, model: null, at: Date.now() }], true);

	if (used.size === 0) {
		return { label: `AI provider (${provider.label})`, ok: false, detail: "No AI feature has a model that works on this gateway. Choose models in Settings → AI providers." };
	}
	let client: Awaited<ReturnType<typeof loadGatewayClient>>;
	try {
		client = await loadGatewayClient(env, provider, { fetch: networkForGateways(), timeoutMs: PROBE_TIMEOUT_MS });
	} catch {
		const unreadable: GatewayFailure = { kind: "key-unreadable", status: null, model: null, at: Date.now() };
		await note(unreadable);
		return failing([unreadable], false);
	}
	const factory = factoryFromClient(client);
	const ask = async ([model, roles]: [string, AiRole[]]): Promise<GatewayFailure | null> => {
		const embeds = roles.includes("embeddings");
		const breaker = new CircuitBreaker();
		const m = probeModel(env, provider, model, factory, embeds ? "embeddings" : "summary", { breaker, flags: null });
		try {
			await withTimeout(m.role, PROBE_TIMEOUT_MS, async (): Promise<unknown> => (embeds ? m.embed(["probe"]) : m.text({ system: "Answer briefly.", user: "Reply with the word OK.", maxTokens: 16 })));
			return null;
		} catch (e) {
			// The breaker saw the error before the router took its details away.
			return breaker.failureOf(provider.id) ?? gatewayFailure(e, model, Date.now());
		}
	};
	const models = [...used];
	const failures: GatewayFailure[] = [];
	for (let i = 0; i < models.length; i += PROBES_AT_ONCE) {
		failures.push(...(await Promise.all(models.slice(i, i + PROBES_AT_ONCE).map(ask))).filter((f) => f !== null));
	}
	if (failures.length > 0) {
		await note(failures[0]!);
		return failing(failures, false);
	}
	// It works again, though no feature has called it since.
	if (health.failure) await flags?.clear(provider.id, health.failure).catch(() => {});
	return { label: `AI provider (${provider.label})`, ok: !noModel, detail: noModel || null };
}

/**
 * What the app says when the active AI gateway fails: the System status check,
 * the AI providers page and the assistant, for each kind of failure, against
 * the real app and clients with only the network faked.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// workerd-only imports pulled in by workers/agent/index.ts.
vi.mock("cloudflare:workers", () => ({ DurableObject: class {}, WorkerEntrypoint: class {}, RpcTarget: class {}, env: {} }));
vi.mock("cloudflare:email", () => ({ EmailMessage: class {} }));
vi.mock("@cloudflare/ai-chat", () => ({ AIChatAgent: class {} }));

import { chatErrorText } from "../workers/agent/index";
import { LICENCE_REQUIRED_MESSAGE } from "../shared/licence";
import { ASSISTANT_UNAVAILABLE_MESSAGE, assistantErrorText, gatewayFailure } from "../shared/ai-gateway-failure";
import { aiBreaker, BREAKER_OPEN_MS } from "../workers/lib/ai-breaker";
import { setGatewayNetworkForTests } from "../workers/lib/ai-gateway-factory";
import { AI_PROVIDERS_KEY, resetAiProvidersCache } from "../workers/lib/ai-providers-store";
import { resolveModel } from "../workers/lib/ai-router";
import { setAiProviderRouteNetworkForTests } from "../workers/routes/ai-providers";
import { gatewayCheckStatus } from "../workers/routes/system";
import { ADMIN, as, json, makeHarness, MEMBER, mutateJson } from "./fixtures/ai-gateway/harness";
import { fakeNetwork, OAI_BASE, OAI_CHAT, OAI_EMBED, OAI_TOKEN, type Recorded } from "./fixtures/ai-gateway/fake-gateways";

let h: ReturnType<typeof makeHarness>;
let net: ReturnType<typeof fakeNetwork>;
let id: string;
const LEAK = `Incorrect API key provided: ${OAI_TOKEN}. See https://oai.gw.example/keys`;

async function call(path: string, init: { method?: string; body?: unknown } = {}) {
	const res = await as(ADMIN, h.env)(path, init);
	const body = await json(res);
	expect(res.status, JSON.stringify(body)).toBeLessThan(300);
	return body;
}
const route = (body: unknown) => call("/api/v1/ai/routing", { method: "PATCH", body });
const card = async () => (await call("/api/v1/ai/providers")).providers.find((p: { id: string }) => p.id === id);
const status = () => gatewayCheckStatus(h.env as never);
const answer = (code: number, message = LEAK) => () => Response.json({ error: { message } }, { status: code, headers: { "retry-after-ms": "0" } });
const flagKey = () => `ai/breaker/${id}.json`;
const useSummary = async () => {
	const m = await resolveModel(h.env as never, "summary");
	return m.text({ system: "s", user: "private mail text", maxTokens: 8 });
};

beforeEach(async () => {
	vi.spyOn(console, "warn").mockImplementation(() => {});
	resetAiProvidersCache();
	aiBreaker.reset();
	h = makeHarness();
	net = fakeNetwork();
	setAiProviderRouteNetworkForTests(net.fetch);
	setGatewayNetworkForTests(net.fetch);
	const made = await call("/api/v1/ai/providers", {
		method: "POST",
		body: { label: "My gateway", wire: "openai", baseUrl: OAI_BASE, auth: { scheme: "bearer" }, token: OAI_TOKEN },
	});
	id = made.provider.id;
	await call(`/api/v1/ai/providers/${id}/discover`, { method: "POST" });
	for (const modelId of [OAI_CHAT, OAI_EMBED]) await call(`/api/v1/ai/providers/${id}/test`, { method: "POST", body: { modelId } });
	await route({ gatewayProviderId: id, default: OAI_CHAT, models: { embeddings: OAI_EMBED }, embeddings: "gateway" });
	net.calls.length = 0;
});
afterEach(() => {
	setAiProviderRouteNetworkForTests(undefined);
	setGatewayNetworkForTests(undefined);
	aiBreaker.reset();
	vi.useRealTimers();
	vi.restoreAllMocks();
});

const failures: [string, (r: Recorded) => Response | Promise<Response>, string, string][] = [
	["a refused key", answer(401), "refuses the key (HTTP 401)", "Enter a new key in Settings → AI providers."],
	["a forbidden key", answer(403), "refuses the key (HTTP 403)", "Enter a new key in Settings → AI providers."],
	["an unknown model", answer(404), `doesn't offer the model ${OAI_CHAT} (HTTP 404)`, "Choose another model in Settings → AI providers"],
	["a network failure", () => Promise.reject(new TypeError("connect refused 10.0.0.1")), "can't be reached", "Check that the gateway is running"],
	["no credit left", answer(429), "is over its limit or out of credit (HTTP 429)", "Check your plan or credit"],
	["a server error", answer(500), "answers with an error (HTTP 500)", "Check the gateway's own logs"],
];

describe("System status", () => {
	it("has no such check without an active gateway", async () => {
		await route({ gatewayProviderId: null });
		expect(await status()).toBeNull();
		expect(net.calls).toHaveLength(0);
	});

	it("is satisfied by one tiny call per model in use, and sends no mail", async () => {
		expect(await status()).toEqual({ id: "ai_gateway", label: "AI provider (My gateway)", ok: true, detail: null, required: false });
		expect(net.calls.map((c) => c.body.model).sort()).toEqual([OAI_CHAT, OAI_EMBED]);
	});

	it.each(failures)("names %s and the way to fix it", async (_what, respond, why, fix) => {
		net.setOverride(respond as never);
		const s = (await status())!;
		expect(s).toMatchObject({ ok: false, required: false });
		expect(s.detail).toContain(why);
		expect(s.detail).toContain(fix);
		expect(s.detail).not.toMatch(/sk-|Incorrect|https?:|10\.0\.0\.1/);
	});

	it("is on the page, for administrators only", async () => {
		net.setOverride(answer(401) as never);
		const page = await call("/api/v1/system/status");
		expect(page.checks.find((c: { id: string }) => c.id === "ai_gateway")).toMatchObject({ ok: false });
		// Not a required part: the deployment itself still works.
		expect(page.checks.find((c: { id: string }) => c.id === "ai_gateway").required).toBe(false);
		expect((await as(MEMBER, h.env)("/api/v1/system/status")).status).toBe(403);
	});

	it("never pauses the gateway by looking", async () => {
		net.setOverride(answer(401) as never);
		for (let i = 0; i < 6; i++) await status();
		expect(aiBreaker.state(id)).toBe("closed");
		// Another isolate, which reads the shared file, makes its call too.
		aiBreaker.reset();
		net.setOverride(null);
		await expect(useSummary()).resolves.toBe("OK");
	});

	it("tells the AI providers page what it found, until a call succeeds", async () => {
		net.setOverride(answer(401) as never);
		await status();
		expect((await card()).breaker).toMatchObject({ state: "closed", openUntil: null, failure: { kind: "key-refused", status: 401 } });
		expect(h.bucket.store.get(flagKey())!.body).not.toMatch(/sk-|Incorrect/);
		net.setOverride(null);
		aiBreaker.reset(); // an isolate that hasn't read the shared file in the last 30 s
		await useSummary();
		expect((await card()).breaker.failure).toBeNull();
	});

	it("leaves a pause alone that a real call started while it was asking", async () => {
		let release = () => {};
		const held = new Promise<void>((r) => (release = r));
		net.setOverride((async () => (await held, answer(500)())) as never);
		const looking = status();
		await vi.waitFor(() => expect(net.calls).toHaveLength(2));
		net.setOverride(answer(401) as never);
		await expect(useSummary()).rejects.toThrow();
		release();
		expect((await looking)!.ok).toBe(false);
		aiBreaker.reset(); // another isolate
		expect((await card()).breaker).toMatchObject({ state: "open", failure: { kind: "key-refused" } });
	});

	it("asks every model in use, however many there are", async () => {
		// Seven more chat models, one for each feature that writes text.
		const roles = ["agent_chat", "auto_draft", "nudge", "summary", "triage", "followup_classifier", "injection_scanner"];
		mutateJson(h.bucket, AI_PROVIDERS_KEY, (f) => {
			const p = f.providers[0];
			const chat = [...p.catalogue.models, ...p.customModels].find((m: { id: string }) => m.id === OAI_CHAT);
			p.catalogue.models.push(...roles.map((r) => ({ ...structuredClone(chat), id: `m-${r}` })));
			for (const r of roles) {
				if (p.capsOverrides?.[OAI_CHAT]) p.capsOverrides[`m-${r}`] = p.capsOverrides[OAI_CHAT];
				f.routing.models[r] = { modelId: `m-${r}` };
			}
		});
		resetAiProvidersCache();
		net.setOverride(((r: Recorded) => (r.body.model === "m-injection_scanner" ? answer(404)() : null)) as never);
		const s = (await status())!;
		expect(new Set(net.calls.map((c) => c.body.model)).size).toBeGreaterThan(7);
		expect(s).toMatchObject({ ok: false });
		expect(s.detail).toContain("doesn't offer the model m-injection_scanner");
	});

	it("names a feature whose model left the gateway's list, though the others work", async () => {
		mutateJson(h.bucket, AI_PROVIDERS_KEY, (f) => (f.routing.models.summary = { modelId: "gone" }));
		resetAiProvidersCache();
		const s = (await status())!;
		expect(s.ok).toBe(false);
		expect(s.detail).toBe("No usable model is chosen for: Summaries. Choose one in Settings → AI providers.");
	});

	it("doesn't call all AI features stopped when some run on Workers AI", async () => {
		await route({ embeddings: "workers-ai" });
		net.setOverride(answer(401) as never);
		const { detail } = (await status())!;
		expect(detail).not.toContain("AI features don't work");
		expect(detail).toContain("These don't work until this is fixed: Agent chat,");
		expect(detail).not.toContain("Embeddings");
	});

	it("leaves the other checks on the page when it can't finish", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const get = h.env.BUCKET.get.bind(h.env.BUCKET);
		h.env.BUCKET.get = ((key: string) => (key === AI_PROVIDERS_KEY ? new Promise(() => {}) : get(key))) as never;
		let s: Awaited<ReturnType<typeof status>> | undefined;
		void status().then((r) => (s = r));
		await vi.advanceTimersByTimeAsync(26_000);
		await vi.waitFor(() => expect(s).toBeDefined());
		expect(s).toMatchObject({ id: "ai_gateway", ok: false, required: false });
	});

	it("asks nothing while calls are paused, whichever isolate paused them", async () => {
		net.setOverride(answer(401) as never);
		await expect(useSummary()).rejects.toThrow();
		aiBreaker.reset(); // another isolate
		net.calls.length = 0;
		const s = (await status())!;
		expect(net.calls).toHaveLength(0);
		expect(s.detail).toBe(
			"The gateway refuses the key (HTTP 401). Calls to it are paused and tried again every 5 minutes. AI features don't work until this is fixed. Enter a new key in Settings → AI providers.",
		);
	});

	it("with the fallback on, says what Workers AI does not cover", async () => {
		await route({ fallbackToWorkersAi: true });
		net.setOverride(answer(401) as never);
		expect((await status())!.detail).toContain(
			"Workers AI stands in for now. These don't work until this is fixed: Agent chat, Auto-draft, Follow-up nudge, Embeddings.",
		);
	});

	it("names only the features of the one model that is unknown", async () => {
		net.setOverride(((r: Recorded) => (r.body.model === OAI_EMBED ? answer(404)() : null)) as never);
		const s = (await status())!;
		expect(s.detail).toContain(`doesn't offer the model ${OAI_EMBED}`);
		expect(s.detail).toContain("These don't work until this is fixed: Embeddings.");
	});

	it("says when the stored key can't be read", async () => {
		h.env.AUTH_SECRET = "another-secret-entirely";
		const s = (await status())!;
		expect(s.detail).toContain("its stored key can't be read");
		expect(net.calls).toHaveLength(0);
	});

	it("doesn't keep the page waiting for a gateway that never answers", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		net.setOverride((() => new Promise(() => {})) as never);
		let s: Awaited<ReturnType<typeof status>> | undefined;
		void status().then((r) => (s = r));
		await vi.waitFor(() => expect(net.calls).toHaveLength(2)); // the key is decrypted first
		await vi.advanceTimersByTimeAsync(11_000);
		await vi.waitFor(() => expect(s).toBeDefined());
		expect(s?.detail).toContain("can't be reached or doesn't answer in time");
	});
});

describe("AI providers page", () => {
	it("changes only the option it is given, not the others back to their defaults", async () => {
		await call(`/api/v1/ai/providers/${id}`, { method: "PATCH", body: { options: { includeUsage: false, structuredOutputs: "off" } } });
		await call(`/api/v1/ai/providers/${id}`, { method: "PATCH", body: { options: { timeoutScale: 2 } } });
		const stored = JSON.parse(h.bucket.store.get(AI_PROVIDERS_KEY)!.body).providers[0].options;
		expect(stored).toMatchObject({ includeUsage: false, structuredOutputs: "off", timeoutScale: 2 });
	});

	it("gives the reason in every isolate, after the pause too, until a call succeeds", async () => {
		net.setOverride(answer(401) as never);
		await expect(useSummary()).rejects.toThrow();
		aiBreaker.reset(); // another isolate
		const paused = (await card()).breaker;
		expect(paused).toMatchObject({ state: "open", failure: { kind: "key-refused", status: 401, model: OAI_CHAT } });
		expect(paused.openUntil).toBeGreaterThan(Date.now());
		expect(h.bucket.store.get(flagKey())!.body).not.toMatch(/sk-|Incorrect|private mail/);

		mutateJson(h.bucket, flagKey(), (f) => (f.openUntil -= BREAKER_OPEN_MS + 60_000));
		expect((await card()).breaker).toMatchObject({ state: "half-open", openUntil: null, failure: { kind: "key-refused" } });

		net.setOverride(null);
		await useSummary();
		expect((await card()).breaker).toEqual({ state: "closed", openUntil: null, failure: null });
	});

	it("shows an unknown model at once, and drops it when nothing uses the model any more", async () => {
		net.setOverride(answer(404) as never);
		await expect(useSummary()).rejects.toThrow();
		expect((await card()).breaker).toMatchObject({ state: "closed", failure: { kind: "unknown-model", model: OAI_CHAT } });
		await route({ gatewayProviderId: null });
		expect((await card()).breaker.failure).toBeNull();
	});

	it("forgets the old key's failure, and its pause, once a new key is saved", async () => {
		net.setOverride(answer(401) as never);
		await expect(useSummary()).rejects.toThrow();
		await new Promise((r) => setTimeout(r, 2)); // `updatedAt` has millisecond precision
		await call(`/api/v1/ai/providers/${id}`, { method: "PATCH", body: { token: "sk-new-synthetic-token" } });
		expect((await card()).breaker).toEqual({ state: "closed", openUntil: null, failure: null });
		net.setOverride(null);
		await expect(useSummary()).resolves.toBe("OK");
	});

	it("is cleared by a System status check that finds the gateway working", async () => {
		net.setOverride(answer(401) as never);
		await expect(useSummary()).rejects.toThrow();
		mutateJson(h.bucket, flagKey(), (f) => (f.openUntil = 1));
		net.setOverride(null);
		expect((await status())!.ok).toBe(true);
		expect((await card()).breaker.failure).toBeNull();
	});
});

describe("the assistant", () => {
	/** The text of the error the panel gets for a turn. */
	async function turn(): Promise<string> {
		const m = await resolveModel(h.env as never, "agent_chat");
		const r = m.streamText({ messages: [{ role: "user", content: "hi" }], onError: () => {} });
		for await (const part of r.stream) if (part.type === "error") return chatErrorText(part.error);
		return "";
	}

	it.each([
		["a refused key", answer(401), "refuses the key. An administrator can fix this in Settings → AI providers."],
		["an unknown model", answer(404), "doesn't offer the model that the assistant uses. An administrator can fix this in Settings → AI providers."],
		["a network failure", () => Promise.reject(new TypeError("connect refused 10.0.0.1")), "can't be reached or doesn't answer in time. Try again in a few minutes."],
		["no credit left", answer(429), "is over its limit or out of credit. Try again in a few minutes."],
		["a server error", answer(500), "answers with an error. Try again in a few minutes."],
	])("names %s", async (_what, respond, says) => {
		net.setOverride(respond as never);
		const text = await turn();
		expect(text).toContain(`The assistant can't answer because the AI gateway ${says}`);
		expect(text).not.toMatch(/sk-|Incorrect|10\.0\.0\.1|HTTP/);
	});

	it("says that the gateway is paused, and why", async () => {
		net.setOverride(answer(401) as never);
		await turn();
		expect(await turn()).toBe(
			"The assistant can't answer because the AI gateway refuses the key. Calls to it are paused and tried again every 5 minutes. An administrator can fix this in Settings → AI providers.",
		);
	});

	it("shows its own words in the panel, and never a transport's", async () => {
		net.setOverride(answer(401) as never);
		const text = await turn();
		expect(assistantErrorText(text)).toBe(text);
		expect(assistantErrorText(LICENCE_REQUIRED_MESSAGE)).toBe(LICENCE_REQUIRED_MESSAGE);
		expect(assistantErrorText(ASSISTANT_UNAVAILABLE_MESSAGE)).toBe(ASSISTANT_UNAVAILABLE_MESSAGE);
		for (const raw of ["WebSocket closed mid-stream", "An error occurred.", ""])
			expect(assistantErrorText(raw)).toBe("The assistant couldn't answer. Try again.");
	});

	it("says no more than before about anything else, such as a tool that threw", () => {
		expect(chatErrorText(new Error("no such table: secrets"))).toBe("An error occurred.");
		expect(chatErrorText("text")).toBe("An error occurred.");
		expect(chatErrorText(null)).toBe("An error occurred.");
	});
});

describe("gatewayFailure", () => {
	const kind = (e: unknown) => gatewayFailure(e, "m", 0).kind;
	it("knows a model problem in the forms gateways send it", () => {
		for (const [statusCode, message] of [
			[400, "Invalid model name passed in model=gpt-x"],
			[400, "The model `gpt-x` does not exist or you do not have access to it."],
			[401, "key not allowed to access model. This key can only access models=['a']"],
			[403, "Project does not have access to model gpt-x"],
			[404, "Not found"],
		] as const)
			expect(kind({ statusCode, message }), message).toBe("unknown-model");
	});
	it("does not blame the model for other refusals", () => {
		expect(kind({ statusCode: 400, message: "Unsupported parameter: 'max_tokens' is not supported with this model." })).toBe("error");
		expect(kind({ statusCode: 401, message: "Invalid or missing API key" })).toBe("key-refused");
		expect(kind({ statusCode: 429, message: "model overloaded" })).toBe("limited");
	});
	it("looks at the last try of a retried call, and shows no status for an unreadable 200", () => {
		expect(gatewayFailure({ name: "AI_RetryError", lastError: { statusCode: 503 } }, "m", 0)).toMatchObject({ kind: "error", status: 503 });
		expect(gatewayFailure({ statusCode: 200, message: "Invalid JSON" }, "m", 0)).toMatchObject({ kind: "error", status: null });
	});
});

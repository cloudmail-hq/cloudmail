import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { APP_VERSION } from "../shared/app-version";
import { injectionCheckStatus, systemChecks } from "../workers/routes/system";
import type { Env } from "../workers/types";

describe("APP_VERSION", () => {
	it("is a semantic version", () => {
		expect(APP_VERSION).toMatch(/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/);
	});
});

describe("system status checks", () => {
	const auth = { idFromName: () => "g", get: () => ({ getAuthEpoch: async () => 1 }) };
	const bucket = { head: async () => null };

	it("passes a fully configured deployment", async () => {
		const checks = await systemChecks({
			AUTH_STORE: auth,
			BUCKET: bucket,
			AUTH_SECRET: "x".repeat(32),
			API_RATE_LIMITER: {},
			AUTH_RATE_LIMITER: {},
			MCP_RATE_LIMITER: {},
			SEMANTIC_INDEX: {},
			AI: {},
		} as unknown as Env);
		expect(checks.every((c) => c.ok)).toBe(true);
		expect(checks.map((c) => c.id)).toEqual(["auth_store", "bucket", "auth_secret", "rate_limiters", "semantic_index", "workers_ai"]);
	});

	it("says what is missing and how to fix it", async () => {
		const checks = await systemChecks({
			AUTH_STORE: { idFromName: () => "g", get: () => ({ getAuthEpoch: async () => { throw new Error("boom"); } }) },
			BUCKET: bucket,
		} as unknown as Env);
		const byId = Object.fromEntries(checks.map((c) => [c.id, c]));
		expect(byId.auth_store).toMatchObject({ ok: false, required: true });
		expect(byId.auth_store.detail).toContain("boom");
		expect(byId.auth_secret).toMatchObject({ ok: false, required: false });
		expect(byId.rate_limiters.detail).toContain("API_RATE_LIMITER");
	});

	it("says why AI looks switched off when the injection check gets no clear answer", async () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const answering = (response: unknown) => ({ AUTH_STORE: auth, BUCKET: { get: async () => null, head: async () => null }, AI: { run: async () => ({ response }) } }) as unknown as Env;
		expect(await injectionCheckStatus(answering("NO"))).toMatchObject({ ok: true, detail: null, required: false });
		const silent = await injectionCheckStatus(answering(""));
		expect(silent).toMatchObject({ id: "injection_check", ok: false, required: false });
		expect(silent!.detail).toContain("failed or gave no answer");
		expect(silent!.detail).toContain("allowance");
		expect(silent!.detail).toContain("Settings → AI providers");
		expect((await injectionCheckStatus(answering("Let me think")))!.detail).toContain("did not give the clear answer");
		expect(await injectionCheckStatus({ AUTH_STORE: auth, BUCKET: bucket } as unknown as Env)).toBeNull();
		error.mockRestore();
		warn.mockRestore();
	});

	it("doesn't keep the status page waiting for a scanner that is allowed longer", async () => {
		vi.useFakeTimers();
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const never = { AUTH_STORE: auth, BUCKET: { get: async () => null, head: async () => null }, AI: { run: () => new Promise(() => {}) } } as unknown as Env;
		let result: unknown;
		void injectionCheckStatus(never).then((r) => (result = r));
		await vi.advanceTimersByTimeAsync(15_001);
		expect(result).toMatchObject({ ok: false });
		error.mockRestore();
		vi.useRealTimers();
	});

	it("shows the injection check on the page, to administrators only", () => {
		const source = readFileSync(join(__dirname, "../workers/routes/system.ts"), "utf8");
		const route = source.slice(source.indexOf('systemRoutes.get("/api/v1/system/status"'), source.indexOf('systemRoutes.get("/api/v1/system/updates"'));
		expect(route).toContain('"/api/v1/system/status", requireAdmin,');
		expect(route).toContain("injectionCheckStatus(c.env)");
	});
});

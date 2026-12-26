/**
 * The app licence ("paid for everything"): workers/lib/licence.ts,
 * licence-store.ts, licence-gate.ts, routes/licence.ts and the places the
 * lock reaches (pre-send, scheduled sends, sequences, webhooks, inbound).
 *
 * The licence server is mocked with a fake fetch. Tokens are signed here with
 * a throwaway Ed25519 key generated per run; the bundled development key's
 * private half is never in the repository.
 */

import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { APP_VERSION } from "../shared/app-version";
import { join } from "node:path";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AUTH_MIGRATION_NAMES, AuthStore, type AuthSql } from "../workers/auth/store-core";
import { LicenceStore } from "../workers/lib/licence-store";
import {
	TRIAL_MOVED_RETRY_SECONDS,
	TRIAL_RECHECK_SECONDS,
	TRIAL_RETRY_SECONDS,
	activateLicence,
	decideLicence,
	ensureTrial,
	invalidateLicenceCache,
	licenceCheckOff,
	licenceState,
	licenceView,
	maybePingDeployment,
	maybeRefreshLicence,
	PING_INTERVAL_SECONDS,
	refreshLicence,
	setLicenceEnforcementForTests,
	type LicenceDeps,
	type LicenceRpc,
	type TrialDeps,
} from "../workers/lib/licence";
import { isLicenceExempt, licenceGate, licenceGateDeps } from "../workers/lib/licence-gate";
import { withPlainAddress } from "../workers/lib/request-address";
import { preSend } from "../workers/lib/pre-send";
import { DEV_KEY_ID, LICENCE_KEYS, PRODUCTION_KEY_ID, onlyDevKey, verificationJwks } from "../shared/licence-keys";
import {
	LICENCE_TOKEN_TYP,
	TOKEN_AUDIENCE,
	TOKEN_ISSUER,
	TRIAL_AUDIENCE,
	TRIAL_TOKEN_TYP,
	base64UrlEncode,
	type Ed25519PublicJwk,
	type Jwks,
	type LicenceClaims,
	type TrialClaims,
} from "../shared/licence-token";
import { TRIAL_DAYS } from "../shared/licence";
import type { Env } from "../workers/types";

// The test runner is a development build, where the check is off. Run it the
// way a deployed Worker does; the "development build" tests switch it back.
afterAll(() => {
	setLicenceEnforcementForTests(false);
	licenceGateDeps.deps = () => ({});
});

const ROOT = join(__dirname, "..");
const HOST = "mail.customer.example";
const DAY = 86_400;

// ── signing (test-only key) ────────────────────────────────────────

let signingKey: CryptoKey;
let jwks: Jwks;
const KID = "test-1";

beforeAll(async () => {
	const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
	signingKey = pair.privateKey;
	const pub = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
	jwks = { keys: [{ kty: "OKP", crv: "Ed25519", x: pub.x!, kid: KID, alg: "EdDSA", use: "sig" }] };
});

async function mint(claims: Partial<LicenceClaims> & { deployment_id: string }, now: number): Promise<string> {
	const full: LicenceClaims = {
		iss: TOKEN_ISSUER,
		aud: TOKEN_AUDIENCE,
		v: 1,
		licence_id: "tlc_test",
		customer: { id: "cus_test", email: "buyer@example.org" },
		plan: "one-time",
		instances: 2,
		bind: { host: HOST, cf_account: null },
		features: [],
		sub_status: "none",
		iat: now,
		nbf: now,
		exp: now + 30 * DAY,
		...claims,
	};
	return sign(LICENCE_TOKEN_TYP, full);
}

async function sign(typ: string, payload: object, key: CryptoKey = signingKey): Promise<string> {
	const enc = new TextEncoder();
	const h = base64UrlEncode(enc.encode(JSON.stringify({ alg: "EdDSA", typ, kid: KID })));
	const p = base64UrlEncode(enc.encode(JSON.stringify(payload)));
	const sig = await crypto.subtle.sign({ name: "Ed25519" }, key, enc.encode(`${h}.${p}`));
	return `${h}.${p}.${base64UrlEncode(sig)}`;
}

/** The licence server's signed statement of a trial that started at `startedAt`. */
async function mintTrial(claims: Partial<TrialClaims> & { deployment_id: string }, startedAt: number, key?: CryptoKey): Promise<string> {
	const full: TrialClaims = {
		iss: TOKEN_ISSUER,
		aud: TRIAL_AUDIENCE,
		v: 1,
		bind: { host: HOST, cf_account: null },
		started_at: startedAt,
		ends_at: startedAt + TRIAL_DAYS * DAY,
		iat: startedAt,
		...claims,
	};
	return sign(TRIAL_TOKEN_TYP, full, key);
}

// ── storage on real SQLite ─────────────────────────────────────────

function adapter(db: DatabaseSync): { sql: AuthSql; tx: <T>(fn: () => T) => T } {
	return {
		sql: {
			exec(query: string, ...bindings: unknown[]) {
				// Eager, like SqlStorage: a statement runs whether or not rows are read.
				const rows = db.prepare(query).all(...(bindings as never[])) as any[];
				return { toArray: () => rows };
			},
		},
		tx: <T>(fn: () => T) => fn(),
	};
}

let db: DatabaseSync;
let store: LicenceStore;
let clock: number;
let rpc: LicenceRpc;
let env: Env;

function makeRpc(s: LicenceStore): LicenceRpc {
	return {
		getLicence: async () => s.get(clock, () => `dep_${crypto.randomUUID()}`),
		storeLicenceToken: async (token, refreshAfter) => {
			s.get(clock, () => `dep_${crypto.randomUUID()}`);
			return s.storeToken(token, refreshAfter, clock);
		},
		recordLicenceFailure: async (status, reason) => s.recordFailure(clock, status, reason),
		clearLicenceToken: async () => s.clearToken(clock),
		claimLicenceRefresh: async (min) => s.claimRefresh(clock, min),
		storeTrialToken: async (token, attempt) => {
			s.get(clock, () => `dep_${crypto.randomUUID()}`);
			return s.storeTrialToken(token, clock, attempt);
		},
		recordTrialCheck: async (attempt) => {
			s.get(clock, () => `dep_${crypto.randomUUID()}`);
			return s.recordTrialCheck(clock, attempt);
		},
		finishTrialCheck: async (attempt) => s.finishTrialCheck(clock, attempt),
		claimDeploymentPing: async (min) => s.claimPing(clock, min),
	};
}

beforeEach(() => {
	db = new DatabaseSync(":memory:");
	const { sql, tx } = adapter(db);
	new AuthStore(sql, tx);
	store = new LicenceStore(sql, tx);
	clock = 1_800_000_000;
	rpc = makeRpc(store);
	setLicenceEnforcementForTests(true);
	env = { APP_URL: `https://${HOST}`, AUTH_STORE: {} } as unknown as Env;
	invalidateLicenceCache(env);
	// The gate asks the licence server to start a trial when there is none. By default that server is down.
	licenceGateDeps.deps = () => trialDeps({ fetch: fakeServer(() => ({ status: 503, body: { error: "upstream_busy" } })).fetch });
	vi.restoreAllMocks();
	vi.spyOn(console, "warn").mockImplementation(() => {});
	vi.spyOn(console, "log").mockImplementation(() => {});
	vi.spyOn(console, "error").mockImplementation(() => {});
});

const deps = (extra: Partial<LicenceDeps> = {}): LicenceDeps => ({ rpc, jwks, now: () => clock, ...extra });
const trialDeps = (extra: Partial<TrialDeps> = {}): TrialDeps => ({ rpc, jwks, now: () => clock, cfAccount: null, ...extra });

/** A licence server that starts a trial at `startedAt()` for whoever asks. */
function trialServer(startedAt: () => number = () => clock) {
	return fakeServer(async (path, body) =>
		path === "/v1/trial/start"
			? { status: 201, body: { token: await mintTrial({ deployment_id: body.deployment_id, bind: { host: body.host, cf_account: body.cf_account } }, startedAt()), trial: {} } }
			: { status: 404, body: { error: "not_found" } },
	);
}

/** The same deployment, pointed at a licence server that is not the vendor's. */
function ownServerEnv(): Env {
	const e = { ...env, LICENCE_SERVER_URL: "https://licence.selfrun.example" } as unknown as Env;
	invalidateLicenceCache(e);
	return e;
}

async function storeValid(claims: Partial<LicenceClaims> = {}): Promise<string> {
	const rec = await rpc.getLicence();
	const token = await mint({ deployment_id: rec.deploymentId, ...claims }, clock);
	await rpc.storeLicenceToken(token, clock + DAY);
	return token;
}

/** A licence server double. Records every request body it sees. */
function fakeServer(handler: (path: string, body: any) => { status: number; body: unknown } | Promise<{ status: number; body: unknown }>) {
	const calls: { path: string; body: any }[] = [];
	const f = (async (url: string, init: RequestInit) => {
		const path = new URL(url).pathname;
		const body = JSON.parse(String(init.body));
		calls.push({ path, body });
		const r = await handler(path, body);
		return new Response(JSON.stringify(r.body), { status: r.status, headers: { "content-type": "application/json" } });
	}) as unknown as typeof fetch;
	return { fetch: f, calls };
}

// ── migration and deployment id ────────────────────────────────────

describe("state", () => {
	it("0025_licence is appended after PR 1's 0024_deployment_origin", () => {
		// Later migrations (0026_domain_sending) append after it; the order is what matters.
		const i = AUTH_MIGRATION_NAMES.indexOf("0025_licence");
		expect(i).toBeGreaterThan(0);
		expect(AUTH_MIGRATION_NAMES[i - 1]).toBe("0024_deployment_origin");
	});

	it("deployment_id is generated once and stays stable", async () => {
		const a = (await rpc.getLicence()).deploymentId;
		const b = (await rpc.getLicence()).deploymentId;
		await storeValid();
		await rpc.clearLicenceToken();
		const c = (await rpc.getLicence()).deploymentId;
		expect(a).toMatch(/^dep_[0-9a-f-]{36}$/);
		expect(b).toBe(a);
		expect(c).toBe(a);
	});
});

// ── the gate states ────────────────────────────────────────────────

describe("gate states", () => {
	it("a development build with the check off never locks", async () => {
		setLicenceEnforcementForTests(false);
		expect(licenceCheckOff()).toBe(true);
		expect(await licenceState({} as Env)).toMatchObject({ status: "off", locked: false });
		// With storage it reports the real state, still unlocked, so the Licence page works in dev.
		expect(await licenceState(env, deps())).toMatchObject({ status: "off", locked: false });
	});

	it("no environment value turns the check off", async () => {
		expect(licenceCheckOff()).toBe(false);
		for (const value of ["off", "false", "0", "", "enforce"]) {
			const e = { ...env, LICENCE_CHECK: value, LICENCE_GATE: value, DISABLE_LICENCE: value, NODE_ENV: "development" } as unknown as Env;
			invalidateLicenceCache(e);
			expect(await licenceState(e, deps())).toMatchObject({ status: "none", locked: true });
		}
	});

	it("without licence storage it fails closed", async () => {
		await expect(licenceState({} as Env)).rejects.toThrow(/unavailable/i);
	});

	it("no token: locked", async () => {
		const s = await licenceState(env, deps());
		expect(s).toMatchObject({ status: "none", locked: true });
	});

	it("valid token: active", async () => {
		await storeValid();
		expect(await licenceState(env, deps())).toMatchObject({ status: "active", locked: false });
	});

	it("past exp with the vendor's licence server: grace with no deadline, however long it lasts", async () => {
		await storeValid();
		for (const days of [32, 38, 400, 3650]) {
			const at = clock + days * DAY;
			const s = await decideLicence(env, await rpc.getLicence(), deps({ now: () => at }));
			expect(s, `${days} days`).toMatchObject({ status: "grace", locked: false, lockAt: null });
			expect(licenceView(s, at), `${days} days`).toMatchObject({ graceDaysLeft: null, lockAt: null, locked: false });
		}
	});

	it("only the vendor's server address has no deadline; any other address keeps one", async () => {
		await storeValid();
		const at = clock + 400 * DAY;
		const rec = await rpc.getLicence();
		// Unset, the address itself, and values the app ignores in favour of the default.
		for (const url of [undefined, "", "https://licence.trycloudmail.com", "https://licence.trycloudmail.com/", "not a url", "http://licence.trycloudmail.com"]) {
			const e = { ...env, LICENCE_SERVER_URL: url } as unknown as Env;
			expect(await decideLicence(e, rec, deps({ now: () => at })), String(url)).toMatchObject({ status: "grace", locked: false });
		}
		for (const url of ["https://licence.selfrun.example", "https://licence.example.org", "https://licence.trycloudmail.com.evil.example", "https://licence.trycloudmail.com/v2", "http://localhost:8787"]) {
			const e = { ...env, LICENCE_SERVER_URL: url } as unknown as Env;
			expect(await decideLicence(e, rec, deps({ now: () => at })), url).toMatchObject({ status: "expired", locked: true });
		}
	});

	it("another licence server: grace (past exp, within 7 days) is not locked, with days left", async () => {
		const own = ownServerEnv();
		const token = await storeValid();
		const exp = clock + 30 * DAY;
		clock += 30 * DAY + 2 * DAY;
		const s = await licenceState(own, deps());
		expect(s).toMatchObject({ status: "grace", locked: false, lockAt: exp + 7 * DAY });
		expect(licenceView(s, clock)).toMatchObject({ graceDaysLeft: 5, lockAt: exp + 7 * DAY });
		expect((await rpc.getLicence()).token).toBe(token);
	});

	it("another licence server: expired past grace locks", async () => {
		const own = ownServerEnv();
		await storeValid();
		clock += 30 * DAY + 8 * DAY;
		expect(await licenceState(own, deps())).toMatchObject({ status: "expired", locked: true });
	});

	it("a locked deployment reports no lock ahead of it, with either server", async () => {
		await storeValid();
		await rpc.recordLicenceFailure("revoked", "instance_deactivated");
		for (const e of [env, ownServerEnv()]) {
			invalidateLicenceCache(e);
			const s = await licenceState(e, deps());
			expect(s).toMatchObject({ status: "revoked", locked: true, lockAt: null });
			expect(licenceView(s, clock)).toMatchObject({ lockAt: null, graceDaysLeft: null, locked: true });
		}
		// Another server, token past its grace: expired and locked, not "locks on a date already past".
		await storeValid();
		const at = clock + 40 * DAY;
		expect(await decideLicence(ownServerEnv(), await rpc.getLicence(), deps({ now: () => at }))).toMatchObject({ status: "expired", locked: true, lockAt: null });
	});

	it("Settings shows the outage row only on a deployment that is not locked", () => {
		const src = readFileSync(join(ROOT, "app/components/settings/LicenceSettings.tsx"), "utf8");
		expect(src).toMatch(/\) : data\.locked \? null : \(\s*<Row label="If the licence server is down">/);
	});

	it("a valid token reports when it would lock: never with the vendor's server, exp + 7 days with another", async () => {
		await storeValid();
		const exp = clock + 30 * DAY;
		expect(licenceView(await licenceState(env, deps()), clock)).toMatchObject({ status: "active", lockAt: null, graceDaysLeft: null });
		expect(licenceView(await licenceState(ownServerEnv(), deps()), clock)).toMatchObject({ status: "active", lockAt: exp + 7 * DAY, graceDaysLeft: null });
	});

	it("invalid: another deployment, another deployment's token on another host, an unknown key, a forged signature", async () => {
		const rec = await rpc.getLicence();
		const cases = [
			await mint({ deployment_id: "dep_someone_else" }, clock),
			await mint({ deployment_id: "dep_someone_else", bind: { host: "other.example", cf_account: null } }, clock),
		];
		const forged = (await mint({ deployment_id: rec.deploymentId }, clock)).replace(/\.[^.]+$/, `.${"A".repeat(86)}`);
		cases.push(forged);
		for (const token of cases) {
			await rpc.storeLicenceToken(token, null);
			const s = await decideLicence(env, await rpc.getLicence(), deps());
			expect(s.status, token.slice(-8)).toBe("invalid");
			expect(s.locked).toBe(true);
		}
		await storeValid();
		const other = await decideLicence(env, await rpc.getLicence(), deps({ jwks: { keys: [] } }));
		expect(other).toMatchObject({ status: "invalid", locked: true });
	});

	it("this deployment's token on its old host (moved to a custom domain): not locked, admin told to move it", async () => {
		const rec = await rpc.getLicence();
		await rpc.storeLicenceToken(
			await mint({ deployment_id: rec.deploymentId, bind: { host: "cloudmail.acme.workers.dev", cf_account: null } }, clock),
			null,
		);
		const s = await decideLicence(env, await rpc.getLicence(), deps());
		expect(s).toMatchObject({ status: "active", locked: false, movedFrom: "cloudmail.acme.workers.dev" });
		expect(licenceView(s, clock)).toMatchObject({ movedFrom: "cloudmail.acme.workers.dev" });

		// Past the grace period it is treated like any other aged token: moving is no loophole.
		clock += 30 * DAY + 8 * DAY;
		expect(await decideLicence(env, await rpc.getLicence(), deps())).toMatchObject({ status: "grace", locked: false, movedFrom: "cloudmail.acme.workers.dev" });
		expect(await decideLicence(ownServerEnv(), await rpc.getLicence(), deps())).toMatchObject({ status: "expired", locked: true });
	});

	it("revoked by the server: locked even while the token is unexpired", async () => {
		await storeValid();
		await rpc.recordLicenceFailure("revoked", "refund");
		expect(await decideLicence(env, await rpc.getLicence(), deps())).toMatchObject({ status: "revoked", locked: true });
	});

	it("payment_required (defensive; one-time licences) locks as expired", async () => {
		await storeValid();
		await rpc.recordLicenceFailure("payment_required", null);
		expect(await decideLicence(env, await rpc.getLicence(), deps())).toMatchObject({ status: "expired", locked: true });
	});

	it("unreadable licence state fails closed for the API and for sends", async () => {
		const broken: LicenceRpc = { ...rpc, getLicence: async () => { throw new Error("down"); } };
		await expect(licenceState(env, { rpc: broken, jwks })).rejects.toThrow(/unavailable/);
		const gate = await preSend(env, { kind: "transactional", from: "a@x.example", mailboxId: null, to: "b@y.example", text: "hi" }, { licence: { rpc: broken, jwks } });
		expect(gate).toMatchObject({ ok: false, code: "licence_unavailable", status: 503 });
	});
});

// ── the free trial ─────────────────────────────────────────────────

describe("free trial", () => {
	it("a deployment with no licence starts a 7-day trial and runs unlocked", async () => {
		const server = trialServer();
		expect(await licenceState(env, deps())).toMatchObject({ status: "none", locked: true });
		expect(await ensureTrial(env, trialDeps({ fetch: server.fetch }))).toBe("started");
		const rec = await rpc.getLicence();
		expect(server.calls).toEqual([
			{ path: "/v1/trial/start", body: { deployment_id: rec.deploymentId, host: HOST, cf_account: null, app_version: APP_VERSION } },
		]);
		expect(rec.token).toBeNull();
		const s = await licenceState(env, deps());
		expect(s).toMatchObject({ status: "trial", locked: false });
		expect(licenceView(s, clock)).toMatchObject({
			status: "trial",
			locked: false,
			planName: null,
			trial: { startedAt: clock, endsAt: clock + 7 * DAY, daysLeft: 7 },
		});
		// Nothing is limited during the trial.
		const gate = await preSend(env, { kind: "transactional", from: "a@x.example", mailboxId: null, to: "b@y.example", text: "hi" }, { licence: deps(), suppressions: { findSuppressions: async () => [] } });
		expect(gate.ok).toBe(true);
	});

	it("counts the days down, and locks when the 7 days are over", async () => {
		await ensureTrial(env, trialDeps({ fetch: trialServer().fetch }));
		const start = clock;
		for (const [after, daysLeft] of [[1, 7], [DAY, 6], [6 * DAY, 1], [7 * DAY - 1, 1]] as const) {
			clock = start + after;
			invalidateLicenceCache(env);
			const s = await licenceState(env, deps());
			expect(s, String(after)).toMatchObject({ status: "trial", locked: false });
			expect(licenceView(s, clock).trial?.daysLeft, String(after)).toBe(daysLeft);
		}
		clock = start + 7 * DAY;
		invalidateLicenceCache(env);
		const ended = await licenceState(env, deps());
		expect(ended).toMatchObject({ status: "trial_ended", locked: true });
		expect(licenceView(ended, clock)).toMatchObject({ locked: true, trial: { daysLeft: 0, endsAt: start + 7 * DAY } });
		// Sends are refused, as on any locked deployment.
		const gate = await preSend(env, { kind: "transactional", from: "a@x.example", mailboxId: null, to: "b@y.example", text: "hi" }, { licence: deps() });
		expect(gate).toMatchObject({ ok: false, code: "licence_required", status: 402 });
	});

	it("a redeploy gets the dates the licence server remembers, not a new week", async () => {
		// The server knows this address: its trial started 10 days ago.
		const server = trialServer(() => clock - 10 * DAY);
		expect(await ensureTrial(env, trialDeps({ fetch: server.fetch }))).toBe("started");
		expect(await licenceState(env, deps())).toMatchObject({ status: "trial_ended", locked: true });
	});

	it("while the licence server is down a fresh deployment stays locked and asks again a minute later", async () => {
		const down = fakeServer(() => ({ status: 503, body: { error: "upstream_busy" } }));
		expect(await ensureTrial(env, trialDeps({ fetch: down.fetch }))).toBe("failed");
		expect(await licenceState(env, deps())).toMatchObject({ status: "none", locked: true });
		// Not again within the minute, however many requests arrive.
		clock += TRIAL_RETRY_SECONDS - 1;
		expect(await ensureTrial(env, trialDeps({ fetch: down.fetch }))).toBe("skipped");
		expect(down.calls.length).toBe(1);
		clock += 1;
		const up = trialServer();
		expect(await ensureTrial(env, trialDeps({ fetch: up.fetch }))).toBe("started");
		expect(await licenceState(env, deps())).toMatchObject({ status: "trial", locked: false });
	});

	it("once the statement is stored the trial needs no server", async () => {
		await ensureTrial(env, trialDeps({ fetch: trialServer().fetch }));
		const down = fakeServer(() => ({ status: 503, body: { error: "upstream_busy" } }));
		clock += TRIAL_RECHECK_SECONDS;
		expect(await ensureTrial(env, trialDeps({ fetch: down.fetch }))).toBe("kept");
		invalidateLicenceCache(env);
		expect(await licenceState(env, deps())).toMatchObject({ status: "trial", locked: false });
	});

	it("refuses a statement it can't verify: another deployment's, another signer's, or a licence token", async () => {
		const other = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
		const rec = await rpc.getLicence();
		const answers = [
			await mintTrial({ deployment_id: "dep_someone_else" }, clock),
			await mintTrial({ deployment_id: rec.deploymentId }, clock, other.privateKey),
			await mint({ deployment_id: rec.deploymentId }, clock),
			"not.a.token",
		];
		for (const token of answers) {
			const server = fakeServer(() => ({ status: 201, body: { token } }));
			expect(await ensureTrial(env, trialDeps({ fetch: server.fetch, force: true }))).toBe("failed");
			expect((await rpc.getLicence()).trialToken).toBeNull();
		}
		expect(await licenceState(env, deps())).toMatchObject({ status: "none", locked: true });
	});

	it("a statement edited in storage counts as none", async () => {
		await ensureTrial(env, trialDeps({ fetch: trialServer().fetch }));
		const [h, p, sig] = (await rpc.getLicence()).trialToken!.split(".");
		const claims = JSON.parse(atob(p!.replace(/-/g, "+").replace(/_/g, "/")));
		claims.ends_at += 365 * DAY;
		const longer = base64UrlEncode(new TextEncoder().encode(JSON.stringify(claims)));
		await rpc.storeTrialToken(`${h}.${longer}.${sig}`);
		invalidateLicenceCache(env);
		expect(await licenceState(env, deps())).toMatchObject({ status: "none", locked: true, trial: null });
	});

	it("a licence replaces the trial, and deactivating falls back to it", async () => {
		await ensureTrial(env, trialDeps({ fetch: trialServer().fetch }));
		clock += 2 * DAY;
		await storeValid();
		invalidateLicenceCache(env);
		const licensed = await licenceState(env, deps());
		expect(licensed).toMatchObject({ status: "active", locked: false });
		expect(licenceView(licensed, clock).trial).toMatchObject({ daysLeft: 5 });
		// With a licence the app never asks about the trial.
		const server = trialServer();
		expect(await ensureTrial(env, trialDeps({ fetch: server.fetch, force: true }))).toBe("licensed");
		expect(server.calls).toEqual([]);

		await rpc.clearLicenceToken();
		invalidateLicenceCache(env);
		expect(await licenceState(env, deps())).toMatchObject({ status: "trial", locked: false });
		clock += 6 * DAY;
		invalidateLicenceCache(env);
		expect(await licenceState(env, deps())).toMatchObject({ status: "trial_ended", locked: true });
	});

	it("deactivating a deployment that was licensed before trials existed asks for its trial", async () => {
		// Licensed under an older version: no trial statement was ever stored.
		await storeValid();
		expect((await rpc.getLicence()).trialToken).toBeNull();
		await rpc.clearLicenceToken();
		invalidateLicenceCache(env);
		expect(await licenceState(env, deps())).toMatchObject({ status: "none", locked: true });
		// What the deactivate route does next. The server counts such a trial from the first activation.
		const server = trialServer(() => clock - 30 * DAY);
		expect(await ensureTrial(env, trialDeps({ fetch: server.fetch, host: HOST, force: true }))).toBe("started");
		expect(await licenceState(env, deps())).toMatchObject({ status: "trial_ended", locked: true });
		const route = readFileSync(join(ROOT, "workers/routes/licence.ts"), "utf8");
		const deactivate = route.slice(route.indexOf('licenceRoutes.post("/api/v1/licence/deactivate"'), route.indexOf('licenceRoutes.post("/api/v1/licence/upgrade"'));
		expect(deactivate).toMatch(/await ensureTrial\(c\.env, \{ \.\.\.deps, host, force: true \}\)/);
	});

	it("a revoked licence locks even while the trial would still be running", async () => {
		await ensureTrial(env, trialDeps({ fetch: trialServer().fetch }));
		await storeValid();
		await rpc.recordLicenceFailure("revoked", null);
		invalidateLicenceCache(env);
		expect(await licenceState(env, deps())).toMatchObject({ status: "revoked", locked: true });
	});

	it("tells the server once it knows its Cloudflare account, and reads the dates again daily", async () => {
		const server = trialServer();
		await ensureTrial(env, trialDeps({ fetch: server.fetch }));
		const account = "0123456789abcdef0123456789abcdef";
		// Just asked: wait before asking again, even with news.
		expect(await ensureTrial(env, trialDeps({ fetch: server.fetch, cfAccount: account }))).toBe("kept");
		clock += TRIAL_MOVED_RETRY_SECONDS;
		// The account already had a trial 5 days ago: the server answers with those dates.
		const older = trialServer(() => clock - 5 * DAY);
		expect(await ensureTrial(env, trialDeps({ fetch: older.fetch, cfAccount: account }))).toBe("started");
		expect(older.calls[0]!.body).toMatchObject({ cf_account: account });
		invalidateLicenceCache(env);
		expect(licenceView(await licenceState(env, deps()), clock).trial).toMatchObject({ daysLeft: 2 });
		// Now the statement matches: nothing more until a day has passed.
		clock += TRIAL_MOVED_RETRY_SECONDS;
		expect(await ensureTrial(env, trialDeps({ fetch: older.fetch, cfAccount: account }))).toBe("kept");
		expect(older.calls.length).toBe(1);
		clock += TRIAL_RECHECK_SECONDS;
		await ensureTrial(env, trialDeps({ fetch: older.fetch, cfAccount: account }));
		expect(older.calls.length).toBe(2);
		// An account id that isn't one is never sent.
		clock += TRIAL_RECHECK_SECONDS;
		const plain = trialServer();
		await ensureTrial(env, trialDeps({ fetch: plain.fetch, cfAccount: "not-an-account", force: true }));
		expect(plain.calls[0]!.body.cf_account).toBeNull();
	});

	it("a deployment set up with CF_ACCOUNT_ID sends that account, with no connection stored", async () => {
		const account = "ABCDEF0123456789abcdef0123456789";
		const server = trialServer();
		const configured = { ...env, CF_ACCOUNT_ID: ` ${account} ` };
		expect(await ensureTrial(configured, { rpc, jwks, now: () => clock, host: HOST, fetch: server.fetch })).toBe("started");
		expect(server.calls[0]!.body.cf_account).toBe(account.toLowerCase());
	});

	it("requests at the same moment make one call", async () => {
		const server = trialServer();
		const d = trialDeps({ fetch: server.fetch });
		const outcomes = await Promise.all([ensureTrial(env, d), ensureTrial(env, d), ensureTrial(env, d)]);
		expect(outcomes).toEqual(["started", "started", "started"]);
		expect(server.calls.length).toBe(1);
	});

	it("a check that can't know the host yet doesn't swallow the request that does", async () => {
		// No APP_URL and no recorded origin: the boot check and the cron have no host.
		const e = { AUTH_STORE: {} } as unknown as Env;
		invalidateLicenceCache(e);
		let release!: () => void;
		const gate = new Promise<void>((r) => (release = r));
		const slow: LicenceRpc = { ...rpc, getLicence: async () => (await gate, rpc.getLicence()) };
		const server = trialServer();
		const boot = ensureTrial(e, trialDeps({ rpc: slow, fetch: server.fetch }));
		const request = ensureTrial(e, trialDeps({ fetch: server.fetch, host: HOST }));
		release();
		expect(await boot).toBe("skipped");
		expect(await request).toBe("started");
		expect(server.calls.map((c) => c.body.host)).toEqual([HOST]);
	});

	it("the cron and the boot check never start a trial; they keep one that is on record up to date", async () => {
		const server = trialServer();
		// A deployment nobody has opened yet, with its address known (APP_URL): no call, still no trial.
		expect(await maybeRefreshLicence(env, trialDeps({ fetch: server.fetch }))).toBe("no_token");
		expect(await ensureTrial(env, trialDeps({ fetch: server.fetch, background: true, force: true }))).toBe("skipped");
		expect(server.calls).toEqual([]);
		expect(await licenceState(env, deps())).toMatchObject({ status: "none", locked: true });
		// The first signed-in request starts it.
		expect(await ensureTrial(env, trialDeps({ fetch: server.fetch, host: HOST }))).toBe("started");
		expect(server.calls.length).toBe(1);
		expect(await licenceState(env, deps())).toMatchObject({ status: "trial", locked: false });
		// From then on the cron re-reads it once a day.
		expect(await maybeRefreshLicence(env, trialDeps({ fetch: server.fetch }))).toBe("no_token");
		expect(server.calls.length).toBe(1);
		clock += TRIAL_RECHECK_SECONDS;
		expect(await maybeRefreshLicence(env, trialDeps({ fetch: server.fetch }))).toBe("no_token");
		expect(server.calls.map((c) => c.path)).toEqual(["/v1/trial/start", "/v1/trial/start"]);
	});

	it("a request that joins a background check still starts the trial", async () => {
		let release!: () => void;
		const gate = new Promise<void>((r) => (release = r));
		const slow: LicenceRpc = { ...rpc, getLicence: async () => (await gate, rpc.getLicence()) };
		const server = trialServer();
		const boot = ensureTrial(env, trialDeps({ rpc: slow, fetch: server.fetch, background: true }));
		const request = ensureTrial(env, trialDeps({ fetch: server.fetch, host: HOST }));
		release();
		expect(await boot).toBe("skipped");
		expect(await request).toBe("started");
		expect(server.calls.length).toBe(1);
	});

	it("a request that comes in while another isolate's check is in flight waits for its answer", async () => {
		const server = trialServer();
		// Isolate A noted its check a moment ago and is waiting for the licence server.
		await rpc.recordTrialCheck();
		clock += 1;
		const rec = await rpc.getLicence();
		const token = await mintTrial({ deployment_id: rec.deploymentId }, clock);
		let sleeps = 0;
		const sleep = async () => {
			sleeps += 1;
			// A's answer lands while B waits.
			if (sleeps === 3) await rpc.storeTrialToken(token);
		};
		expect(await ensureTrial(env, trialDeps({ fetch: server.fetch, host: HOST, sleep }))).toBe("kept");
		expect(sleeps).toBe(3);
		expect(server.calls).toEqual([]);
		invalidateLicenceCache(env);
		expect(await licenceState(env, deps())).toMatchObject({ status: "trial", locked: false });
	});

	it("waits a few seconds at most, and not at all for a check made long enough ago", async () => {
		const server = trialServer();
		await rpc.recordTrialCheck();
		let sleeps = 0;
		const sleep = async () => void (sleeps += 1);
		expect(await ensureTrial(env, trialDeps({ fetch: server.fetch, host: HOST, sleep }))).toBe("skipped");
		expect(sleeps).toBe(20);
		// A check from 30 seconds ago is not in flight any more: no wait, and no call before the minute is up.
		clock += 30;
		sleeps = 0;
		expect(await ensureTrial(env, trialDeps({ fetch: server.fetch, host: HOST, sleep }))).toBe("skipped");
		expect(sleeps).toBe(0);
		// The cron never waits.
		clock -= 29;
		expect(await ensureTrial(env, trialDeps({ fetch: server.fetch, background: true, sleep }))).toBe("skipped");
		expect(sleeps).toBe(0);
		expect(server.calls).toEqual([]);
	});

	it("after another isolate's check failed, a request gets its answer at once instead of waiting", async () => {
		// Isolate A asked a moment ago and the licence server was down.
		const down = fakeServer(() => ({ status: 503, body: { error: "upstream_busy" } }));
		expect(await ensureTrial(env, trialDeps({ fetch: down.fetch, host: HOST }))).toBe("failed");
		expect(down.calls.length).toBe(1);
		expect(await rpc.getLicence()).toMatchObject({ trialCheckTracked: true, trialCheckOpenSince: null });
		// Isolate B, a second later: no check is running, so nothing to wait for.
		clock += 1;
		let sleeps = 0;
		const sleep = async () => void (sleeps += 1);
		const server = trialServer();
		expect(await ensureTrial(env, trialDeps({ fetch: server.fetch, host: HOST, sleep }))).toBe("skipped");
		expect(sleeps).toBe(0);
		expect(server.calls).toEqual([]);
		// The gate answers 402 straight away too.
		const e = { ...env, AUTH_STORE: { idFromName: () => "g", get: () => rpc } } as unknown as Env;
		invalidateLicenceCache(e);
		licenceGateDeps.deps = () => trialDeps({ fetch: server.fetch, sleep });
		const app = new Hono<any>();
		app.use("*", async (c, next) => {
			c.set("authMethod", "session");
			return next();
		});
		app.use("*", licenceGate);
		app.all("*", (c) => c.json({ ok: true }));
		const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
		expect((await app.fetch(new Request(`https://${HOST}/api/v1/mailboxes`), e, ctx)).status).toBe(402);
		expect(sleeps).toBe(0);
		expect(server.calls).toEqual([]);
	});

	it("a request that comes in while another isolate's check is still running stops waiting when it fails", async () => {
		await rpc.recordTrialCheck("a");
		expect((await rpc.getLicence()).trialCheckOpenSince).toBe(clock);
		clock += 1;
		let sleeps = 0;
		const sleep = async () => {
			sleeps += 1;
			// A's call fails while B waits.
			if (sleeps === 2) await rpc.finishTrialCheck("a");
		};
		const server = trialServer();
		expect(await ensureTrial(env, trialDeps({ fetch: server.fetch, host: HOST, sleep }))).toBe("skipped");
		expect(sleeps).toBe(2);
		expect(server.calls).toEqual([]);
	});

	it("one isolate's failed check doesn't end another's that is still running", async () => {
		// A asks at 100, B at 101, A fails at 102 while B still waits for the server.
		await rpc.recordTrialCheck("a");
		clock += 1;
		await rpc.recordTrialCheck("b");
		clock += 1;
		await rpc.finishTrialCheck("a");
		const rec = await rpc.getLicence();
		const token = await mintTrial({ deployment_id: rec.deploymentId }, clock);
		let sleeps = 0;
		const sleep = async () => {
			sleeps += 1;
			// B's answer lands while C waits.
			if (sleeps === 4) await rpc.storeTrialToken(token, "b");
		};
		const server = trialServer();
		expect(await ensureTrial(env, trialDeps({ fetch: server.fetch, host: HOST, sleep }))).toBe("kept");
		expect(sleeps).toBe(4);
		expect(server.calls).toEqual([]);
		expect((await rpc.getLicence()).trialCheckOpenSince).toBeNull();
	});

	it("every way a check can end notes its end", async () => {
		// The server answers with a statement this deployment rejects.
		const bad = fakeServer(async () => ({ status: 201, body: { token: "not.a.token", trial: {} } }));
		expect(await ensureTrial(env, trialDeps({ fetch: bad.fetch, host: HOST }))).toBe("failed");
		expect(await rpc.getLicence()).toMatchObject({ trialCheckTracked: true, trialCheckOpenSince: null });
		// The server can't be reached.
		clock += TRIAL_RETRY_SECONDS;
		const unreachable = async () => {
			throw new Error("network down");
		};
		expect(await ensureTrial(env, trialDeps({ fetch: unreachable as unknown as typeof fetch, host: HOST }))).toBe("failed");
		expect(await rpc.getLicence()).toMatchObject({ trialCheckTracked: true, trialCheckOpenSince: null });
		// Something throws after the server answered: storing the statement fails.
		clock += TRIAL_RETRY_SECONDS;
		const storeDown: LicenceRpc = {
			...rpc,
			storeTrialToken: async () => {
				throw new Error("store down");
			},
		};
		expect(await ensureTrial(env, trialDeps({ rpc: storeDown, fetch: trialServer().fetch, host: HOST }))).toBe("failed");
		expect(await rpc.getLicence()).toMatchObject({ trialCheckTracked: true, trialCheckOpenSince: null });
		// A good answer.
		clock += TRIAL_RETRY_SECONDS;
		expect(await ensureTrial(env, trialDeps({ fetch: trialServer().fetch, host: HOST }))).toBe("started");
		expect((await rpc.getLicence()).trialCheckOpenSince).toBeNull();
		expect((db.prepare(`SELECT COUNT(*) AS n FROM licence_trial_checks WHERE finished_at IS NULL`).get() as { n: number }).n).toBe(0);
		// Rows older than an hour go when a check starts.
		clock += 3601;
		await rpc.recordTrialCheck("later");
		expect((db.prepare(`SELECT attempt FROM licence_trial_checks`).all() as { attempt: string }[]).map((r) => r.attempt)).toEqual(["later"]);
	});

	it("a check from a Worker isolate on an earlier build, which never ends it, is still waited for", async () => {
		// The old isolate asks at 0 (no attempt id); a new isolate's check starts at 1 and fails.
		await rpc.recordTrialCheck();
		clock += 1;
		await rpc.recordTrialCheck("new");
		await rpc.finishTrialCheck("new");
		clock += 1;
		let sleeps = 0;
		const sleep = async () => void (sleeps += 1);
		expect(await ensureTrial(env, trialDeps({ fetch: trialServer().fetch, host: HOST, sleep }))).toBe("skipped");
		expect(sleeps).toBe(20);
		// Once a call can no longer be running, nobody waits for it.
		clock += 12;
		sleeps = 0;
		expect(await ensureTrial(env, trialDeps({ fetch: trialServer().fetch, host: HOST, sleep }))).toBe("skipped");
		expect(sleeps).toBe(0);
	});

	it("a check the store noted while it ran an earlier build (no row) is still waited for", async () => {
		await rpc.recordTrialCheck("a");
		await rpc.finishTrialCheck("a");
		clock += 2;
		// A store on a build before 0033 moves checked_at and writes no row.
		db.prepare(`UPDATE licence_trial SET checked_at = ? WHERE id = 'default'`).run(clock);
		expect((await rpc.getLicence()).trialCheckTracked).toBe(false);
		clock += 1;
		let sleeps = 0;
		const sleep = async () => void (sleeps += 1);
		expect(await ensureTrial(env, trialDeps({ fetch: trialServer().fetch, host: HOST, sleep }))).toBe("skipped");
		expect(sleeps).toBe(20);
	});

	it("a tracked check open for longer than a call can take is not waited for", async () => {
		// An isolate that died mid-call leaves its row open.
		await rpc.recordTrialCheck("dead");
		clock += 14;
		await rpc.recordTrialCheck("b");
		await rpc.finishTrialCheck("b");
		clock += 1;
		let sleeps = 0;
		const sleep = async () => void (sleeps += 1);
		expect(await ensureTrial(env, trialDeps({ fetch: trialServer().fetch, host: HOST, sleep }))).toBe("skipped");
		expect(sleeps).toBe(0);
	});

	it("a development build never asks", async () => {
		setLicenceEnforcementForTests(false);
		const server = trialServer();
		expect(await ensureTrial(env, trialDeps({ fetch: server.fetch, force: true }))).toBe("skipped");
		expect(server.calls).toEqual([]);
	});

	it("the gate starts the trial on a fresh deployment's first request, and answers 402 once it has ended", async () => {
		const e = { ...env, AUTH_STORE: { idFromName: () => "g", get: () => rpc } } as unknown as Env;
		invalidateLicenceCache(e);
		const server = trialServer();
		licenceGateDeps.deps = () => trialDeps({ fetch: server.fetch });
		const app = new Hono<any>();
		// What the auth gate leaves: a sign-in method for a signed-in caller, none for the public reads it lets through.
		app.use("*", async (c, next) => {
			if (c.req.header("x-test-signed-in")) c.set("authMethod", "session");
			return next();
		});
		app.use("*", licenceGate);
		app.all("*", (c) => c.json({ ok: true }));
		const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
		const call = (path: string, signedIn = true) => app.fetch(new Request(`https://${HOST}${path}`, { headers: signedIn ? { "x-test-signed-in": "1" } : {} }), e, ctx);

		// An anonymous uptime check before anyone signs in starts nothing.
		expect((await call("/api/v1/health", false)).status).toBe(402);
		expect(server.calls).toEqual([]);

		expect((await call("/api/v1/mailboxes")).status).toBe(200);
		expect((await call("/api/v1/mailboxes")).status).toBe(200);
		expect(server.calls.length).toBe(1);
		expect(server.calls[0]!.body.host).toBe(HOST);

		clock += 7 * DAY;
		invalidateLicenceCache(e);
		const res = await call("/api/v1/mailboxes");
		expect(res.status).toBe(402);
		expect(await res.json()).toEqual({ error: "This deployment's free trial has ended. An administrator can activate a licence.", code: "licence_required" });
		expect((await call("/api/v1/licence")).status).toBe(200);

		// A key ends it.
		await storeValid();
		invalidateLicenceCache(e);
		expect((await call("/api/v1/mailboxes")).status).toBe(200);
	});

	it("gives equivalent addresses the same answer: on trial, ended, licensed", async () => {
		const e = { ...env, AUTH_STORE: { idFromName: () => "g", get: () => rpc } } as unknown as Env;
		invalidateLicenceCache(e);
		const server = trialServer();
		licenceGateDeps.deps = () => trialDeps({ fetch: server.fetch });
		const app = new Hono<any>();
		// What the auth gate leaves: a sign-in method for a signed-in caller, none for the public reads it lets through.
		app.use("*", async (c, next) => {
			if (c.req.header("x-test-signed-in")) c.set("authMethod", "session");
			return next();
		});
		app.use("*", licenceGate);
		app.all("*", (c) => c.json({ ok: true }));
		const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
		const serve = withPlainAddress<Env, ExecutionContext>((r, en, cx) => app.fetch(r, en, cx));
		const call = (path: string, signedIn = true) => serve(new Request(`https://${HOST}${path}`, { headers: signedIn ? { "x-test-signed-in": "1" } : {} }), e, ctx);

		const work = ["/api/v1/mailboxes", "/%61pi/v1/mailboxes", "/api/v1/m%61ilboxes", "/api/v1/mailboxes/support%40example.com/emails"];
		const activate = ["/api/v1/licence", "/api/v1/licenc%65", "/api/auth/state"];
		const statuses = async (paths: string[]) => Promise.all(paths.map(async (p) => (await call(p)).status));

		expect((await call("/api/v1/mailboxes")).status).toBe(200);
		expect(await statuses(work)).toEqual(work.map(() => 200));

		clock += 7 * DAY;
		invalidateLicenceCache(e);
		expect(await statuses(work)).toEqual(work.map(() => 402));
		// The way out stays open.
		expect(await statuses(activate)).toEqual(activate.map(() => 200));

		await storeValid();
		invalidateLicenceCache(e);
		expect(await statuses(work)).toEqual(work.map(() => 200));
		expect(await statuses(activate)).toEqual(activate.map(() => 200));
	});

	it("0033_licence_trial_checks follows 0032_licence_trial, and the trial row is separate from the licence row", async () => {
		const i = AUTH_MIGRATION_NAMES.indexOf("0033_licence_trial_checks");
		expect(AUTH_MIGRATION_NAMES[i - 1]).toBe("0032_licence_trial");
		await ensureTrial(env, trialDeps({ fetch: trialServer().fetch }));
		await storeValid();
		await rpc.clearLicenceToken();
		const rec = await rpc.getLicence();
		expect(rec.token).toBeNull();
		expect(rec.trialToken).not.toBeNull();
	});
});

// ── the API gate and its exemptions ────────────────────────────────

describe("API gate", () => {
	it("exempts sign-in, the licence routes, /me (GET only), the Cloudflare connection and public reads", () => {
		for (const [m, p] of [
			["POST", "/api/auth/login"],
			["POST", "/api/auth/logout"],
			["POST", "/api/auth/setup"],
			["POST", "/api/auth/password/forgot"],
			["POST", "/api/auth/passkeys/reauth"],
			["GET", "/api/auth/sessions"],
			["GET", "/api/auth/state"],
			["GET", "/api/v1/licence"],
			["POST", "/api/v1/licence/activate"],
			["POST", "/api/v1/licence/deactivate"],
			["GET", "/api/v1/me"],
			["GET", "/api/v1/cloudflare/connection"],
			["PUT", "/api/v1/cloudflare/connection"],
			["GET", "/api/v1/branding"],
			["GET", "/api/v1/openapi.json"],
			// Pages and assets: no data; the shell shows the activate screen.
			["GET", "/"],
			["GET", "/settings/licence"],
			["GET", "/assets/app.js"],
		]) {
			expect(isLicenceExempt(m, p), `${m} ${p}`).toBe(true);
		}
	});

	it("gates everything else on /api, /mcp and /agents", () => {
		for (const [m, p] of [
			["GET", "/api/v1/mailboxes"],
			["POST", "/api/v1/mailboxes/a@x.example/emails"],
			["PATCH", "/api/v1/me"],
			["GET", "/api/v1/me/brief"],
			["PUT", "/api/v1/branding"],
			["POST", "/api/v1/cloudflare/apply"],
			["POST", "/mcp"],
			["GET", "/agents/email-agent/a@x.example"],
			["GET", "/api/v1/licence-something"],
			// Account administration and API tokens are app features, not sign-in.
			["GET", "/api/auth/admin/users"],
			["POST", "/api/auth/admin/invites"],
			["GET", "/api/auth/tokens"],
			["POST", "/api/auth/tokens"],
			["GET", "/api/auth/app-passwords"],
			["POST", "/api/auth/app-passwords"],
			["GET", "/api/auth/oauth-grants"],
		]) {
			expect(isLicenceExempt(m, p), `${m} ${p}`).toBe(false);
		}
	});

	function gatedApp(e: Env) {
		const app = new Hono<any>();
		app.use("*", licenceGate);
		app.all("*", (c) => c.json({ ok: true }));
		const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
		return (method: string, path: string) => app.fetch(new Request(`https://${HOST}${path}`, { method }), e, ctx);
	}

	it("answers 402 licence_required while locked, and passes once active", async () => {
		const e = { ...env, AUTH_STORE: { idFromName: () => "g", get: () => rpc } } as unknown as Env;
		invalidateLicenceCache(e);
		const call = gatedApp(e);
		const res = await call("GET", "/api/v1/mailboxes");
		expect(res.status).toBe(402);
		expect(await res.json()).toMatchObject({ code: "licence_required" });
		expect((await call("POST", "/mcp")).status).toBe(402);
		expect((await call("GET", "/api/v1/licence")).status).toBe(200);
		expect((await call("GET", "/u/sometoken")).status).toBe(200);
	});

	it("is a no-op only in a development build", async () => {
		setLicenceEnforcementForTests(false);
		const call = gatedApp({} as unknown as Env);
		expect((await call("GET", "/api/v1/mailboxes")).status).toBe(200);
		setLicenceEnforcementForTests(true);
		// No licence storage at all: fails closed.
		licenceGateDeps.deps = () => ({});
		expect((await gatedApp({ LICENCE_CHECK: "off" } as unknown as Env)("GET", "/api/v1/mailboxes")).status).toBe(503);
	});

	it("is mounted after the auth gate, with the recipient endpoints before it", () => {
		const app = readFileSync(join(ROOT, "workers/app.ts"), "utf8");
		const gate = app.indexOf('app.use("*", licenceGate);');
		expect(gate).toBeGreaterThan(app.indexOf('app.use("*", createAuthGate(authDeps));'));
		for (const route of ['app.get("/t/o/:token"', 'app.get("/t/c/:token"', 'app.get("/u/:token"', 'app.post("/u/:token"', 'app.get("/privacy"', "app.route(\"/\", publicProductRoutes)", "app.route(\"/\", publicPushRoutes)", 'app.get("/img/:sig"']) {
			const at = app.indexOf(route);
			expect(at, route).toBeGreaterThan(-1);
			expect(at, route).toBeLessThan(gate);
		}
		// MCP and the API app come after it.
		expect(app.indexOf('app.all("/mcp", serveMcp)')).toBeGreaterThan(gate);
		expect(app.indexOf('app.route("/", apiApp)')).toBeGreaterThan(gate);
	});
});

// ── sends are locked ───────────────────────────────────────────────

describe("outbound sends while locked", () => {
	const input = { kind: "transactional" as const, from: "a@x.example", mailboxId: null, to: "b@y.example", text: "hi" };

	it("preSend refuses every kind with 402 licence_required", async () => {
		for (const kind of ["transactional", "bulk", "automated", "system"] as const) {
			const gate = await preSend(env, { ...input, kind }, { licence: deps() });
			expect(gate, kind).toMatchObject({ ok: false, code: "licence_required", status: 402 });
		}
	});

	it("except the password reset, so an admin can get in to activate", async () => {
		const gate = await preSend(env, { ...input, kind: "system", licenceExempt: true }, { licence: deps() });
		expect(gate.ok).toBe(true);
		const reset = readFileSync(join(ROOT, "workers/auth/reset-email.ts"), "utf8");
		expect(reset).toMatch(/licenceExempt: true/);
		const others = ["workers", "shared"].flatMap((d) =>
			execGrep(join(ROOT, d), "licenceExempt: true").filter((f) => !f.endsWith("auth/reset-email.ts")),
		);
		expect(others).toEqual([]);
	});

	it("allows sends once active", async () => {
		await storeValid();
		const gate = await preSend(env, input, { licence: deps(), suppressions: { findSuppressions: async () => [] } });
		expect(gate.ok).toBe(true);
	});
});

function execGrep(dir: string, needle: string): string[] {
	const { readdirSync, statSync } = require("node:fs") as typeof import("node:fs");
	const out: string[] = [];
	for (const name of readdirSync(dir)) {
		const p = join(dir, name);
		if (statSync(p).isDirectory()) out.push(...execGrep(p, needle));
		else if (/\.tsx?$/.test(name) && readFileSync(p, "utf8").includes(needle)) out.push(p);
	}
	return out;
}

// ── scheduled sends held, not dropped ──────────────────────────────

describe("scheduled sends while locked", () => {
	it("are held without spending attempts, and go out after activation", async () => {
		const { applyMigrations, mailboxMigrations } = await import("../workers/durableObject/migrations");
		const { processDueScheduledSends, recordScheduledSend } = await import("../workers/durableObject/features");
		const mdb = new DatabaseSync(":memory:");
		const exec = (q: string, ...b: unknown[]) => {
			const t = q.trim();
			if (b.length === 0 && !/^(select|with)/i.test(t)) {
				mdb.exec(t);
				return { toArray: () => [], rowsWritten: 0, one: () => undefined, [Symbol.iterator]: () => [][Symbol.iterator]() };
			}
			const rows = mdb.prepare(t).all(...(b as never[])) as any[];
			return { toArray: () => rows, rowsWritten: 1, one: () => rows[0], [Symbol.iterator]: () => rows[Symbol.iterator]() };
		};
		const ctx = {
			id: { name: "a@x.example" },
			storage: { sql: { exec }, transactionSync: <T>(fn: () => T) => fn(), getAlarm: async () => null, setAlarm: async () => {} },
		} as unknown as DurableObjectState;
		applyMigrations(ctx.storage.sql as unknown as SqlStorage, mailboxMigrations, ctx.storage as never);
		mdb.prepare(
			`INSERT INTO emails (id, folder_id, subject, sender, recipient, date, body, read) VALUES ('m1', 'scheduled', 'Hi', 'a@x.example', 'b@y.example', '2026-10-26T09:00:00.000Z', '<p>Hi</p>', 1)`,
		).run();
		recordScheduledSend(ctx, "m1", "2026-10-26T09:00:00.000Z", { trackingBaseUrl: null, mailboxId: "a@x.example" });
		const sent: unknown[] = [];
		const mEnv = { EMAIL: { send: async (m: unknown) => (sent.push(m), { messageId: "p1" }) }, BUCKET: { get: async () => null } } as unknown as Env;

		let locked = true;
		for (let i = 0; i < 12; i++) {
			await processDueScheduledSends(ctx, mEnv, { now: new Date(Date.parse("2026-10-26T09:05:00.000Z") + i * 3600_000), licenceLocked: async () => locked });
		}
		const held = mdb.prepare(`SELECT status, attempts, send_at FROM scheduled_sends WHERE email_id = 'm1'`).get() as any;
		expect(sent).toHaveLength(0);
		expect(held.status).toBe("pending");
		expect(held.attempts).toBe(0);
		expect((mdb.prepare(`SELECT folder_id FROM emails WHERE id = 'm1'`).get() as any).folder_id).toBe("scheduled");

		locked = false;
		// The send itself runs preSend, which reads the real licence state. This
		// bare env has no licence storage, so let it through as a development
		// build does; the hold above is what this test is about.
		setLicenceEnforcementForTests(false);
		await processDueScheduledSends(ctx, mEnv, { now: new Date("2026-10-27T12:00:00.000Z"), licenceLocked: async () => locked });
		expect(sent).toHaveLength(1);
	});
});

// ── sequences and webhooks pause ───────────────────────────────────

describe("background work while locked", () => {
	it("the sequence cron reads nothing and sends nothing", async () => {
		const { dispatchDueSequenceEmails } = await import("../workers/lib/sequence-dispatch");
		const bucket = { get: vi.fn(async () => null), list: vi.fn(async () => ({ objects: [], truncated: false })) };
		const e = { ...env, BUCKET: bucket, AUTH_STORE: { idFromName: () => "g", get: () => rpc } } as unknown as Env;
		invalidateLicenceCache(e);
		expect(await dispatchDueSequenceEmails(e)).toEqual({ sent: 0, unclear: 0, skipped: 0, suppressed: 0, failed: 0 });
		expect(bucket.list).not.toHaveBeenCalled();
	});

	it("webhook drain claims nothing and parks the alarm (no busy loop)", () => {
		const src = readFileSync(join(ROOT, "workers/lib/webhooks-do.ts"), "utf8");
		const drain = src.slice(src.indexOf("private async drain()"), src.indexOf("// ── Delivery shards"));
		const guard = drain.indexOf("backgroundLocked(this.env)");
		expect(guard).toBeGreaterThan(-1);
		// Claims happen in the engine's drainDue, after the guard.
		expect(guard).toBeLessThan(drain.indexOf("drainDue"));
		// Locked: deliveries wait LICENCE_PAUSE_MS (rearm uses lockedUntil), other alarm work still runs.
		expect(drain.slice(guard, drain.indexOf("try {"))).toMatch(/lockedUntil = Date\.now\(\) \+ LICENCE_PAUSE_MS[\s\S]*return;/);
		expect(src).toMatch(/Math\.max\(at, this\.lockedUntil\)/);
		// A manual send checks the lock before it claims (./webhook-engine.ts).
		const engine = readFileSync(join(ROOT, "workers/lib/webhook-engine.ts"), "utf8");
		const sendNow = engine.slice(engine.indexOf("async sendNow("), engine.indexOf("async attempt("));
		expect(sendNow.indexOf("this.locked()")).toBeGreaterThan(-1);
		expect(sendNow.indexOf("this.locked()")).toBeLessThan(sendNow.indexOf("claimOne"));
		// An endpoint's own queue parks too, before it reads or sends anything.
		const shard = readFileSync(join(ROOT, "workers/lib/webhook-shard.ts"), "utf8");
		const pass = shard.slice(shard.indexOf("private async passOnce()"), shard.indexOf("private async armAt("));
		expect(pass.indexOf("locked()")).toBeLessThan(pass.indexOf("drainDue"));
		expect(pass.slice(pass.indexOf("locked()"), pass.indexOf("refresh("))).toMatch(/setAlarm\(Date\.now\(\) \+ SHARD_LOCKED_RETRY_MS\)[\s\S]*return;/);
	});

	it("an agent socket opened before the lock refuses the next turn; auto-draft and follow-ups idle", () => {
		const src = readFileSync(join(ROOT, "workers/agent/index.ts"), "utf8");
		const turn = src.slice(src.indexOf("async onChatMessage("));
		expect(turn.indexOf("backgroundLocked(env)")).toBeLessThan(turn.indexOf("createEmailTools("));
		expect(src).toMatch(/\/onNewEmail" \|\| url\.pathname === "\/onFollowup"\) && \(await backgroundLocked/);
	});

	it("push notification actions (archive, mark read) are refused", () => {
		const src = readFileSync(join(ROOT, "workers/routes/push.ts"), "utf8");
		const action = src.slice(src.indexOf('publicPushRoutes.post("/push/action"'));
		expect(action.indexOf("backgroundLocked")).toBeLessThan(action.indexOf("performAction("));
	});
});

// ── inbound mail is always stored ──────────────────────────────────

describe("inbound mail while locked", () => {
	it("the email() handler stores the message and does nothing else", async () => {
		const { receiveEmail } = await import("../workers/index");
		const created: { folder: string; row: any }[] = [];
		const calls: string[] = [];
		const stub = new Proxy(
			{},
			{
				get: (_t, name: string) => {
					if (name === "then") return undefined;
					return async (...args: any[]) => {
						calls.push(name);
						if (name === "createEmail") created.push({ folder: args[0], row: args[1] });
						if (name === "isSenderBlocked" || name === "isSenderAllowed" || name === "hasMessageId" || name === "isThreadMuted") return false;
						if (name === "findThreadByMessageIds") return null;
						if (name === "applyRules") return null;
						return null;
					};
				},
			},
		);
		const sent: unknown[] = [];
		const agentFetch = vi.fn(async () => new Response("{}"));
		const e = {
			DOMAINS: "x.example",
			EMAIL_ADDRESSES: [],
			EMAIL: { send: async (m: unknown) => (sent.push(m), { messageId: "p" }) },
			BUCKET: {
				head: async (k: string) => (k === "mailboxes/a@x.example.json" ? {} : null),
				get: async (k: string) =>
					k === "mailboxes/a@x.example.json"
						? { json: async () => ({ forwarding: { enabled: true, email: "fwd@else.example" }, autoReply: { enabled: true, message: "Away" }, autoDraft: { enabled: true } }) }
						: null,
				put: async () => {},
				list: async () => ({ objects: [], truncated: false }),
			},
			MAILBOX: { idFromName: (n: string) => n, get: () => stub },
			EMAIL_AGENT: { idFromName: (n: string) => n, get: () => ({ fetch: agentFetch }) },
			// No licence row at all: locked.
			AUTH_STORE: { idFromName: () => "g", get: () => ({ ...rpc, listDomains: async () => [], routingLookup: async () => ({ aliases: {}, catchAll: {} }) }) },
		} as unknown as Env;
		invalidateLicenceCache(e);
		const raw = [
			"From: Sender <sender@else.example>",
			"To: a@x.example",
			"Subject: Hello",
			"Message-ID: <m1@else.example>",
			"Date: Mon, 26 Oct 2026 09:00:00 +0000",
			"Content-Type: text/plain",
			"",
			"Hello there",
		].join("\r\n");
		const bytes = new TextEncoder().encode(raw);
		const waits: Promise<unknown>[] = [];
		const ctx = { waitUntil: (p: Promise<unknown>) => waits.push(p), passThroughOnException: () => {} } as unknown as ExecutionContext;
		await receiveEmail({ raw: new Response(bytes).body!, rawSize: bytes.length, to: "a@x.example", from: "sender@else.example" }, e, ctx);
		await Promise.allSettled(waits);

		expect(created).toHaveLength(1);
		expect(created[0].folder).toBe("inbox");
		expect(created[0].row.subject).toBe("Hello");
		expect(sent).toEqual([]);
		expect(calls).not.toContain("enqueueTriage");
		expect(calls).not.toContain("forwardInboundEvent");
		expect(calls).not.toContain("claimAutoReply");
		expect(calls).not.toContain("preparePush");
		expect(agentFetch).not.toHaveBeenCalled();
	});

	it("a delivery whose row never lands leaves no original or attachment behind", async () => {
		const { receiveEmail } = await import("../workers/index");
		const stub = new Proxy(
			{},
			{
				get: (_t, name: string) => {
					if (name === "then") return undefined;
					return async () => {
						if (name === "createEmail") throw new Error("SQLITE_FULL");
						if (name === "isSenderBlocked" || name === "isSenderAllowed" || name === "hasMessageId" || name === "isThreadMuted") return false;
						return null;
					};
				},
			},
		);
		const objects = new Set<string>();
		const e = {
			DOMAINS: "x.example",
			EMAIL_ADDRESSES: [],
			EMAIL: { send: async () => ({ messageId: "p" }) },
			BUCKET: {
				head: async (k: string) => (k === "mailboxes/a@x.example.json" ? {} : null),
				get: async (k: string) => (k === "mailboxes/a@x.example.json" ? { json: async () => ({}) } : null),
				put: async (k: string) => {
					objects.add(k);
				},
				delete: async (k: string | string[]) => {
					for (const key of Array.isArray(k) ? k : [k]) objects.delete(key);
				},
				list: async () => ({ objects: [], truncated: false }),
			},
			MAILBOX: { idFromName: (n: string) => n, get: () => stub },
			EMAIL_AGENT: { idFromName: (n: string) => n, get: () => ({ fetch: async () => new Response("{}") }) },
			AUTH_STORE: { idFromName: () => "g", get: () => ({ ...rpc, listDomains: async () => [], routingLookup: async () => ({ aliases: {}, catchAll: {} }) }) },
		} as unknown as Env;
		invalidateLicenceCache(e);
		const raw = [
			"From: Sender <sender@else.example>",
			"To: a@x.example",
			"Subject: With a file",
			"Message-ID: <m2@else.example>",
			"MIME-Version: 1.0",
			'Content-Type: multipart/mixed; boundary="b"',
			"",
			"--b",
			"Content-Type: text/plain",
			"",
			"See attached",
			"--b",
			'Content-Type: application/pdf; name="a.pdf"',
			'Content-Disposition: attachment; filename="a.pdf"',
			"Content-Transfer-Encoding: base64",
			"",
			"JVBERi0xLjQK",
			"--b--",
		].join("\r\n");
		const bytes = new TextEncoder().encode(raw);
		const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
		await expect(
			receiveEmail({ raw: new Response(bytes).body!, rawSize: bytes.length, to: "a@x.example", from: "sender@else.example" }, e, ctx),
		).rejects.toThrow("SQLITE_FULL");
		expect([...objects].filter((k) => k.startsWith("raw/") || k.startsWith("attachments/"))).toEqual([]);
	});

	it("a failure after the row committed keeps its original and attachments", async () => {
		const { receiveEmail } = await import("../workers/index");
		const stub = new Proxy(
			{},
			{
				get: (_t, name: string) => {
					if (name === "then") return undefined;
					return async () => {
						if (name === "createEmail") throw new Error("RPC dropped");
						if (name === "rawSize") return 120;
						if (name === "isSenderBlocked" || name === "isSenderAllowed" || name === "hasMessageId" || name === "isThreadMuted") return false;
						return null;
					};
				},
			},
		);
		const objects = new Set<string>();
		const e = {
			DOMAINS: "x.example",
			EMAIL_ADDRESSES: [],
			EMAIL: { send: async () => ({ messageId: "p" }) },
			BUCKET: {
				head: async (k: string) => (k === "mailboxes/a@x.example.json" ? {} : null),
				get: async (k: string) => (k === "mailboxes/a@x.example.json" ? { json: async () => ({}) } : null),
				put: async (k: string) => {
					objects.add(k);
				},
				delete: async (k: string | string[]) => {
					for (const key of Array.isArray(k) ? k : [k]) objects.delete(key);
				},
				list: async () => ({ objects: [], truncated: false }),
			},
			MAILBOX: { idFromName: (n: string) => n, get: () => stub },
			EMAIL_AGENT: { idFromName: (n: string) => n, get: () => ({ fetch: async () => new Response("{}") }) },
			AUTH_STORE: { idFromName: () => "g", get: () => ({ ...rpc, listDomains: async () => [], routingLookup: async () => ({ aliases: {}, catchAll: {} }) }) },
		} as unknown as Env;
		invalidateLicenceCache(e);
		const raw = [
			"From: Sender <sender@else.example>",
			"To: a@x.example",
			"Subject: With a file",
			"Message-ID: <m3@else.example>",
			"MIME-Version: 1.0",
			'Content-Type: multipart/mixed; boundary="b"',
			"",
			"--b",
			"Content-Type: text/plain",
			"",
			"See attached",
			"--b",
			'Content-Type: application/pdf; name="a.pdf"',
			'Content-Disposition: attachment; filename="a.pdf"',
			"Content-Transfer-Encoding: base64",
			"",
			"JVBERi0xLjQK",
			"--b--",
		].join("\r\n");
		const bytes = new TextEncoder().encode(raw);
		const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
		await expect(
			receiveEmail({ raw: new Response(bytes).body!, rawSize: bytes.length, to: "a@x.example", from: "sender@else.example" }, e, ctx),
		).rejects.toThrow("RPC dropped");
		// The row is there, so its blobs must be too: the retry stops at the duplicate check.
		expect([...objects].filter((k) => k.startsWith("raw/"))).toHaveLength(1);
		expect([...objects].filter((k) => k.startsWith("attachments/"))).toHaveLength(1);
	});

	it("the email() handler itself never consults the licence", () => {
		const app = readFileSync(join(ROOT, "workers/app.ts"), "utf8");
		const handler = app.slice(app.indexOf("async email("));
		expect(handler).not.toMatch(/licen[cs]e/i);
		const index = readFileSync(join(ROOT, "workers/index.ts"), "utf8");
		const fn = index.slice(index.indexOf("async function receiveEmail("));
		// The only licence use is after the insert, via the never-throwing helper.
		expect(fn.indexOf("backgroundLocked(env)")).toBeGreaterThan(fn.indexOf("await stub.createEmail(targetFolder"));
		expect(fn.match(/licen[cs]e\w*\(/gi) ?? []).toEqual([]);
	});
});

// ── activation ─────────────────────────────────────────────────────

describe("activation", () => {
	const KEY = "LK-TEST-0000-1111-2222";

	it("success: stores the token, never the key", async () => {
		const server = fakeServer(async (path, body) => ({ status: 201, body: { token: await mint({ deployment_id: body.deployment_id, bind: { host: body.host, cf_account: null } }, clock), refresh_after: clock + DAY } }));
		const r = await activateLicence(env, { licenceKey: KEY, host: HOST, cfAccount: null, appVersion: null }, deps({ fetch: server.fetch }));
		expect(r.ok).toBe(true);
		expect(server.calls[0]).toMatchObject({ path: "/v1/licence/activate", body: { licence_key: KEY, host: HOST } });
		expect(server.calls[0].body.deployment_id).toBe((await rpc.getLicence()).deploymentId);
		const dump = JSON.stringify(db.prepare("SELECT * FROM licence").all()) + JSON.stringify(db.prepare("SELECT * FROM meta").all());
		expect(dump).not.toContain(KEY);
		expect(await licenceState(env, deps())).toMatchObject({ status: "active", locked: false });
	});

	it("failure: a bad key, the server down, a token this app can't verify", async () => {
		const bad = fakeServer(() => ({ status: 404, body: { error: "invalid_licence_key" } }));
		expect(await activateLicence(env, { licenceKey: KEY, host: HOST, cfAccount: null, appVersion: null }, deps({ fetch: bad.fetch }))).toMatchObject({ ok: false, status: 400, error: "invalid_licence_key" });

		const down = (async () => { throw new TypeError("network"); }) as unknown as typeof fetch;
		expect(await activateLicence(env, { licenceKey: KEY, host: HOST, cfAccount: null, appVersion: null }, deps({ fetch: down }))).toMatchObject({ ok: false, status: 502, error: "unreachable" });

		const wrong = fakeServer(async () => ({ status: 201, body: { token: await mint({ deployment_id: "dep_other" }, clock), refresh_after: null } }));
		expect(await activateLicence(env, { licenceKey: KEY, host: HOST, cfAccount: null, appVersion: null }, deps({ fetch: wrong.fetch }))).toMatchObject({ ok: false, error: "bad_token" });
		expect((await rpc.getLicence()).token).toBeNull();
	});

	it("limit reached: 422 with a clear message", async () => {
		const full = fakeServer(() => ({ status: 409, body: { error: "activation_limit_reached" } }));
		const r = await activateLicence(env, { licenceKey: KEY, host: HOST, cfAccount: null, appVersion: null }, deps({ fetch: full.fetch }));
		expect(r).toMatchObject({ ok: false, status: 422, error: "activation_limit_reached" });
		if (!r.ok) expect(r.message).toMatch(/active on another deployment/);
	});

	it("the key never reaches a log line", async () => {
		const logged: string[] = [];
		for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void logged.push(a.map(String).join(" ")));
		const bad = fakeServer(() => ({ status: 500, body: { error: "upstream_error" } }));
		await activateLicence(env, { licenceKey: KEY, host: HOST, cfAccount: null, appVersion: null }, deps({ fetch: bad.fetch }));
		expect(logged.join("\n")).not.toContain(KEY);
	});
});

// ── refresh ────────────────────────────────────────────────────────

describe("refresh", () => {
	it("success: the new token replaces the old, failures reset", async () => {
		const old = await storeValid();
		await rpc.recordLicenceFailure(null, null);
		clock += 2 * DAY;
		const server = fakeServer(async () => ({ status: 200, body: { token: await mint({ deployment_id: (await rpc.getLicence()).deploymentId }, clock), refresh_after: clock + DAY } }));
		expect(await refreshLicence(env, deps({ fetch: server.fetch }))).toBe("refreshed");
		const rec = await rpc.getLicence();
		expect(rec.token).not.toBe(old);
		expect(rec.failureCount).toBe(0);
		expect(server.calls[0]).toEqual({ path: "/v1/licence/refresh", body: { token: old, app_version: APP_VERSION } });
	});

	it("failure: keeps the old token and counts failures; not locked while valid", async () => {
		const old = await storeValid();
		const down = fakeServer(() => ({ status: 503, body: { error: "upstream_busy" } }));
		for (let i = 0; i < 3; i++) {
			clock += DAY;
			expect(await refreshLicence(env, deps({ fetch: down.fetch }))).toBe("failed");
		}
		const rec = await rpc.getLicence();
		expect(rec.token).toBe(old);
		expect(rec.failureCount).toBe(3);
		invalidateLicenceCache(env);
		expect(await licenceState(env, deps())).toMatchObject({ status: "active", locked: false });
	});

	it("another licence server: refresh failing past exp shows grace, then locks past 7 days", async () => {
		const own = ownServerEnv();
		await storeValid();
		const down = fakeServer(() => ({ status: 503, body: { error: "upstream_busy" } }));
		clock += 31 * DAY;
		expect(await refreshLicence(own, deps({ fetch: down.fetch }))).toBe("failed");
		expect(down.calls).toHaveLength(1);
		expect(await licenceState(own, deps())).toMatchObject({ status: "grace", locked: false });
		clock += 7 * DAY;
		invalidateLicenceCache(own);
		expect(await licenceState(own, deps())).toMatchObject({ status: "expired", locked: true });
	});

	it("the vendor's licence server gone for good: never locks, keeps the token, keeps trying, and recovers", async () => {
		const old = await storeValid();
		const rec = await rpc.getLicence();
		const gone = (async () => {
			throw new TypeError("fetch failed");
		}) as unknown as typeof fetch;
		const broken = fakeServer(() => ({ status: 522, body: null }));
		const parked = (async () => new Response("<html>This domain is for sale</html>", { status: 200, headers: { "content-type": "text/html" } })) as unknown as typeof fetch;
		// Two years of daily check-ins against a dead host, a broken one and a parked domain.
		for (let day = 1; day <= 730; day += 37) {
			clock += 37 * DAY;
			for (const f of [gone, broken.fetch, parked]) {
				expect(await refreshLicence(env, deps({ fetch: f, force: true })), `day ${day}`).toBe("failed");
			}
			invalidateLicenceCache(env);
			const s = await licenceState(env, deps());
			expect(s, `day ${day}`).toMatchObject({ status: "grace", locked: false });
			expect(licenceView(s, clock)).toMatchObject({ graceDaysLeft: null, lockAt: null, serverReason: null });
		}
		expect((await rpc.getLicence()).token).toBe(old);
		expect((await rpc.getLicence()).failureCount).toBeGreaterThan(50);

		// The server comes back and still knows the deployment: one check-in clears it.
		const back = fakeServer(async () => ({ status: 200, body: { token: await mint({ deployment_id: rec.deploymentId }, clock), refresh_after: clock + DAY } }));
		expect(await refreshLicence(env, deps({ fetch: back.fetch, force: true }))).toBe("refreshed");
		expect(await licenceState(env, deps())).toMatchObject({ status: "active", locked: false });
		expect((await rpc.getLicence()).failureCount).toBe(0);
	});

	it("token_expired from the vendor's server is a failed check-in, not a lock; from another server it locks", async () => {
		await storeValid();
		const tooOld = fakeServer(() => ({ status: 401, body: { error: "token_expired", reason: "past_grace" } }));
		clock += 60 * DAY;
		expect(await refreshLicence(env, deps({ fetch: tooOld.fetch, force: true }))).toBe("failed");
		expect((await rpc.getLicence()).serverStatus).toBeNull();
		invalidateLicenceCache(env);
		expect(await licenceState(env, deps())).toMatchObject({ status: "grace", locked: false });

		const own = ownServerEnv();
		expect(await refreshLicence(own, deps({ fetch: tooOld.fetch, force: true }))).toBe("terminal");
		expect((await rpc.getLicence()).serverStatus).toBe("token_expired");
		invalidateLicenceCache(own);
		expect(await licenceState(own, deps())).toMatchObject({ status: "expired", locked: true });
	});

	it("a token_expired remembered by an earlier build stops locking with the vendor's server, and still locks with another", async () => {
		await storeValid();
		clock += 60 * DAY;
		// What a build before 1.1.0 stored when the server refused a token older than 37 days.
		await rpc.recordLicenceFailure("token_expired", "past_grace");
		invalidateLicenceCache(env);
		const s = await licenceState(env, deps());
		expect(s).toMatchObject({ status: "grace", locked: false, lockAt: null });
		expect(licenceView(s, clock).serverReason).toBe("token_expired: past_grace");

		expect(await licenceState(ownServerEnv(), deps())).toMatchObject({ status: "expired", locked: true });

		// The next successful check-in clears what was remembered.
		const rec = await rpc.getLicence();
		const back = fakeServer(async () => ({ status: 200, body: { token: await mint({ deployment_id: rec.deploymentId }, clock), refresh_after: clock + DAY } }));
		expect(await refreshLicence(env, deps({ fetch: back.fetch, force: true }))).toBe("refreshed");
		expect((await rpc.getLicence()).serverStatus).toBeNull();
		expect(await licenceState(env, deps())).toMatchObject({ status: "active", locked: false });
	});

	it("an answer from the vendor's server still locks after any outage: revoked, expired, invalid_token", async () => {
		for (const [error, status] of [["revoked", "revoked"], ["expired", "expired"], ["payment_required", "expired"], ["invalid_token", "invalid"]] as const) {
			await storeValid();
			clock += 200 * DAY;
			invalidateLicenceCache(env);
			expect(await licenceState(env, deps()), error).toMatchObject({ status: "grace", locked: false });
			const says = fakeServer(() => ({ status: 410, body: { error } }));
			expect(await refreshLicence(env, deps({ fetch: says.fetch, force: true })), error).toBe("terminal");
			expect(await licenceState(env, deps()), error).toMatchObject({ status, locked: true });
		}
	});

	it("revoked (410): locks at once, keeps the token for the record", async () => {
		await storeValid();
		const gone = fakeServer(() => ({ status: 410, body: { error: "revoked", reason: "instance_deactivated" } }));
		clock += DAY;
		expect(await refreshLicence(env, deps({ fetch: gone.fetch }))).toBe("terminal");
		invalidateLicenceCache(env);
		const s = await licenceState(env, deps());
		expect(s).toMatchObject({ status: "revoked", locked: true });
		expect(licenceView(s).serverReason).toBe("revoked: instance_deactivated");
	});

	it("runs from the cron only when due, and once across isolates", async () => {
		await storeValid();
		const server = fakeServer(async () => ({ status: 200, body: { token: await mint({ deployment_id: (await rpc.getLicence()).deploymentId }, clock), refresh_after: clock + DAY } }));
		expect(await maybeRefreshLicence(env, deps({ fetch: server.fetch }))).toBe("skipped");
		expect(server.calls).toHaveLength(0);
		clock += DAY + 1;
		const [a, b] = await Promise.all([maybeRefreshLicence(env, deps({ fetch: server.fetch })), maybeRefreshLicence(env, deps({ fetch: server.fetch }))]);
		expect([a, b].sort()).toEqual(["refreshed", "skipped"]);
		expect(server.calls).toHaveLength(1);
	});

	it("the cron tick calls it", () => {
		const app = readFileSync(join(ROOT, "workers/app.ts"), "utf8");
		const scheduled = app.slice(app.indexOf("async scheduled("), app.indexOf("async email("));
		expect(scheduled).toContain("maybeRefreshLicence(env)");
	});
});

// ── the daily deployment ping ──────────────────────────────────────

describe("deployment ping", () => {
	/** A licence server that answers the ping with `status` (204 by default). */
	function pingServer(status = 204) {
		const calls: { url: string; body: any }[] = [];
		const f = (async (url: string, init: RequestInit) => {
			calls.push({ url, body: JSON.parse(String(init.body)) });
			return new Response(status === 204 ? null : JSON.stringify({ error: "x" }), { status });
		}) as unknown as typeof fetch;
		return { fetch: f, calls };
	}

	it("0034_deployment_ping keeps its place among the auth migrations", () => {
		const at = AUTH_MIGRATION_NAMES.indexOf("0034_deployment_ping");
		expect(AUTH_MIGRATION_NAMES[at - 1]).toBe("0033_licence_trial_checks");
		expect(AUTH_MIGRATION_NAMES[at + 1]).toBe("0035_mailbox_looks");
	});

	it("a fresh deployment nobody has opened sends its id, no host, the version and status none", async () => {
		// No APP_URL and no recorded origin: the address is not known yet.
		const fresh = { AUTH_STORE: {} } as unknown as Env;
		const server = pingServer();
		expect(await maybePingDeployment(fresh, deps({ fetch: server.fetch }))).toBe("sent");
		const rec = await rpc.getLicence();
		expect(server.calls).toEqual([
			{
				url: "https://licence.trycloudmail.com/v1/deployment/ping",
				body: { deployment_id: rec.deploymentId, host: null, app_version: APP_VERSION, state: "none" },
			},
		]);
	});

	it("names the deployment's own host from its origin, and its licence status", async () => {
		await storeValid();
		const e = { ...env, APP_URL: "https://Mail.Customer.Example/" } as unknown as Env;
		const server = pingServer();
		expect(await maybePingDeployment(e, deps({ fetch: server.fetch }))).toBe("sent");
		expect(server.calls[0].body).toMatchObject({ host: HOST, state: "active" });
	});

	it("never sends a caller's host", async () => {
		const fresh = { AUTH_STORE: {} } as unknown as Env;
		const server = pingServer();
		await maybePingDeployment(fresh, deps({ fetch: server.fetch, host: "forged.example" }));
		expect(server.calls[0].body.host).toBeNull();
	});

	it("sends at most once per interval, across ticks and isolates", async () => {
		const server = pingServer();
		const first = await Promise.all([maybePingDeployment(env, deps({ fetch: server.fetch })), maybePingDeployment(env, deps({ fetch: server.fetch }))]);
		expect(first.sort()).toEqual(["sent", "skipped"]);
		clock += 5 * 60;
		expect(await maybePingDeployment(env, deps({ fetch: server.fetch }))).toBe("skipped");
		clock += PING_INTERVAL_SECONDS - 5 * 60 - 1;
		expect(await maybePingDeployment(env, deps({ fetch: server.fetch }))).toBe("skipped");
		expect(server.calls).toHaveLength(1);
		clock += 1;
		expect(await maybePingDeployment(env, deps({ fetch: server.fetch }))).toBe("sent");
		expect(server.calls).toHaveLength(2);
	});

	it("never throws, and a failure waits for the next day and changes nothing", async () => {
		const before = await licenceState(env, deps());
		const down = (async () => {
			throw new TypeError("network down");
		}) as unknown as typeof fetch;
		expect(await maybePingDeployment(env, deps({ fetch: down }))).toBe("failed");
		for (const status of [500, 404, 429, 503, 400]) {
			clock += PING_INTERVAL_SECONDS;
			const server = pingServer(status);
			expect(await maybePingDeployment(env, deps({ fetch: server.fetch })), String(status)).toBe("failed");
			expect(server.calls).toHaveLength(1);
			// Not again within the day.
			clock += 60 * 60;
			expect(await maybePingDeployment(env, deps({ fetch: server.fetch }))).toBe("skipped");
			clock -= 60 * 60;
		}
		// A storage failure is no different.
		const broken = { ...rpc, claimDeploymentPing: async () => { throw new Error("DO reset"); } } as LicenceRpc;
		expect(await maybePingDeployment(env, deps({ rpc: broken, fetch: pingServer().fetch }))).toBe("failed");
		invalidateLicenceCache(env);
		const after = await licenceState(env, deps());
		expect(after).toMatchObject({ status: before.status, locked: before.locked });
		const rec = await rpc.getLicence();
		expect(rec).toMatchObject({ failureCount: 0, serverStatus: null, token: null });
	});

	it("never runs in a development build (status off), without an AuthDO, or on an older stub", async () => {
		const server = pingServer();
		setLicenceEnforcementForTests(false);
		expect(await maybePingDeployment(env, deps({ fetch: server.fetch }))).toBe("skipped");
		setLicenceEnforcementForTests(true);
		expect(await maybePingDeployment(env, deps({ rpc: null, fetch: server.fetch }))).toBe("skipped");
		const { claimDeploymentPing: _, ...older } = rpc;
		expect(await maybePingDeployment(env, deps({ rpc: older as LicenceRpc, fetch: server.fetch }))).toBe("skipped");
		expect(server.calls).toHaveLength(0);
		// The development build took no claim: a real build pings at once.
		expect(await maybePingDeployment(env, deps({ fetch: server.fetch }))).toBe("sent");
	});

	it("the cron tick calls it, off the request path", () => {
		const app = readFileSync(join(ROOT, "workers/app.ts"), "utf8");
		const scheduled = app.slice(app.indexOf("async scheduled("), app.indexOf("async email("));
		expect(scheduled).toContain("ctx.waitUntil(maybePingDeployment(env)");
		expect(app.split("maybePingDeployment(").length - 1).toBe(1);
	});
});

// ── no switch anywhere ─────────────────────────────────────────────

describe("the check has no switch", () => {
	// Read as text, not parsed: this file also runs in the published copy of
	// the repository, which has no JSONC parser of its own.
	it("wrangler.jsonc sets no licence variable", () => {
		const text = readFileSync(join(ROOT, "wrangler.jsonc"), "utf8");
		expect(text.match(/"[A-Za-z_]*licen[cs]e[A-Za-z_]*"\s*:/gi) ?? []).toEqual([]);
	});

	it("the Worker source reads no licence variable but the server URL, and every off path is behind the build-time constant", () => {
		const files = ["workers/lib/licence.ts", "workers/lib/licence-gate.ts", "workers/lib/licence-plan.ts", "workers/types.ts", "workers/app.ts"];
		for (const f of files) {
			const src = readFileSync(join(ROOT, f), "utf8");
			expect(src, f).not.toMatch(/LICEN[CS]E_(?!SERVER_URL|CACHE_MS|JWKS|KEYS|MANAGE_URL|SETTINGS_PATH|REQUIRED_)[A-Z_]+/);
			// `licenceCheckOff()` and the dev override are only ever read after `import.meta.env.DEV &&`.
			for (const line of src.split("\n")) {
				if (/^\s*(\/\/|\*|\/\*)/.test(line) || /^(export )?(function|let) /.test(line.trim()) || line.includes("import {")) continue;
				if (/licenceCheckOff\(\)|!enforcedInDev/.test(line)) expect(line, `${f}: ${line.trim()}`).toContain("import.meta.env.DEV &&");
			}
		}
	});
});

// ── vendored verifier and bundled keys ─────────────────────────────

describe("vendored verifier and keys", () => {
	it("shared/licence-token.ts is the licence server's file, unchanged below the header", () => {
		const text = readFileSync(join(ROOT, "shared/licence-token.ts"), "utf8");
		const pinned = text.match(/SHA-256 of the original: ([0-9a-f]{64})/)![1];
		const body = text.slice(text.indexOf("/**\n"));
		expect(createHash("sha256").update(body).digest("hex")).toBe(pinned);
	});

	it("bundles only public keys", () => {
		for (const jwk of Object.values(LICENCE_KEYS) as (Ed25519PublicJwk & { d?: string })[]) {
			expect(jwk.d).toBeUndefined();
			expect(Object.keys(jwk).sort()).toEqual(["alg", "crv", "kid", "kty", "use", "x"]);
		}
		expect(LICENCE_KEYS[DEV_KEY_ID]).toBeDefined();
	});

	it("onlyDevKey tells the dev key apart from a real one", () => {
		expect(onlyDevKey({ [DEV_KEY_ID]: LICENCE_KEYS[DEV_KEY_ID] })).toBe(true);
		expect(onlyDevKey({ [DEV_KEY_ID]: LICENCE_KEYS[DEV_KEY_ID], "2026-1": { ...LICENCE_KEYS[DEV_KEY_ID], kid: "2026-1" } })).toBe(false);
		expect(onlyDevKey({})).toBe(true);
	});

	/**
	 * The production guard. `LICENCE_ENV=production npm test` (the release
	 * build) fails while the development key is still the only bundled key, and
	 * also while it is bundled at all.
	 */
	it.runIf(process.env.LICENCE_ENV === "production")("a production build has a production key, not only the development key", () => {
		expect(onlyDevKey(), "add the production public key to shared/licence-keys.ts").toBe(false);
	});

	it("a production build never accepts the development key", () => {
		const prod = verificationJwks(false);
		expect(prod.keys.map((k) => k.kid)).toEqual([PRODUCTION_KEY_ID]);
		expect(verificationJwks(true).keys.map((k) => k.kid).sort()).toEqual([PRODUCTION_KEY_ID, DEV_KEY_ID].sort());
		// The production key is the one the live server publishes (GET /v1/keys).
		expect(LICENCE_KEYS[PRODUCTION_KEY_ID].x).toBe("x5OBKJi2mygfWPHZDvYOp6vrf1_aGDXHWFstuFBDE50");
	});

	it("the deployed bundle drops the development key (vite statically replaces import.meta.env.DEV)", () => {
		const src = readFileSync(join(ROOT, "shared/licence-keys.ts"), "utf8");
		expect(src).toMatch(/LICENCE_JWKS: Jwks = verificationJwks\(import\.meta\.env\?\.DEV === true\)/);
	});
});

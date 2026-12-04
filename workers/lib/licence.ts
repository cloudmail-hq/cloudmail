/**
 * The app licence ("paid for everything").
 *
 * The admin pastes a licence key once. The app exchanges it at the licence
 * server (`LICENCE_SERVER_URL`, default https://licence.trycloudmail.com) for an
 * Ed25519-signed token bound to this deployment's `deployment_id` and host,
 * stores the token in the AuthDO (`./licence-store.ts`) and never the key,
 * then verifies the token offline against the bundled public keys
 * (`shared/licence-keys.ts`) on every check. The daily cron, and a boot check
 * once the token is past `refresh_after`, refresh it.
 *
 * Licences are one-time purchases: `exp` (30 days) is a refresh horizon, not
 * a billing period.
 *
 * The free trial. A deployment with no token asks the licence server to start
 * its trial (`ensureTrial`, `POST /v1/trial/start`) and stores the answer: a
 * signed statement of when the trial started and ends, bound to this
 * deployment's `deployment_id` and verified offline like a licence token.
 * Until `ends_at` the app runs unlocked (`trial`); after it, it is locked
 * (`trial_ended`) until a licence is activated. The app keeps no clock of its
 * own: the server remembers the trial by deployment id, address and
 * Cloudflare account, so a redeploy gets the same dates back. With no
 * statement at all (the server has not answered yet) the app is locked
 * (`none`) and keeps asking.
 *
 * Locked when there is no token and no running trial; the token is `invalid` (bad signature,
 * unknown key, wrong deployment or host); or the licence server's last answer
 * was terminal (`revoked`, `expired`, `payment_required`, `invalid_token`,
 * `token_expired`).
 *
 * A licence server that does not answer never locks an activated deployment.
 * Past `exp` the state is `grace` (not locked) for as long as the vendor's
 * server stays unreachable or broken: a customer's mail must not depend on
 * the vendor's server, or the vendor, still being there. Only an answer from
 * the server (a refund, a lost dispute, a deactivation) locks. The exception
 * is a deployment that points `LICENCE_SERVER_URL` somewhere else: there
 * `grace` lasts 7 days and then the token is `expired` and the app locks, so
 * aiming the app at a dead address is not a way around a revoked licence.
 *
 * What a lock covers is decided elsewhere: the API gate
 * (`workers/lib/licence-gate.ts`), the send gate (`./pre-send.ts`), the
 * scheduled-send alarm, the sequence cron and webhook delivery. The inbound
 * `email()` handler never consults it: mail is always stored.
 *
 * The check is on in every built Worker. No variable, secret or setting turns
 * it off: every deployment, the vendor's own included, holds a licence. The
 * only place it is off is a development build (`import.meta.env.DEV`: the
 * vite dev server and the test runner), where there is no deployment to
 * license. `import.meta.env.DEV` is a compile-time `false` in `vite build`,
 * so each `import.meta.env.DEV && ...` branch below is removed from the
 * production bundle.
 */

import { APP_VERSION } from "../../shared/app-version";
import { LICENCE_JWKS } from "../../shared/licence-keys";
import {
	REFRESH_GRACE_SECONDS,
	normaliseHost,
	planLimits,
	verifyLicenceToken,
	verifyTrialToken,
	type Jwks,
	type LicenceClaims,
	type TrialClaims,
	type VerifyResult,
} from "../../shared/licence-token";
import { isLockedStatus, type LicenceInUse, type LicenceStatus, type LicenceView } from "../../shared/licence";
import type { Env } from "../types";
import { resolveConnectionAccountId } from "./cf-connection";
import { deploymentOrigin } from "./deployment-origin";
import type { LicenceRecord } from "./licence-store";

/**
 * The licence server. Builds before 2026-11-26 used another host, which
 * still passes every call through to this one.
 */
export const DEFAULT_LICENCE_SERVER_URL = "https://licence.trycloudmail.com";
/** Where a customer sees a purchase again: its plan, key and deployments, by a code sent to their email. */
export const LICENCE_MANAGE_URL = "https://licence.trycloudmail.com/cloudmail/licence";
/** Per-isolate cache of the decided state. */
export const LICENCE_CACHE_MS = 30_000;
/** Minimum time between refresh attempts across all isolates. */
export const REFRESH_MIN_INTERVAL_SECONDS = 15 * 60;
/** Daily refresh cadence when the server gave no `refresh_after`. */
export const REFRESH_EVERY_SECONDS = 24 * 60 * 60;
const SERVER_TIMEOUT_MS = 10_000;
/** With no trial statement yet: the shortest time between two requests for one. */
export const TRIAL_RETRY_SECONDS = 60;
/** The statement names another host or account than the deployment has now: ask again this often until it matches. */
export const TRIAL_MOVED_RETRY_SECONDS = 15 * 60;
/** While there is no licence, the trial's dates are read again this often. */
export const TRIAL_RECHECK_SECONDS = 24 * 60 * 60;

/** Licence server answers that lock the app until the next successful activation or refresh. */
export const TERMINAL_SERVER_ERRORS: ReadonlySet<string> = new Set([
	"revoked",
	"expired",
	"payment_required",
	"invalid_token",
	"token_expired",
]);

/**
 * The server answer that locks, or null: applied to a new answer before it is
 * remembered, and to the remembered one when it is read. `token_expired` means
 * only that the token is older than the server accepts for refresh, which is
 * what a long outage leaves behind. From the vendor's server that is not a
 * verdict on the licence, so it counts as one more failed check-in.
 */
function terminalAnswer(env: LicenceEnv, error: string): string | null {
	if (!TERMINAL_SERVER_ERRORS.has(error)) return null;
	if (error === "token_expired" && usesVendorLicenceServer(env)) return null;
	return error;
}

type LicenceEnv = Pick<Env, "APP_URL"> & {
	LICENCE_SERVER_URL?: string;
	AUTH_STORE?: unknown;
};

/**
 * Development builds only: the check is off unless a test turned it on. Read
 * only behind `import.meta.env.DEV`, so a production build never consults it.
 */
let enforcedInDev = false;

/** Tests: run the check as a production build does. Does nothing outside a development build. */
export function setLicenceEnforcementForTests(on: boolean): void {
	enforcedInDev = on;
}

/** True in a development build with the check off. Always false in a production build. */
export function licenceCheckOff(): boolean {
	return import.meta.env.DEV && !enforcedInDev;
}

export function licenceServerUrl(env: LicenceEnv): string {
	const raw = env.LICENCE_SERVER_URL?.trim();
	if (raw) {
		try {
			const url = new URL(raw);
			if (url.protocol === "https:" || (url.protocol === "http:" && /^(localhost|127\.0\.0\.1)$/.test(url.hostname))) {
				return url.origin + url.pathname.replace(/\/+$/, "");
			}
		} catch {
			/* fall through */
		}
		console.warn("LICENCE_SERVER_URL is not an https URL; using the default.");
	}
	return DEFAULT_LICENCE_SERVER_URL;
}

/**
 * True when this deployment checks in with the vendor's licence server: no
 * `LICENCE_SERVER_URL`, or one that names it. Only then does an unreachable
 * server have no deadline (see the header).
 */
export function usesVendorLicenceServer(env: LicenceEnv): boolean {
	return licenceServerUrl(env) === DEFAULT_LICENCE_SERVER_URL;
}

// ── storage RPC ────────────────────────────────────────────────────

export interface LicenceRpc {
	getLicence(): Promise<LicenceRecord>;
	storeLicenceToken(token: string, refreshAfter: number | null): Promise<LicenceRecord | null>;
	recordLicenceFailure(serverStatus: string | null, serverReason: string | null): Promise<LicenceRecord | null>;
	clearLicenceToken(): Promise<LicenceRecord | null>;
	claimLicenceRefresh(minIntervalSeconds: number): Promise<boolean>;
	/** `attempt`: the id `recordTrialCheck` was given, so the check is noted as ended. */
	storeTrialToken(token: string, attempt?: string): Promise<LicenceRecord | null>;
	recordTrialCheck(attempt?: string): Promise<LicenceRecord | null>;
	finishTrialCheck(attempt: string): Promise<LicenceRecord | null>;
}

export function defaultLicenceRpc(env: LicenceEnv): LicenceRpc | null {
	const ns = env.AUTH_STORE as Partial<DurableObjectNamespace> | undefined;
	if (!ns || typeof ns.idFromName !== "function" || typeof ns.get !== "function") return null;
	const stub = ns.get(ns.idFromName("global")) as unknown as Partial<LicenceRpc>;
	return typeof stub?.getLicence === "function" ? (stub as LicenceRpc) : null;
}

export interface LicenceDeps {
	rpc?: LicenceRpc | null;
	/** Unix seconds. */
	now?: () => number;
	jwks?: Jwks;
	fetch?: typeof fetch;
	/** The host to bind to, when the caller has a trusted one (an admin's request). */
	host?: string | null;
}

const nowSeconds = () => Math.floor(Date.now() / 1000);

// ── deciding the state ─────────────────────────────────────────────

export interface LicenceState {
	status: LicenceStatus;
	locked: boolean;
	record: LicenceRecord | null;
	claims: LicenceClaims | null;
	verify: VerifyResult | null;
	/** The host the token was checked against. */
	host: string | null;
	/**
	 * The free trial's dates, when a statement signed for this deployment is
	 * stored. Read whether or not a licence is active; it decides the status
	 * only when there is no licence token.
	 */
	trial: TrialClaims | null;
	/**
	 * Unix seconds: when a token that is never refreshed again locks the app.
	 * Null when the app is already locked, and null with the vendor's licence
	 * server, where it never does.
	 */
	lockAt: number | null;
	/**
	 * Set when the deployment now answers on another host than the token is
	 * bound to: the token's own host. Not locked; the admin re-enters the key.
	 */
	movedFrom?: string;
}

/**
 * The host this deployment answers on: the deployment origin (`APP_URL`, or
 * the origin recorded from signed-in requests), else the host the token was
 * activated for. The fallback cannot widen anything: it only lets a
 * deployment whose origin is not known yet (a cron run on a fresh isolate)
 * verify the token it already holds.
 */
async function expectedHost(env: LicenceEnv, claims: LicenceClaims | null, deps: LicenceDeps): Promise<string | null> {
	if (deps.host) return normaliseHost(deps.host);
	const origin = await deploymentOrigin(env as Env);
	if (origin) {
		try {
			return normaliseHost(new URL(origin).hostname);
		} catch {
			/* fall through */
		}
	}
	return claims ? normaliseHost(claims.bind.host) : null;
}

/** Decode the claims without trusting them, only to find the bound host. */
function peekClaims(token: string): LicenceClaims | null {
	try {
		const payload = token.split(".")[1];
		if (!payload) return null;
		const json = atob(payload.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (payload.length % 4)) % 4));
		const c = JSON.parse(json) as LicenceClaims;
		return c && typeof c === "object" && c.bind && typeof c.bind.host === "string" ? c : null;
	} catch {
		return null;
	}
}

/**
 * The stored trial statement, when it is one the licence server signed for
 * this deployment. Anything else (none stored, a bad signature, another
 * deployment's) counts as no statement.
 */
async function readTrial(record: LicenceRecord | null, deps: LicenceDeps, now: number): Promise<{ claims: TrialClaims; ended: boolean } | null> {
	if (!record?.trialToken) return null;
	const check = await verifyTrialToken(record.trialToken, deps.jwks ?? LICENCE_JWKS, { deployment_id: record.deploymentId, now });
	if (check.state === "invalid" || !check.claims) return null;
	return { claims: check.claims, ended: check.state === "ended" };
}

export async function decideLicence(env: LicenceEnv, record: LicenceRecord | null, deps: LicenceDeps = {}): Promise<LicenceState> {
	const now = deps.now?.() ?? nowSeconds();
	const trial = await readTrial(record, deps, now);
	const base = { record, claims: null, verify: null, host: null, lockAt: null, trial: trial?.claims ?? null } as const;
	if (!record?.token) {
		if (import.meta.env.DEV && !enforcedInDev) return { ...base, status: "off", locked: false };
		// No licence: the trial decides. Without a statement the app is locked and keeps asking for one.
		if (!trial) return { ...base, status: "none", locked: true };
		return trial.ended ? { ...base, status: "trial_ended", locked: true } : { ...base, status: "trial", locked: false };
	}
	const host = await expectedHost(env, peekClaims(record.token), deps);
	const jwks = deps.jwks ?? LICENCE_JWKS;
	let verify = await verifyLicenceToken(record.token, jwks, { deployment_id: record.deploymentId, host: host ?? "", now });
	/**
	 * The deployment moved to another address (most often workers.dev to a
	 * custom domain: the newest sign-in origin wins). The token is still this
	 * deployment's (`deployment_id` matches) and still signed, only bound to
	 * the old host, and the app cannot re-bind it itself because the key is
	 * never stored. Accept it as bound to its own host and tell the admin to
	 * re-enter the key, which moves the licence without using another seat,
	 * instead of locking a working deployment the moment it gets a nicer URL.
	 */
	let movedFrom: string | null = null;
	if (verify.state === "invalid" && verify.reason === "host_mismatch" && verify.claims) {
		const bound = normaliseHost(verify.claims.bind.host);
		const again = await verifyLicenceToken(record.token, jwks, { deployment_id: record.deploymentId, host: bound, now });
		if (again.state !== "invalid") {
			verify = again;
			movedFrom = bound;
		}
	}
	// A token that only aged (signature and binding hold) means check-ins have
	// been failing. With the vendor's server that never locks; see the header.
	const noDeadline = usesVendorLicenceServer(env);
	const lockAt = verify.state !== "invalid" && verify.claims && !noDeadline ? verify.claims.exp + REFRESH_GRACE_SECONDS : null;
	let status: LicenceStatus =
		verify.state === "valid"
			? "active"
			: verify.state === "grace"
				? "grace"
				: verify.state === "expired"
					? noDeadline
						? "grace"
						: "expired"
					: "invalid";
	// The remembered answer goes through the same rule as a new one, so a
	// `token_expired` the vendor's server gave an earlier build (after a long
	// outage) stops locking once this build runs.
	const remembered = record.serverStatus ? terminalAnswer(env, record.serverStatus) : null;
	if (remembered) {
		status = remembered === "revoked" ? "revoked" : remembered === "invalid_token" ? "invalid" : "expired";
	}
	let locked = isLockedStatus(status);
	if (import.meta.env.DEV && !enforcedInDev) locked = false;
	return {
		...base,
		status,
		locked,
		claims: verify.claims ?? null,
		verify,
		host,
		// A deployment that is already locked has no lock ahead of it.
		lockAt: locked ? null : lockAt,
		...(movedFrom ? { movedFrom } : {}),
	};
}

// ── per-isolate cache ──────────────────────────────────────────────

interface CacheEntry {
	state: LicenceState;
	at: number;
}
const cache = new WeakMap<object, CacheEntry>();
const keyOf = (env: LicenceEnv): object => ((env.AUTH_STORE as object | undefined) ?? (env as object));

export function invalidateLicenceCache(env: LicenceEnv): void {
	cache.delete(keyOf(env));
}

/** Thrown when the licence row cannot be read. */
export class LicenceUnavailableError extends Error {
	constructor(cause: string) {
		super(`Licence state unavailable: ${cause}`);
		this.name = "LicenceUnavailableError";
	}
}

/**
 * The current state, cached per isolate for LICENCE_CACHE_MS. Throws
 * LicenceUnavailableError when storage fails with nothing cached: callers
 * fail closed (503), except the inbound handler, which never calls this. A
 * development build with the check off never throws: without storage it
 * reports `off`.
 */
export async function licenceState(env: LicenceEnv, deps: LicenceDeps = {}): Promise<LicenceState> {
	const now = Date.now();
	const key = keyOf(env);
	const hit = cache.get(key);
	if (hit && now - hit.at < LICENCE_CACHE_MS && !deps.host) return hit.state;
	const rpc = deps.rpc === undefined ? defaultLicenceRpc(env) : deps.rpc;
	if (!rpc) {
		if (import.meta.env.DEV && !enforcedInDev) return decideLicence(env, null, deps);
		throw new LicenceUnavailableError("no AuthDO binding");
	}
	let record: LicenceRecord;
	try {
		record = await rpc.getLicence();
	} catch (e) {
		if (hit) return hit.state;
		if (import.meta.env.DEV && !enforcedInDev) return decideLicence(env, null, deps);
		throw new LicenceUnavailableError((e as Error).message);
	}
	const state = await decideLicence(env, record, deps);
	if (!deps.host) cache.set(key, { state, at: now });
	return state;
}

/** True when the app is locked. Throws LicenceUnavailableError (fail closed). */
export async function isLicenceLocked(env: LicenceEnv, deps: LicenceDeps = {}): Promise<boolean> {
	if (import.meta.env.DEV && !enforcedInDev) return false;
	return (await licenceState(env, deps)).locked;
}

/**
 * For background work (alarm, cron, webhook drain): locked, or the state
 * cannot be read. Never throws. A read failure counts as locked so a broken
 * AuthDO never waves sends through; held work simply waits.
 */
export async function backgroundLocked(env: LicenceEnv, deps: LicenceDeps = {}): Promise<boolean> {
	try {
		return await isLicenceLocked(env, deps);
	} catch (e) {
		console.error((e as Error).message);
		return true;
	}
}

export function licenceView(state: LicenceState, now = nowSeconds()): LicenceView {
	const claims = state.claims;
	const exp = claims?.exp ?? null;
	const graceDaysLeft = state.status === "grace" && state.lockAt !== null ? Math.max(0, Math.ceil((state.lockAt - now) / 86_400)) : null;
	return {
		status: state.status,
		locked: state.locked,
		plan: claims?.plan ?? null,
		expiresAt: exp,
		lastRefreshAt: state.record?.lastRefreshAt ?? null,
		failureCount: state.record?.failureCount ?? 0,
		graceDaysLeft,
		lockAt: state.lockAt,
		trial: state.trial
			? { startedAt: state.trial.started_at, endsAt: state.trial.ends_at, daysLeft: Math.max(0, Math.ceil((state.trial.ends_at - now) / 86_400)) }
			: null,
		serverReason: state.record?.serverStatus
			? [state.record.serverStatus, state.record.serverReason].filter(Boolean).join(": ")
			: null,
		customerEmail: claims?.customer.email ?? null,
		instances: claims?.instances ?? null,
		...planFields(state),
		manageUrl: LICENCE_MANAGE_URL,
		deploymentId: state.record?.deploymentId ?? "",
		host: state.host ?? claims?.bind.host ?? null,
		movedFrom: state.movedFrom ?? null,
	};
}

/** Plan and limits for the view. Without a token there is no plan to show. */
function planFields(state: LicenceState): Pick<LicenceView, "planName" | "maxDomains" | "maxDeployments" | "upgradeAvailable"> {
	if (!state.claims) return { planName: null, maxDomains: null, maxDeployments: null, upgradeAvailable: false };
	const limits = planLimits(state.claims);
	return {
		planName: limits.plan,
		maxDomains: limits.max_domains,
		maxDeployments: limits.max_deployments,
		upgradeAvailable: limits.plan === "solo" && (state.status === "active" || state.status === "grace"),
	};
}

// ── talking to the licence server ──────────────────────────────────

export type ServerResult =
	| { ok: true; token: string; refreshAfter: number | null }
	| { ok: false; status: number; error: string; reason: string | null; body?: Record<string, unknown> | null };

async function callServer(env: LicenceEnv, path: string, body: unknown, deps: LicenceDeps): Promise<ServerResult & { raw?: unknown }> {
	const f = deps.fetch ?? fetch;
	let res: Response;
	try {
		res = await f(`${licenceServerUrl(env)}${path}`, {
			method: "POST",
			headers: { "content-type": "application/json", accept: "application/json" },
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(SERVER_TIMEOUT_MS),
		});
	} catch (e) {
		return { ok: false, status: 0, error: "unreachable", reason: (e as Error).name };
	}
	const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
	if (res.ok && json && typeof json.token === "string") {
		const refreshAfter = typeof json.refresh_after === "number" ? json.refresh_after : null;
		return { ok: true, token: json.token, refreshAfter };
	}
	if (res.ok && json && json.ok === true) return { ok: false, status: res.status, error: "ok", reason: null, raw: json };
	return {
		ok: false,
		status: res.status,
		error: typeof json?.error === "string" ? json.error : `http_${res.status}`,
		reason: typeof json?.reason === "string" ? json.reason : null,
		body: json,
	};
}

// ── the free trial ─────────────────────────────────────────────────

/**
 * - `started`: the licence server answered and its statement is stored.
 * - `kept`: a statement is already stored and nothing new was learned.
 * - `failed`: asked, and got no usable answer.
 * - `skipped`: not asked (too soon after the last request, or the deployment's address is not known yet).
 * - `licensed`: a licence token is stored; the trial does not matter.
 */
export type TrialOutcome = "started" | "kept" | "failed" | "skipped" | "licensed";

export interface TrialDeps extends LicenceDeps {
	/** Ask now, whatever the last request's time. */
	force?: boolean;
	/** The Cloudflare account id (tests). Defaults to the connected account. */
	cfAccount?: string | null;
	/**
	 * A run with no signed-in request behind it (the cron, the boot check). It
	 * keeps a trial that is on record up to date and never starts one: the 7
	 * days begin when someone first uses the deployment, not while it sits
	 * unopened after a deploy.
	 */
	background?: boolean;
	/** Waits between reads while another isolate's check is in flight (tests). */
	sleep?: (ms: number) => Promise<void>;
}

/** A check noted this recently may still be waiting for the licence server (its call times out after 10 s). */
const TRIAL_IN_FLIGHT_SECONDS = Math.ceil(SERVER_TIMEOUT_MS / 1000) + 2;
/** How long a request waits for that answer, and how often it looks. */
const TRIAL_WAIT_MS = 5_000;
const TRIAL_WAIT_STEP_MS = 250;

/** The deployment's own address: the recorded origin first, so every caller names the same host; else the caller's. */
async function trialHost(env: LicenceEnv, deps: LicenceDeps): Promise<string | null> {
	const origin = await deploymentOrigin(env as Env);
	if (origin) {
		try {
			return normaliseHost(new URL(origin).hostname);
		} catch {
			/* fall through */
		}
	}
	return deps.host ? normaliseHost(deps.host) : null;
}

/** The Cloudflare account this deployment runs in, as far as it knows: `CF_ACCOUNT_ID`, else the connected account. */
async function trialAccount(env: LicenceEnv): Promise<string | null> {
	const configured = (env as { CF_ACCOUNT_ID?: string }).CF_ACCOUNT_ID?.trim().toLowerCase();
	if (configured) return configured;
	return resolveConnectionAccountId(env as Env).catch(() => null);
}

function trialCheckDue(record: LicenceRecord, held: TrialClaims | null, host: string, cfAccount: string | null, now: number): boolean {
	const since = record.trialCheckedAt === null ? Number.POSITIVE_INFINITY : now - record.trialCheckedAt;
	if (!held) return since >= TRIAL_RETRY_SECONDS;
	// The server remembers a trial by address and account. Tell it when either is new.
	const moved = normaliseHost(held.bind.host) !== host || (cfAccount !== null && held.bind.cf_account !== cfAccount);
	return since >= (moved ? TRIAL_MOVED_RETRY_SECONDS : TRIAL_RECHECK_SECONDS);
}

/**
 * Make sure this deployment's free trial is on record: ask the licence server
 * to start it, or to say again when it started, and store the signed answer.
 * Does nothing while a licence token is stored. Cheap to call often: it asks
 * only when there is no statement yet (at most once a minute), when the
 * deployment's address or Cloudflare account changed, or once a day. A
 * `background` run never starts a trial. Never throws.
 */
export function ensureTrial(env: LicenceEnv, deps: TrialDeps = {}): Promise<TrialOutcome> {
	if (import.meta.env.DEV && !enforcedInDev) return Promise.resolve("skipped");
	return sharedTrialCheck(env, deps, true);
}

/**
 * One check at a time per isolate: the first page of a fresh deployment fires
 * many API calls at once, and they all wait for the same answer. The check a
 * caller joins may have been unable to ask (the boot check and the cron start
 * no trial, and know no host until an origin is recorded). A request, which
 * knows its host, then asks once itself, instead of taking "skipped" for an
 * answer.
 */
function sharedTrialCheck(env: LicenceEnv, deps: TrialDeps, mayAskAgain: boolean): Promise<TrialOutcome> {
	const key = keyOf(env);
	const running = trialInFlight.get(key);
	if (running) {
		return running.then((outcome) => (outcome === "skipped" && deps.host && mayAskAgain ? sharedTrialCheck(env, deps, false) : outcome));
	}
	const run = checkTrial(env, deps).finally(() => trialInFlight.delete(key));
	trialInFlight.set(key, run);
	return run;
}

const trialInFlight = new WeakMap<object, Promise<TrialOutcome>>();

/**
 * Whether no trial check is still running: the latest one has a row (migration
 * 0033; the store writes none while it runs an earlier build), and no check
 * that started within TRIAL_IN_FLIGHT_SECONDS is still open. One check failing
 * does not end another that is still waiting for the server, and a check from
 * a Worker isolate on an earlier build stays open until that time is up.
 */
function trialCheckEnded(record: LicenceRecord, now: number): boolean {
	if (!record.trialCheckTracked) return false;
	return record.trialCheckOpenSince === null || now - record.trialCheckOpenSince >= TRIAL_IN_FLIGHT_SECONDS;
}

/**
 * Read the store until another isolate's trial check has stored its answer,
 * for up to TRIAL_WAIT_MS. Stops as soon as no check is running any more.
 */
async function waitForTrial(rpc: LicenceRpc, deps: TrialDeps): Promise<TrialOutcome> {
	const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
	for (let waited = 0; waited < TRIAL_WAIT_MS; waited += TRIAL_WAIT_STEP_MS) {
		await sleep(TRIAL_WAIT_STEP_MS);
		const record = await rpc.getLicence();
		const now = deps.now?.() ?? nowSeconds();
		if (record.token) return "licensed";
		if (await readTrial(record, deps, now)) return "kept";
		if (trialCheckEnded(record, now)) return "skipped";
	}
	return "skipped";
}

/** Note that this isolate's trial check ended with no usable answer, so nobody waits for it. Never throws. */
async function finishTrialCheck(rpc: LicenceRpc, attempt: string): Promise<void> {
	try {
		await rpc.finishTrialCheck(attempt);
	} catch (e) {
		console.error("trial: could not note the check's end:", (e as Error).message);
	}
}

async function checkTrial(env: LicenceEnv, deps: TrialDeps): Promise<TrialOutcome> {
	try {
		const rpc = deps.rpc === undefined ? defaultLicenceRpc(env) : deps.rpc;
		if (!rpc) return "skipped";
		const record = await rpc.getLicence();
		if (record.token) return "licensed";
		const now = deps.now?.() ?? nowSeconds();
		const held = await readTrial(record, deps, now);
		const none: TrialOutcome = held ? "kept" : "skipped";
		// Only a signed-in request starts a trial.
		if (!held && deps.background) return none;
		if (!held && !deps.force && record.trialCheckedAt !== null && now - record.trialCheckedAt < TRIAL_RETRY_SECONDS) {
			// Asked a moment ago. If that was another isolate a few seconds ago,
			// its call may still be running: on a fresh deployment's first page,
			// a request waits for the answer rather than lock the page. Once no
			// check is running (they failed: an answer would have been a
			// statement) there is nothing to wait for.
			if (deps.host && now - record.trialCheckedAt < TRIAL_IN_FLIGHT_SECONDS && !trialCheckEnded(record, now)) {
				return waitForTrial(rpc, deps);
			}
			// The common case on a locked deployment: nothing to do.
			return none;
		}
		const host = await trialHost(env, deps);
		if (!host) return none;
		const account = deps.cfAccount !== undefined ? deps.cfAccount : await trialAccount(env);
		const cfAccount = account && /^[a-f0-9]{32}$/.test(account) ? account : null;
		if (!deps.force && !trialCheckDue(record, held?.claims ?? null, host, cfAccount, now)) return none;
		// Noted before the call. A request in another isolate that comes in
		// while this call runs waits for its answer (waitForTrial). Isolates that
		// find the check due at the very same moment may each ask once; the
		// server gives them all the same dates. Each check has its own attempt
		// id: storing the answer ends it, and every other way out ends it too,
		// so nobody waits for a check that already failed.
		const attempt = crypto.randomUUID();
		await rpc.recordTrialCheck(attempt);
		let stored = false;
		try {
			const result = await callServer(
				env,
				"/v1/trial/start",
				{ deployment_id: record.deploymentId, host, cf_account: cfAccount, app_version: APP_VERSION },
				deps,
			);
			if (!result.ok) {
				console.warn(`trial check failed: ${result.error}${result.reason ? ` (${result.reason})` : ""}`);
				return held ? "kept" : "failed";
			}
			// Refuse a statement this deployment would itself reject, before storing it.
			const check = await verifyTrialToken(result.token, deps.jwks ?? LICENCE_JWKS, { deployment_id: record.deploymentId, now });
			if (check.state === "invalid") {
				console.error(`trial: the server's statement failed verification (${check.reason ?? "invalid"})`);
				return held ? "kept" : "failed";
			}
			await rpc.storeTrialToken(result.token, attempt);
			stored = true;
		} finally {
			if (!stored) await finishTrialCheck(rpc, attempt);
		}
		invalidateLicenceCache(env);
		return "started";
	} catch (e) {
		console.error("trial check failed:", (e as Error).message);
		return "failed";
	}
}

/** Messages for the activation form. Never echo the key. */
export function activationMessage(error: string, status: number): string {
	switch (error) {
		case "invalid_licence_key":
			return "That licence key wasn't recognised. Check it and try again.";
		case "activation_limit_reached":
			return "This licence is active on another deployment. Deactivate it there, or move it here.";
		case "takeover_cooldown":
			return "This licence moved to another deployment less than 24 hours ago. Deactivate it there, or try again later.";
		case "not_upgradable":
			return "This licence already covers unlimited domains.";
		case "already_upgraded":
			return "This licence is already Unlimited. Click Check now to pick up the change.";
		case "upgrades_unavailable":
			return "Upgrades aren't available right now. Try again later.";
		case "licence_not_active":
			return "This licence isn't active.";
		case "licence_pending":
			return "The purchase is still being processed. Try again in a minute.";
		case "licence_inactive":
		case "payment_required":
			return "This licence isn't active.";
		case "expired":
			return "This licence has expired.";
		case "revoked":
			return "This licence has been revoked.";
		case "licence_mismatch":
			return "That key belongs to a different product.";
		case "rate_limited":
			return "Too many attempts. Wait a minute and try again.";
		case "invalid_request":
			return "The licence server refused the request. Check the key and this deployment's address.";
		case "unreachable":
			return "Couldn't reach the licence server. Try again shortly.";
		default:
			return status >= 500 ? "The licence server is having trouble. Try again shortly." : "Activation failed.";
	}
}

export interface ActivateInput {
	licenceKey: string;
	/** Hostname the admin is using (from their signed-in request). */
	host: string;
	cfAccount: string | null;
	appVersion: string | null;
	/** Move the licence here: the licence server frees the deployment that holds it. */
	takeover?: boolean;
}

export type ActivateResult =
	| { ok: true; state: LicenceState }
	| { ok: false; status: number; error: string; message: string; inUse?: LicenceInUse };

/** The licence server's 409 body, reshaped. Only masked hosts ever arrive here. */
function inUseFrom(body: Record<string, unknown> | null | undefined, message: string): LicenceInUse {
	const active = Array.isArray(body?.active) ? (body!.active as Record<string, unknown>[]) : [];
	return {
		code: "activation_limit_reached",
		error: message,
		maxDeployments: typeof body?.max_deployments === "number" ? body.max_deployments : null,
		active: active
			.filter((a) => a && typeof a.host_hint === "string")
			.slice(0, 10)
			.map((a) => ({
				hostHint: String(a.host_hint).slice(0, 253),
				lastSeenAt: typeof a.last_seen_at === "number" ? a.last_seen_at : 0,
				stale: a.stale === true,
			})),
	};
}

/**
 * Activate: exchange the key for a token. The key is used for this one call
 * and never stored or logged.
 */
export async function activateLicence(env: LicenceEnv, input: ActivateInput, deps: LicenceDeps = {}): Promise<ActivateResult> {
	const rpc = deps.rpc === undefined ? defaultLicenceRpc(env) : deps.rpc;
	if (!rpc) return { ok: false, status: 503, error: "unavailable", message: "Licence storage is unavailable." };
	const record = await rpc.getLicence();
	const host = normaliseHost(input.host);
	const result = await callServer(
		env,
		"/v1/licence/activate",
		{
			licence_key: input.licenceKey,
			deployment_id: record.deploymentId,
			host,
			cf_account: input.cfAccount && /^[a-f0-9]{32}$/.test(input.cfAccount) ? input.cfAccount : null,
			app_version: input.appVersion,
			...(input.takeover ? { takeover: true } : {}),
		},
		deps,
	);
	if (!result.ok) {
		const status =
			result.status === 409 || result.status === 422 || result.status === 429 ? 422 : result.status >= 500 || result.status === 0 ? 502 : 400;
		const message = activationMessage(result.error, result.status);
		const inUse = result.error === "activation_limit_reached" ? inUseFrom(result.body, message) : undefined;
		return { ok: false, status, error: result.error, message, ...(inUse ? { inUse } : {}) };
	}
	// Refuse a token this deployment would itself reject, before storing it.
	const check = await verifyLicenceToken(result.token, deps.jwks ?? LICENCE_JWKS, {
		deployment_id: record.deploymentId,
		host,
		now: deps.now?.() ?? nowSeconds(),
	});
	if (check.state !== "valid") {
		console.error(`licence: the server's token failed verification (${check.reason ?? check.state})`);
		return { ok: false, status: 502, error: "bad_token", message: "The licence server returned a token this app can't verify. Update the app, or contact support." };
	}
	const stored = await rpc.storeLicenceToken(result.token, result.refreshAfter);
	invalidateLicenceCache(env);
	return { ok: true, state: await decideLicence(env, stored, { ...deps, host }) };
}

export type RefreshOutcome = "refreshed" | "failed" | "terminal" | "skipped" | "no_token";

/**
 * Refresh the token. On success the new token replaces the old. On failure
 * the old token is kept and the failure count goes up; a terminal answer
 * (see `terminalAnswer`) is remembered and locks the app.
 */
export async function refreshLicence(env: LicenceEnv, deps: LicenceDeps & { force?: boolean } = {}): Promise<RefreshOutcome> {
	const rpc = deps.rpc === undefined ? defaultLicenceRpc(env) : deps.rpc;
	if (!rpc) return "skipped";
	const record = await rpc.getLicence();
	if (!record.token) return "no_token";
	if (!deps.force && !(await rpc.claimLicenceRefresh(REFRESH_MIN_INTERVAL_SECONDS))) return "skipped";
	// The version lets the vendor see which releases deployments run.
	const result = await callServer(env, "/v1/licence/refresh", { token: record.token, app_version: APP_VERSION }, deps);
	if (result.ok) {
		await rpc.storeLicenceToken(result.token, result.refreshAfter);
		invalidateLicenceCache(env);
		return "refreshed";
	}
	const terminal = terminalAnswer(env, result.error);
	await rpc.recordLicenceFailure(terminal, terminal ? result.reason : null);
	invalidateLicenceCache(env);
	console.warn(`licence refresh failed: ${result.error}${result.reason ? ` (${result.reason})` : ""}`);
	return terminal ? "terminal" : "failed";
}

/** Due for a refresh: past `refresh_after`, or a day since the last success. */
export function refreshDue(record: LicenceRecord, now = nowSeconds()): boolean {
	if (!record.token) return false;
	if (record.refreshAfter !== null) return now >= record.refreshAfter;
	return record.lastRefreshAt === null || now - record.lastRefreshAt >= REFRESH_EVERY_SECONDS;
}

/**
 * The cron tick and the boot check: refresh when due, or, with no licence,
 * keep the free trial on record. Never throws. The AuthDO claim keeps every
 * isolate from calling at once.
 */
export async function maybeRefreshLicence(env: LicenceEnv, deps: LicenceDeps = {}): Promise<RefreshOutcome> {
	try {
		const rpc = deps.rpc === undefined ? defaultLicenceRpc(env) : deps.rpc;
		if (!rpc) return "skipped";
		const record = await rpc.getLicence();
		if (!record.token) {
			// No licence: keep the free trial's dates on record instead. Never
			// starts one: that takes a signed-in request.
			await ensureTrial(env, { ...deps, rpc, background: true });
			return "no_token";
		}
		if (!refreshDue(record, deps.now?.() ?? nowSeconds())) return "skipped";
		return await refreshLicence(env, { ...deps, rpc });
	} catch (e) {
		console.error("licence refresh check failed:", (e as Error).message);
		return "failed";
	}
}

let bootChecked = new WeakSet<object>();

/** Once per isolate: start a refresh when the token is due. Off the request path. */
export function bootLicenceCheck(env: LicenceEnv, waitUntil: (p: Promise<unknown>) => void, deps: LicenceDeps = {}): void {
	const key = keyOf(env);
	if (bootChecked.has(key)) return;
	bootChecked.add(key);
	waitUntil(maybeRefreshLicence(env, deps));
}

/** Tests. */
export function resetLicenceBootCheck(): void {
	bootChecked = new WeakSet<object>();
}

export type DeactivateResult = { ok: true } | { ok: false; status: number; error: string; message: string };

/**
 * Deactivate: free this deployment's slot at the licence server, then drop
 * the token. Needs the key again (the server identifies the licence by it);
 * the key is not stored.
 */
export async function deactivateLicence(env: LicenceEnv, licenceKey: string, deps: LicenceDeps = {}): Promise<DeactivateResult> {
	const rpc = deps.rpc === undefined ? defaultLicenceRpc(env) : deps.rpc;
	if (!rpc) return { ok: false, status: 503, error: "unavailable", message: "Licence storage is unavailable." };
	const record = await rpc.getLicence();
	const result = await callServer(env, "/v1/licence/deactivate", { licence_key: licenceKey, deployment_id: record.deploymentId }, deps);
	if (!result.ok && result.error !== "ok") {
		return { ok: false, status: result.status >= 500 || result.status === 0 ? 502 : 400, error: result.error, message: activationMessage(result.error, result.status) };
	}
	await rpc.clearLicenceToken();
	invalidateLicenceCache(env);
	return { ok: true };
}

export type UpgradeResult = { ok: true; checkoutUrl: string } | { ok: false; status: number; error: string; message: string };

/**
 * Start the Solo → Unlimited upgrade: the licence server checks this
 * deployment's token and answers with a single-use Dodo checkout URL that
 * returns to `returnUrl` (on this deployment's host only; the server ignores
 * anything else). The upgrade lands when Dodo's payment webhook does; the
 * Licence page then refreshes the token to pick it up.
 */
export async function startLicenceUpgrade(
	env: LicenceEnv,
	urls: { returnUrl: string; cancelUrl: string },
	deps: LicenceDeps = {},
): Promise<UpgradeResult> {
	const rpc = deps.rpc === undefined ? defaultLicenceRpc(env) : deps.rpc;
	if (!rpc) return { ok: false, status: 503, error: "unavailable", message: "Licence storage is unavailable." };
	const record = await rpc.getLicence();
	if (!record.token) return { ok: false, status: 400, error: "no_token", message: "Activate a licence first." };
	const f = deps.fetch ?? fetch;
	let res: Response;
	try {
		res = await f(`${licenceServerUrl(env)}/v1/licence/upgrade-checkout`, {
			method: "POST",
			headers: { "content-type": "application/json", accept: "application/json" },
			body: JSON.stringify({ token: record.token, return_url: urls.returnUrl, cancel_url: urls.cancelUrl }),
			signal: AbortSignal.timeout(SERVER_TIMEOUT_MS),
		});
	} catch {
		return { ok: false, status: 502, error: "unreachable", message: activationMessage("unreachable", 0) };
	}
	const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
	const url = typeof json?.checkout_url === "string" ? json.checkout_url : null;
	if (res.ok && url && /^https:\/\//.test(url)) return { ok: true, checkoutUrl: url };
	const error = typeof json?.error === "string" ? json.error : `http_${res.status}`;
	if (terminalAnswer(env, error)) {
		// Same answer refresh would give: remember it so the app shows the real state.
		await rpc.recordLicenceFailure(error, typeof json?.reason === "string" ? json.reason : null);
		invalidateLicenceCache(env);
	}
	return { ok: false, status: res.status >= 500 ? 502 : 400, error, message: activationMessage(error, res.status) };
}

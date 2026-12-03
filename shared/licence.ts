/**
 * Licence status as the API reports it and the UI shows it. Pure: no
 * storage, no network. The server side is `workers/lib/licence.ts`.
 *
 * A deployment starts on a free trial (TRIAL_DAYS days, counted by the
 * licence server) and needs a licence after it.
 *
 * Licences are one-time purchases. The token is still short-lived (30 days)
 * and refreshed daily, but `exp` is never tied to a billing period, so there
 * is nothing to "renew": the token stays valid as long as refresh succeeds.
 */

export type PlanName = "solo" | "unlimited";

export interface LicenceDomainUsage {
	/** Configured domains, oldest first. */
	configured: string[];
	/** Past the plan's limit: they still receive mail, but can't send. */
	notCovered: string[];
}

/** What the activate endpoint answers when the licence is in use elsewhere. */
export interface LicenceInUse {
	code: "activation_limit_reached";
	error: string;
	maxDeployments: number | null;
	/** Masked hosts of the deployments holding the licence. */
	active: { hostHint: string; lastSeenAt: number; stale: boolean }[];
}

/** Where the app stands. */
export type LicenceStatus =
	/** A development build (the local dev server) with no licence: the check is off. Never reported by a deployed Worker. */
	| "off"
	/**
	 * No licence, and no free trial on record: the licence server has not yet
	 * answered this deployment's request to start one. Locked; the app keeps asking.
	 */
	| "none"
	/** No licence yet; the 7-day free trial is running. Not locked. */
	| "trial"
	/** No licence, and the free trial is over. Locked until a licence is activated. */
	| "trial_ended"
	| "active"
	/**
	 * The token is past `exp` because the daily check-in has been failing. Not
	 * locked. With the vendor's licence server this has no deadline (`lockAt`
	 * is null): a server that cannot be reached never locks an activated
	 * deployment. With another `LICENCE_SERVER_URL` it lasts 7 days.
	 */
	| "grace"
	/** The licence itself expired, or (with another `LICENCE_SERVER_URL`) the token is past the 7-day grace: re-activate with the key. */
	| "expired"
	/** Signature, binding or claims failed. */
	| "invalid"
	/** The licence server revoked it (refund, lost dispute, deactivation, key replaced). */
	| "revoked";

/** Statuses that lock the app. */
export const LOCKED_STATUSES: ReadonlySet<LicenceStatus> = new Set(["none", "trial_ended", "expired", "invalid", "revoked"]);

/** Length of the free trial, for copy. The dates themselves come signed from the licence server. */
export const TRIAL_DAYS = 7;

/** The free trial's dates, as the licence server signed them. */
export interface LicenceTrial {
	/** Unix seconds. */
	startedAt: number;
	/** Unix seconds. Without a licence the app locks from this moment. */
	endsAt: number;
	/** Whole days left, rounded up; 0 once it has ended. */
	daysLeft: number;
}

export function isLockedStatus(status: LicenceStatus): boolean {
	return LOCKED_STATUSES.has(status);
}

export interface LicenceView {
	status: LicenceStatus;
	locked: boolean;
	plan: string | null;
	/** Unix seconds. When the current token stops being valid without a refresh. */
	expiresAt: number | null;
	/** Unix seconds; the last successful refresh or activation. */
	lastRefreshAt: number | null;
	/** Refreshes that failed in a row since the last success. */
	failureCount: number;
	/** Whole days left before a `grace` deployment locks. Null when it has no deadline (see `lockAt`). */
	graceDaysLeft: number | null;
	/**
	 * Unix seconds. When the app locks if every check-in from now on fails.
	 * Null when it never does: the deployment checks in with the vendor's
	 * licence server, which may be unreachable for any length of time. Also
	 * null while the app is locked.
	 */
	lockAt: number | null;
	/**
	 * This deployment's free trial, when the licence server has stated its
	 * dates. Null until then. Still reported once a licence is active, so the
	 * app can say what deactivating would leave.
	 */
	trial: LicenceTrial | null;
	/** Why the licence server last refused, when it did (e.g. `revoked`). */
	serverReason: string | null;
	customerEmail: string | null;
	/** Activation limit, for display only. */
	instances: number | null;
	/**
	 * "solo" or "unlimited", from the token's limits. A token from before plans
	 * existed reads as "unlimited". Null without a token.
	 */
	planName: PlanName | null;
	/** Mail domains the plan covers; null = unlimited. */
	maxDomains: number | null;
	/** Deployments the licence may run at once. */
	maxDeployments: number | null;
	/** Configured domains against the plan (admins only, filled by the route). */
	domains?: LicenceDomainUsage;
	/** An upgrade to Unlimited can be bought from this deployment. */
	upgradeAvailable: boolean;
	/** Where the customer manages the purchase. */
	manageUrl: string;
	deploymentId: string;
	host: string | null;
	/**
	 * The host the licence is registered to, when the deployment has since
	 * moved (e.g. to a custom domain). The app keeps working; re-entering the
	 * key moves the licence to `host` without using another deployment.
	 */
	movedFrom: string | null;
}

/** The error the API answers while the app is locked. */
export const LICENCE_REQUIRED_CODE = "licence_required";

export const LICENCE_REQUIRED_MESSAGE = "This deployment needs an active licence. An administrator can activate it.";
export const TRIAL_ENDED_MESSAGE = "This deployment's free trial has ended. An administrator can activate a licence.";

/** Licence keys are opaque strings from Dodo; bound only to keep requests sane. */
export function normaliseLicenceKey(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const key = raw.trim();
	if (key.length < 8 || key.length > 256 || /\s/.test(key)) return null;
	return key;
}

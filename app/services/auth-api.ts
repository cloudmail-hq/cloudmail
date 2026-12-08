/**
 * Typed client for the built-in auth endpoints (`/api/auth/*`).
 *
 * The shapes mirror `docs/auth-contract.md` and `workers/auth/types.ts`. They are
 * restated here rather than imported so the browser bundle never reaches into
 * Worker modules.
 *
 * These calls go through the shared `request()`, but the global 401 redirect
 * only fires for `/api/v1/*`: a wrong password on `/api/auth/login` is also a
 * 401, and must surface as a form error, not a navigation.
 */

import type { TokenScope } from "../../shared/token-scopes";
import { describeAuthError } from "~/lib/auth-helpers";
import { ApiError, request } from "./api";
import type { AcceptedPasskeys } from "~/lib/passkeys";

/** Human copy for anything an auth call rejected with. */
export function authErrorMessage(error: unknown, fallback: string): string {
	if (error instanceof ApiError) return describeAuthError(error.status, error.body, fallback);
	if (error instanceof DOMException && error.name === "AbortError") {
		return "The request timed out. Try again.";
	}
	if (error instanceof TypeError) return describeAuthError(0, undefined, fallback);
	return fallback;
}

/** The `code` an auth endpoint answered with, if any. */
export function authErrorCode(error: unknown): string | undefined {
	return error instanceof ApiError && typeof error.body.code === "string"
		? error.body.code
		: undefined;
}

/**
 * A `reauth_required` that a password will not satisfy: the account has a
 * second factor, and changing its factors needs a passkey or an app code.
 */
export function needsSecondFactorStepUp(error: unknown): boolean {
	return error instanceof ApiError && error.body.code === "reauth_required" && error.body.secondFactor === true;
}

export type AuthMode = "password" | "access";
export type InviteRole = "admin" | "member";

export interface PublicUser {
	id: string;
	email: string;
	name: string;
	isOwner: boolean;
	totpEnabled: boolean;
	isAdmin: boolean;
}

export interface AuthState {
	mode: AuthMode;
	setupRequired: boolean;
	authenticated: boolean;
	user: PublicUser | null;
	turnstileSiteKey: string | null;
	setupTokenConfigured: boolean;
	/** Whether `/forgot` can email a reset link (a sender address is configured). */
	passwordResetByEmail: boolean;
}

export interface AuthUser {
	id: string;
	email: string;
	name: string;
	isOwner: boolean;
	disabled: boolean;
	totpEnabled: boolean;
	/** Has at least one passkey, which also makes password sign-ins two-step. */
	hasPasskey?: boolean;
	createdAt: number;
	lastLoginAt: number | null;
	passwordChangedAt: number | null;
}

export interface AdminUser extends AuthUser {
	isAdmin: boolean;
}

export interface SessionInfo {
	id: string;
	userId: string;
	createdAt: number;
	lastSeenAt: number;
	expiresAt: number;
	ip: string | null;
	userAgent: string | null;
	current: boolean;
}

export interface ApiTokenInfo {
	id: string;
	userId: string;
	name: string;
	createdAt: number;
	lastUsedAt: number | null;
	lastUsedIp: string | null;
	expiresAt: number | null;
	/** null = acts with the user's full access (every token from before scopes). */
	scopes: TokenScope[] | null;
	/** null = every mailbox the user can reach. */
	mailboxes: string[] | null;
	parentId: string | null;
}

/** A password a phone's mail app signs in to one mailbox with. */
export interface AppPasswordInfo {
	/** Public id: the first 8 characters of the password. */
	id: string;
	userId: string;
	name: string;
	/** The one mailbox it reaches. */
	mailbox: string;
	createdAt: number;
	lastUsedAt: number | null;
	lastUsedIp: string | null;
	/** What the mail app last called itself. */
	lastDevice: string | null;
}

/** Deployment-wide sign-in rules an administrator sets. */
export interface SecurityPolicy {
	requireMfa: boolean;
	/** Off stops every app password from working, existing ones included. */
	allowAppPasswords: boolean;
}

/** IMAP for desktop mail apps (Settings → Users & invites → Mail apps). */
export interface ImapBridgeSettings {
	enabled: boolean;
	hasKey: boolean;
	keyCreatedAt: number | null;
	/** The host name mail apps connect to. */
	host: string | null;
	port: number;
	updatedAt: number | null;
	/** Only in the answer that made a new key; never shown again. */
	key?: string;
}

/** An MCP client the user approved through OAuth ("Connected apps"). */
export interface OAuthGrantInfo {
	id: string;
	userId: string;
	clientId: string;
	clientName: string;
	redirectHost: string;
	createdAt: number;
	lastUsedAt: number | null;
	/** Trusted to send without approval on mailboxes set to send automatically. */
	sendAuto?: boolean;
}

export type InviteMailboxRole = "viewer" | "agent" | "manager" | "owner";

export interface InviteInfo {
	id: string;
	email: string;
	role: InviteRole;
	mailboxes: string[];
	/** Each mailbox with the role it is granted at. Older servers omit it (owner). */
	access?: { id: string; role: InviteMailboxRole }[];
	createdBy: string | null;
	createdAt: number;
	expiresAt: number;
}

export type LoginResult =
	| { status: "ok"; user: PublicUser }
	| {
			status: "mfa_required";
			challenge: string;
			/** The account has a passkey that can be the second step. */
			passkeys?: boolean;
			/** The account has an authenticator app. Absent from older servers: treat as true. */
			totp?: boolean;
	  };

/** What protects the signed-in account (`GET /api/auth/2fa`). */
export interface TwoFactorStatus {
	/** An authenticator app or a passkey: password sign-ins take a second step. */
	enabled: boolean;
	totpEnabled: boolean;
	passkeys: number;
	recoveryCodesLeft: number;
	/** Some codes are the older, shorter kind: worth making a new set. */
	recoveryCodesOutdated?: boolean;
	/** Too many wrong codes: app codes are refused until a passkey or recovery code signs in. */
	totpSuspended: boolean;
}

/** A browser that skips the second step after the password ("Trust this browser for 30 days"). */
export interface TrustedBrowserInfo {
	id: string;
	createdAt: number;
	lastUsedAt: number | null;
	expiresAt: number;
	ip: string | null;
	userAgent: string | null;
	/** This browser. */
	current: boolean;
}

export interface PasskeyInfo {
	id: string;
	userId: string;
	name: string;
	createdAt: number;
	lastUsedAt: number | null;
	deviceType: "singleDevice" | "multiDevice";
	backedUp: boolean;
	transports: string[];
	aaguid: string;
}

/**
 * WebAuthn options and responses are passed through as opaque JSON: the
 * browser library (`@simplewebauthn/browser`) owns their shape, and only this
 * module and the Worker touch them.
 */
type WebAuthnJSON = Record<string, unknown>;

/** How to re-confirm before adding a passkey. */
export type ReauthInput = { password: string } | { code: string } | { response: WebAuthnJSON };

export interface CredentialsInput {
	email: string;
	password: string;
	turnstileToken?: string;
}

function json(method: string, body?: unknown, signal?: AbortSignal): RequestInit {
	return {
		method,
		signal,
		body: body === undefined ? undefined : JSON.stringify(body),
	};
}

const enc = encodeURIComponent;

const authApi = {
	// ---------------------------------------------------------------- public
	getState: (opts?: { signal?: AbortSignal }) =>
		request<AuthState>("/api/auth/state", { method: "GET", signal: opts?.signal }),

	setup: (input: {
		setupToken: string;
		email: string;
		name: string;
		password: string;
		turnstileToken?: string;
		/** Whether new mailboxes start with open/click tracking on. */
		trackingDefault?: boolean;
	}) => request<{ status: "ok"; user: PublicUser }>("/api/auth/setup", json("POST", input)),

	login: (input: CredentialsInput) =>
		request<LoginResult>("/api/auth/login", json("POST", input)),

	loginMfa: (input: { challenge: string; code: string; trustBrowser?: boolean }) =>
		request<{ status: "ok"; user: PublicUser }>("/api/auth/login/mfa", json("POST", input)),

	logout: () => request<void>("/api/auth/logout", json("POST")),

	getInvite: (token: string, opts?: { signal?: AbortSignal }) =>
		request<{ email: string; role: InviteRole; expiresAt: number }>(
			`/api/auth/invites/${enc(token)}`,
			{ method: "GET", signal: opts?.signal },
		),

	acceptInvite: (input: {
		token: string;
		name: string;
		password: string;
		turnstileToken?: string;
	}) => request<{ status: "ok"; user: PublicUser }>("/api/auth/invites/accept", json("POST", input)),

	getReset: (token: string, opts?: { signal?: AbortSignal }) =>
		request<{ email: string }>(`/api/auth/reset/${enc(token)}`, {
			method: "GET",
			signal: opts?.signal,
		}),

	resetPassword: (input: { token: string; password: string }) =>
		request<void>("/api/auth/reset", json("POST", input)),

	passkeyLoginOptions: () =>
		request<{ options: WebAuthnJSON }>("/api/auth/passkeys/login/options", json("POST", {})),

	passkeyLoginVerify: (input: { response: WebAuthnJSON }) =>
		request<{ status: "ok"; user: PublicUser }>("/api/auth/passkeys/login/verify", json("POST", input)),

	passkeyMfaOptions: (input: { challenge: string }) =>
		request<{ options: WebAuthnJSON }>("/api/auth/passkeys/mfa/options", json("POST", input)),

	passkeyMfaVerify: (input: { challenge: string; response: WebAuthnJSON; trustBrowser?: boolean }) =>
		request<{ status: "ok"; user: PublicUser }>("/api/auth/passkeys/mfa/verify", json("POST", input)),

	forgotPassword: (input:{ email: string; turnstileToken?: string }) =>
		request<{ status: "accepted"; message: string }>("/api/auth/password/forgot", json("POST", input)),

	recover: (input: { setupToken: string; password: string }) =>
		request<void>("/api/auth/recover", json("POST", input)),

	// --------------------------------------------------------- authenticated
	updateProfile: (input: { name: string }) =>
		request<{ user: PublicUser }>("/api/auth/profile", json("PATCH", input)),

	changePassword: (input: { currentPassword: string; newPassword: string }) =>
		request<void>("/api/auth/password", json("POST", input)),

	listSessions: (opts?: { signal?: AbortSignal }) =>
		request<{ sessions: SessionInfo[] }>("/api/auth/sessions", {
			method: "GET",
			signal: opts?.signal,
		}),

	revokeSession: (id: string) =>
		request<void>(`/api/auth/sessions/${enc(id)}`, json("DELETE")),

	revokeOtherSessions: () =>
		request<{ revoked: number }>("/api/auth/sessions/revoke-others", json("POST")),

	listTrustedBrowsers: (opts?: { signal?: AbortSignal }) =>
		request<{ browsers: TrustedBrowserInfo[] }>("/api/auth/trusted-browsers", { method: "GET", signal: opts?.signal }),

	revokeTrustedBrowser: (id: string) =>
		request<void>(`/api/auth/trusted-browsers/${enc(id)}`, json("DELETE")),

	revokeAllTrustedBrowsers: () =>
		request<{ revoked: number }>("/api/auth/trusted-browsers/revoke-all", json("POST")),

	/** `password` only for an account with no second factor yet; others step up first. */
	setupTotp: (input: { password?: string }) =>
		request<{ secret: string; otpauthUrl: string }>("/api/auth/2fa/setup", json("POST", input)),

	getTwoFactor: (opts?: { signal?: AbortSignal }) =>
		request<TwoFactorStatus>("/api/auth/2fa", { method: "GET", signal: opts?.signal }),

	enableTotp: (input: { code: string }) =>
		request<{ recoveryCodes: string[]; recoveryCodesKept?: boolean }>("/api/auth/2fa/enable", json("POST", input)),

	disableTotp: (input: { password: string; code: string }) =>
		request<void>("/api/auth/2fa/disable", json("POST", input)),

	/** Needs a recent second factor (`POST /api/auth/passkeys/reauth`), not a password. */
	regenerateRecoveryCodes: (input: { password?: string } = {}) =>
		request<{ recoveryCodes: string[] }>("/api/auth/2fa/recovery-codes", json("POST", input)),

	listTokens: (opts?: { signal?: AbortSignal }) =>
		request<{ tokens: ApiTokenInfo[] }>("/api/auth/tokens", {
			method: "GET",
			signal: opts?.signal,
		}),

	createToken: (input: {
		name: string;
		expiresInDays?: number | null;
		scopes?: TokenScope[] | null;
		mailboxes?: string[] | null;
	}) =>
		request<{ token: ApiTokenInfo; secret: string }>("/api/auth/tokens", json("POST", input)),

	revokeToken: (id: string) => request<void>(`/api/auth/tokens/${enc(id)}`, json("DELETE")),

	/** `allowed` is the administrator's switch; `server` is the host a mail app is pointed at. */
	listAppPasswords: (opts?: { signal?: AbortSignal }) =>
		request<{ appPasswords: AppPasswordInfo[]; allowed: boolean; server: string; imap?: { host: string; port: number } | null }>("/api/auth/app-passwords", {
			method: "GET",
			signal: opts?.signal,
		}),

	/** `password` is returned this once. Needs a recent step-up, like adding a passkey. */
	createAppPassword: (input: { name: string; mailbox: string }) =>
		request<{ appPassword: AppPasswordInfo; password: string }>("/api/auth/app-passwords", json("POST", input)),

	revokeAppPassword: (id: string) => request<void>(`/api/auth/app-passwords/${enc(id)}`, json("DELETE")),

	listOAuthGrants: (opts?: { signal?: AbortSignal }) =>
		request<{ grants: OAuthGrantInfo[] }>("/api/auth/oauth-grants", {
			method: "GET",
			signal: opts?.signal,
		}),

	revokeOAuthGrant: (id: string) =>
		request<void>(`/api/auth/oauth-grants/${enc(id)}`, json("DELETE")),
	setOAuthGrantSendAuto: (id: string, sendAuto: boolean) =>
		request<{ grant: OAuthGrantInfo }>(`/api/auth/oauth-grants/${enc(id)}`, json("PATCH", { sendAuto })),

	/** `accepted` feeds the Signal API (older Workers omit it). */
	listPasskeys: (opts?: { signal?: AbortSignal }) =>
		request<{ passkeys: PasskeyInfo[]; accepted?: AcceptedPasskeys }>("/api/auth/passkeys", {
			method: "GET",
			signal: opts?.signal,
		}),

	passkeyRegisterOptions: () =>
		request<{ options: WebAuthnJSON }>("/api/auth/passkeys/register/options", json("POST", {})),

	passkeyRegisterVerify: (input: { response: WebAuthnJSON; name?: string }) =>
		request<{ passkey: PasskeyInfo; recoveryCodes?: string[] }>(
			"/api/auth/passkeys/register/verify",
			json("POST", input),
		),

	passkeyReauthOptions: () =>
		request<{ options: WebAuthnJSON }>("/api/auth/passkeys/reauth/options", json("POST", {})),

	passkeyReauth: (input: ReauthInput) =>
		request<{ status: "ok"; validUntil: number }>("/api/auth/passkeys/reauth", json("POST", input)),

	renamePasskey: (id: string, name: string) =>
		request<{ passkey: PasskeyInfo }>(`/api/auth/passkeys/${enc(id)}`, json("PATCH", { name })),

	deletePasskey: (id: string) => request<void>(`/api/auth/passkeys/${enc(id)}`, json("DELETE")),

	// ----------------------------------------------------------------- admin
	listUsers: (opts?: { signal?: AbortSignal }) =>
		request<{ users: AdminUser[] }>("/api/auth/admin/users", {
			method: "GET",
			signal: opts?.signal,
		}),

	listInvites: (opts?: { signal?: AbortSignal }) =>
		request<{ invites: InviteInfo[] }>("/api/auth/admin/invites", {
			method: "GET",
			signal: opts?.signal,
		}),

	createInvite: (input: {
		email: string;
		role: InviteRole;
		mailboxes?: string[];
		mailboxRoles?: Record<string, InviteMailboxRole>;
		expiresInDays?: number;
	}) => request<{ invite: InviteInfo; url: string }>("/api/auth/admin/invites", json("POST", input)),

	getSecurityPolicy: (opts?: { signal?: AbortSignal }) =>
		request<SecurityPolicy>("/api/auth/admin/security-policy", { signal: opts?.signal }),

	/** Send only what changes; the other field keeps its saved value. */
	setSecurityPolicy: (policy: Partial<SecurityPolicy>) =>
		request<SecurityPolicy>("/api/auth/admin/security-policy", json("PUT", policy)),

	getImapBridge: (opts?: { signal?: AbortSignal }) =>
		request<ImapBridgeSettings>("/api/auth/admin/imap-bridge", { signal: opts?.signal }),

	setImapBridge: (patch: { enabled?: boolean; host?: string | null; port?: number; rotateKey?: boolean }) =>
		request<ImapBridgeSettings>("/api/auth/admin/imap-bridge", json("PUT", patch)),

	revokeInvite: (id: string) =>
		request<void>(`/api/auth/admin/invites/${enc(id)}`, json("DELETE")),

	createResetLink: (userId: string) =>
		request<{ url: string; expiresAt: number }>(
			`/api/auth/admin/users/${enc(userId)}/reset-link`,
			json("POST"),
		),

	resetTwoFactor: (userId: string) =>
		request<void>(`/api/auth/admin/users/${enc(userId)}/reset-2fa`, json("POST")),

	setUserDisabled: (userId: string, disabled: boolean) =>
		request<void>(`/api/auth/admin/users/${enc(userId)}/disable`, json("POST", { disabled })),

	deleteUser: (userId: string) =>
		request<void>(`/api/auth/admin/users/${enc(userId)}`, json("DELETE")),
};

export default authApi;

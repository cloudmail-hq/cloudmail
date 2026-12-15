/**
 * "Account & security": the signed-in user's own account, in password mode.
 *
 * Visible to every user, not only administrators — everything here acts on the
 * caller's own account and the Worker scopes each endpoint to it.
 */

import {
	AppWindow,
	Check,
	KeyRound,
	Laptop,
	Loader2,
	LogOut,
	Plus,
	ShieldCheck,
	Terminal,
	Trash2,
	UserCircle,
} from "lucide-react";
import { useEffect, useState } from "react";
import { Link, useParams } from "react-router";
import {
	describeUserAgent,
	formatRelativeTime,
	PASSWORD_MIN_LENGTH,
} from "~/lib/auth-helpers";
import { toast } from "~/lib/toast";
import {
	useApiTokens,
	useChangePassword,
	useOAuthGrants,
	useRevokeOAuthGrant,
	useSetOAuthGrantSendAuto,
	useCreateApiToken,
	useRevokeApiToken,
	useRevokeAllTrustedBrowsers,
	useRevokeOtherSessions,
	useRevokeSession,
	useRevokeTrustedBrowser,
	useSessions,
	useTrustedBrowsers,
	useUpdateProfile,
} from "~/queries/auth";
import { useCurrentUser } from "~/queries/people";
import type { ApiTokenInfo, OAuthGrantInfo, SessionInfo, TrustedBrowserInfo } from "~/services/auth-api";
import { authErrorCode, authErrorMessage } from "~/services/auth-api";
import { PasswordStrengthMeter } from "~/components/auth/AuthShell";
import ApiTokensPanel, { INLINE_LIST_LIMIT, ViewAllLink } from "./ApiTokensPanel";
import AppPasswordsPanel from "./AppPasswordsPanel";
import PasskeySettings from "./PasskeySettings";
import { INSET_CLASS } from "./StepUpPrompt";
import TwoFactorSettings from "./TwoFactorSettings";
import YourDataPanel from "./YourDataPanel";
import {
	ConfirmDialog,
	InlineError,
	ListRow,
	Pill,
	PRIMARY_BUTTON_CLASS,
	ROW_ACTION_CLASS,
	ROW_ICON_ACTION_CLASS,
	SecretBox,
	SECONDARY_BUTTON_CLASS,
	SETTINGS_INPUT_CLASS,
	SettingRow,
	SettingRows,
	SettingsCard,
	SettingsField,
	SettingsPageHeader,
} from "./settings-ui";
import { cn } from "~/lib/utils";

export default function AccountSettings() {
	const { data: me } = useCurrentUser();
	const { sub } = useParams();
	if (!me) return null;

	// `/settings/account/tokens` and `/settings/account/sessions`: the full list.
	if (sub === "tokens" || sub === "sessions") {
		return (
			<div className="space-y-6">
				<BackToAccount />
				{sub === "tokens" ? <ApiTokensPanel canCreate={me.authMethod !== "token"} full /> : <SessionsPanel full />}
			</div>
		);
	}

	return (
		<div className="space-y-6">
			<SettingsPageHeader title="Account & security" />

			<ProfileForm name={me.name} email={me.email ?? ""} isOwner={me.isOwner ?? false} />

			<SettingsCard title="Sign-in">
				<SettingRows>
					<PasswordForm email={me.email ?? ""} name={me.name} />
					<TwoFactorSettings enabled={me.totpEnabled ?? false} />
					<PasskeySettings totpEnabled={me.totpEnabled ?? false} canManage={me.authMethod === "session"} />
				</SettingRows>
			</SettingsCard>

			<SessionsPanel />
			{me.totpEnabled || me.hasPasskey ? <TrustedBrowsersPanel /> : null}
			<ApiTokensPanel canCreate={me.authMethod !== "token"} />
			<AppPasswordsPanel totpEnabled={me.totpEnabled ?? false} canManage={me.authMethod === "session"} />
			<ConnectedAppsPanel />
			<YourDataPanel isOwner={me.isOwner ?? false} canManage={me.authMethod === "session"} />
		</div>
	);
}

function BackToAccount() {
	return (
		<Link
			to="/settings/account"
			className="inline-flex items-center gap-1 text-sm font-medium text-text-secondary hover:text-text-primary"
		>
			<span aria-hidden>←</span> Account & security
		</Link>
	);
}

/* --------------------------------- Profile -------------------------------- */

function ProfileForm({ name, email, isOwner }: { name: string; email: string; isOwner: boolean }) {
	const [value, setValue] = useState(name);
	const [error, setError] = useState<string | null>(null);
	const update = useUpdateProfile();
	useEffect(() => setValue(name), [name]);

	const dirty = value.trim() !== name && value.trim().length > 0;

	async function onSubmit(e: React.FormEvent) {
		e.preventDefault();
		setError(null);
		if (!value.trim()) return setError("Your name can't be empty.");
		try {
			await update.mutateAsync(value.trim());
			toast.success("Name updated");
		} catch (err) {
			setError(authErrorMessage(err, "Couldn't update your name."));
		}
	}

	return (
		<SettingsCard
			title={
				<span className="flex items-center gap-2">
					Profile
					{isOwner ? <Pill tone="violet">Owner</Pill> : null}
				</span>
			}
			description={
				<>
					Signed in as <span className="break-all font-medium text-text-primary">{email}</span>
				</>
			}
		>
		<form onSubmit={onSubmit} className="space-y-3">
			<div className="flex flex-wrap items-end gap-2">
				<SettingsField
					label="Display name"
					autoComplete="name"
					value={value}
					maxLength={100}
					onChange={(e) => setValue(e.target.value)}
					disabled={update.isPending}
					className="w-full max-w-xs"
				/>
				<button type="submit" disabled={!dirty || update.isPending} className={PRIMARY_BUTTON_CLASS}>
					{update.isPending ? <Loader2 size={13} className="animate-spin" aria-hidden /> : null}
					Save
				</button>
			</div>
			<InlineError message={error} />
		</form>
		</SettingsCard>
	);
}

/* --------------------------------- Password -------------------------------- */

function PasswordForm({ email, name }: { email: string; name: string }) {
	const [open, setOpen] = useState(false);
	const [current, setCurrent] = useState("");
	const [next, setNext] = useState("");
	const [confirm, setConfirm] = useState("");
	const [errors, setErrors] = useState<{ current?: string; next?: string; confirm?: string }>({});
	const [error, setError] = useState<string | null>(null);
	const change = useChangePassword();

	function close() {
		setOpen(false);
		setCurrent("");
		setNext("");
		setConfirm("");
		setErrors({});
		setError(null);
	}

	async function onSubmit(e: React.FormEvent) {
		e.preventDefault();
		setError(null);
		const v: typeof errors = {};
		if (!current) v.current = "Enter your current password.";
		if ([...next].length < PASSWORD_MIN_LENGTH) v.next = `Use at least ${PASSWORD_MIN_LENGTH} characters.`;
		else if (next === current) v.next = "Choose a password you haven't used here.";
		if (confirm !== next) v.confirm = "The passwords don't match.";
		setErrors(v);
		if (Object.keys(v).length > 0) return;
		try {
			await change.mutateAsync({ currentPassword: current, newPassword: next });
			close();
			toast.success("Password changed", {
				description: "Every other session has been signed out.",
			});
		} catch (err) {
			const code = authErrorCode(err);
			if (code === "wrong_password") setErrors({ current: authErrorMessage(err, "Wrong password.") });
			else if (code === "weak_password") setErrors({ next: authErrorMessage(err, "Choose a stronger password.") });
			else setError(authErrorMessage(err, "Couldn't change your password."));
		}
	}

	return (
		<SettingRow
			title="Password"
			description="Changing it signs you out everywhere else."
			control={
				!open ? (
					<button type="button" onClick={() => setOpen(true)} className={SECONDARY_BUTTON_CLASS}>
						<KeyRound size={13} aria-hidden />
						Change
					</button>
				) : null
			}
		>
			{open ? (
				<form onSubmit={onSubmit} className={INSET_CLASS}>
					{/* Lets password managers file the new password under the right account. */}
					<input type="text" name="username" autoComplete="username" value={email} readOnly hidden />
					<SettingsField
						label="Current password"
						type="password"
						autoComplete="current-password"
						// biome-ignore lint/a11y/noAutofocus: opened by an explicit click.
						autoFocus
						value={current}
						onChange={(e) => setCurrent(e.target.value)}
						error={errors.current}
						disabled={change.isPending}
						className="max-w-xs"
					/>
					<div className="grid max-w-xl gap-3 sm:grid-cols-2">
						<SettingsField
							label="New password"
							type="password"
							autoComplete="new-password"
							value={next}
							onChange={(e) => setNext(e.target.value)}
							error={errors.next}
							hint={<PasswordStrengthMeter password={next} context={[email, name]} />}
							disabled={change.isPending}
						/>
						<SettingsField
							label="Confirm new password"
							type="password"
							autoComplete="new-password"
							value={confirm}
							onChange={(e) => setConfirm(e.target.value)}
							error={errors.confirm}
							disabled={change.isPending}
						/>
					</div>
					<InlineError message={error} />
					<div className="flex gap-2">
						<button type="submit" disabled={change.isPending} className={PRIMARY_BUTTON_CLASS}>
							{change.isPending ? <Loader2 size={13} className="animate-spin" aria-hidden /> : null}
							Update password
						</button>
						<button type="button" onClick={close} className={SECONDARY_BUTTON_CLASS}>
							Cancel
						</button>
					</div>
				</form>
			) : null}
		</SettingRow>
	);
}

/* --------------------------------- Sessions -------------------------------- */

function SessionsPanel({ full = false }: { full?: boolean }) {
	const { data: sessions, isLoading, isError, refetch } = useSessions();
	const revoke = useRevokeSession();
	const revokeOthers = useRevokeOtherSessions();
	const others = (sessions ?? []).filter((s) => !s.current);
	// This browser first, then the most recently active.
	const sorted = (sessions ?? [])
		.slice()
		.sort((a, b) => Number(b.current) - Number(a.current) || b.lastSeenAt - a.lastSeenAt);

	async function onRevoke(session: SessionInfo) {
		try {
			await revoke.mutateAsync(session.id);
			toast.success("Session signed out");
		} catch (err) {
			toast.error(authErrorMessage(err, "Couldn't sign that session out."));
		}
	}

	async function onRevokeOthers() {
		try {
			const { revoked } = await revokeOthers.mutateAsync();
			toast.success(revoked === 1 ? "Signed out 1 other session" : `Signed out ${revoked} other sessions`);
		} catch (err) {
			toast.error(authErrorMessage(err, "Couldn't sign the other sessions out."));
		}
	}

	return (
		<SettingsCard
			title="Active sessions"
			description="Sessions end after 14 days without use."
			action={
				others.length > 0 ? (
					<button
						type="button"
						onClick={onRevokeOthers}
						disabled={revokeOthers.isPending}
						className={SECONDARY_BUTTON_CLASS}
					>
						{revokeOthers.isPending ? (
							<Loader2 size={13} className="animate-spin" aria-hidden />
						) : (
							<LogOut size={13} aria-hidden />
						)}
						Sign out others
					</button>
				) : null
			}
		>

			{isLoading ? (
				<p className="flex items-center gap-2 text-xs text-text-secondary">
					<Loader2 size={12} className="animate-spin" aria-hidden /> Loading
				</p>
			) : isError ? (
				<p className="text-xs text-text-secondary">
					Couldn't load your sessions.{" "}
					<button type="button" onClick={() => refetch()} className="font-medium text-text-primary hover:underline">
						Retry
					</button>
				</p>
			) : (
				<>
				<ul className="space-y-1.5">
					{sorted
						.slice(0, full ? undefined : INLINE_LIST_LIMIT)
						.map((session) => (
							<ListRow
								key={session.id}
								icon={<Laptop size={14} />}
								title={describeUserAgent(session.userAgent)}
								badges={session.current ? <Pill tone="success">This browser</Pill> : null}
								details={[
									session.ip,
									session.current ? "active now" : `last active ${formatRelativeTime(session.lastSeenAt)}`,
									`signed in ${formatRelativeTime(session.createdAt)}`,
								]}
								actions={
									!session.current ? (
										<button
											type="button"
											onClick={() => onRevoke(session)}
											disabled={revoke.isPending}
											className={ROW_ACTION_CLASS}
										>
											Sign out
										</button>
									) : null
								}
							/>
						))}
				</ul>
				{!full && sorted.length > INLINE_LIST_LIMIT ? (
					<ViewAllLink to="/settings/account/sessions" count={sorted.length} />
				) : null}
				</>
			)}
		</SettingsCard>
	);
}

/* ----------------------------- Trusted browsers ---------------------------- */

/**
 * Browsers that skip the second step after the password, from "Trust this
 * browser for 30 days" at sign-in. Forgetting one makes its next password
 * sign-in ask for a passkey or code again; it stays signed in until then.
 */
function TrustedBrowsersPanel() {
	const { data: browsers, isLoading, isError, refetch } = useTrustedBrowsers();
	const revoke = useRevokeTrustedBrowser();
	const revokeAll = useRevokeAllTrustedBrowsers();
	const list = browsers ?? [];

	async function onRevoke(browser: TrustedBrowserInfo) {
		try {
			await revoke.mutateAsync(browser.id);
			toast.success(browser.current ? "This browser is no longer trusted" : "Browser forgotten");
		} catch (err) {
			toast.error(authErrorMessage(err, "Couldn't forget that browser."));
		}
	}

	async function onRevokeAll() {
		try {
			await revokeAll.mutateAsync();
			toast.success("No browser skips two-factor now");
		} catch (err) {
			toast.error(authErrorMessage(err, "Couldn't forget the trusted browsers."));
		}
	}

	return (
		<SettingsCard
			title="Trusted browsers"
			description="These skip the second sign-in step for 30 days."
			action={
				list.length > 1 ? (
					<button type="button" onClick={onRevokeAll} disabled={revokeAll.isPending} className={SECONDARY_BUTTON_CLASS}>
						{revokeAll.isPending ? <Loader2 size={13} className="animate-spin" aria-hidden /> : null}
						Forget all
					</button>
				) : null
			}
		>

			{isLoading ? (
				<p className="flex items-center gap-2 text-xs text-text-secondary">
					<Loader2 size={12} className="animate-spin" aria-hidden /> Loading
				</p>
			) : isError ? (
				<p className="text-xs text-text-secondary">
					Couldn't load your trusted browsers.{" "}
					<button type="button" onClick={() => refetch()} className="font-medium text-text-primary hover:underline">
						Retry
					</button>
				</p>
			) : list.length === 0 ? (
				<p className="text-sm text-text-secondary">No trusted browsers.</p>
			) : (
				<ul className="space-y-1.5">
					{list.map((browser) => (
						<ListRow
							key={browser.id}
							icon={<ShieldCheck size={14} />}
							title={describeUserAgent(browser.userAgent)}
							badges={browser.current ? <Pill tone="success">This browser</Pill> : null}
							details={[
								browser.ip,
								`trusted ${formatRelativeTime(browser.createdAt)}`,
								browser.lastUsedAt ? `used ${formatRelativeTime(browser.lastUsedAt)}` : null,
								`until ${new Date(browser.expiresAt).toLocaleDateString(undefined, { month: "short", day: "numeric" })}`,
							]}
							actions={
								<button
									type="button"
									onClick={() => onRevoke(browser)}
									disabled={revoke.isPending}
									className={ROW_ACTION_CLASS}
								>
									Forget
								</button>
							}
						/>
					))}
				</ul>
			)}
		</SettingsCard>
	);
}

/* ------------------------------- Connected apps ------------------------------ */

/**
 * MCP clients (Claude Code, Cursor, …) the user approved by signing in through
 * the browser. Each acts as the user, with the same mailbox access as an API
 * token; revoking one cuts it off on its next request.
 */
function ConnectedAppsPanel() {
	const { data: grants, isLoading, isError, refetch } = useOAuthGrants();
	const revoke = useRevokeOAuthGrant();
	const setSendAuto = useSetOAuthGrantSendAuto();
	const [confirmRevoke, setConfirmRevoke] = useState<OAuthGrantInfo | null>(null);

	/**
	 * Lets this app send without approval, but only on mailboxes whose owner
	 * chose "Send automatically". Everywhere else its sends still wait.
	 */
	async function onSendAuto(grant: OAuthGrantInfo, sendAuto: boolean) {
		try {
			await setSendAuto.mutateAsync({ id: grant.id, sendAuto });
			toast.success(
				sendAuto
					? `“${grant.clientName}” can send without approval on mailboxes set to send automatically`
					: `Sends from “${grant.clientName}” need approval again`,
			);
		} catch (err) {
			toast.error(authErrorMessage(err, "Couldn't change that."));
		}
	}

	async function onRevoke() {
		if (!confirmRevoke) return;
		try {
			await revoke.mutateAsync(confirmRevoke.id);
			toast.success(`Disconnected “${confirmRevoke.clientName}”`);
			setConfirmRevoke(null);
		} catch (err) {
			toast.error(authErrorMessage(err, "Couldn't disconnect that app."));
		}
	}

	return (
		<SettingsCard title="Connected apps" description="MCP clients that act as you, with your mailbox access.">

			{isLoading ? (
				<p className="flex items-center gap-2 text-xs text-text-secondary">
					<Loader2 size={12} className="animate-spin" aria-hidden /> Loading
				</p>
			) : isError ? (
				<p className="text-xs text-text-secondary">
					Couldn't load your connected apps.{" "}
					<button type="button" onClick={() => refetch()} className="font-medium text-text-primary hover:underline">
						Retry
					</button>
				</p>
			) : (grants ?? []).length === 0 ? (
				<p className="text-sm text-text-secondary">
					No apps connected. Add the <code className="font-mono">/mcp</code> URL to an MCP client.
				</p>
			) : (
				<ul className="space-y-1.5">
					{(grants ?? []).map((grant) => (
						<ListRow
							key={grant.id}
							title={grant.clientName}
							badges={
								<span className="break-all font-mono text-[11px] text-text-tertiary">
									{grant.redirectHost}
								</span>
							}
							details={[
								`connected ${formatRelativeTime(grant.createdAt)}`,
								grant.lastUsedAt ? `used ${formatRelativeTime(grant.lastUsedAt)}` : "not used yet",
								grant.sendAuto ? "sends without approval" : "sends need approval",
							]}
							actions={
								<>
								<label className="flex cursor-pointer items-center gap-1.5 text-xs text-text-secondary max-sm:min-h-11">
									<input
										type="checkbox"
										checked={grant.sendAuto === true}
										disabled={setSendAuto.isPending}
										onChange={(e) => void onSendAuto(grant, e.target.checked)}
										className="size-4 accent-accent"
									/>
									<span>Send without approval</span>
								</label>
								<button
									type="button"
									onClick={() => setConfirmRevoke(grant)}
									aria-label={`Disconnect ${grant.clientName}`}
									className={cn(ROW_ICON_ACTION_CLASS, "hover:text-destructive")}
								>
									<Trash2 size={14} aria-hidden />
								</button>
								</>
							}
						/>
					))}
				</ul>
			)}

			<ConfirmDialog
				open={confirmRevoke !== null}
				onOpenChange={(open) => !open && setConfirmRevoke(null)}
				title="Disconnect this app?"
				description={
					<>
						“{confirmRevoke?.clientName}” will lose access immediately and has to sign in again to
						reconnect.
					</>
				}
				confirmLabel="Disconnect"
				onConfirm={onRevoke}
				pending={revoke.isPending}
			/>
		</SettingsCard>
	);
}

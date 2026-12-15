/**
 * Settings → Account & security → App passwords.
 *
 * A password a phone's mail app signs in to one mailbox with, over
 * Exchange ActiveSync (`shared/app-passwords.ts`). Create one, see it once with
 * what to type into the mail app, list and remove.
 *
 * An app password skips the second factor, so the Worker asks for a recent
 * proof before making one (`factorChangeGuard`, the rule for adding a passkey).
 * Past that, this panel asks the user to confirm first (`StepUpPrompt`), then
 * carries on with the form they filled in.
 */

import { Check, Loader2, Plus, Smartphone, Trash2 } from "lucide-react";
import { useId, useState } from "react";
import { APP_PASSWORD_NAME_MAX } from "../../../shared/app-passwords";
import { formatRelativeTime } from "~/lib/auth-helpers";
import { describePasskeyError, isPasskeyCancel } from "~/lib/passkeys";
import { toast } from "~/lib/toast";
import { cn } from "~/lib/utils";
import {
	useAppPasswords,
	useCreateAppPassword,
	usePasskeys,
	useReauth,
	useRevokeAppPassword,
} from "~/queries/auth";
import { useMailboxes } from "~/queries/mailboxes";
import type { AppPasswordInfo } from "~/services/auth-api";
import { authErrorCode, authErrorMessage, needsSecondFactorStepUp } from "~/services/auth-api";
import StepUpPrompt, { INSET_CLASS, type StepUpInput } from "./StepUpPrompt";
import {
	ConfirmDialog,
	InlineError,
	ListRow,
	Pill,
	PRIMARY_BUTTON_CLASS,
	ROW_ICON_ACTION_CLASS,
	SecretBox,
	SECONDARY_BUTTON_CLASS,
	SETTINGS_INPUT_CLASS,
	SettingsCard,
	SettingsField,
} from "./settings-ui";

/** 44px on touch screens, the compact settings size from `sm` up. */
const TOUCH = "max-sm:min-h-11";

type Mode =
	| { kind: "idle" }
	| { kind: "form" }
	/** Confirm with a factor first, then create what the form asked for. */
	| { kind: "reauth"; secondFactor: boolean };

interface Created {
	name: string;
	mailbox: string;
	password: string;
}

/** What a person types into the mail app, in the order the app asks for it. */
export function connectionDetails(input: {
	mailbox: string;
	server: string;
}): { label: string; value: string }[] {
	return [
		{ label: "Account type", value: "Exchange" },
		{ label: "Email", value: input.mailbox },
		{ label: "Server", value: input.server },
		{ label: "Username", value: input.mailbox },
	];
}

/** The same for a desktop mail app over IMAP, when an administrator turned it on. */
export function imapConnectionDetails(input: { mailbox: string; host: string; port: number }): { label: string; value: string }[] {
	return [
		{ label: "Account type", value: "IMAP" },
		{ label: "Incoming server", value: input.host },
		{ label: "Port", value: `${input.port} (SSL/TLS)` },
		{ label: "Username", value: input.mailbox },
	];
}

export default function AppPasswordsPanel({ totpEnabled, canManage }: { totpEnabled: boolean; canManage: boolean }) {
	// Every route here needs a browser session, the list included.
	const { data, isLoading, isError, refetch } = useAppPasswords({ enabled: canManage });
	const { data: passkeys } = usePasskeys();
	const { data: mailboxes } = useMailboxes();
	const create = useCreateAppPassword();
	const revoke = useRevokeAppPassword();
	const reauth = useReauth();
	const idBase = useId();

	const [mode, setMode] = useState<Mode>({ kind: "idle" });
	const [name, setName] = useState("");
	const [mailbox, setMailbox] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [created, setCreated] = useState<Created | null>(null);
	const [confirmRevoke, setConfirmRevoke] = useState<AppPasswordInfo | null>(null);

	const list = data?.appPasswords ?? [];
	const allowed = data?.allowed ?? true;
	const server = data?.server || (typeof window === "undefined" ? "" : window.location.host);
	const imap = data?.imap ?? null;
	const addresses = (mailboxes ?? []).map((m) => m.email.toLowerCase());
	// Nothing picked yet means the first mailbox, which is what the select shows.
	const chosen = addresses.includes(mailbox) ? mailbox : (addresses[0] ?? "");
	const hasPasskey = (passkeys ?? []).length > 0;

	function reset() {
		setMode({ kind: "idle" });
		setName("");
		setMailbox("");
		setError(null);
	}

	async function submit() {
		setError(null);
		if (!name.trim()) return setError("Give it a name, like “iPhone” or “Work laptop”.");
		if (!chosen) return setError("Pick a mailbox.");
		try {
			const result = await create.mutateAsync({ name: name.trim(), mailbox: chosen });
			setCreated({ name: result.appPassword.name, mailbox: result.appPassword.mailbox, password: result.password });
			reset();
		} catch (err) {
			if (authErrorCode(err) === "reauth_required") {
				setMode({ kind: "reauth", secondFactor: needsSecondFactorStepUp(err) });
				return;
			}
			// The form is where the message shows, also after a confirm step.
			setMode({ kind: "form" });
			setError(authErrorMessage(err, "Couldn't create the app password."));
		}
	}

	async function confirm(input: StepUpInput) {
		if (mode.kind !== "reauth") return;
		setError(null);
		try {
			await reauth.mutateAsync(input);
		} catch (err) {
			if (isPasskeyCancel(err)) return;
			setError(
				authErrorCode(err)
					? authErrorMessage(err, "Couldn't confirm it's you.")
					: describePasskeyError(err, "Couldn't confirm it's you."),
			);
			return;
		}
		await submit();
	}

	async function onRevoke() {
		if (!confirmRevoke) return;
		try {
			await revoke.mutateAsync(confirmRevoke.id);
			toast.success(`Removed “${confirmRevoke.name}”`);
			setConfirmRevoke(null);
		} catch (err) {
			toast.error(authErrorMessage(err, "Couldn't remove that app password."));
		}
	}

	const pending = create.isPending;

	return (
		<SettingsCard
			id="app-passwords"
			className="scroll-mt-20 max-sm:scroll-mt-36"
			title="App passwords"
			description="For phone mail apps (Exchange ActiveSync) and calendar apps. Each skips two-factor."
			action={
				mode.kind === "idle" && canManage && allowed && data ? (
					<button
						type="button"
						onClick={() => {
							setMode({ kind: "form" });
							setCreated(null);
						}}
						className={cn(SECONDARY_BUTTON_CLASS, TOUCH)}
					>
						<Plus size={13} aria-hidden />
						New app password
					</button>
				) : null
			}
		>
		<div className="space-y-3">
			{canManage && data && !imap ? (
				<p className="text-[13px] text-text-secondary">IMAP for desktop mail apps is off.</p>
			) : null}

			{!canManage ? (
				<p className="text-sm text-text-secondary">
					App passwords can only be managed from a signed-in browser session.
				</p>
			) : null}

			{canManage && data && !allowed ? (
				<p className="text-sm text-text-secondary" role="status">
					An administrator has turned app passwords off.
					{list.length > 0 ? " The ones below don't work until they are turned back on." : ""}
				</p>
			) : null}

			{created ? (
				<SecretBox
					label={`Your new app password “${created.name}”`}
					value={created.password}
					what="App password copied"
					note="Copy it now. It won't be shown again."
				>
					<div className="space-y-1.5 pt-1">
						<p className="text-[11px] font-medium text-text-secondary">Enter these in your mail app</p>
						<dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 rounded-[6px] bg-card p-3 text-[13px] ring-1 ring-border">
							{connectionDetails({ mailbox: created.mailbox, server }).map((row) => (
								<div key={row.label} className="contents">
									<dt className="text-text-secondary">{row.label}</dt>
									<dd className="min-w-0 select-all break-all font-mono text-xs leading-5 text-text-primary">
										{row.value}
									</dd>
								</div>
							))}
							<div className="contents">
								<dt className="text-text-secondary">Password</dt>
								<dd className="min-w-0 text-text-primary">The app password above</dd>
							</div>
						</dl>
						{imap ? (
							<>
								<p className="pt-1 text-[11px] font-medium text-text-secondary">
									Or in Apple Mail on a Mac, Outlook or Thunderbird
								</p>
								<dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 rounded-[6px] bg-card p-3 text-[13px] ring-1 ring-border">
									{imapConnectionDetails({ mailbox: created.mailbox, host: imap.host, port: imap.port }).map((row) => (
										<div key={row.label} className="contents">
											<dt className="text-text-secondary">{row.label}</dt>
											<dd className="min-w-0 select-all break-all font-mono text-xs leading-5 text-text-primary">
												{row.value}
											</dd>
										</div>
									))}
								</dl>
								<p className="text-[11px] text-text-tertiary">
									These apps can read and file mail, not send it.
								</p>
							</>
						) : null}
						<p className="text-[11px] text-text-tertiary">
							Calendar and contacts apps: same username and password, server <span className="select-all font-mono">{`https://${server}/dav/`}</span>.
						</p>
						<div className="flex justify-end">
							<button
								type="button"
								onClick={() => setCreated(null)}
								className={cn(PRIMARY_BUTTON_CLASS, "h-8", TOUCH)}
							>
								<Check size={13} aria-hidden />
								Done
							</button>
						</div>
					</div>
				</SecretBox>
			) : null}

			{mode.kind === "reauth" ? (
				<StepUpPrompt
					message={
						mode.secondFactor || hasPasskey || totpEnabled
							? "An app password signs in without two-factor. Confirm with a passkey or code you already have."
							: "You signed in a while ago. Confirm before creating an app password."
					}
					passkeys={hasPasskey}
					totp={totpEnabled}
					secondFactorRequired={mode.secondFactor}
					busy={reauth.isPending || pending}
					error={error}
					onConfirm={confirm}
					onCancel={reset}
				/>
			) : null}

			{mode.kind === "form" && allowed ? (
				<form
					onSubmit={(e) => {
						e.preventDefault();
						void submit();
					}}
					className={cn(INSET_CLASS, "space-y-4")}
				>
					<div className="grid gap-3 sm:grid-cols-2">
						<SettingsField
							label="Name"
							placeholder="iPhone"
							maxLength={APP_PASSWORD_NAME_MAX}
							// biome-ignore lint/a11y/noAutofocus: opened by an explicit click.
							autoFocus
							value={name}
							onChange={(e) => setName(e.target.value)}
							disabled={pending}
							inputClassName={TOUCH}
						/>
						<div className="space-y-1.5">
							<label htmlFor={`${idBase}-mailbox`} className="block text-[11px] font-medium text-text-secondary">
								Mailbox
							</label>
							<select
								id={`${idBase}-mailbox`}
								value={chosen}
								onChange={(e) => setMailbox(e.target.value)}
								disabled={pending || addresses.length === 0}
								className={cn(SETTINGS_INPUT_CLASS, TOUCH)}
							>
								{addresses.length === 0 ? <option value="">No mailboxes</option> : null}
								{addresses.map((address) => (
									<option key={address} value={address}>
										{address}
									</option>
								))}
							</select>
						</div>
					</div>
					<InlineError message={error} />
					<div className="flex flex-wrap gap-2">
						<button type="submit" disabled={pending || addresses.length === 0} className={cn(PRIMARY_BUTTON_CLASS, TOUCH)}>
							{pending ? <Loader2 size={13} className="animate-spin" aria-hidden /> : null}
							Create app password
						</button>
						<button type="button" onClick={reset} className={cn(SECONDARY_BUTTON_CLASS, TOUCH)}>
							Cancel
						</button>
					</div>
				</form>
			) : null}

			{!canManage ? null : isLoading ? (
				<p className="flex items-center gap-2 text-xs text-text-secondary">
					<Loader2 size={12} className="animate-spin" aria-hidden /> Loading
				</p>
			) : isError ? (
				<p className="text-xs text-text-secondary">
					Couldn't load your app passwords.{" "}
					<button type="button" onClick={() => refetch()} className="font-medium text-text-primary hover:underline">
						Retry
					</button>
				</p>
			) : list.length === 0 ? (
				allowed ? (
					<p className="text-sm text-text-secondary">No app passwords yet.</p>
				) : null
			) : (
				<ul className="space-y-1.5" aria-label="Your app passwords">
					{list.map((item) => (
						<ListRow
							key={item.id}
							icon={<Smartphone size={14} />}
							title={<span className="break-all">{item.name}</span>}
							badges={<Pill>{item.mailbox}</Pill>}
							details={[
								`created ${formatRelativeTime(item.createdAt)}`,
								item.lastUsedAt ? `used ${formatRelativeTime(item.lastUsedAt)}` : "never used",
							]}
							// A device name can be a whole User-Agent, so it goes where text wraps.
							note={item.lastDevice ? `Last used by ${item.lastDevice}` : null}
							actions={
								<button
									type="button"
									onClick={() => setConfirmRevoke(item)}
									aria-label={`Remove app password ${item.name}`}
									className={cn(ROW_ICON_ACTION_CLASS, "hover:text-destructive")}
								>
									<Trash2 size={14} aria-hidden />
								</button>
							}
						/>
					))}
				</ul>
			)}

			<ConfirmDialog
				open={confirmRevoke !== null}
				onOpenChange={(open) => !open && setConfirmRevoke(null)}
				title="Remove this app password?"
				description={
					<>
						The mail app using “{confirmRevoke?.name}” will stop syncing {confirmRevoke?.mailbox} immediately.
						This can't be undone.
					</>
				}
				confirmLabel="Remove app password"
				onConfirm={onRevoke}
				pending={revoke.isPending}
			/>
		</div>
		</SettingsCard>
	);
}

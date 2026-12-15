/**
 * Settings → Account & security → API tokens.
 *
 * Create a token with a name, an expiry, scopes (with presets) and optionally a
 * mailbox allowlist; see it once; list and revoke. A token's effective access is
 * the intersection of the user's own grants, its scopes and its mailboxes, which
 * the Worker enforces. This screen only describes it.
 */

import { Check, Loader2, Plus, Trash2 } from "lucide-react";
import { useEffect, useId, useMemo, useState } from "react";
import {
	TOKEN_SCOPE_DESCRIPTIONS,
	TOKEN_SCOPE_LABELS,
	TOKEN_SCOPE_PRESETS,
	TOKEN_SCOPES,
	type TokenScope,
} from "../../../shared/token-scopes";
import { formatRelativeTime } from "~/lib/auth-helpers";
import { toast } from "~/lib/toast";
import { cn } from "~/lib/utils";
import { useApiTokens, useCreateApiToken, useRevokeApiToken } from "~/queries/auth";
import { useMailboxes } from "~/queries/mailboxes";
import type { ApiTokenInfo } from "~/services/auth-api";
import { authErrorMessage } from "~/services/auth-api";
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
import { INSET_CLASS } from "./StepUpPrompt";
import { Link } from "react-router";

const EXPIRY_OPTIONS: { value: string; label: string; days: number | null }[] = [
	{ value: "30", label: "30 days", days: 30 },
	{ value: "90", label: "90 days", days: 90 },
	{ value: "365", label: "1 year", days: 365 },
	{ value: "never", label: "No expiry", days: null },
];

/** Rows shown inline on Account & security before a list moves to its own page. */
export const INLINE_LIST_LIMIT = 5;

/** "View all (N)" under a list cut to its newest rows. */
export function ViewAllLink({ to, count }: { to: string; count: number }) {
	return (
		<Link to={to} className="mt-3 inline-flex text-sm font-medium text-accent hover:underline">
			View all ({count})
		</Link>
	);
}

/** 44px on touch screens, the compact settings size from `sm` up. */
const TOUCH = "max-sm:min-h-11";

function sameSet(a: readonly string[], b: readonly string[]) {
	return a.length === b.length && a.every((x) => b.includes(x));
}

function matchingPreset(scopes: readonly string[]) {
	return TOKEN_SCOPE_PRESETS.find((p) => sameSet(p.scopes, scopes));
}

/** One-line description of a token's reach, for the list. */
export function describeTokenScopes(token: Pick<ApiTokenInfo, "scopes" | "mailboxes">): string {
	if (token.scopes === null) {
		// A mailbox allowlist alone means mail scopes only, never admin.
		return token.mailboxes === null ? "Full access (legacy)" : "Mail only";
	}
	if (token.scopes.length === 0) return "No scopes";
	const preset = matchingPreset(token.scopes);
	if (preset) return preset.label;
	// The list itself goes under the row (`customTokenScopes`): as one pill it
	// was up to 900px of unbreakable text.
	return "Custom scopes";
}

/** The scopes of a token that matches no preset, for the line under its row. */
export function customTokenScopes(token: Pick<ApiTokenInfo, "scopes">): string | null {
	if (token.scopes === null || token.scopes.length === 0) return null;
	if (matchingPreset(token.scopes)) return null;
	return token.scopes.map((s) => TOKEN_SCOPE_LABELS[s] ?? s).join(", ");
}

export default function ApiTokensPanel({ canCreate, full = false }: { canCreate: boolean; full?: boolean }) {
	const { data: tokens, isLoading, isError, refetch } = useApiTokens();
	const revoke = useRevokeApiToken();

	const [creating, setCreating] = useState(false);

	// `/settings/account#api-tokens` (the command palette's "API tokens") lands
	// here. Routed settings pages don't scroll to a hash on their own.
	// `?new-token=1` is the "Create API token" link in the API docs (`/docs`):
	// it lands here with the form already open.
	useEffect(() => {
		const wantsForm = new URLSearchParams(window.location.search).get("new-token") === "1";
		if (wantsForm && canCreate) setCreating(true);
		if (!wantsForm && window.location.hash !== "#api-tokens") return;
		document.getElementById("api-tokens")?.scrollIntoView({ block: "start" });
	}, [canCreate]);
	const [secret, setSecret] = useState<{ name: string; value: string } | null>(null);
	const [confirmRevoke, setConfirmRevoke] = useState<ApiTokenInfo | null>(null);

	async function onRevoke() {
		if (!confirmRevoke) return;
		try {
			await revoke.mutateAsync(confirmRevoke.id);
			toast.success(`Revoked “${confirmRevoke.name}”`);
			setConfirmRevoke(null);
		} catch (err) {
			toast.error(authErrorMessage(err, "Couldn't revoke that token."));
		}
	}

	const now = Date.now();
	// Newest first; the account page shows the first few and links to the rest.
	const sorted = (tokens ?? []).slice().sort((a, b) => b.createdAt - a.createdAt);
	const shown = full ? sorted : sorted.slice(0, INLINE_LIST_LIMIT);
	const childCount = confirmRevoke
		? (tokens ?? []).filter((t) => t.parentId === confirmRevoke.id).length
		: 0;

	return (
		<SettingsCard
			id="api-tokens"
			className="scroll-mt-20 max-sm:scroll-mt-36"
			title={full ? `API tokens (${sorted.length})` : "API tokens"}
			description={
				<>
					For scripts, the CLI and MCP clients.{" "}
					<a href="/docs" className="font-medium text-accent hover:underline">
						API docs
					</a>
				</>
			}
			action={
				!creating && canCreate ? (
					<button
						type="button"
						onClick={() => {
							setCreating(true);
							setSecret(null);
						}}
						className={cn(SECONDARY_BUTTON_CLASS, TOUCH)}
					>
						<Plus size={13} aria-hidden />
						New token
					</button>
				) : null
			}
		>
		<div className="space-y-3">

			{!canCreate ? (
				<p className="text-sm text-text-secondary">
					Create tokens from a signed-in browser session.
				</p>
			) : null}

			{secret ? (
				<SecretBox
					label={`Your new token “${secret.name}”`}
					value={secret.value}
					what="Token copied"
					note="Copy it now. It won't be shown again."
				>
					<div className="space-y-1.5 pt-1">
						<p className="text-[11px] font-medium text-text-secondary">Use it</p>
						<pre className="overflow-x-auto rounded-[6px] bg-[#0a0a0a] p-3 font-mono text-[11px] leading-relaxed text-white/85">
							{`# HTTP
curl -H "Authorization: Bearer ${secret.value}" \\
  ${typeof window === "undefined" ? "" : window.location.origin}/api/v1/me

# cloudmail CLI
export CLOUDMAIL_TOKEN=${secret.value}`}
						</pre>
						<div className="flex flex-wrap items-center justify-between gap-2">
							<a href="/docs/quickstart" className="text-xs font-medium text-accent hover:underline">
								Quickstart: list your mailboxes, read and send
							</a>
							<button
								type="button"
								onClick={() => setSecret(null)}
								className={cn(PRIMARY_BUTTON_CLASS, "h-8", TOUCH)}
							>
								<Check size={13} aria-hidden />
								Done
							</button>
						</div>
					</div>
				</SecretBox>
			) : null}

			{creating ? (
				<CreateTokenForm
					onCancel={() => setCreating(false)}
					onCreated={(created) => {
						setSecret(created);
						setCreating(false);
					}}
				/>
			) : null}

			{isLoading ? (
				<p className="flex items-center gap-2 text-xs text-text-secondary">
					<Loader2 size={12} className="animate-spin" aria-hidden /> Loading
				</p>
			) : isError ? (
				<p className="text-xs text-text-secondary">
					Couldn't load your tokens.{" "}
					<button type="button" onClick={() => refetch()} className="font-medium text-text-primary hover:underline">
						Retry
					</button>
				</p>
			) : (tokens ?? []).length === 0 ? (
				<p className="text-sm text-text-secondary">No tokens yet.</p>
			) : (
				<>
				<ul className="space-y-1.5" aria-label="Your API tokens">
					{shown.map((token) => {
						const expired = token.expiresAt != null && token.expiresAt < now;
						return (
							<ListRow
								key={token.id}
								title={<span className="break-all">{token.name}</span>}
								badges={
									<>
										<code className="font-mono text-[11px] text-text-tertiary">ttk_{token.id}_…</code>
										{expired ? <Pill tone="warning">Expired</Pill> : null}
										{token.parentId ? <Pill>Created by a token</Pill> : null}
										<Pill tone={token.scopes === null && token.mailboxes === null ? "admin" : "violet"}>
											{describeTokenScopes(token)}
										</Pill>
										<Pill>
											{token.mailboxes === null
												? "All your mailboxes"
												: token.mailboxes.length === 1
													? token.mailboxes[0]
													: `${token.mailboxes.length} mailboxes`}
										</Pill>
									</>
								}
								details={[
									token.lastUsedAt
										? `used ${formatRelativeTime(token.lastUsedAt)}${token.lastUsedIp ? ` from ${token.lastUsedIp}` : ""}`
										: "never used",
									token.expiresAt
										? `${expired ? "expired" : "expires"} ${formatRelativeTime(token.expiresAt)}`
										: "no expiry",
								]}
								note={customTokenScopes(token)}
								actions={
									<button
										type="button"
										onClick={() => setConfirmRevoke(token)}
										aria-label={`Revoke token ${token.name}`}
										className={cn(ROW_ICON_ACTION_CLASS, "hover:text-destructive")}
									>
										<Trash2 size={14} aria-hidden />
									</button>
								}
							/>
						);
					})}
				</ul>
				{!full && sorted.length > INLINE_LIST_LIMIT ? (
					<ViewAllLink to="/settings/account/tokens" count={sorted.length} />
				) : null}
				</>
			)}

			<ConfirmDialog
				open={confirmRevoke !== null}
				onOpenChange={(open) => !open && setConfirmRevoke(null)}
				title="Revoke this token?"
				description={
					<>
						Anything using “{confirmRevoke?.name}” will stop working immediately
						{childCount > 0 ? `, along with ${childCount} token${childCount === 1 ? "" : "s"} it created` : ""}.
						This can't be undone.
					</>
				}
				confirmLabel="Revoke token"
				onConfirm={onRevoke}
				pending={revoke.isPending}
			/>
		</div>
		</SettingsCard>
	);
}

function CreateTokenForm({
	onCancel,
	onCreated,
}: {
	onCancel: () => void;
	onCreated: (secret: { name: string; value: string }) => void;
}) {
	const create = useCreateApiToken();
	const { data: mailboxes } = useMailboxes();
	const idBase = useId();

	const [name, setName] = useState("");
	const [expiry, setExpiry] = useState("90");
	const [scopes, setScopes] = useState<TokenScope[]>(["mail:read"]);
	const [limitMailboxes, setLimitMailboxes] = useState(false);
	const [selectedMailboxes, setSelectedMailboxes] = useState<string[]>([]);
	const [error, setError] = useState<string | null>(null);

	const activePreset = useMemo(
		() => TOKEN_SCOPE_PRESETS.find((p) => sameSet(p.scopes, scopes))?.id ?? null,
		[scopes],
	);

	function toggleScope(scope: TokenScope) {
		setScopes((current) => {
			if (current.includes(scope)) {
				// Without Send mail, "send without approval" means nothing; drop both.
				const drop = scope === "mail:send" ? ["mail:send", "mail:send:auto"] : [scope];
				return current.filter((s) => !drop.includes(s));
			}
			// Ticking "send without approval" implies Send mail.
			const add = scope === "mail:send:auto" ? ["mail:send", scope] : [scope];
			return TOKEN_SCOPES.filter((s) => add.includes(s) || current.includes(s));
		});
	}

	function toggleMailbox(address: string) {
		setSelectedMailboxes((current) =>
			current.includes(address) ? current.filter((m) => m !== address) : [...current, address],
		);
	}

	async function onSubmit(e: React.FormEvent) {
		e.preventDefault();
		setError(null);
		if (!name.trim()) return setError("Give the token a name, like “laptop CLI” or “CI”.");
		if (scopes.length === 0) return setError("Pick at least one scope.");
		if (limitMailboxes && selectedMailboxes.length === 0) return setError("Pick at least one mailbox, or allow all.");
		const days = EXPIRY_OPTIONS.find((o) => o.value === expiry)?.days ?? null;
		try {
			const result = await create.mutateAsync({
				name: name.trim(),
				expiresInDays: days,
				scopes,
				mailboxes: limitMailboxes ? selectedMailboxes : null,
			});
			onCreated({ name: result.token.name, value: result.secret });
		} catch (err) {
			setError(authErrorMessage(err, "Couldn't create the token."));
		}
	}

	const pending = create.isPending;

	return (
		<form onSubmit={onSubmit} className={cn(INSET_CLASS, "space-y-4")}>
			<div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_10rem]">
				<SettingsField
					label="Name"
					placeholder="Laptop CLI"
					maxLength={80}
					// biome-ignore lint/a11y/noAutofocus: opened by an explicit click.
					autoFocus
					value={name}
					onChange={(e) => setName(e.target.value)}
					disabled={pending}
					inputClassName={TOUCH}
				/>
				<div className="space-y-1.5">
					<label htmlFor={`${idBase}-expiry`} className="block text-[11px] font-medium text-text-secondary">
						Expires
					</label>
					<select
						id={`${idBase}-expiry`}
						value={expiry}
						onChange={(e) => setExpiry(e.target.value)}
						disabled={pending}
						className={cn(SETTINGS_INPUT_CLASS, TOUCH)}
					>
						{EXPIRY_OPTIONS.map((o) => (
							<option key={o.value} value={o.value}>
								{o.label}
							</option>
						))}
					</select>
				</div>
			</div>

			<fieldset className="space-y-2" disabled={pending}>
				<legend className="text-[11px] font-medium text-text-secondary">Scopes</legend>
				<div role="group" aria-label="Scope presets" className="flex flex-wrap gap-1.5">
					{TOKEN_SCOPE_PRESETS.map((preset) => (
						<button
							key={preset.id}
							type="button"
							aria-pressed={activePreset === preset.id}
							onClick={() => setScopes([...preset.scopes])}
							className={cn(
								"h-8 rounded-full px-3 text-[13px] font-medium ring-1 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet/60",
								TOUCH,
								activePreset === preset.id
									? "bg-accent-subtle text-accent-subtle-fg ring-accent/40"
									: "bg-card text-text-secondary ring-border hover:bg-bg-muted",
							)}
						>
							{preset.label}
						</button>
					))}
				</div>
				<ul className="grid gap-1 sm:grid-cols-2">
					{TOKEN_SCOPES.map((scope) => {
						const id = `${idBase}-scope-${scope}`;
						return (
							<li key={scope}>
								<label
									htmlFor={id}
									className="flex cursor-pointer items-start gap-2.5 rounded-[6px] px-2 py-2 hover:bg-bg-muted max-sm:min-h-11"
								>
									<input
										id={id}
										type="checkbox"
										checked={scopes.includes(scope)}
										onChange={() => toggleScope(scope)}
										className="mt-0.5 size-4 shrink-0 accent-accent"
									/>
									<span className="min-w-0">
										<span className="block text-[13px] font-medium text-text-primary">
											{TOKEN_SCOPE_LABELS[scope]}{" "}
											<code className="font-mono text-[11px] font-normal text-text-tertiary">{scope}</code>
										</span>
										<span className="block text-xs text-text-secondary">{TOKEN_SCOPE_DESCRIPTIONS[scope]}</span>
									</span>
								</label>
							</li>
						);
					})}
				</ul>
			</fieldset>

			<fieldset className="space-y-2" disabled={pending}>
				<legend className="text-[11px] font-medium text-text-secondary">Mailboxes</legend>
				<div role="radiogroup" aria-label="Mailbox access" className="flex flex-wrap gap-x-4 gap-y-1">
					<label className="flex cursor-pointer items-center gap-2 text-[13px] text-text-primary max-sm:min-h-11">
						<input
							type="radio"
							name={`${idBase}-mailbox-mode`}
							checked={!limitMailboxes}
							onChange={() => setLimitMailboxes(false)}
							className="size-4"
						/>
						All mailboxes you can reach
					</label>
					<label className="flex cursor-pointer items-center gap-2 text-[13px] text-text-primary max-sm:min-h-11">
						<input
							type="radio"
							name={`${idBase}-mailbox-mode`}
							checked={limitMailboxes}
							onChange={() => setLimitMailboxes(true)}
							className="size-4"
						/>
						Only these
					</label>
				</div>
				{limitMailboxes ? (
					(mailboxes ?? []).length === 0 ? (
						<p className="text-xs text-text-tertiary">You don't have access to any mailboxes yet.</p>
					) : (
						<ul
							aria-label="Mailboxes this token may use"
							className="max-h-56 space-y-0.5 overflow-y-auto rounded-[6px] bg-card p-1 ring-1 ring-border"
						>
							{(mailboxes ?? []).map((mailbox) => {
								const address = mailbox.email.toLowerCase();
								const id = `${idBase}-mb-${address}`;
								return (
									<li key={address}>
										<label
											htmlFor={id}
											className="flex cursor-pointer items-center gap-2.5 rounded-[4px] px-2 py-1.5 hover:bg-bg-muted max-sm:min-h-11"
										>
											<input
												id={id}
												type="checkbox"
												checked={selectedMailboxes.includes(address)}
												onChange={() => toggleMailbox(address)}
												className="size-4 shrink-0"
											/>
											<span className="min-w-0 truncate text-[13px] text-text-primary">{mailbox.email}</span>
										</label>
									</li>
								);
							})}
						</ul>
					)
				) : null}
			</fieldset>

			<InlineError message={error} />
			<div className="flex flex-wrap gap-2">
				<button type="submit" disabled={pending} className={cn(PRIMARY_BUTTON_CLASS, TOUCH)}>
					{pending ? <Loader2 size={13} className="animate-spin" aria-hidden /> : null}
					Create token
				</button>
				<button type="button" onClick={onCancel} className={cn(SECONDARY_BUTTON_CLASS, TOUCH)}>
					Cancel
				</button>
			</div>
		</form>
	);
}

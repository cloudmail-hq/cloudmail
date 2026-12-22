/**
 * Integrations: chat apps that rules can notify (Discord, Slack, Telegram,
 * Microsoft Teams, ntfy), and ticket systems a rule opens tickets in (GitHub
 * Issues): one ticket per conversation, replies added as comments.
 *
 * An administrator installs an adapter; then anyone who can manage webhooks
 * adds connections to it, each one a destination (a Discord channel, a
 * Telegram chat) covering some mailboxes. A rule's "Notify" action names a
 * connection. Everything is plain rows: on a phone this page's sections are
 * not cards, nothing here puts a card inside one, and nothing is indented
 * under an icon. Labels, descriptions and credential help come from the
 * shared catalogue (`shared/adapters.ts`), never from this file.
 *
 * Telegram (`needsPairing`) needs one more step after the bot token: pairing
 * a chat that wrote to the bot. Until then the row shows "Pair a chat" where
 * Test would be. A ticket adapter asks for its settings (`optionFields`, such
 * as GitHub's repository) beside the credential; its Test only checks access
 * and opens nothing, and its row lists recent tickets instead of notifications.
 */

import { useId, useMemo, useState } from "react";
import { Loader2 } from "lucide-react";
import type { AdapterOptionField, Connection, ConnectionOptions } from "shared/adapters";
import { ApiError } from "~/services/api";
import type { Adapter, NotifyDelivery, TelegramChat, Ticket } from "~/services/integrations-api";
import { confirmAction } from "~/lib/confirm";
import { errorMessage, toast } from "~/lib/toast";
import { cn, formatListDate } from "~/lib/utils";
import { useMailboxes } from "~/queries/mailboxes";
import { useCurrentUser } from "~/queries/people";
import {
	useAdapters,
	useAdoptConnection,
	useConnectionDeliveries,
	useConnectionTickets,
	useConnections,
	useCreateConnection,
	useDeleteConnection,
	useInstallAdapter,
	usePairConnection,
	useRetryConnectionDelivery,
	useRetryConnectionTicket,
	useTestConnection,
	useUpdateConnection,
} from "~/queries/integrations";
import {
	InlineError,
	Pill,
	PRIMARY_BUTTON_CLASS,
	ROW_ACTION_CLASS,
	SECONDARY_BUTTON_CLASS,
	SettingsCard,
	SettingsField,
	SettingsPageHeader,
} from "./settings-ui";

/** Telegram's chat types, in plain words. */
const CHAT_TYPE: Record<string, string> = {
	private: "Direct chat",
	group: "Group",
	supergroup: "Group",
	channel: "Channel",
};

/**
 * A small neutral tile with the adapter's initials ("D", "MT"). The repo has
 * no vendor logo files, and the owner wants small tiles rather than art. It
 * sits on the name's own line, so the description under it is not indented.
 */
function AdapterTile({ label }: { label: string }) {
	const initials = label
		.split(/\s+/)
		.filter(Boolean)
		.map((word) => word[0])
		.join("")
		.slice(0, 2)
		.toUpperCase();
	return (
		<span
			aria-hidden
			className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-[5px] bg-bg-muted text-[10px] font-semibold leading-none text-text-secondary ring-1 ring-inset ring-border"
		>
			{initials}
		</span>
	);
}

/** Whether a connection still waits for a chat to be paired (Telegram). */
function needsChat(adapter: Pick<Adapter, "needsPairing">, connection: Connection): boolean {
	return !!adapter.needsPairing && !connection.options?.chatId;
}

const DELIVERY_STATUS: Record<NotifyDelivery["status"], string> = {
	pending: "Waiting",
	sent: "Sent",
	failed: "Failed",
};

/** Addresses of the mailboxes whose settings the viewer manages. */
function useManagedMailboxes(): string[] {
	const { data: me } = useCurrentUser();
	const { data: mailboxes = [] } = useMailboxes();
	return useMemo(() => {
		const all = mailboxes.map((m) => m.email.toLowerCase());
		if (!me) return [];
		if (me.capabilities === null) return all;
		const managed = new Set(
			(me.capabilities ?? [])
				.filter((entry) => entry.capabilities.includes("manageSettings"))
				.map((entry) => entry.mailboxId.toLowerCase()),
		);
		return all.filter((address) => managed.has(address));
	}, [me, mailboxes]);
}

export default function IntegrationsSettings({ isAdmin }: { isAdmin: boolean }) {
	const adapters = useAdapters();
	const connections = useConnections();
	const install = useInstallAdapter();

	const unavailable =
		adapters.error instanceof ApiError && (adapters.error.status === 403 || adapters.error.status === 503);

	return (
		<div className="space-y-6">
			<SettingsPageHeader
				title="Integrations"
				description="Chat apps your rules can notify, and issue trackers your rules can open tickets in."
				status={
					adapters.isFetching && !adapters.isLoading ? (
						<Loader2 size={14} className="animate-spin text-text-tertiary" aria-label="Working" />
					) : null
				}
			/>

			<SettingsCard title="Apps">
				{adapters.isLoading ? (
					<div className="h-16 animate-pulse rounded-[6px] bg-bg-muted" aria-busy="true" aria-label="Loading integrations" />
				) : unavailable ? (
					<p className="text-sm text-text-secondary">{(adapters.error as ApiError).message}</p>
				) : adapters.isError ? (
					<div className="flex items-center gap-3 text-sm text-text-secondary">
						Couldn't load integrations.
						<button type="button" onClick={() => adapters.refetch()} className={SECONDARY_BUTTON_CLASS}>
							Retry
						</button>
					</div>
				) : (
					<ul className="divide-y divide-border">
						{(adapters.data ?? []).map((adapter) => (
							<li key={adapter.type} className="py-4 first:pt-0 last:pb-0">
								<div className="flex items-start justify-between gap-3">
									<div className="min-w-0">
										<p className="flex items-center gap-2 text-sm font-medium text-text-primary">
											<AdapterTile label={adapter.label} />
											<span className="min-w-0 break-words">{adapter.label}</span>
										</p>
										<p className="mt-0.5 text-[13px] text-text-secondary">{adapter.description}</p>
									</div>
									<div className="shrink-0">
										{adapter.installed ? (
											<Pill tone="success">Installed</Pill>
										) : isAdmin ? (
											<button
												type="button"
												onClick={() =>
													install.mutate(adapter.type, {
														onError: (e) => toast.error(errorMessage(e, "Couldn't install it.")),
													})
												}
												disabled={install.isPending}
												className={SECONDARY_BUTTON_CLASS}
											>
												Install
											</button>
										) : (
											<Pill>Not installed</Pill>
										)}
									</div>
								</div>
								{adapter.installed ? (
									<AdapterConnections
										adapter={adapter}
										isAdmin={isAdmin}
										connections={(connections.data ?? []).filter((c) => c.adapter === adapter.type)}
										loading={connections.isLoading}
										failed={connections.isError}
										onRetry={() => connections.refetch()}
									/>
								) : !isAdmin ? (
									<p className="mt-1 text-xs text-text-tertiary">An admin installs it first.</p>
								) : null}
							</li>
						))}
					</ul>
				)}
			</SettingsCard>
		</div>
	);
}

/* ------------------------------ Connections of one adapter ------------------------------ */

function AdapterConnections({
	adapter,
	isAdmin,
	connections,
	loading,
	failed,
	onRetry,
}: {
	adapter: Adapter;
	isAdmin: boolean;
	connections: Connection[];
	loading: boolean;
	failed: boolean;
	onRetry: () => void;
}) {
	const [adding, setAdding] = useState(false);
	return (
		<div className="mt-3 border-t border-border pt-3">
			<p className="text-[11px] font-medium text-text-secondary">Connections</p>
			<ul className="divide-y divide-border">
				{connections.map((connection) => (
					<ConnectionRow key={connection.id} connection={connection} adapter={adapter} isAdmin={isAdmin} />
				))}
				{connections.length === 0 && loading && (
					<li aria-busy="true" className="my-1.5 h-9 animate-pulse rounded-[6px] bg-bg-muted" />
				)}
				{connections.length === 0 && !loading && failed && (
					<li className="flex items-center gap-3 py-1.5 text-sm text-text-secondary">
						Couldn't load connections.
						<button type="button" onClick={onRetry} className={SECONDARY_BUTTON_CLASS}>
							Retry
						</button>
					</li>
				)}
				{connections.length === 0 && !loading && !failed && (
					<li className="py-1.5 text-sm text-text-tertiary">No connections yet.</li>
				)}
			</ul>
			{adding ? (
				<ConnectionForm adapter={adapter} isAdmin={isAdmin} onDone={() => setAdding(false)} />
			) : (
				<button type="button" onClick={() => setAdding(true)} className={cn(SECONDARY_BUTTON_CLASS, "mt-2")}>
					Add connection
				</button>
			)}
		</div>
	);
}

/** Name, mailboxes and credential for a new connection. */
function ConnectionForm({ adapter, isAdmin, onDone }: { adapter: Adapter; isAdmin: boolean; onDone: () => void }) {
	const create = useCreateConnection();
	const managed = useManagedMailboxes();
	const [name, setName] = useState("");
	const [everyMailbox, setEveryMailbox] = useState(false);
	const [selected, setSelected] = useState<string[]>([]);
	const [secret, setSecret] = useState("");
	const [options, setOptions] = useState<ConnectionOptions>({});
	const [error, setError] = useState<string | null>(null);
	const mailboxesId = useId();
	const fields = adapter.optionFields ?? [];

	const toggle = (address: string) =>
		setSelected((current) => (current.includes(address) ? current.filter((m) => m !== address) : [...current, address]));

	const submit = (e: React.FormEvent) => {
		e.preventDefault();
		setError(null);
		if (!name.trim()) return setError("Give it a name.");
		if (!everyMailbox && selected.length === 0) return setError("Pick at least one mailbox.");
		if (!secret.trim()) return setError(`Paste the ${adapter.secretLabel.toLowerCase()}.`);
		const missing = fields.find((f) => f.required && !(options[f.key] ?? "").trim());
		if (missing) return setError(`Fill in the ${missing.label.toLowerCase()}.`);
		create.mutate(
			{
				adapter: adapter.type,
				name: name.trim(),
				mailboxes: everyMailbox ? null : selected,
				secret: secret.trim(),
				...(fields.length > 0 ? { options: trimmedOptions(options) } : {}),
			},
			{
				onSuccess: () => {
					toast.success("Connection added");
					onDone();
				},
				onError: (err) => setError(errorMessage(err, "Couldn't add the connection.")),
			},
		);
	};

	return (
		<form onSubmit={submit} className="mt-3 space-y-3 border-t border-border pt-3" noValidate>
			<SettingsField
				label="Name"
				value={name}
				onChange={(e) => setName(e.target.value)}
				placeholder={adapter.kind === "ticket" ? "Support issues" : "#support alerts"}
				maxLength={100}
				autoFocus
			/>

			<fieldset aria-labelledby={mailboxesId}>
				<legend id={mailboxesId} className="mb-1.5 text-[11px] font-medium text-text-secondary">
					Mailboxes
				</legend>
				{isAdmin && (
					<label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm text-text-primary sm:min-h-8">
						<input
							type="checkbox"
							className="h-4 w-4 shrink-0 accent-accent"
							checked={everyMailbox}
							onChange={(e) => setEveryMailbox(e.target.checked)}
						/>
						All mailboxes
					</label>
				)}
				{!everyMailbox && (
					<div className="max-h-48 divide-y divide-border overflow-y-auto">
						{managed.length === 0 ? (
							<p className="py-1.5 text-xs text-text-tertiary">No mailboxes you manage.</p>
						) : (
							managed.map((address) => (
								<label
									key={address}
									className="flex min-h-11 cursor-pointer items-center gap-2 text-sm text-text-primary sm:min-h-8"
								>
									<input
										type="checkbox"
										className="h-4 w-4 shrink-0 accent-accent"
										checked={selected.includes(address)}
										onChange={() => toggle(address)}
									/>
									<span className="min-w-0 truncate">{address}</span>
								</label>
							))
						)}
					</div>
				)}
			</fieldset>

			<SettingsField
				label={adapter.secretLabel}
				type="password"
				autoComplete="off"
				spellCheck={false}
				value={secret}
				onChange={(e) => setSecret(e.target.value)}
				hint={<span className="block break-words">{adapter.secretHelp}</span>}
			/>

			<OptionFields fields={fields} value={options} onChange={setOptions} />

			<InlineError message={error} />

			<div className="flex flex-wrap justify-end gap-2">
				<button type="button" onClick={onDone} className={SECONDARY_BUTTON_CLASS} disabled={create.isPending}>
					Cancel
				</button>
				<button type="submit" className={PRIMARY_BUTTON_CLASS} disabled={create.isPending}>
					{create.isPending ? <Loader2 size={13} className="animate-spin" aria-hidden /> : null}
					Add connection
				</button>
			</div>
		</form>
	);
}

/* ------------------------------------ One connection ------------------------------------ */

function ConnectionRow({ connection, adapter, isAdmin }: { connection: Connection; adapter: Adapter; isAdmin: boolean }) {
	const test = useTestConnection();
	const remove = useDeleteConnection();
	const update = useUpdateConnection();
	const adopt = useAdoptConnection();
	const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);
	const [showDeliveries, setShowDeliveries] = useState(false);
	const [replacing, setReplacing] = useState(false);
	const [secret, setSecret] = useState("");
	const [replaceError, setReplaceError] = useState<string | null>(null);
	/** "Change chat" on a paired Telegram connection. */
	const [changingChat, setChangingChat] = useState(false);
	const [pairedNotice, setPairedNotice] = useState<string | null>(null);
	/** "Change repository" on a ticket connection. */
	const [changingOptions, setChangingOptions] = useState(false);
	const fields = adapter.optionFields ?? [];
	const tickets = adapter.kind === "ticket";
	const paused = connection.status === "paused";
	const pairable = !!adapter.needsPairing;
	const unpaired = needsChat(adapter, connection);
	const chatName = connection.options?.chatName || connection.options?.chatId;
	// "No chat is paired yet…" says what the Not paired pill and the panel below
	// already say; any other reason (a refused token) still shows.
	const pausedForPairing = paused && unpaired && /^No chat is paired/i.test(connection.pausedReason ?? "");
	const pausedReason = paused && !pausedForPairing ? connection.pausedReason : null;

	const sendTest = () => {
		setTestResult(null);
		setPairedNotice(null);
		test.mutate(connection.id, {
			onSuccess: (r) =>
				setTestResult(
					r.ok
						? { ok: true, text: r.detail ?? "Test sent." }
						: { ok: false, text: r.error ?? (r.status ? `Failed with HTTP ${r.status}.` : "Failed.") },
				),
			onError: (e) => setTestResult({ ok: false, text: errorMessage(e, "Couldn't send the test.") }),
		});
	};

	const replace = (e: React.FormEvent) => {
		e.preventDefault();
		if (!secret.trim()) return;
		setReplaceError(null);
		update.mutate(
			{ id: connection.id, patch: { secret: secret.trim() } },
			{
				onSuccess: () => {
					setSecret("");
					setReplacing(false);
					toast.success("Credential replaced");
				},
				onError: (err) => setReplaceError(errorMessage(err, "Couldn't replace it.")),
			},
		);
	};

	return (
		<li className="py-3">
			<div className="flex flex-wrap items-center gap-x-2 gap-y-1">
				<span className="min-w-0 break-words text-sm font-medium text-text-primary">{connection.name}</span>
				{paused ? <Pill tone="warning">Paused</Pill> : <Pill tone="success">Active</Pill>}
				{unpaired ? <Pill tone="warning">Not paired</Pill> : null}
			</div>
			{pairable && !unpaired && chatName ? (
				<p className="mt-0.5 break-words text-xs text-text-secondary">Chat: {chatName}</p>
			) : null}
			{fields
				.filter((f) => connection.options?.[f.key])
				.map((f) => (
					<p key={f.key} className="mt-0.5 break-words text-xs text-text-secondary">
						{f.label}: <span className="font-mono">{connection.options?.[f.key]}</span>
					</p>
				))}
			<p className="mt-0.5 break-words text-xs text-text-secondary">
				{connection.mailboxes === null ? "All mailboxes" : connection.mailboxes.join(", ")}
				<span aria-hidden> · </span>
				<span className="font-mono">{connection.secretHint}</span>
			</p>
			{pausedReason ? <p className="mt-0.5 break-words text-xs text-warning-text">{pausedReason}</p> : null}

			<div className="-ml-2 mt-1 flex flex-wrap items-center gap-x-1">
				{!unpaired && (
					<button type="button" onClick={sendTest} disabled={test.isPending || paused} className={ROW_ACTION_CLASS}>
						{test.isPending ? "Testing…" : "Test"}
					</button>
				)}
				{pairable && !unpaired && (
					<button
						type="button"
						onClick={() => {
							setPairedNotice(null);
							setChangingChat((v) => !v);
						}}
						aria-expanded={changingChat}
						className={ROW_ACTION_CLASS}
					>
						Change chat
					</button>
				)}
				{fields.length > 0 && (
					<button type="button" onClick={() => setChangingOptions((v) => !v)} aria-expanded={changingOptions} className={ROW_ACTION_CLASS}>
						Change {fields[0]!.label.toLowerCase()}
					</button>
				)}
				<button
					type="button"
					onClick={() => setShowDeliveries((v) => !v)}
					aria-expanded={showDeliveries}
					className={ROW_ACTION_CLASS}
				>
					{tickets ? "Recent tickets" : "Recent notifications"}
				</button>
				{/* Unpaired too: a wrong bot token is why Find chats fails. */}
				{(paused || unpaired) && (
					<button type="button" onClick={() => setReplacing((v) => !v)} className={ROW_ACTION_CLASS}>
						Replace credential
					</button>
				)}
				{paused && !pausedForPairing && isAdmin && (
					<button
						type="button"
						onClick={() =>
							adopt.mutate(connection.id, {
								onSuccess: () => toast.success("You own this connection now"),
								onError: (e) => toast.error(errorMessage(e, "Couldn't take it over.")),
							})
						}
						disabled={adopt.isPending}
						className={ROW_ACTION_CLASS}
					>
						Take over
					</button>
				)}
				<button
					type="button"
					onClick={async () => {
						const ok = await confirmAction({
							title: `Delete ${connection.name}?`,
							description: tickets ? "Rules that open tickets through it stop doing so." : "Rules that notify through it stop doing so.",
							confirmLabel: "Delete",
						});
						if (!ok) return;
						remove.mutate(connection.id, {
							onError: (e) => toast.error(errorMessage(e, "Couldn't delete it.")),
						});
					}}
					className={cn(ROW_ACTION_CLASS, "hover:text-destructive")}
				>
					Delete
				</button>
			</div>

			{pairedNotice ? (
				<p role="status" className="mt-1 break-words text-xs text-success">
					{pairedNotice}
				</p>
			) : null}

			{(unpaired || changingChat) && (
				<PairPanel
					connection={connection}
					onCancel={unpaired ? undefined : () => setChangingChat(false)}
					onPaired={(name) => {
						setChangingChat(false);
						setTestResult(null);
						setPairedNotice(`Paired with ${name}`);
					}}
				/>
			)}

			{testResult ? (
				<p
					role="status"
					className={cn("mt-1 break-words text-xs", testResult.ok ? "text-success" : "text-destructive")}
				>
					{testResult.text}
				</p>
			) : null}

			{replacing && (
				<form onSubmit={replace} className="mt-2 space-y-2">
					<SettingsField
						label={adapter.secretLabel}
						type="password"
						autoComplete="off"
						spellCheck={false}
						value={secret}
						onChange={(e) => setSecret(e.target.value)}
						hint={<span className="block break-words">{adapter.secretHelp}</span>}
						error={replaceError}
					/>
					<div className="flex justify-end gap-2">
						<button type="button" onClick={() => setReplacing(false)} className={SECONDARY_BUTTON_CLASS}>
							Cancel
						</button>
						<button type="submit" disabled={!secret.trim() || update.isPending} className={PRIMARY_BUTTON_CLASS}>
							Save
						</button>
					</div>
				</form>
			)}

			{changingOptions && <OptionsEditor connection={connection} fields={fields} onDone={() => setChangingOptions(false)} onSaved={() => setTestResult(null)} />}

			{showDeliveries && (tickets ? <Tickets connectionId={connection.id} /> : <Deliveries connectionId={connection.id} />)}
		</li>
	);
}

/** The options with surrounding spaces removed and empty ones left out. */
function trimmedOptions(options: ConnectionOptions): ConnectionOptions {
	const out: ConnectionOptions = {};
	for (const [key, value] of Object.entries(options) as [keyof ConnectionOptions, string | undefined][]) {
		if (value?.trim()) out[key] = value.trim();
	}
	return out;
}

/** The settings a ticket adapter needs beside its credential (GitHub's repository). */
function OptionFields({
	fields,
	value,
	onChange,
	error,
}: {
	fields: AdapterOptionField[];
	value: ConnectionOptions;
	onChange: (next: ConnectionOptions) => void;
	error?: string | null;
}) {
	return (
		<>
			{fields.map((field) => (
				<SettingsField
					key={field.key}
					label={field.label}
					autoComplete="off"
					spellCheck={false}
					value={value[field.key] ?? ""}
					onChange={(e) => onChange({ ...value, [field.key]: e.target.value })}
					placeholder={field.placeholder}
					hint={<span className="block break-words">{field.help}</span>}
					error={error}
				/>
			))}
		</>
	);
}

/** Change a ticket connection's settings (another repository). Lifts a pause the old one caused. */
function OptionsEditor({
	connection,
	fields,
	onDone,
	onSaved,
}: {
	connection: Connection;
	fields: AdapterOptionField[];
	onDone: () => void;
	/** The settings changed: a test result shown for the old ones no longer holds. */
	onSaved: () => void;
}) {
	const update = useUpdateConnection();
	const [options, setOptions] = useState<ConnectionOptions>(() => ({ ...connection.options }));
	const [error, setError] = useState<string | null>(null);
	const save = (e: React.FormEvent) => {
		e.preventDefault();
		setError(null);
		const missing = fields.find((f) => f.required && !(options[f.key] ?? "").trim());
		if (missing) return setError(`Fill in the ${missing.label.toLowerCase()}.`);
		update.mutate(
			{ id: connection.id, patch: { options: trimmedOptions(options) } },
			{
				onSuccess: () => {
					toast.success("Saved");
					onSaved();
					onDone();
				},
				onError: (err) => setError(errorMessage(err, "Couldn't save it.")),
			},
		);
	};
	return (
		<form onSubmit={save} className="mt-2 space-y-2" noValidate>
			<OptionFields fields={fields} value={options} onChange={setOptions} error={error} />
			<div className="flex justify-end gap-2">
				<button type="button" onClick={onDone} className={SECONDARY_BUTTON_CLASS}>
					Cancel
				</button>
				<button type="submit" disabled={update.isPending} className={PRIMARY_BUTTON_CLASS}>
					Save
				</button>
			</div>
		</form>
	);
}

/** A ticket's state, in plain words. */
const TICKET_STATE: Record<Ticket["state"], string> = {
	pending: "Waiting",
	creating: "Opening",
	searching: "Checking",
	linked: "Open",
	failed: "Failed",
};

/** A ticket connection's recent tickets: one row per conversation, with a Retry for a failed one. */
function Tickets({ connectionId }: { connectionId: string }) {
	const tickets = useConnectionTickets(connectionId);
	const retry = useRetryConnectionTicket();
	const list = tickets.data ?? [];

	return (
		<ul className="mt-2 divide-y divide-border border-t border-border">
			{list.map((t) => {
				const replies = t.comments.sent + t.comments.pending + t.comments.failed;
				return (
					<li key={t.id} className="flex items-start gap-2 py-1.5">
						<div className="min-w-0 flex-1">
							<p className="truncate text-sm text-text-primary">
								{t.url && t.remoteKey ? (
									<a href={t.url} target="_blank" rel="noreferrer noopener" className="text-accent hover:underline">
										{t.remoteKey}
									</a>
								) : null}
								{t.url && t.remoteKey ? " " : null}
								{t.subject || "(no subject)"}
							</p>
							<p className="break-words text-xs text-text-secondary">
								{[
									t.mailbox,
									TICKET_STATE[t.state] ?? t.state,
									replies > 0 ? `${replies} ${replies === 1 ? "reply" : "replies"}` : null,
									formatListDate(t.createdAt),
								]
									.filter(Boolean)
									.join(" · ")}
							</p>
							{(t.state === "failed" || t.comments.failed > 0) && t.lastError ? (
								<p className="break-words text-xs text-destructive">{t.lastError}</p>
							) : null}
						</div>
						{(t.state === "failed" || (t.state === "linked" && t.comments.failed > 0)) && (
							<button
								type="button"
								onClick={() =>
									retry.mutate({ connectionId, ticketId: t.id }, { onError: (e) => toast.error(errorMessage(e, "Couldn't retry it.")) })
								}
								disabled={retry.isPending}
								className={cn(ROW_ACTION_CLASS, "shrink-0")}
							>
								Retry
							</button>
						)}
					</li>
				);
			})}
			{list.length === 0 && tickets.isLoading && <li aria-busy="true" className="my-1.5 h-8 animate-pulse rounded-[6px] bg-bg-muted" />}
			{list.length === 0 && !tickets.isLoading && !tickets.isError && <li className="py-1.5 text-xs text-text-tertiary">No tickets yet.</li>}
			{tickets.isError && <li className="py-1.5 text-xs text-destructive">{errorMessage(tickets.error, "Couldn't load recent tickets.")}</li>}
		</ul>
	);
}

/**
 * Telegram: pair the connection with a chat that wrote to the bot. A plain
 * block under the row (a rule above it, no card, no indent): two numbered
 * steps, then the chats found as rows with a Pair button each.
 */
function PairPanel({
	connection,
	onCancel,
	onPaired,
}: {
	connection: Connection;
	/** Shown when changing the chat of a paired connection; an unpaired one has nothing to go back to. */
	onCancel?: () => void;
	onPaired: (chatName: string) => void;
}) {
	const find = usePairConnection();
	const pair = usePairConnection();
	/** null until "Find chats" has answered once. */
	const [chats, setChats] = useState<TelegramChat[] | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [pairingId, setPairingId] = useState<string | null>(null);
	const headingId = useId();
	const busy = find.isPending || pair.isPending;

	/** A 422 chat_not_found also lists the chats found, so the list stays current. */
	const keepChats = (e: unknown) => {
		const listed = e instanceof ApiError ? e.body.chats : undefined;
		if (Array.isArray(listed)) setChats(listed as TelegramChat[]);
	};

	const findChats = () => {
		setError(null);
		find.mutate(
			{ id: connection.id },
			{
				onSuccess: (r) => setChats(r.chats),
				onError: (e) => {
					keepChats(e);
					setError(errorMessage(e, "Couldn't reach Telegram."));
				},
			},
		);
	};

	// mutateAsync, not mutate's callbacks: pairing an unpaired connection
	// unmounts this panel (the row stops asking), and the row must still hear it.
	const pairWith = async (chat: TelegramChat) => {
		setError(null);
		setPairingId(chat.id);
		try {
			const r = await pair.mutateAsync({ id: connection.id, chatId: chat.id });
			setChats(r.chats);
			onPaired(r.connection.options?.chatName || chat.name);
		} catch (e) {
			keepChats(e);
			setError(errorMessage(e, "Couldn't pair that chat."));
		} finally {
			setPairingId(null);
		}
	};

	return (
		<section aria-labelledby={headingId} className="mt-2 space-y-2 border-t border-border pt-2">
			<p id={headingId} className="text-[11px] font-medium text-text-secondary">
				Pair a chat
			</p>
			<ol className="list-inside list-decimal space-y-2 text-xs text-text-secondary">
				<li className="break-words">Send any message to your bot in Telegram (or add it to a group).</li>
				<li>
					<button type="button" onClick={findChats} disabled={busy} className={SECONDARY_BUTTON_CLASS}>
						{find.isPending ? <Loader2 size={13} className="animate-spin" aria-hidden /> : null}
						Find chats
					</button>
				</li>
			</ol>

			{chats && chats.length > 0 ? (
				<ul className="divide-y divide-border border-t border-border">
					{chats.map((chat) => {
						const current = chat.id === connection.options?.chatId;
						return (
							<li key={chat.id} className="flex items-center gap-2 py-1.5">
								<div className="min-w-0 flex-1">
									<p className="break-words text-sm text-text-primary">{chat.name}</p>
									<p className="break-all text-xs text-text-secondary">
										{CHAT_TYPE[chat.type] ?? chat.type} · {chat.id}
									</p>
								</div>
								{current ? (
									<Pill tone="success">Paired</Pill>
								) : (
									<button
										type="button"
										onClick={() => void pairWith(chat)}
										disabled={busy}
										className={cn(ROW_ACTION_CLASS, "shrink-0")}
									>
										{pairingId === chat.id ? "Pairing…" : "Pair"}
									</button>
								)}
							</li>
						);
					})}
				</ul>
			) : null}
			{chats && chats.length === 0 ? (
				<p className="text-xs text-text-tertiary">No chats yet. Send your bot a message, then Find chats again.</p>
			) : null}

			<InlineError message={error} />

			{onCancel ? (
				<div className="flex justify-end">
					<button type="button" onClick={onCancel} className={SECONDARY_BUTTON_CLASS}>
						Cancel
					</button>
				</div>
			) : null}
		</section>
	);
}

function Deliveries({ connectionId }: { connectionId: string }) {
	const deliveries = useConnectionDeliveries(connectionId);
	const retry = useRetryConnectionDelivery();
	const list = deliveries.data ?? [];

	return (
		<ul className="mt-2 divide-y divide-border border-t border-border">
			{list.map((d) => (
				<li key={d.id} className="flex items-start gap-2 py-1.5">
					<div className="min-w-0 flex-1">
						<p className="truncate text-sm text-text-primary">{d.subject || "(no subject)"}</p>
						<p className="break-words text-xs text-text-secondary">
							{[d.mailbox, DELIVERY_STATUS[d.status] ?? d.status, formatListDate(d.createdAt)]
								.filter(Boolean)
								.join(" · ")}
						</p>
						{d.status === "failed" && d.lastError ? (
							<p className="break-words text-xs text-destructive">{d.lastError}</p>
						) : null}
					</div>
					{d.status === "failed" && (
						<button
							type="button"
							onClick={() =>
								retry.mutate(
									{ connectionId, deliveryId: d.id },
									{ onError: (e) => toast.error(errorMessage(e, "Couldn't retry it.")) },
								)
							}
							disabled={retry.isPending}
							className={cn(ROW_ACTION_CLASS, "shrink-0")}
						>
							Retry
						</button>
					)}
				</li>
			))}
			{list.length === 0 && deliveries.isLoading && (
				<li aria-busy="true" className="my-1.5 h-8 animate-pulse rounded-[6px] bg-bg-muted" />
			)}
			{list.length === 0 && !deliveries.isLoading && !deliveries.isError && (
				<li className="py-1.5 text-xs text-text-tertiary">Nothing sent yet.</li>
			)}
			{deliveries.isError && (
				<li className="py-1.5 text-xs text-destructive">
					{errorMessage(deliveries.error, "Couldn't load recent notifications.")}
				</li>
			)}
		</ul>
	);
}

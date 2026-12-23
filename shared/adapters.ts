/**
 * Installable integrations ("adapters") and their connections.
 *
 * An adapter is code that ships with the app (Discord, Slack, Telegram,
 * Microsoft Teams, ntfy, GitHub Issues, Linear) and costs nothing until an
 * administrator installs it. A connection is one configured destination of an
 * installed adapter: one Discord channel's webhook, say, covering some
 * mailboxes. Adapters are of two kinds: `notify` ones post a message (a rule's
 * `notify` action), `ticket` ones open an issue per conversation and add each
 * reply as a comment (a rule's `create_ticket` action). Each connection has
 * its own Durable Object (ConnectorDO) holding its queue, retries and history,
 * so connections never slow each other or the mailbox down.
 *
 * A `preview` adapter ships in the code but is not offered: it is left out of
 * the catalogue and cannot be installed unless the deployment names it in the
 * `CLOUDMAIL_PREVIEW_ADAPTERS` variable (see {@link adapterListed}).
 *
 * Pure: shared by the Worker, the UI, the CLI's docs and tests.
 */

import { validatePublicHttpsUrl } from "./outbound-url";

export type AdapterType = "discord" | "slack" | "telegram" | "teams" | "ntfy" | "github" | "linear";

export const ADAPTER_TYPES: readonly AdapterType[] = ["discord", "slack", "telegram", "teams", "ntfy", "github", "linear"];

/** `notify`: posts a message. `ticket`: one issue per conversation, replies as comments. */
export type AdapterKind = "notify" | "ticket";

/** A plain setting a connection of this adapter needs, for the form and the CLI. */
export interface AdapterOptionField {
	key: "repo" | "teamId";
	label: string;
	help: string;
	placeholder: string;
	required: boolean;
}

export interface AdapterInfo {
	type: AdapterType;
	kind: AdapterKind;
	label: string;
	/** One line, for the catalogue. */
	description: string;
	/** What the credential is, for the form and the CLI help. */
	secretLabel: string;
	/** How to get it, in one or two plain sentences. */
	secretHelp: string;
	/**
	 * Telegram only: a connection is usable once a chat is paired. Message the
	 * bot, then `POST /connections/:id/pair` lists the chats that wrote to it.
	 */
	needsPairing?: boolean;
	/** Settings beside the credential (GitHub's repository, Linear's team). */
	optionFields?: AdapterOptionField[];
	/**
	 * Built but not offered yet: hidden from the catalogue and not installable
	 * unless named in `CLOUDMAIL_PREVIEW_ADAPTERS`. See {@link adapterListed}.
	 */
	preview?: boolean;
}

export const ADAPTERS: Record<AdapterType, AdapterInfo> = {
	discord: {
		type: "discord",
		kind: "notify",
		label: "Discord",
		description: "Post a message to a Discord channel when a rule matches.",
		secretLabel: "Channel webhook URL",
		secretHelp:
			"In Discord: Server settings → Integrations → Webhooks → New webhook, pick the channel, then Copy webhook URL.",
	},
	slack: {
		type: "slack",
		kind: "notify",
		label: "Slack",
		description: "Post a message to a Slack channel when a rule matches.",
		secretLabel: "Incoming webhook URL",
		secretHelp:
			"In Slack: create an app at api.slack.com/apps, turn on Incoming Webhooks, add one for the channel, then copy its URL (https://hooks.slack.com/services/…).",
	},
	telegram: {
		type: "telegram",
		kind: "notify",
		label: "Telegram",
		description: "Send a message to a Telegram chat, group or channel when a rule matches.",
		secretLabel: "Bot token",
		secretHelp:
			"Message @BotFather in Telegram, send /newbot and copy the token. Then send any message to your bot (or add it to the group) and pair the chat here.",
		needsPairing: true,
	},
	teams: {
		type: "teams",
		kind: "notify",
		label: "Microsoft Teams",
		description: "Post a card to a Teams channel or chat when a rule matches.",
		secretLabel: "Workflow URL",
		secretHelp:
			"In Teams: open the channel's … menu → Workflows → \"Post to a channel when a webhook request is received\", finish it, then copy the URL it shows. The workflow belongs to the person who made it.",
	},
	ntfy: {
		type: "ntfy",
		kind: "notify",
		label: "ntfy",
		description: "Push a notification to your phone through ntfy (ntfy.sh or your own server).",
		secretLabel: "Topic URL",
		secretHelp:
			"The topic's address, such as https://ntfy.sh/a-long-random-name. Anyone who knows a public topic can read it, so pick a long random name, or use a protected topic: add ?auth=… to the URL (ntfy's query-parameter login).",
	},
	github: {
		type: "github",
		kind: "ticket",
		label: "GitHub Issues",
		description: "Open a GitHub issue for each new conversation, and add replies as comments.",
		secretLabel: "Access token",
		secretHelp:
			"On GitHub: Settings → Developer settings → Fine-grained tokens → Generate new token. Pick only the one repository, and give it Issues: Read and write. Copy the token (github_pat_…).",
		optionFields: [
			{ key: "repo", label: "Repository", help: "The repository issues go to, as owner/name.", placeholder: "acme/support", required: true },
		],
	},
	linear: {
		type: "linear",
		kind: "ticket",
		label: "Linear",
		description: "Open a Linear issue for each new conversation, and add replies as comments.",
		secretLabel: "API key",
		secretHelp: "In Linear: Settings → Security & access → Personal API keys → New key. Copy the key (lin_api_…).",
		optionFields: [
			{
				key: "teamId",
				label: "Team id",
				help: "The id of the team issues go to (a UUID). In Linear, open the team's settings, or ask the API for teams { nodes { id name } }.",
				placeholder: "9cfb482a-81e3-4154-b5b9-2c805e70a02d",
				required: true,
			},
		],
		preview: true,
	},
};

/** The environment variable that turns preview adapters on: a comma list of types, such as "linear". */
export const PREVIEW_ADAPTERS_ENV = "CLOUDMAIL_PREVIEW_ADAPTERS";

/** The preview adapters a deployment turned on, from its `CLOUDMAIL_PREVIEW_ADAPTERS` value. */
export function enabledPreviewAdapters(value: unknown): Set<AdapterType> {
	if (typeof value !== "string") return new Set();
	return new Set(
		value
			.split(/[\s,]+/)
			.map((x) => x.trim().toLowerCase())
			.filter((x): x is AdapterType => isAdapterType(x) && ADAPTERS[x].preview === true),
	);
}

/**
 * Whether an adapter is offered on this deployment: every adapter that is
 * not a preview, and a preview one only when the deployment turned it on.
 * `env` is anything with the variable (the Worker's env); absent means off.
 */
export function adapterListed(type: AdapterType, env: unknown): boolean {
	if (!ADAPTERS[type]?.preview) return true;
	const value = env && typeof env === "object" ? (env as Record<string, unknown>)[PREVIEW_ADAPTERS_ENV] : undefined;
	return enabledPreviewAdapters(value).has(type);
}

/** The adapter types offered on this deployment, in catalogue order. */
export function listedAdapterTypes(env: unknown): AdapterType[] {
	return ADAPTER_TYPES.filter((type) => adapterListed(type, env));
}

/** Adapters that are never previews: what tool schemas and help text may name. */
export const STABLE_ADAPTER_TYPES: readonly AdapterType[] = ADAPTER_TYPES.filter((type) => !ADAPTERS[type].preview);

export function adapterKind(type: AdapterType): AdapterKind {
	return ADAPTERS[type]?.kind ?? "notify";
}

/**
 * Why a rule action cannot use a connection of this adapter, or null: `notify`
 * posts through a chat or push connection, `create_ticket` opens tickets
 * through a ticket connection.
 */
export function connectionActionKindProblem(action: string, type: AdapterType): string | null {
	const kind = adapterKind(type);
	if (action === "notify" && kind !== "notify") return `${ADAPTERS[type].label} opens tickets; use create_ticket with it, not notify.`;
	if (action === "create_ticket" && kind !== "ticket") return `${ADAPTERS[type].label} posts messages; use notify with it. create_ticket needs a ticket connection, such as GitHub Issues.`;
	return null;
}

/** What to tell someone whose rule names a connection of an adapter that is not offered here. */
export function adapterNotListedProblem(type: AdapterType): string {
	return `${ADAPTERS[type].label} is not turned on for this deployment, so a rule cannot use this connection.`;
}

/**
 * The connections a rule form may offer: not those of a preview adapter this
 * deployment switched off. `listed` is the catalogue, null until it is known.
 */
export function offeredConnections<T extends { adapter: AdapterType }>(connections: readonly T[], listed: readonly AdapterType[] | null): T[] {
	return connections.filter((c) => !ADAPTERS[c.adapter]?.preview || !!listed?.includes(c.adapter));
}

export function isAdapterType(value: unknown): value is AdapterType {
	return typeof value === "string" && (ADAPTER_TYPES as readonly string[]).includes(value);
}

export type ConnectionStatus = "active" | "paused";

export interface Connection {
	id: string;
	adapter: AdapterType;
	name: string;
	/** Mailboxes whose rules may use it; null for every mailbox (administrators only). */
	mailboxes: string[] | null;
	status: ConnectionStatus;
	/** Why it is paused: the credential was refused, or its owner lost access. */
	pausedReason: string | null;
	/** The end of the credential, so two can be told apart. Never the credential. */
	secretHint: string;
	/** Settings that are not secret: for Telegram, the paired chat. */
	options: ConnectionOptions;
	createdBy: string | null;
	createdAt: string;
	updatedAt: string;
}

/** Per-adapter settings kept in plain text beside the sealed credential. */
export interface ConnectionOptions {
	/** Telegram: the chat messages go to, set by pairing. */
	chatId?: string;
	/** Telegram: the chat's name when it was paired, for people to recognise. */
	chatName?: string;
	/** GitHub Issues: the repository, `owner/name`. */
	repo?: string;
	/** Linear: the team's id (a UUID). */
	teamId?: string;
}

/** GitHub's own rules for an owner (39 characters) and a repository name (100). */
const GITHUB_REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Whether a change to these options is one a pause asks a person to make (a
 * newly paired chat, another repository or team), so it lifts the pause.
 */
export function optionsLiftPause(options: ConnectionOptions | undefined): boolean {
	return !!options && (options.chatId !== undefined || options.repo !== undefined || options.teamId !== undefined);
}

/** Keep only the options an adapter uses, checked; anything else is dropped. */
export function cleanConnectionOptions(type: AdapterType, raw: unknown): { ok: true; options: ConnectionOptions } | { ok: false; error: string } {
	const input = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
	// Options are replaced as a whole, so another service's option must not pass as
	// "none of ours": on Telegram that would unpair the chat.
	for (const [key, owner] of [["repo", "github"], ["teamId", "linear"]] as const) {
		if (input[key] !== undefined && type !== owner) return { ok: false, error: `${ADAPTERS[type].label} has no "${key}" option` };
	}
	if (type === "github") {
		const repo = typeof input.repo === "string" ? input.repo.trim().replace(/^https:\/\/github\.com\//i, "").replace(/(\.git)?\/?$/, "") : "";
		if (!repo) return { ok: false, error: "GitHub Issues needs the repository, as owner/name" };
		if (!GITHUB_REPO_RE.test(repo) || repo.endsWith("/.") || repo.endsWith("/..")) return { ok: false, error: "That is not a GitHub repository (owner/name)" };
		return { ok: true, options: { repo } };
	}
	if (type === "linear") {
		const teamId = typeof input.teamId === "string" ? input.teamId.trim().toLowerCase() : "";
		if (!teamId) return { ok: false, error: "Linear needs the team id" };
		if (!UUID_RE.test(teamId)) return { ok: false, error: "A Linear team id is a UUID, such as 9cfb482a-81e3-4154-b5b9-2c805e70a02d" };
		return { ok: true, options: { teamId } };
	}
	if (type !== "telegram") return { ok: true, options: {} };
	const options: ConnectionOptions = {};
	if (input.chatId !== undefined && input.chatId !== null && input.chatId !== "") {
		const chatId = String(input.chatId).trim();
		// A user or group id (negative for groups), or a public channel's @name.
		if (!/^(-?\d{1,20}|@[A-Za-z][A-Za-z0-9_]{4,31})$/.test(chatId)) return { ok: false, error: "That is not a Telegram chat id" };
		options.chatId = chatId;
	}
	if (typeof input.chatName === "string" && input.chatName.trim()) options.chatName = input.chatName.trim().slice(0, 100);
	return { ok: true, options };
}

/** Connection ids: `con_` and 24 hex characters. */
export const CONNECTION_ID_RE = /^con_[0-9a-f]{24}$/;

export function isConnectionId(value: unknown): value is string {
	return typeof value === "string" && CONNECTION_ID_RE.test(value);
}

/** Most connections on a deployment. */
export const MAX_CONNECTIONS = 50;

/** What a `notify` action sends: the message that matched, in short. */
export interface NotifyEvent {
	mailbox: string;
	emailId: string;
	/** The name of the rule that sent it. */
	rule: string | null;
	subject: string;
	from: string;
	fromName: string | null;
	/** Plain text, at most a few hundred characters. */
	snippet: string;
	receivedAt: string;
	/** A link to open the message in the app, when the app's address is known. */
	link: string | null;
	/**
	 * For a rule on mail this mailbox sent: what happened (sent, bounced,
	 * opened, followup_due), and who it was sent to. Absent for incoming mail.
	 */
	trigger?: "sent" | "bounced" | "opened" | "followup_due";
	to?: string | null;
}

/** The words a card leads with for an event on sent mail. */
export const NOTIFY_TRIGGER_LABELS: Readonly<Record<NonNullable<NotifyEvent["trigger"]>, string>> = {
	sent: "Sent",
	bounced: "Bounced",
	opened: "Opened",
	followup_due: "No reply yet",
};

/** Most characters of a message's text a ticket or comment carries. */
export const TICKET_TEXT_LIMIT = 20_000;

/**
 * What a `create_ticket` action hands to a ticket connection: one received
 * message, with what threading needs. The connection opens a ticket for a new
 * conversation and adds a reply (In-Reply-To or References naming a message
 * it already has, for the same `deliveredTo`) as a comment.
 */
export interface TicketEvent {
	mailbox: string;
	emailId: string;
	/** The address that routed it here (a group, an alias, or the mailbox). Conversations are kept apart per address. */
	deliveredTo: string;
	/** The message's Message-ID, without angle brackets; null when it had none. */
	messageId: string | null;
	/** With no Message-ID: the received event id, which every group copy of one message shares. */
	receivedId?: string | null;
	inReplyTo: string | null;
	references: string[];
	/** The name of the rule that asked for it. */
	rule: string | null;
	subject: string;
	from: string;
	fromName: string | null;
	/** Plain text of what the sender wrote (quoted history left out), at most {@link TICKET_TEXT_LIMIT} characters. */
	text: string;
	receivedAt: string;
	/** A link to open the message in the app, when the app's address is known. */
	link: string | null;
}

/**
 * Where a ticket system sends its own mail from. A ticket rule skips mail from
 * these by default, or a ticket system's "new comment" email would open a
 * ticket of its own.
 */
export const TICKET_NOTIFICATION_DOMAINS: readonly string[] = ["github.com", "linear.app", "atlassian.net", "zendesk.com"];

const DISCORD_HOSTS = ["discord.com", "discordapp.com", "ptb.discord.com", "canary.discord.com"];
const SLACK_HOSTS = ["hooks.slack.com"];
const TELEGRAM_HOSTS = ["api.telegram.org"];
const GITHUB_HOSTS = ["api.github.com"];
const LINEAR_HOSTS = ["api.linear.app"];
/** Power Automate (Workflows) hosts, by suffix: regional logic.azure.com, and the newer per-environment powerplatform.com. */
const TEAMS_HOST_SUFFIXES = [".logic.azure.com", ".powerplatform.com"];

type SecretCheck = { ok: true; secret: string } | { ok: false; error: string };

function parseHttps(value: string, wrong: string): URL | string {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return "Not a URL";
	}
	if (url.protocol !== "https:" || url.username || url.password || url.port) return wrong;
	return url;
}

/**
 * The adapter's credential, checked. Returns the normalised credential, or an
 * error to show:
 *   - Discord, Slack, Teams: the webhook (or workflow) URL, on the service's own hosts;
 *   - Telegram: a bot token;
 *   - ntfy: a topic URL on any public https host (ntfy.sh or self-hosted).
 */
export function checkAdapterSecret(type: AdapterType, raw: unknown): SecretCheck {
	if (typeof raw !== "string" || raw.trim() === "") return { ok: false, error: `${ADAPTERS[type].secretLabel} is required` };
	const value = raw.trim();
	switch (type) {
		case "discord": {
			const url = parseHttps(value, "A Discord webhook URL starts with https://discord.com/api/webhooks/");
			if (typeof url === "string") return { ok: false, error: url };
			if (!DISCORD_HOSTS.includes(url.hostname)) return { ok: false, error: "A Discord webhook URL starts with https://discord.com/api/webhooks/" };
			if (!/^\/api\/(v\d+\/)?webhooks\/\d+\/[\w-]+\/?$/.test(url.pathname)) {
				return { ok: false, error: "That is not a Discord channel webhook URL" };
			}
			url.search = "";
			url.hash = "";
			return { ok: true, secret: url.toString().replace(/\/$/, "") };
		}
		case "slack": {
			const url = parseHttps(value, "A Slack webhook URL starts with https://hooks.slack.com/services/");
			if (typeof url === "string") return { ok: false, error: url };
			if (!SLACK_HOSTS.includes(url.hostname) || !/^\/services\/[A-Z0-9]+\/[A-Z0-9]+\/[A-Za-z0-9]+\/?$/.test(url.pathname)) {
				return { ok: false, error: "That is not a Slack incoming webhook URL (https://hooks.slack.com/services/…)" };
			}
			url.search = "";
			url.hash = "";
			return { ok: true, secret: url.toString().replace(/\/$/, "") };
		}
		case "telegram": {
			if (!/^\d{5,15}:[A-Za-z0-9_-]{30,60}$/.test(value)) return { ok: false, error: "That is not a Telegram bot token (it looks like 123456789:AA…)" };
			return { ok: true, secret: value };
		}
		case "teams": {
			const url = parseHttps(value, "A Teams workflow URL starts with https://");
			if (typeof url === "string") return { ok: false, error: url };
			if (!TEAMS_HOST_SUFFIXES.some((suffix) => url.hostname.endsWith(suffix))) {
				return { ok: false, error: "That is not a Teams Workflows URL (it is on logic.azure.com or powerplatform.com)" };
			}
			url.hash = "";
			// The query carries the workflow's signature (sig=…): kept, it is the credential.
			return { ok: true, secret: url.toString() };
		}
		case "ntfy": {
			const checked = validatePublicHttpsUrl(value, { purpose: "webhook" });
			if (!checked.ok) return { ok: false, error: checked.error.replace(/^Webhook/, "Topic") };
			const url = new URL(checked.url);
			if (!/^\/[A-Za-z0-9_-]{1,64}\/?$/.test(url.pathname)) {
				return { ok: false, error: "A topic URL is the server and one topic name, such as https://ntfy.sh/a-long-random-name" };
			}
			// Only ntfy's ?auth= login is kept from the query.
			const auth = url.searchParams.get("auth");
			url.search = auth ? `?auth=${encodeURIComponent(auth)}` : "";
			url.hash = "";
			url.pathname = url.pathname.replace(/\/$/, "");
			return { ok: true, secret: url.toString() };
		}
		case "github": {
			// Fine-grained tokens (github_pat_…) are what the help asks for; classic ones (ghp_…) work too.
			if (!/^(github_pat_[A-Za-z0-9_]{22,255}|ghp_[A-Za-z0-9]{36,255})$/.test(value)) {
				return { ok: false, error: "That is not a GitHub access token (it starts with github_pat_)" };
			}
			return { ok: true, secret: value };
		}
		case "linear": {
			if (!/^lin_api_[A-Za-z0-9]{20,100}$/.test(value)) return { ok: false, error: "That is not a Linear API key (it starts with lin_api_)" };
			return { ok: true, secret: value };
		}
	}
}

/**
 * Whether an adapter may call this host. Checked again before every request.
 * ntfy may be self-hosted, so its one allowed host is the one in its own
 * (checked, public) topic URL.
 */
export function adapterHostAllowed(type: AdapterType, hostname: string, secret: string): boolean {
	switch (type) {
		case "discord":
			return DISCORD_HOSTS.includes(hostname);
		case "slack":
			return SLACK_HOSTS.includes(hostname);
		case "telegram":
			return TELEGRAM_HOSTS.includes(hostname);
		case "teams":
			return TEAMS_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix));
		case "ntfy":
			try {
				return new URL(secret).hostname === hostname;
			} catch {
				return false;
			}
		case "github":
			return GITHUB_HOSTS.includes(hostname);
		case "linear":
			return LINEAR_HOSTS.includes(hostname);
	}
}

/** The fixed hosts of an adapter (empty for ntfy, whose host is the topic URL's). */
export function adapterHosts(type: AdapterType): readonly string[] {
	switch (type) {
		case "discord":
			return DISCORD_HOSTS;
		case "slack":
			return SLACK_HOSTS;
		case "telegram":
			return TELEGRAM_HOSTS;
		case "github":
			return GITHUB_HOSTS;
		case "linear":
			return LINEAR_HOSTS;
		case "teams":
		case "ntfy":
			return [];
	}
}

/** The last four characters of a credential, for telling two apart. */
export function secretHint(secret: string): string {
	return secret.length <= 4 ? "…" : `…${secret.slice(-4)}`;
}

/** A hint that also names a self-hosted ntfy server (its host is not secret; the topic is). */
export function connectionSecretHint(type: AdapterType, secret: string): string {
	if (type === "ntfy") {
		try {
			const url = new URL(secret);
			return `${url.hostname}/…${url.pathname.slice(-4)}`;
		} catch {
			// fall through
		}
	}
	if (type === "teams") {
		try {
			return `${new URL(secret).hostname.split(".").slice(-3).join(".")} …${secret.slice(-4)}`;
		} catch {
			// fall through
		}
	}
	return secretHint(secret);
}

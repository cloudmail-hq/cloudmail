/**
 * Installable integrations ("adapters") and their connections.
 *
 * An adapter is code that ships with the app (Discord now; Slack, Telegram,
 * Teams and ntfy next) and costs nothing until an administrator installs it.
 * A connection is one configured destination of an installed adapter: one
 * Discord channel's webhook, say, covering some mailboxes. A rule's `notify`
 * action sends a message through a connection. Each connection has its own
 * Durable Object (ConnectorDO) holding its queue, retries and history, so
 * connections never slow each other or the mailbox down.
 *
 * Pure: shared by the Worker, the UI, the CLI's docs and tests.
 */

export type AdapterType = "discord";

export const ADAPTER_TYPES: readonly AdapterType[] = ["discord"];

export interface AdapterInfo {
	type: AdapterType;
	label: string;
	/** One line, for the catalogue. */
	description: string;
	/** What the credential is, for the form and the CLI help. */
	secretLabel: string;
	/** How to get it, in one or two plain sentences. */
	secretHelp: string;
}

export const ADAPTERS: Record<AdapterType, AdapterInfo> = {
	discord: {
		type: "discord",
		label: "Discord",
		description: "Post a message to a Discord channel when a rule matches.",
		secretLabel: "Channel webhook URL",
		secretHelp:
			"In Discord: Server settings → Integrations → Webhooks → New webhook, pick the channel, then Copy webhook URL.",
	},
};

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
	createdBy: string | null;
	createdAt: string;
	updatedAt: string;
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
}

const DISCORD_HOSTS = ["discord.com", "discordapp.com", "ptb.discord.com", "canary.discord.com"];

/**
 * The adapter's credential, checked. For Discord: a channel webhook URL on a
 * Discord host. Returns the normalised credential, or an error to show.
 */
export function checkAdapterSecret(type: AdapterType, raw: unknown): { ok: true; secret: string } | { ok: false; error: string } {
	if (typeof raw !== "string" || raw.trim() === "") return { ok: false, error: `${ADAPTERS[type].secretLabel} is required` };
	const value = raw.trim();
	switch (type) {
		case "discord": {
			let url: URL;
			try {
				url = new URL(value);
			} catch {
				return { ok: false, error: "Not a URL" };
			}
			if (url.protocol !== "https:" || !DISCORD_HOSTS.includes(url.hostname)) {
				return { ok: false, error: "A Discord webhook URL starts with https://discord.com/api/webhooks/" };
			}
			if (!/^\/api\/(v\d+\/)?webhooks\/\d+\/[\w-]+\/?$/.test(url.pathname)) {
				return { ok: false, error: "That is not a Discord channel webhook URL" };
			}
			url.search = "";
			url.hash = "";
			return { ok: true, secret: url.toString().replace(/\/$/, "") };
		}
	}
}

/** The hosts an adapter may call. Checked again before every request. */
export function adapterHosts(type: AdapterType): readonly string[] {
	switch (type) {
		case "discord":
			return DISCORD_HOSTS;
	}
}

/** The last four characters of a credential, for telling two apart. */
export function secretHint(secret: string): string {
	return secret.length <= 4 ? "…" : `…${secret.slice(-4)}`;
}

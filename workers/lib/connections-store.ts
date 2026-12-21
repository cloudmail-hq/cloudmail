/**
 * Installed adapters and their connections, in the webhook object's SQLite
 * (WebhookStore migration 0003). The registry: ConnectorDO asks here before
 * every delivery whether its connection still exists, is active, and who owns
 * it. Credentials are stored sealed (./connection-secrets.ts) and never leave
 * this store in clear.
 */

import {
	MAX_CONNECTIONS,
	isAdapterType,
	optionsLiftPause,
	type AdapterType,
	type Connection,
	type ConnectionOptions,
	type ConnectionStatus,
} from "../../shared/adapters";
import type { WebhookSql, WebhookTransaction } from "./webhooks-store";

interface Row {
	id: string;
	adapter: string;
	name: string;
	mailboxes: string | null;
	secret_ct: string;
	secret_hint: string;
	status: string;
	paused_reason: string | null;
	created_by: string | null;
	created_by_kind: string | null;
	created_at: number;
	updated_at: number;
	/** JSON ConnectionOptions; absent on rows from before migration 0004. */
	options?: string | null;
}

export class ConnectionLimitError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ConnectionLimitError";
	}
}

function parseMailboxes(raw: string | null): string[] | null {
	if (raw === null) return null;
	try {
		const parsed = JSON.parse(raw);
		return Array.isArray(parsed) ? parsed.map(String) : [];
	} catch {
		return [];
	}
}

function parseOptions(raw: string | null | undefined): ConnectionOptions {
	if (!raw) return {};
	try {
		const parsed = JSON.parse(raw);
		return parsed && typeof parsed === "object" ? (parsed as ConnectionOptions) : {};
	} catch {
		return {};
	}
}

function toConnection(row: Row): Connection {
	return {
		id: row.id,
		adapter: (isAdapterType(row.adapter) ? row.adapter : "discord") as AdapterType,
		name: row.name,
		mailboxes: parseMailboxes(row.mailboxes),
		status: (row.status === "paused" ? "paused" : "active") as ConnectionStatus,
		pausedReason: row.paused_reason,
		secretHint: row.secret_hint,
		options: parseOptions(row.options),
		createdBy: row.created_by,
		createdAt: new Date(Number(row.created_at)).toISOString(),
		updatedAt: new Date(Number(row.updated_at)).toISOString(),
	};
}

/** What ConnectorDO needs to send: never returned by any API. */
export interface ConnectionForDelivery {
	connection: Connection;
	secretCt: string;
	owner: { id: string | null; kind: "user" | "service" | null };
	/** Whether the connection's adapter is still installed. */
	installed: boolean;
}

export class AdapterNotInstalledError extends Error {
	override name = "AdapterNotInstalledError";
}

export class ConnectionChangedError extends Error {
	override name = "ConnectionChangedError";
}

/**
 * `updated_at` doubles as the connection's revision (pauses and updates are
 * conditional on it), so every write moves it forward, even two in the same
 * millisecond.
 */
function nextRevision(current: Connection, now: number): number {
	return Math.max(now, Date.parse(current.updatedAt) + 1);
}

export class ConnectionStore {
	constructor(
		private readonly sql: WebhookSql,
		private readonly transaction: WebhookTransaction,
	) {}

	// ── Adapters ───────────────────────────────────────────────────

	installedAdapters(): AdapterType[] {
		return this.sql
			.exec(`SELECT type FROM adapter_installs ORDER BY type`)
			.toArray()
			.map((r) => String(r.type))
			.filter(isAdapterType);
	}

	isInstalled(type: AdapterType): boolean {
		return this.sql.exec(`SELECT 1 AS x FROM adapter_installs WHERE type = ?`, type).toArray().length > 0;
	}

	install(type: AdapterType, by: string | null, now: number): void {
		this.sql.exec(`INSERT OR IGNORE INTO adapter_installs (type, installed_by, installed_at) VALUES (?, ?, ?)`, type, by, now);
	}

	/** Remove an adapter and, with it, its connections. Returns the removed connection ids. */
	uninstall(type: AdapterType): string[] {
		return this.transaction(() => {
			const ids = this.sql
				.exec(`SELECT id FROM connections WHERE adapter = ?`, type)
				.toArray()
				.map((r) => String(r.id));
			this.sql.exec(`DELETE FROM connections WHERE adapter = ?`, type);
			this.sql.exec(`DELETE FROM adapter_installs WHERE type = ?`, type);
			return ids;
		});
	}

	// ── Connections ────────────────────────────────────────────────

	list(): Connection[] {
		return (this.sql.exec(`SELECT * FROM connections ORDER BY created_at ASC`).toArray() as Row[]).map(toConnection);
	}

	get(id: string): Connection | null {
		const row = this.sql.exec(`SELECT * FROM connections WHERE id = ?`, id).toArray()[0] as Row | undefined;
		return row ? toConnection(row) : null;
	}

	forDelivery(id: string): ConnectionForDelivery | null {
		const row = this.sql.exec(`SELECT * FROM connections WHERE id = ?`, id).toArray()[0] as Row | undefined;
		if (!row) return null;
		const connection = toConnection(row);
		return {
			connection,
			secretCt: row.secret_ct,
			owner: {
				id: row.created_by,
				kind: row.created_by_kind === "user" || row.created_by_kind === "service" ? row.created_by_kind : null,
			},
			installed: this.isInstalled(connection.adapter),
		};
	}

	create(input: {
		id: string;
		adapter: AdapterType;
		name: string;
		mailboxes: string[] | null;
		secretCt: string;
		secretHint: string;
		options?: ConnectionOptions;
		createdBy: string | null;
		createdByKind: "user" | "service" | null;
		now: number;
	}): Connection {
		return this.transaction(() => {
			// Checked here too: the adapter may have been removed while the credential was sealed.
			if (!this.isInstalled(input.adapter)) throw new AdapterNotInstalledError(`${input.adapter} is not installed`);
			const count = Number(this.sql.exec(`SELECT COUNT(*) AS n FROM connections`).toArray()[0]?.n ?? 0);
			if (count >= MAX_CONNECTIONS) throw new ConnectionLimitError(`A deployment may have at most ${MAX_CONNECTIONS} connections`);
			this.sql.exec(
				`INSERT INTO connections (id, adapter, name, mailboxes, secret_ct, secret_hint, options, status, paused_reason,
				                          created_by, created_by_kind, created_at, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, 'active', NULL, ?, ?, ?, ?)`,
				input.id,
				input.adapter,
				input.name,
				input.mailboxes === null ? null : JSON.stringify(input.mailboxes),
				input.secretCt,
				input.secretHint,
				JSON.stringify(input.options ?? {}),
				input.createdBy,
				input.createdByKind,
				input.now,
				input.now,
			);
			return this.get(input.id)!;
		});
	}

	/**
	 * Change a connection. A new credential, or new mailboxes, also lifts a
	 * pause: those are the two things a pause asks a person to fix.
	 */
	update(
		id: string,
		patch: {
			name?: string;
			mailboxes?: string[] | null;
			secretCt?: string;
			secretHint?: string;
			/** Replaces the options (Telegram's paired chat, GitHub's repository, Linear's team). */
			options?: ConnectionOptions;
			now: number;
			ifUpdatedAt?: string;
		},
	): Connection | null {
		const current = this.get(id);
		if (!current) return null;
		// The caller was authorized against the connection as it read it; if it changed since, refuse.
		if (patch.ifUpdatedAt !== undefined && current.updatedAt !== patch.ifUpdatedAt) throw new ConnectionChangedError("The connection changed meanwhile. Load it again.");
		// A new credential, new mailboxes, a newly paired chat, another repository or team: the things a pause asks a person to fix.
		const resume = patch.secretCt !== undefined || patch.mailboxes !== undefined || optionsLiftPause(patch.options);
		this.sql.exec(
			`UPDATE connections
			    SET name = ?, mailboxes = ?, secret_ct = COALESCE(?, secret_ct), secret_hint = COALESCE(?, secret_hint),
			        options = COALESCE(?, options),
			        status = CASE WHEN ? = 1 THEN 'active' ELSE status END,
			        paused_reason = CASE WHEN ? = 1 THEN NULL ELSE paused_reason END,
			        updated_at = ?
			  WHERE id = ?`,
			patch.name ?? current.name,
			patch.mailboxes === undefined ? (current.mailboxes === null ? null : JSON.stringify(current.mailboxes)) : patch.mailboxes === null ? null : JSON.stringify(patch.mailboxes),
			patch.secretCt ?? null,
			patch.secretHint ?? null,
			patch.options === undefined ? null : JSON.stringify(patch.options),
			resume ? 1 : 0,
			resume ? 1 : 0,
			nextRevision(current, patch.now),
			id,
		);
		return this.get(id);
	}

	delete(id: string, ifUpdatedAt?: string): boolean {
		const before = this.get(id);
		if (!before) return false;
		if (ifUpdatedAt !== undefined && before.updatedAt !== ifUpdatedAt) throw new ConnectionChangedError("The connection changed meanwhile. Load it again.");
		this.sql.exec(`DELETE FROM connections WHERE id = ?`, id);
		return true;
	}

	/** Pause, with a reason a person can act on. Returns whether it was active before. */
	pause(id: string, reason: string, now: number, ifUpdatedAt?: string): boolean {
		const current = this.get(id);
		if (!current || current.status === "paused") return false;
		// Read before a fix landed (a new credential, an adoption): that fix wins.
		if (ifUpdatedAt !== undefined && current.updatedAt !== ifUpdatedAt) return false;
		this.sql.exec(`UPDATE connections SET status = 'paused', paused_reason = ?, updated_at = ? WHERE id = ?`, reason, nextRevision(current, now), id);
		return true;
	}

	/** An administrator takes over a connection paused because its owner lost access. */
	adopt(id: string, owner: { id: string | null; kind: "user" | "service" | null }, now: number, ifUpdatedAt?: string): Connection | null {
		const current = this.get(id);
		if (!current) return null;
		if (ifUpdatedAt !== undefined && current.updatedAt !== ifUpdatedAt) throw new ConnectionChangedError("The connection changed meanwhile. Load it again.");
		this.sql.exec(
			`UPDATE connections SET created_by = ?, created_by_kind = ?, status = 'active', paused_reason = NULL, updated_at = ? WHERE id = ?`,
			owner.id,
			owner.kind,
			nextRevision(this.get(id)!, now),
			id,
		);
		return this.get(id);
	}
}

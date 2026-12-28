/**
 * Mailbox looks, stored in the global AuthDO database (migration
 * `0035_mailbox_looks`), so the mailbox list reads all of them in one call.
 * In the mailbox's settings object they would cost one R2 read per mailbox.
 *
 * Synchronous methods over `AuthSql`, like `ProductStore`. The look is one JSON
 * column, checked on read, so a new field needs no migration.
 */

import type { AuthSql } from "../auth/store-core";
import {
	EMPTY_LOOK,
	isDefaultLook,
	LOOK_IMAGE_TYPES,
	MAILBOX_LOOK_KINDS,
	mergeLook,
	type MailboxLook,
	type MailboxLookPatch,
} from "../../shared/mailbox-look";

export interface StoredLook extends Omit<MailboxLook, "imageUrl"> {
	/** Type and version of the uploaded picture. The bytes are in R2. */
	image: { type: string; version: string } | null;
}

export type LookWriteResult =
	/** `replaced`: version of the picture this write ended, whose bytes the caller deletes. */
	| { ok: true; look: StoredLook; replaced: string | null }
	| { ok: false; error: string };

const empty = (): StoredLook => ({ ...EMPTY_LOOK, image: null });

function parse(raw: unknown): StoredLook {
	let v: Record<string, any>;
	try {
		v = JSON.parse(String(raw)) ?? {};
	} catch {
		return empty();
	}
	const image =
		v.image && typeof v.image.version === "string" && LOOK_IMAGE_TYPES.includes(v.image.type)
			? { type: v.image.type as string, version: v.image.version as string }
			: null;
	const kind = MAILBOX_LOOK_KINDS.includes(v.kind) ? v.kind : "auto";
	const base = empty();
	// Through the same rules as a write, one field at a time, so one bad value
	// (an icon a newer version had) doesn't lose the rest.
	for (const field of ["name", "color", "icon", "text"] as const) {
		if (v[field] == null) continue;
		const merged = mergeLook(base, { [field]: v[field] });
		if (merged.ok) Object.assign(base, merged.look);
	}
	if (kind === "image") return image ? { ...base, kind, image } : base;
	const merged = mergeLook(base, { kind });
	return merged.ok ? merged.look : base;
}

export class MailboxLookStore {
	constructor(private readonly sql: AuthSql) {}

	listLooks(): Record<string, StoredLook> {
		const out: Record<string, StoredLook> = {};
		// Domain looks share the table under `domain:<hostname>`; this list is
		// joined with the mailbox list, so it must carry mailboxes only.
		for (const row of this.sql.exec(`SELECT mailbox, look FROM mailbox_looks WHERE mailbox NOT LIKE 'domain:%'`).toArray() as any[]) {
			out[String(row.mailbox)] = parse(row.look);
		}
		return out;
	}

	listDomainLooks(): Record<string, StoredLook> {
		const out: Record<string, StoredLook> = {};
		for (const row of this.sql.exec(`SELECT mailbox, look FROM mailbox_looks WHERE mailbox LIKE 'domain:%'`).toArray() as any[]) {
			out[String(row.mailbox)] = parse(row.look);
		}
		return out;
	}

	getLook(mailbox: string): StoredLook {
		const row = this.sql.exec(`SELECT look FROM mailbox_looks WHERE mailbox = ?`, mailbox.toLowerCase()).toArray()[0] as any;
		return row ? parse(row.look) : empty();
	}

	private save(mailbox: string, look: StoredLook, now: number): StoredLook {
		const key = mailbox.toLowerCase();
		if (isDefaultLook(look)) this.deleteLook(key);
		else {
			this.sql.exec(
				`INSERT OR REPLACE INTO mailbox_looks (mailbox, look, updated_at) VALUES (?, ?, ?)`,
				key,
				JSON.stringify(look),
				now,
			);
		}
		return look;
	}

	updateLook(mailbox: string, patch: MailboxLookPatch, now: number): LookWriteResult {
		const merged = mergeLook(this.getLook(mailbox), patch);
		if (!merged.ok) return merged;
		const look = merged.look;
		// Choosing something else ends the uploaded picture.
		const replaced = look.kind === "image" ? null : (look.image?.version ?? null);
		if (look.kind !== "image") look.image = null;
		return { ok: true, look: this.save(mailbox, look, now), replaced };
	}

	setLookImage(mailbox: string, image: { type: string; version: string }, now: number): LookWriteResult & { ok: true } {
		const before = this.getLook(mailbox);
		return { ok: true, look: this.save(mailbox, { ...before, kind: "image", image }, now), replaced: before.image?.version ?? null };
	}

	deleteLook(mailbox: string): void {
		this.sql.exec(`DELETE FROM mailbox_looks WHERE mailbox = ?`, mailbox.toLowerCase());
	}
}

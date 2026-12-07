/**
 * Settings → mailbox → Storage: how much the mailbox holds, and how close its
 * database is to the Durable Object limit (10 GB on Workers Paid).
 *
 * Only the database counts toward that limit. Attachments and the stored
 * originals are in R2, so they are shown for information, not as part of the
 * meter. At the limit new mail can't be stored, so the section says so from
 * 80% (`shared/mailbox-storage.ts`).
 */

import { HardDrive } from "lucide-react";
import { mailboxStorageLevel } from "shared/mailbox-storage";
import { errorMessage } from "~/lib/toast";
import { useMailboxStorage } from "~/queries/mailboxes";

/** Decimal units, as Cloudflare counts the limit (1 GB = 10^9 bytes). */
export function formatStorage(bytes: number): string {
	if (bytes < 1_000) return `${bytes} B`;
	if (bytes < 1_000_000) return `${(bytes / 1_000).toFixed(1)} KB`;
	if (bytes < 1_000_000_000) return `${(bytes / 1_000_000).toFixed(1)} MB`;
	return `${(bytes / 1_000_000_000).toFixed(2)} GB`;
}

export default function StorageSettings({ mailboxId }: { mailboxId: string }) {
	const { data, isLoading, error } = useMailboxStorage(mailboxId);
	const level = data ? mailboxStorageLevel(data.database_bytes) : "ok";
	const pct = data ? Math.min(100, (data.database_bytes / data.database_limit_bytes) * 100) : 0;
	const tone = level === "urgent" ? "bg-destructive" : level === "warn" ? "bg-warning-text" : "bg-accent";

	return (
		<section id="storage" className="scroll-mt-20 rounded-[8px] border border-border bg-card p-5">
			<div className="mb-4">
				<h2 className="flex items-center gap-2 text-base font-semibold text-text-primary">
					<HardDrive size={15} className="text-text-tertiary" aria-hidden />
					Storage
				</h2>
				<p className="mt-1 text-sm text-text-secondary">
					Message text, headers and the search index are kept in this mailbox's database, which holds up to 10 GB.
					Attachments and original messages are kept in R2 and don't count toward it.
				</p>
			</div>

			{isLoading ? <p className="text-sm text-text-secondary">Loading…</p> : null}
			{error ? <p className="text-sm text-destructive">{errorMessage(error, "Couldn't load storage.")}</p> : null}

			{data ? (
				<div className="space-y-3">
					<div>
						<div className="flex items-baseline justify-between gap-2 text-sm">
							<span className="text-text-secondary">Database</span>
							<span className="tabular-nums text-text-primary">
								{formatStorage(data.database_bytes)} of {formatStorage(data.database_limit_bytes)}
							</span>
						</div>
						<div
							className="mt-1 h-1.5 overflow-hidden rounded-full bg-bg-muted"
							role="meter"
							aria-label={`Database: ${formatStorage(data.database_bytes)} of ${formatStorage(data.database_limit_bytes)}`}
							aria-valuemin={0}
							aria-valuemax={data.database_limit_bytes}
							aria-valuenow={Math.min(data.database_bytes, data.database_limit_bytes)}
						>
							<div className={`h-full ${tone}`} style={{ width: `${Math.max(pct, 0.5)}%` }} />
						</div>
					</div>

					{level !== "ok" ? (
						<p role={level === "urgent" ? "alert" : "status"} className="text-sm text-destructive">
							{level === "urgent"
								? "This mailbox is almost full. When the database reaches 10 GB, new mail can't be stored. Empty Trash and Spam, or delete old mail you don't need."
								: "This mailbox is over 80% full. Empty Trash and Spam, or set a retention rule, before it reaches 10 GB."}
						</p>
					) : null}

					<dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-xs text-text-secondary sm:grid-cols-4">
						<div>
							<dt>Messages</dt>
							<dd className="tabular-nums text-text-primary">{data.messages.toLocaleString()}</dd>
						</div>
						<div>
							<dt>Attachments (R2)</dt>
							<dd className="tabular-nums text-text-primary">{formatStorage(data.attachment_bytes)}</dd>
						</div>
						<div>
							<dt>Originals (R2)</dt>
							<dd className="tabular-nums text-text-primary">{formatStorage(data.original_bytes)}</dd>
						</div>
						<div>
							<dt>With an original</dt>
							<dd className="tabular-nums text-text-primary">{data.originals.toLocaleString()}</dd>
						</div>
					</dl>
				</div>
			) : null}
		</section>
	);
}

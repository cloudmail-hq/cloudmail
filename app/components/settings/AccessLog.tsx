/**
 * What has been done, and by whom.
 *
 * Delegated access is only half a feature without this: once someone other than
 * the owner can send from a mailbox, the message itself carries the mailbox's
 * address, so "who sent that as us" is not answerable from the mail. The log is.
 *
 * The actor's *relationship* to the mailbox is marked on each row, because that
 * is the thing worth scanning for. An owner acting in their own mailbox is
 * unremarkable; a delegate or an administrator acting in someone else's is the
 * entry an operator is looking for, and it should not require reading an
 * address and remembering whose mailbox it is.
 */

import { useState } from "react";
import { Loader2 } from "lucide-react";
import AuditFilterBar from "~/components/settings/AuditFilterBar";
import { Pill, SECONDARY_BUTTON_CLASS, SettingsCard, SettingsPageHeader } from "~/components/settings/settings-ui";
import { AUDIT_ACTION_LABELS, describeAuditDetail } from "~/lib/audit-display";
import { useAccessAudit } from "~/queries/access";
import type { AuditEntry, AuditFilter } from "~/services/api";

/**
 * Only the roles that mean somebody reached into a mailbox that was not theirs
 * get a marker. `owner` and `system` are the ordinary case, and marking every
 * row would leave nothing standing out.
 */
const ROLE_PILLS: Partial<Record<AuditEntry["actorRole"], { label: string; tone: "warning" | "violet" }>> = {
	delegate: { label: "Delegate", tone: "warning" },
	admin: { label: "Admin", tone: "violet" },
};

/** "now", "5m", "3h", "2d", then a short date. Unix seconds. */
function formatShortWhen(at: number, nowMs = Date.now()): string {
	const ms = at * 1000;
	const diff = Math.max(0, nowMs - ms);
	if (diff < 60_000) return "now";
	if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m`;
	if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h`;
	if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)}d`;
	const date = new Date(ms);
	const sameYear = date.getFullYear() === new Date(nowMs).getFullYear();
	return date.toLocaleDateString(undefined, sameYear ? { month: "short", day: "numeric" } : { dateStyle: "medium" });
}

/**
 * One log entry: who and what on the first line, the time on the right, and
 * the details (target, mailbox, credential, IP) on a muted second line. Shared
 * by the deployment log and each mailbox's log.
 */
export function AuditEntryRow({ entry, showMailbox = true }: { entry: AuditEntry; showMailbox?: boolean }) {
	const detail = describeAuditDetail(entry);
	const role = ROLE_PILLS[entry.actorRole];
	const facts = [
		entry.target ?? null,
		showMailbox && entry.mailboxId ? `in ${entry.mailboxId}` : null,
		detail,
	].filter(Boolean);
	const when = new Date(entry.at * 1000);
	return (
		<li className="flex items-start gap-3 py-3 first:pt-0 last:pb-0">
			<div className="min-w-0 flex-1">
				<p className="text-sm text-text-secondary [overflow-wrap:anywhere]">
					<span className="font-medium text-text-primary">{entry.actor ?? "System"}</span>
					{role ? (
						<>
							{" "}
							<span className="inline-block align-[1px]">
								<Pill tone={role.tone}>{role.label}</Pill>
							</span>
						</>
					) : null}{" "}
					{AUDIT_ACTION_LABELS[entry.action] ?? entry.action}
				</p>
				{facts.length > 0 ? (
					<p className="mt-0.5 text-xs text-text-tertiary [overflow-wrap:anywhere]">{facts.join(" · ")}</p>
				) : null}
			</div>
			<time
				dateTime={when.toISOString()}
				title={when.toLocaleString()}
				className="shrink-0 pt-0.5 text-xs tabular-nums text-text-tertiary"
			>
				{formatShortWhen(entry.at)}
			</time>
		</li>
	);
}

/** The filter bar, then the entries, a loading line, an error or an empty line. */
export function AuditEntryList({
	entries,
	isLoading,
	error,
	onRetry,
	showMailbox,
}: {
	entries: AuditEntry[] | undefined;
	isLoading: boolean;
	error: boolean;
	onRetry?: () => void;
	showMailbox?: boolean;
}) {
	return (
		<>
			{isLoading ? (
				<div className="flex items-center gap-2 text-sm text-text-secondary">
					<Loader2 size={13} className="animate-spin" aria-hidden />
					Loading…
				</div>
			) : null}

			{error ? (
				<div className="flex flex-wrap items-center gap-3">
					<p className="text-sm text-destructive">Couldn't load the log.</p>
					{onRetry ? (
						<button type="button" onClick={onRetry} className={`${SECONDARY_BUTTON_CLASS} h-8`}>
							Try again
						</button>
					) : null}
				</div>
			) : null}

			{entries && entries.length === 0 ? (
				<p className="text-sm text-text-secondary">Nothing recorded yet.</p>
			) : null}

			{entries && entries.length > 0 ? (
				<ul className="divide-y divide-border">
					{entries.map((entry) => (
						<AuditEntryRow key={entry.id} entry={entry} showMailbox={showMailbox} />
					))}
				</ul>
			) : null}
		</>
	);
}

export default function AccessLog({ enabled = true }: { enabled?: boolean }) {
	const [filter, setFilter] = useState<AuditFilter>({});
	const { data, isLoading, isError, refetch } = useAccessAudit({ enabled, filter });

	return (
		<div>
			<SettingsPageHeader title="Access log" description="Sign-ins, security, tokens, apps and access changes." />
			<SettingsCard>
				<div className="mb-5">
					<AuditFilterBar value={filter} onChange={setFilter} />
				</div>
				<AuditEntryList entries={data} isLoading={isLoading} error={isError} onRetry={() => refetch()} />
			</SettingsCard>
		</div>
	);
}

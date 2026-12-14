/**
 * What has been done *in this mailbox*, and by whom.
 *
 * The deployment-wide log in **Settings → Access log** covers grants and mailbox
 * lifecycle. This covers the mailbox's own activity — sends, deletions, settings
 * changes — which is where the question that motivates the whole log actually
 * lands: a delegated send carries the *mailbox's* address in `From:`, so "who sent
 * that as us" is not answerable from the mail itself.
 *
 * A page body: the route around it gives the heading and the back link. Rows
 * are the same `AuditEntryRow` as the deployment log.
 *
 * Renders nothing at all for a caller who lacks `manageSettings` here. The Worker
 * refuses them with a 403 regardless — the gate is the boundary, this is only
 * courtesy — but an error panel on a page they can otherwise use would read as a
 * fault rather than as "not your business".
 */

import { useState } from "react";
import { AuditEntryList } from "~/components/settings/AccessLog";
import AuditFilterBar from "~/components/settings/AuditFilterBar";
import { SettingsCard } from "~/components/settings/settings-ui";
import { useMailboxAudit } from "~/queries/access";
import { ApiError, type AuditFilter } from "~/services/api";

export default function MailboxAccessLog({ mailboxId }: { mailboxId: string }) {
	const [filter, setFilter] = useState<AuditFilter>({});
	const { data, isLoading, error, refetch } = useMailboxAudit(mailboxId, { filter });

	// Not permitted to see it: say nothing rather than showing a failure.
	if (error instanceof ApiError && error.status === 403) return null;

	return (
		<SettingsCard>
			<div className="mb-5">
				<AuditFilterBar value={filter} onChange={setFilter} />
			</div>
			<AuditEntryList
				entries={data}
				isLoading={isLoading}
				error={Boolean(error)}
				onRetry={() => refetch()}
				showMailbox={false}
			/>
		</SettingsCard>
	);
}

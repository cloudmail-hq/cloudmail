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
 * A caller who lacks `manageSettings` here gets one plain line instead of the
 * log. The Worker refuses them with a 403 regardless (the gate is the boundary,
 * this is only courtesy); an error panel would read as a fault.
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

	// Not permitted to see it: a plain line, not a failure panel.
	if (error instanceof ApiError && error.status === 403) {
		return <p className="text-sm text-text-secondary">Only people who manage this mailbox can see its access log.</p>;
	}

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

// Per-inbox control for automatic draft replies.
//
// Auto-draft has always been a per-mailbox setting on the backend: the inbound
// handler reads `autoDraft.enabled` from each mailbox's own settings object
// before triggering the agent. This surfaces that faithfully — one switch per
// inbox — rather than implying a single global switch.

import { useMemo, useState } from "react";
import { Link } from "react-router";
import {
  AlertCircle,
  Loader2,
  RotateCcw,
  Settings2,
  ShieldCheck,
} from "lucide-react";
import { SettingsCard, SettingsPageHeader } from "~/components/settings/settings-ui";
import { Switch } from "~/components/ui/switch";
import { Badge } from "~/components/ui/badge";
import { useMailboxesWithSettings, useSetAutoDraft } from "~/queries/mailboxes";
import { initials, avatarColor } from "~/lib/utils";
import { isAutoDraftEnabled } from "../../shared/auto-draft";
import type { Mailbox } from "~/types";

/** Same opt-out rule the inbound email handler applies. */
function isAutoDraftOn(mailbox: Mailbox): boolean {
  return isAutoDraftEnabled(mailbox.settings);
}

function InboxRow({ mailbox }: { mailbox: Mailbox }) {
  const setAutoDraft = useSetAutoDraft();
  const [failed, setFailed] = useState(false);

  const enabled = isAutoDraftOn(mailbox);
  const label = mailbox.settings?.fromName?.trim() || mailbox.name || mailbox.email;
  const color = avatarColor(mailbox.email);
  // `<label htmlFor>` does not associate with a `role="switch"` button, so the
  // name is referenced by id via aria-labelledby instead.
  const labelId = `auto-draft-label-${mailbox.id}`;

  function apply(next: boolean) {
    setFailed(false);
    setAutoDraft.mutate(
      { mailbox, enabled: next },
      { onError: () => setFailed(true) }
    );
  }

  return (
    <div className="flex items-center gap-3 py-3 first:pt-0 last:pb-0">
      <span
        aria-hidden
        className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold"
        style={{ backgroundColor: color.bg, color: color.fg }}
      >
        {initials(label === mailbox.email ? null : label, mailbox.email)}
      </span>

      <div className="min-w-0 flex-1">
        <span
          id={labelId}
          className="block truncate text-sm font-medium text-text-primary"
        >
          {label}
        </span>
        <p className="mt-0.5 truncate text-[13px] text-text-secondary">
          {failed ? (
            <span className="inline-flex items-center gap-1 text-destructive">
              <AlertCircle size={11} aria-hidden />
              Not saved.
              <button
                type="button"
                onClick={() => apply(!enabled)}
                className="inline-flex items-center gap-1 font-medium underline hover:no-underline"
              >
                <RotateCcw size={10} aria-hidden />
                Retry
              </button>
            </span>
          ) : setAutoDraft.isPending ? (
            <span className="inline-flex items-center gap-1">
              <Loader2 size={11} className="animate-spin" aria-hidden />
              Saving…
            </span>
          ) : label !== mailbox.email ? (
            mailbox.email
          ) : null}
        </p>
      </div>

      <Link
        to={`/mail/${encodeURIComponent(mailbox.id)}/settings/ai#agent-prompt`}
        className="hidden shrink-0 items-center gap-1 rounded-[6px] px-2 py-1 text-xs font-medium text-text-secondary transition-colors hover:bg-bg-muted hover:text-text-primary sm:inline-flex"
        title="Edit this inbox's agent prompt and other settings"
      >
        <Settings2 size={12} aria-hidden />
        Configure
      </Link>

      <Switch
        checked={enabled}
        busy={setAutoDraft.isPending}
        onCheckedChange={apply}
        aria-labelledby={labelId}
      />
    </div>
  );
}

export default function AutoDraftSettings() {
  const { data: mailboxes = [], isLoading, error } = useMailboxesWithSettings();
  const setAutoDraft = useSetAutoDraft();

  const enabledCount = useMemo(
    () => mailboxes.filter(isAutoDraftOn).length,
    [mailboxes]
  );

  /** Group by domain, but only surface the grouping when there is more than one. */
  const groups = useMemo(() => {
    const byDomain = new Map<string, Mailbox[]>();
    for (const m of mailboxes) {
      const domain = m.domain || m.email.split("@")[1] || "";
      const list = byDomain.get(domain) ?? [];
      list.push(m);
      byDomain.set(domain, list);
    }
    for (const list of byDomain.values()) {
      list.sort((a, b) => a.email.localeCompare(b.email));
    }
    return [...byDomain.entries()].sort(([a], [b]) => a.localeCompare(b));
  }, [mailboxes]);

  function applyAll(enabled: boolean) {
    for (const mailbox of mailboxes) {
      if (isAutoDraftOn(mailbox) === enabled) continue;
      setAutoDraft.mutate({ mailbox, enabled });
    }
  }

  const bulkButton =
    "rounded-[6px] px-2 py-1 text-xs font-medium text-text-secondary transition-colors hover:bg-bg-muted hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent";

  // Enable all / Disable all touch every inbox on the deployment. With several
  // domains they go in the page header, so they don't read as one domain's.
  const bulkActions = (
    <div className="flex items-center gap-1">
      <button
        type="button"
        onClick={() => applyAll(true)}
        disabled={enabledCount === mailboxes.length}
        className={bulkButton}
      >
        Enable all{groups.length > 1 ? " inboxes" : ""}
      </button>
      <button
        type="button"
        onClick={() => applyAll(false)}
        disabled={enabledCount === 0}
        className={bulkButton}
      >
        Disable all{groups.length > 1 ? " inboxes" : ""}
      </button>
    </div>
  );

  return (
    <div className="space-y-6">
      <SettingsPageHeader
        title="Auto drafts"
        description="The agent drafts replies to new mail. Nothing is sent automatically."
        actions={
          !isLoading && !error && groups.length > 1 && mailboxes.length > 1 ? bulkActions : undefined
        }
        status={
          !isLoading && !error && mailboxes.length > 0 ? (
            <Badge variant={enabledCount > 0 ? "success" : "secondary"}>
              On for {enabledCount} of {mailboxes.length}{" "}
              {mailboxes.length === 1 ? "inbox" : "inboxes"}
            </Badge>
          ) : null
        }
      />

      {isLoading ? (
        <SettingsCard title="Inboxes">
          <ul className="divide-y divide-border">
            {[0, 1, 2].map((i) => (
              <li key={i} className="flex items-center gap-3 py-3 first:pt-0 last:pb-0">
                <span className="h-8 w-8 shrink-0 animate-pulse rounded-full bg-bg-muted" />
                <span className="flex-1 space-y-1.5">
                  <span className="block h-3 w-40 max-w-full animate-pulse rounded bg-bg-muted" />
                  <span className="block h-2.5 w-56 max-w-full animate-pulse rounded bg-bg-muted" />
                </span>
                <span className="h-5 w-9 shrink-0 animate-pulse rounded-full bg-bg-muted" />
              </li>
            ))}
          </ul>
        </SettingsCard>
      ) : error ? (
        <SettingsCard title="Inboxes">
          <p className="flex items-center gap-1.5 text-sm text-destructive">
            <AlertCircle size={13} aria-hidden />
            {error instanceof Error
              ? error.message
              : "Could not load your inboxes."}
          </p>
        </SettingsCard>
      ) : mailboxes.length === 0 ? (
        <SettingsCard title="Inboxes">
          <p className="text-sm text-text-secondary">No inboxes yet.</p>
        </SettingsCard>
      ) : (
        groups.map(([domain, list], index) => (
          <SettingsCard
            key={domain}
            title={groups.length > 1 ? domain : "Inboxes"}
            action={
              index === 0 && groups.length === 1 && mailboxes.length > 1 ? bulkActions : null
            }
          >
            <div className="divide-y divide-border">
              {list.map((mailbox) => (
                <InboxRow key={mailbox.id} mailbox={mailbox} />
              ))}
            </div>
          </SettingsCard>
        ))
      )}

      <p className="flex items-start gap-1.5 text-[13px] text-text-secondary">
        <ShieldCheck size={13} className="mt-0.5 shrink-0" aria-hidden />
        <span>Mail that looks like prompt injection is never drafted for.</span>
      </p>
    </div>
  );
}

// App Settings Page.
//
// Every section here is backed by real storage. Theme is per-device in
// `localStorage` so it can be applied before first paint; auto-draft is per
// mailbox; branding, notifications and display preferences are instance-wide R2
// records. Notifications and display preferences used to hold local state with
// `setTimeout` fakes behind a "not saved yet" badge — they are now bound to
// `PUT /api/v1/preferences` and each one changes something the reader can see.

import {
  BadgeCheck,
  Ban,
  Bell,
  Bot,
  Cloud,
  Contrast,
  Cpu,
  Globe,
  Inbox,
  KeyRound,
  Package,
  Palette,
  ScrollText,
  Send,
  Shield,
  UserCog,
  Activity,
  UsersRound,
  Users,
  Webhook,
  Plug,
} from "lucide-react";
import { useEffect, useMemo } from "react";
import { Navigate, useLocation, useNavigate, useParams } from "react-router";
import DashboardLayout from "~/components/DashboardLayout";
import { ThemePicker } from "~/components/ThemeToggle";
import { Switch } from "~/components/ui/switch";
import { useDashboardUser } from "~/queries/people";
import AutoDraftSettings from "~/components/AutoDraftSettings";
import AppBrandingSettings from "~/components/settings/AppBrandingSettings";
import AccessSettings from "~/components/settings/AccessSettings";
import SystemStatusSettings from "~/components/settings/SystemStatusSettings";
import { usePowerToolsStore, useShowPowerTools } from "~/hooks/usePowerToolsStore";
import GroupsSettings from "~/components/settings/GroupsSettings";
import AccessLog from "~/components/settings/AccessLog";
import AccountSettings from "~/components/settings/AccountSettings";
import UsersSettings from "~/components/settings/UsersSettings";
import DomainsSettings from "~/components/settings/DomainsSettings";
import CloudflareSettings from "~/components/settings/CloudflareSettings";
import LicenceSettings from "~/components/settings/LicenceSettings";
import ProductsSettings from "~/components/settings/ProductsSettings";
import SuppressionsSettings from "~/components/settings/SuppressionsSettings";
import PrivacySettingsSection from "~/components/settings/PrivacySettings";
import WebhooksSettings from "~/components/settings/WebhooksSettings";
import IntegrationsSettings from "~/components/settings/IntegrationsSettings";
import AgentInboxesSettings from "~/components/settings/AgentInboxesSettings";
import AiProvidersSettings from "~/components/settings/AiProvidersSettings";
import {
  SaveStatus,
  SECONDARY_BUTTON_CLASS,
  SettingRow,
  SettingRows,
  SettingsCard,
  SettingsPageHeader,
} from "~/components/settings/settings-ui";
import AssistantSettings from "~/components/settings/AssistantSettings";
import NotificationSettings from "~/components/settings/NotificationSettings";
import { useCurrentUser } from "~/queries/people";
import { AutoDraftIcon } from "~/components/ai-icons";
import {
	usePreferences,
	useUpdatePreferences,
} from "~/queries/preferences";
import { useDesktopNotify } from "~/hooks/useDesktopNotify";
import { playNewMailChime } from "~/lib/notification-sound";
import { showToast } from "~/lib/toast";
import { cn } from "~/lib/utils";
import type { Density, ReadingPanePosition } from "~/services/api";
import { SettingsLayout } from "~/components/settings/SettingsLayout";
import {
  movedSection,
  resolveSection,
  sectionForLegacyHash,
  visibleSections,
  type SettingsSectionId,
} from "../../shared/settings-sections";

/**
 * `/settings/:section`. One section per page, each with one save model (see
 * `shared/settings-sections.ts`). `/settings` and the old `/settings#hash`
 * links redirect to the matching section.
 */
export default function AppSettingsPage() {
  const user = useDashboardUser();
  const { section, sub } = useParams();
  const location = useLocation();
  const navigate = useNavigate();

  // Admin-only sections stay hidden until the identity resolves, rather than
  // flashing controls the user may turn out not to have.
  const isAdmin = user?.role === "admin";
  const { data: me, isError: meError, refetch: refetchMe } = useCurrentUser();
  const passwordMode = me?.authMode === "password";
  const managesSomeMailbox =
    me?.capabilities === null ||
    (me?.capabilities ?? []).some((entry) => entry.capabilities.includes("manageSettings"));

  const visible = useMemo(
    () => visibleSections({ isAdmin, passwordMode, managesSomeMailbox }),
    [isAdmin, passwordMode, managesSomeMailbox],
  );

  // `/settings#domains` from the single-page days, or a bare `/settings`.
  useEffect(() => {
    if (section) return;
    const legacy = sectionForLegacyHash(location.hash);
    if (legacy) navigate(`/settings/${legacy}${location.search}`, { replace: true });
  }, [section, location.hash, location.search, navigate]);

  // A section added without an icon still renders, just without one.
  const icons: Partial<Record<SettingsSectionId, React.ElementType>> = {
    account: KeyRound,
    preferences: Contrast,
    notifications: Bell,
    "auto-draft": AutoDraftIcon,
    users: Users,
    domains: Globe,
    cloudflare: Cloud,
    licence: BadgeCheck,
    access: UserCog,
    groups: UsersRound,
    "access-log": ScrollText,
    webhooks: Webhook,
    integrations: Plug,
    branding: Palette,
    sending: Send,
    suppressions: Ban,
    assistant: Bot,
    products: Package,
    privacy: Shield,
    status: Activity,
    "agent-inboxes": Inbox,
    "ai-providers": Cpu,
  };

  const content: Record<SettingsSectionId, React.ReactNode> = {
    account: <AccountSettings />,
    preferences: <PreferencesSection isAdmin={isAdmin} />,
    notifications: <NotificationSettings />,
    "auto-draft": <AutoDraftSettings />,
    assistant: <AssistantSettings isAdmin={isAdmin} />,
    users: <UsersSettings />,
    domains: <DomainsSettings />,
    cloudflare: <CloudflareSettings />,
    licence: <LicenceSettings />,
    products: <ProductsSettings />,
    access: <AccessSettings />,
    groups: <GroupsSettings />,
    "access-log": <AccessLog enabled={isAdmin} />,
    webhooks: <WebhooksSettings isAdmin={isAdmin} />,
    integrations: <IntegrationsSettings isAdmin={isAdmin} />,
    "agent-inboxes": <AgentInboxesSettings />,
    "ai-providers": <AiProvidersSettings />,
    branding: <AppBrandingSettings />,
    sending: <SendingSection />,
    suppressions: <SuppressionsSettings />,
    privacy: <PrivacySettingsSection />,
    status: <SystemStatusSettings />,
  };

  // Wait for the identity before resolving: until then only the
  // everyone-sections exist and a deep link to an admin page would bounce.
  const ready = !!me;
  // Updates moved to its own page (profile menu → Updates). Old links, as
  // `/settings/updates` or `/settings#updates`, still land there.
  const moved = section ? movedSection(section) : movedSection(location.hash);
  if (moved) return <Navigate to={`${moved}${location.search}`} replace />;
  const current = resolveSection(section, visible);
  if (ready && !section && !sectionForLegacyHash(location.hash) && current) {
    return <Navigate to={`/settings/${current.id}${location.search}`} replace />;
  }
  if (ready && section && current && current.id !== section) {
    return <Navigate to={`/settings/${current.id}`} replace />;
  }
  // Only these sections have pages of their own under them; any other
  // `/settings/<section>/<sub>` is a stale link, so drop the extra segment.
  const accountSub = current?.id === "account" && (sub === "tokens" || sub === "sessions");
  if (ready && current && sub && !accountSub && current.id !== "webhooks") {
    return <Navigate to={`/settings/${current.id}${location.search}`} replace />;
  }

  return (
    <DashboardLayout>
      {!ready && meError ? (
        <div role="alert" className="mx-auto flex w-full max-w-[1120px] flex-col items-start gap-3 px-4 py-12 md:px-8">
          <div>
            <h2 className="text-lg font-semibold text-text-primary">Couldn't load your account</h2>
            <p className="mt-1 text-sm text-text-secondary">Check your connection and try again.</p>
          </div>
          <button
            type="button"
            onClick={() => void refetchMe()}
            className={SECONDARY_BUTTON_CLASS}
          >
            Try again
          </button>
        </div>
      ) : ready && current ? (
        <SettingsLayout
          basePath="/settings"
          active={current.id}
          items={visible.map((s) => ({ id: s.id, label: s.label, group: s.group, icon: icons[s.id], content: content[s.id] }))}
        />
      ) : (
        // The same frame as the loaded page: a pane where the pane will be.
        <div aria-busy="true" aria-label="Loading settings" className="flex w-full">
          <div className="hidden h-[calc(100dvh-var(--app-topbar-h))] w-[208px] shrink-0 space-y-2 border-r border-border bg-card px-2 pt-12 md:block">
            {Array.from({ length: 8 }, (_, i) => (
              <div key={i} className="h-8 animate-pulse rounded-[6px] bg-bg-muted" />
            ))}
          </div>
          <div className="mx-auto w-full max-w-[1120px] px-4 py-6 md:px-8 md:py-8">
            <div className="h-64 max-w-3xl animate-pulse rounded-[8px] bg-bg-muted/60" />
          </div>
        </div>
      )}
    </DashboardLayout>
  );
}

/** Shared by the autosave preference pages: write, roll back and say so on failure. */
function usePreferenceSaver() {
  const updatePreferences = useUpdatePreferences();
  const save = (patch: Parameters<typeof updatePreferences.mutate>[0]) => {
    updatePreferences.mutate(patch, {
      onError: () =>
        showToast({
          kind: "error",
          message: "Could not save that preference.",
          description: "Your change has been rolled back. Try again.",
        }),
    });
  };
  return { save, status: updatePreferences.status };
}

/* ----------------------------------- Appearance --------------------------------- */
/**
 * Theme choice.
 *
 * Stored in `localStorage` rather than on the server, so it applies per device.
 * That is the behaviour people expect from a theme — a laptop in a bright office
 * and a phone in bed want different answers — and it is what lets the preference
 * be applied before first paint, with no round trip to flash through.
 */
function AppearanceCard() {
  return (
    <SettingsCard title="This device">
      <SettingRows>
        <SettingRow
          title="Theme"
          description="System follows your device setting."
        >
          <ThemePicker />
        </SettingRow>
        <PowerToolsRow />
      </SettingRows>
    </SettingsCard>
  );
}

/**
 * Appearance & display: theme (this device) and how mail is laid out
 * (deployment-wide, admin only). Every control saves as it changes.
 */
function PreferencesSection({ isAdmin }: { isAdmin: boolean }) {
  const { save, status } = usePreferenceSaver();
  return (
    <div className="space-y-6">
      <SettingsPageHeader title="Appearance" status={<SaveStatus status={status} />} />
      <AppearanceCard />
      {isAdmin ? <DisplayPreferencesSection save={save} /> : null}
    </div>
  );
}

/** Show or hide Templates, Sequences and Analytics in the navigation (this device). */
function PowerToolsRow() {
  const on = useShowPowerTools();
  const setChoice = usePowerToolsStore((s) => s.setChoice);
  return (
    <ToggleRow
      title="Show sending tools"
      description="Templates, Sequences and Analytics in the top bar."
      checked={on}
      onChange={setChoice}
    />
  );
}

/* ------------------------------- Shared building blocks ------------------------- */
/**
 * One labelled switch row.
 *
 * Extracted because there are seven of them below and the label/description/
 * control geometry has to stay identical: a row that drifts by a few pixels in
 * one section is exactly the sort of thing nobody notices until it ships.
 */
function ToggleRow({
  title,
  description,
  checked,
  onChange,
  busy,
  disabled,
}: {
  title: string;
  description?: string;
  checked: boolean;
  onChange: (next: boolean) => void;
  busy?: boolean;
  disabled?: boolean;
}) {
  return (
    <SettingRow
      title={title}
      description={description}
      control={
        <Switch
          checked={checked}
          onCheckedChange={onChange}
          busy={busy}
          disabled={disabled}
          aria-label={title}
        />
      }
    />
  );
}

/**
 * A segmented choice between a small fixed set of options.
 *
 * Radio semantics via `role="radiogroup"`, not a `<select>`, so every option
 * is visible at once. A row of equal segments from `sm` up; stacked on a phone,
 * where three labels side by side would not fit at 320px.
 */
function SegmentedChoice<T extends string>({
  label,
  value,
  options,
  onChange,
  disabled,
}: {
  label: string;
  value: T;
  options: { value: T; label: string; hint?: string }[];
  onChange: (next: T) => void;
  disabled?: boolean;
}) {
  return (
    <div
      role="radiogroup"
      aria-label={label}
      className="flex flex-col gap-1 rounded-[8px] bg-bg-subtle p-1 sm:inline-flex sm:flex-row"
    >
      {options.map((option) => {
        const active = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={active}
            disabled={disabled}
            onClick={() => onChange(option.value)}
            className={cn(
              "flex min-h-8 flex-col justify-center rounded-[6px] px-3 py-1.5 text-left transition-colors touch:min-h-11 sm:flex-1 sm:text-center",
              "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet/60",
              active
                ? "bg-card text-text-primary shadow-[0_1px_2px_rgba(0,0,0,0.08)] ring-1 ring-border"
                : "text-text-secondary hover:text-text-primary",
              disabled && "cursor-not-allowed opacity-60",
            )}
          >
            <span className="whitespace-nowrap text-[13px] font-medium">{option.label}</span>
            {option.hint ? (
              <span className="text-xs text-text-secondary">{option.hint}</span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

const DENSITY_OPTIONS: { value: Density; label: string }[] = [
  { value: "comfortable", label: "Comfortable" },
  { value: "cozy", label: "Cozy" },
  { value: "compact", label: "Compact" },
];

const READING_PANE_OPTIONS: {
  value: ReadingPanePosition;
  label: string;
}[] = [
  { value: "right", label: "Right" },
  { value: "bottom", label: "Bottom" },
  { value: "off", label: "No pane" },
];

/**
 * The offered undo windows.
 *
 * A fixed set rather than a free number field: this is a "how careful do you want
 * to be" choice, not a measurement, and every value here is inside the range the
 * API accepts (5–120s) so no option can be saved and then rejected. Values are
 * strings because `SegmentedChoice` is keyed on a string union; the caller
 * converts before saving.
 */
const UNDO_WINDOW_OPTIONS: { value: string; label: string }[] = [
  { value: "10", label: "10 seconds" },
  { value: "30", label: "30 seconds" },
  { value: "60", label: "60 seconds" },
];


type SavePreferences = ReturnType<typeof usePreferenceSaver>["save"];

/* --------------------------------- Notifications -------------------------------- */
/**
 * New-mail alerts, backed by the shared preferences record.
 *
 * `desktop` is the gate the poller in `useMailboxLiveUpdates` reads. Turning it on
 * here also asks the browser for permission, which has to happen inside this
 * click: browsers reject a permission prompt that is not tied to a user gesture.
 * If permission is refused the preference is left off rather than saved as an on
 * switch that can never fire.
 */
function NotificationsCard({ save }: { save: SavePreferences }) {
  const { data: preferences, isLoading } = usePreferences();
  const notifications = preferences?.notifications;

  // The on/off switch is per user per browser and reflects real permission;
  // the two refinements below stay in the shared record.
  const desktopNotify = useDesktopNotify();
  const desktopOn = desktopNotify.state === "on";

  const toggleDesktop = async (next: boolean) => {
    if (!next) {
      desktopNotify.disable();
      return;
    }
    await desktopNotify.enable();
  };

  return (
    <SettingsCard
      title="In-tab alerts"
      description="Sound and importance apply to everyone on this deployment."
    >
      <SettingRows>
        <ToggleRow
          title="Desktop notifications"
          description={
            desktopNotify.state === "blocked"
              ? "Blocked by this browser. Allow them in its site settings."
              : "New mail while this tab is in the background. This browser only."
          }
          checked={desktopOn}
          onChange={(next) => void toggleDesktop(next)}
          disabled={desktopNotify.state === "unsupported"}
        />

        {/* Disabled rather than hidden while alerts are off, so the options stay discoverable. */}
        <ToggleRow
          title="Only important mail"
          description="Only mail the sender marked high priority."
          checked={notifications?.onlyImportant ?? false}
          onChange={(next) => save({ notifications: { onlyImportant: next } })}
          disabled={isLoading || !desktopOn}
        />

        <ToggleRow
          title="Play a sound"
          checked={notifications?.playSound ?? false}
          onChange={(next) => {
            // Played from this click: WebAudio needs a gesture to start.
            if (next) void playNewMailChime();
            save({ notifications: { playSound: next } });
          }}
          disabled={isLoading || !desktopOn}
        />
      </SettingRows>
    </SettingsCard>
  );
}

/* ------------------------------ Display preferences ----------------------------- */
/**
 * How mail is laid out, backed by the shared preferences record. Density and
 * preview text drive the row geometry in `MailList`, the reading-pane position
 * relayouts `MailWorkspace`, and hiding signatures strips the signature block
 * from the bodies `MessageCard` renders.
 */
function DisplayPreferencesSection({ save }: { save: SavePreferences }) {
  const { data: preferences, isLoading } = usePreferences();
  const display = preferences?.display;

  return (
    <SettingsCard title="Mail layout" description="Applies to everyone on this deployment.">
      <SettingRows>
        <SettingRow title="List density">
          <SegmentedChoice
            label="List density"
            value={display?.density ?? "cozy"}
            options={DENSITY_OPTIONS}
            onChange={(density) => save({ display: { density } })}
            disabled={isLoading}
          />
        </SettingRow>

        <SettingRow title="Reading pane" description="Phones always show the message full width.">
          <SegmentedChoice
            label="Reading pane position"
            value={display?.readingPanePosition ?? "right"}
            options={READING_PANE_OPTIONS}
            onChange={(readingPanePosition) =>
              save({ display: { readingPanePosition } })
            }
            disabled={isLoading}
          />
        </SettingRow>

        <ToggleRow
          title="Preview text"
          description="First line of each message under its subject."
          checked={display?.previewText ?? true}
          onChange={(previewText) => save({ display: { previewText } })}
          disabled={isLoading}
        />

        <ToggleRow
          title="Remove tracking from links"
          description="Strips utm_, fbclid and similar parameters from links."
          checked={display?.cleanTrackingLinks ?? true}
          onChange={(cleanTrackingLinks) => save({ display: { cleanTrackingLinks } })}
          disabled={isLoading}
        />

        <ToggleRow
          title="Hide signatures"
          description="Hide signature blocks in the reading pane."
          checked={display?.hideSignaturesInChat ?? false}
          onChange={(hideSignaturesInChat) =>
            save({ display: { hideSignaturesInChat } })
          }
          disabled={isLoading}
        />
      </SettingRows>
    </SettingsCard>
  );
}

/* ------------------------------- Sending ---------------------------------- */
/**
 * Sending & notifications. The send delay (off is a real choice: with it
 * disabled a send goes straight to the provider and no undo card appears) and
 * new-mail alerts. Every control saves as it changes.
 */
function SendingSection() {
  const { data: preferences, isLoading } = usePreferences();
  const { save, status } = usePreferenceSaver();
  const sending = preferences?.sending;
  const enabled = sending?.undoWindowEnabled ?? true;

  return (
    <div className="space-y-6">
      <SettingsPageHeader title="Undo send & alerts" status={<SaveStatus status={status} />} />

      <SettingsCard title="Undo send">
        <SettingRows>
          <ToggleRow
            title="Delay sending"
            description="Off sends immediately, with no undo."
            checked={enabled}
            onChange={(undoWindowEnabled) =>
              save({ sending: { undoWindowEnabled } })
            }
            disabled={isLoading}
          />

          <SettingRow title="Delay" description="Keeps counting if you close the tab.">
            <SegmentedChoice
              label="Undo window length"
              value={String(sending?.undoWindowSeconds ?? 30)}
              options={UNDO_WINDOW_OPTIONS}
              onChange={(seconds) =>
                save({ sending: { undoWindowSeconds: Number(seconds) } })
              }
              disabled={isLoading || !enabled}
            />
          </SettingRow>
        </SettingRows>
      </SettingsCard>

      <NotificationsCard save={save} />
    </div>
  );
}

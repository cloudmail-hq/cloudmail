/**
 * Settings > Privacy & retention (admin).
 *
 * What the public `/privacy` notice says about the operator, and how long each
 * kind of record is kept. The notice text itself is generated from these
 * fields (`shared/privacy.ts`), so the retention periods it prints are the ones
 * the purge job enforces. One explicit Save: the fields need validating
 * together.
 */

import { ExternalLink, Loader2 } from "lucide-react";
import { useEffect, useId, useState } from "react";
import {
	DEFAULT_RETENTION,
	PRIVACY_TEXT_MAX,
	RETENTION_BOUNDS,
	type PrivacySettings,
	type RetentionPolicy,
} from "shared/privacy";
import type { SenderPictureSettings } from "shared/sender-pictures";
import { Switch } from "~/components/ui/switch";
import { toast } from "~/lib/toast";
import { usePrivacySettings, useUpdatePrivacySettings } from "~/queries/privacy";
import { authErrorMessage } from "~/services/auth-api";
import {
	InlineError,
	PRIMARY_BUTTON_CLASS,
	SECONDARY_BUTTON_CLASS,
	SETTINGS_INPUT_CLASS,
	SettingRow,
	SettingRows,
	SettingsCard,
	SettingsField,
	SettingsPageHeader,
} from "./settings-ui";

const RETENTION_FIELDS: { key: keyof RetentionPolicy; label: string; hint: string }[] = [
	{ key: "trackingEventsDays", label: "Open and click events", hint: "Default 395." },
	{ key: "deliveryEventsDays", label: "Delivery events", hint: "Default 395." },
	{ key: "agentChatDays", label: "AI assistant chat", hint: "Default 90." },
	{ key: "auditLogDays", label: "Audit log", hint: "At least 365." },
	{ key: "trashDays", label: "Trash", hint: "Default 30." },
];

const PICTURE_SOURCES: { key: Exclude<keyof SenderPictureSettings, "enabled">; label: string; hint: string }[] = [
	{
		key: "brandLogos",
		label: "Official brand logos",
		hint: "The logo a company publishes for its mail (BIMI).",
	},
	{
		key: "websiteIcons",
		label: "Website icons",
		hint: "The sender's site icon. Sends the domain to Google.",
	},
	{
		key: "gravatar",
		label: "Personal pictures",
		hint: "From Gravatar. Sends only a hash of the address.",
	},
	{
		key: "generated",
		label: "Drawn faces",
		hint: "Made here when nothing else is found. Off shows initials.",
	},
];

type Draft = Omit<PrivacySettings, "updatedAt">;

function toDraft(s: PrivacySettings): Draft {
	const { updatedAt: _ignored, ...rest } = s;
	return { ...rest, retention: { ...rest.retention }, senderPictures: { ...rest.senderPictures } };
}

export default function PrivacySettingsSection() {
	const { data, isPending } = usePrivacySettings();
	const update = useUpdatePrivacySettings();
	const [draft, setDraft] = useState<Draft | null>(null);
	const [error, setError] = useState<string | null>(null);
	const textId = useId();

	useEffect(() => {
		if (data) setDraft(toDraft(data));
	}, [data]);

	if (isPending || !draft || !data) {
		return (
			<div>
				<SettingsPageHeader title="Privacy" />
				<div className="h-64 animate-pulse rounded-[10px] bg-bg-muted/60" />
			</div>
		);
	}

	const set = <K extends keyof Draft>(key: K, value: Draft[K]) => setDraft({ ...draft, [key]: value });
	const setPicture = (key: keyof SenderPictureSettings, value: boolean) =>
		setDraft({ ...draft, senderPictures: { ...draft.senderPictures, [key]: value } });
	const setDays = (key: keyof RetentionPolicy, raw: string) =>
		setDraft({ ...draft, retention: { ...draft.retention, [key]: raw === "" ? Number.NaN : Number(raw) } });

	const invalid = RETENTION_FIELDS.find(({ key }) => {
		const v = draft.retention[key];
		const { min, max } = RETENTION_BOUNDS[key];
		return !Number.isInteger(v) || v < min || v > max;
	});
	const dirty = JSON.stringify(draft) !== JSON.stringify(toDraft(data));

	async function save(e: React.FormEvent) {
		e.preventDefault();
		setError(null);
		if (invalid) {
			const { min, max } = RETENTION_BOUNDS[invalid.key];
			setError(`${invalid.label}: enter a whole number of days from ${min} to ${max}.`);
			return;
		}
		try {
			await update.mutateAsync(draft!);
			toast.success("Privacy settings saved");
		} catch (err) {
			setError(authErrorMessage(err, "Couldn't save the privacy settings."));
		}
	}

	return (
		<form onSubmit={save} className="space-y-6">
			<SettingsPageHeader
				title="Privacy"
				description="Your public privacy notice and how long records are kept."
				actions={
					<a href="/privacy" target="_blank" rel="noreferrer" className={`${SECONDARY_BUTTON_CLASS} h-8`}>
						<ExternalLink size={13} aria-hidden />
						View notice
					</a>
				}
			/>

			<SettingsCard title="Who runs this service" description="Shown on the notice. Not legal advice.">
				<div className="space-y-4">
					<div className="grid gap-4 sm:grid-cols-2">
						<SettingsField
							label="Controller (organisation or person)"
							value={draft.controllerName}
							maxLength={200}
							onChange={(e) => set("controllerName", e.target.value)}
						/>
						<SettingsField
							label="Contact (email or address)"
							value={draft.controllerContact}
							maxLength={320}
							onChange={(e) => set("controllerContact", e.target.value)}
						/>
						<SettingsField
							label="Grievance Officer name"
							value={draft.grievanceOfficerName}
							maxLength={200}
							onChange={(e) => set("grievanceOfficerName", e.target.value)}
						/>
						<SettingsField
							label="Grievance Officer email"
							type="email"
							value={draft.grievanceOfficerEmail}
							maxLength={320}
							hint="Required under India's DPDP Act."
							onChange={(e) => set("grievanceOfficerEmail", e.target.value)}
						/>
					</div>
					<SettingsField
						label="Where data is stored"
						value={draft.dataLocation}
						maxLength={400}
						onChange={(e) => set("dataLocation", e.target.value)}
					/>
					<div className="space-y-1.5">
						<label htmlFor={textId} className="block text-[11px] font-medium text-text-secondary">
							Extra text at the end (optional)
						</label>
						<textarea
							id={textId}
							rows={4}
							maxLength={PRIVACY_TEXT_MAX}
							value={draft.additionalText}
							onChange={(e) => set("additionalText", e.target.value)}
							className={`${SETTINGS_INPUT_CLASS} h-auto py-2`}
						/>
					</div>
				</div>
			</SettingsCard>

			<SettingsCard title="Retention" description="Older records are deleted daily.">
				<div className="grid gap-4 sm:grid-cols-2">
					{RETENTION_FIELDS.map(({ key, label, hint }) => (
						<SettingsField
							key={key}
							label={`${label} (days)`}
							type="number"
							inputMode="numeric"
							min={RETENTION_BOUNDS[key].min}
							max={RETENTION_BOUNDS[key].max}
							value={Number.isNaN(draft.retention[key]) ? "" : String(draft.retention[key])}
							placeholder={String(DEFAULT_RETENTION[key])}
							hint={hint}
							onChange={(e) => setDays(key, e.target.value)}
						/>
					))}
				</div>
			</SettingsCard>

			<SettingsCard title="Tracking and pictures">
				<SettingRows>
					<SettingRow
						id="privacy-tracking-default"
						title="Track opens and clicks"
						description="Default for new mailboxes. Each mailbox can change it."
						control={
							<Switch
								checked={draft.trackingDefault}
								onCheckedChange={(v) => set("trackingDefault", v)}
								aria-labelledby="privacy-tracking-default"
							/>
						}
					/>
					<SettingRow
						id="privacy-sender-pictures"
						title="Sender pictures"
						description="Logos and photos instead of initials, only for verified senders."
						control={
							<Switch
								checked={draft.senderPictures.enabled}
								onCheckedChange={(v) => setPicture("enabled", v)}
								aria-labelledby="privacy-sender-pictures"
							/>
						}
					>
						{draft.senderPictures.enabled ? (
							<fieldset>
								<legend className="mb-2 text-xs text-text-secondary">
									Tried in this order. The first one found is used.
								</legend>
								<SettingRows className="border-l-2 border-border pl-4">
									{PICTURE_SOURCES.map(({ key, label, hint }, i) => (
										<SettingRow
											key={key}
											id={`privacy-pic-${key}`}
											title={`${i + 1}. ${label}`}
											description={hint}
											control={
												<Switch
													checked={draft.senderPictures[key]}
													onCheckedChange={(v) => setPicture(key, v)}
													aria-labelledby={`privacy-pic-${key}`}
												/>
											}
										/>
									))}
								</SettingRows>
							</fieldset>
						) : null}
					</SettingRow>
				</SettingRows>
			</SettingsCard>

			<div className="flex flex-wrap items-center gap-3">
				<button type="submit" disabled={update.isPending || !dirty} className={PRIMARY_BUTTON_CLASS}>
					{update.isPending ? <Loader2 size={13} className="animate-spin" aria-hidden /> : null}
					Save
				</button>
				{data.updatedAt ? (
					<span className="text-xs text-text-tertiary">
						Last updated {new Date(data.updatedAt).toLocaleDateString()}
					</span>
				) : null}
				<InlineError message={error} />
			</div>
		</form>
	);
}

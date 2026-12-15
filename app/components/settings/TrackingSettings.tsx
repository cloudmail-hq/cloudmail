/**
 * Mailbox settings > Tracking & privacy.
 *
 * Open, click and attachment tracking, plus the optional disclosure line.
 * Saves each change as it is made (PATCH .../settings/tracking), like aliases
 * and signatures, so it sits outside the page's Save button.
 */

import { Switch } from "~/components/ui/switch";
import { SettingRow, SettingRows, SettingsCard } from "./settings-ui";
import { useEffect, useId, useState } from "react";
import { DEFAULT_TRACKING_DISCLOSURE } from "shared/privacy";
import { errorMessage, showToast } from "~/lib/toast";
import { useTrackingSettings, useUpdateTrackingSettings, type TrackingSettings } from "~/queries/privacy";

function Row({
	title,
	hint,
	checked,
	onChange,
	disabled,
	children,
}: {
	title: string;
	hint: string;
	checked: boolean;
	onChange: (next: boolean) => void;
	disabled?: boolean;
	children?: React.ReactNode;
}) {
	const id = useId();
	return (
		<SettingRow
			id={`${id}-label`}
			title={title}
			description={<span id={`${id}-hint`}>{hint}</span>}
			control={
				<Switch
					checked={checked}
					onCheckedChange={onChange}
					aria-labelledby={`${id}-label`}
					aria-describedby={`${id}-hint`}
					disabled={disabled}
				/>
			}
		>
			{children}
		</SettingRow>
	);
}

export default function TrackingSettingsSection({ mailboxId }: { mailboxId: string }) {
	const { data, isPending } = useTrackingSettings(mailboxId);
	const update = useUpdateTrackingSettings(mailboxId);
	const [text, setText] = useState("");

	useEffect(() => {
		setText(data?.disclosureText ?? "");
	}, [data?.disclosureText]);

	const save = (patch: Partial<TrackingSettings>) =>
		update.mutate(patch, {
			onError: (err) =>
				showToast({ kind: "error", message: errorMessage(err, "Could not save tracking settings.") }),
		});

	const anyTracking = !!data && (data.openTracking || data.clickTracking);

	return (
		<SettingsCard
			id="tracking"
			title="Tracking"
			description="See when recipients open your mail or click its links."
		>
			<div aria-busy={isPending}>
			{isPending || !data ? (
				<div className="h-28 animate-pulse rounded-[6px] bg-bg-muted" />
			) : (
				<SettingRows>
					<Row
						title="Open tracking"
						hint="Some mail apps report opens that never happened."
						checked={data.openTracking}
						onChange={(openTracking) => save({ openTracking })}
						disabled={update.isPending}
					/>
					<Row
						title="Click tracking"
						hint="Links pass through this server first."
						checked={data.clickTracking}
						onChange={(clickTracking) => save({ clickTracking })}
						disabled={update.isPending}
					/>
					<Row
						title="Attachment tracking"
						hint="Records downloads of linked attachments."
						checked={data.attachmentTracking}
						onChange={(attachmentTracking) => save({ attachmentTracking })}
						disabled={update.isPending}
					/>
					<Row
						title="Tracking disclosure"
						hint="Adds a line to tracked messages saying they may be measured."
						checked={data.disclosureEnabled}
						onChange={(disclosureEnabled) => save({ disclosureEnabled })}
						disabled={update.isPending}
					>
						{data.disclosureEnabled && (
							<form
								className="flex flex-wrap items-end gap-2"
								onSubmit={(e) => {
									e.preventDefault();
									save({ disclosureText: text.trim() || null });
								}}
							>
								<label className="min-w-0 flex-1">
									<span className="mb-1 block text-xs font-medium text-text-secondary">Disclosure text</span>
									<input
										value={text}
										onChange={(e) => setText(e.target.value)}
										maxLength={300}
										placeholder={DEFAULT_TRACKING_DISCLOSURE}
										className="h-9 w-full rounded-[6px] border border-border bg-card px-3 text-sm text-text-primary outline-none focus:ring-2 focus:ring-ring/30 touch:h-11"
									/>
								</label>
								<button
									type="submit"
									disabled={update.isPending || (text.trim() || null) === (data.disclosureText ?? null)}
									className="inline-flex h-9 shrink-0 items-center rounded-[6px] bg-accent px-3.5 text-[13px] font-semibold text-accent-foreground hover:bg-accent-hover disabled:opacity-50 touch:h-11"
								>
									Save text
								</button>
								{!anyTracking && (
									<p className="w-full text-[11px] text-text-tertiary">
										Added only while open or click tracking is on.
									</p>
								)}
							</form>
						)}
					</Row>
				</SettingRows>
			)}
			</div>
		</SettingsCard>
	);
}

/**
 * AI triage and Screener settings for one mailbox.
 *
 * Saves itself, like the rules above it: the switches patch the settings blob
 * (`triage`, `screener`) and the label rows call the prompt API, each as soon
 * as it changes. Presets come first because they are what most people want;
 * custom label prompts sit below for anything the presets do not cover.
 */

import { useEffect, useState } from "react";
import { Inbox as InboxIcon } from "lucide-react";
import { Switch } from "~/components/ui/switch";
import { SECONDARY_BUTTON_CLASS, SettingRow, SettingRows, SettingsCard } from "./settings-ui";
import {
	LABEL_PROMPT_MAX_LENGTH,
	MAX_DAILY_AI_CAP,
	MOVE_TARGET_FORBIDDEN,
	SALES_PITCH_FOLDER,
	type TriagePresetKey,
} from "shared/ai-triage";
import { cn } from "~/lib/utils";
import { errorMessage, showToast } from "~/lib/toast";
import { useFolders } from "~/queries/folders";
import { useMailbox, useUpdateMailbox } from "~/queries/mailboxes";
import {
	useBackfillTriage,
	useLabelPrompts,
	useSetLabelPrompt,
	useSetTriagePreset,
} from "~/queries/triage";
import type { LabelPrompt } from "~/types";

function Check({
	checked,
	onChange,
	label,
	disabled,
}: {
	checked: boolean;
	onChange: (next: boolean) => void;
	label: string;
	disabled?: boolean;
}) {
	return (
		<label className={cn("inline-flex cursor-pointer items-center gap-1.5 text-xs text-text-secondary touch:min-h-11", disabled && "opacity-50")}>
			<input
				type="checkbox"
				checked={checked}
				disabled={disabled}
				onChange={(e) => onChange(e.target.checked)}
				className="accent-[var(--color-accent)]"
			/>
			{label}
		</label>
	);
}

/** Where an auto-label's matches go: stay in the Inbox, or a folder. */
function MoveSelect({
	mailboxId,
	value,
	onChange,
	label,
	disabled,
}: {
	mailboxId: string;
	value: string | null | undefined;
	onChange: (folder: string | null) => void;
	label: string;
	disabled?: boolean;
}) {
	const { data: folders } = useFolders(mailboxId);
	const options = (folders ?? []).filter((f) => !MOVE_TARGET_FORBIDDEN.includes(f.id) && f.id !== "archive");
	if (!options.some((f) => f.id === SALES_PITCH_FOLDER.id)) options.push({ id: SALES_PITCH_FOLDER.id, name: `${SALES_PITCH_FOLDER.name} (new)` } as never);
	return (
		<label className="inline-flex items-center gap-1.5 text-xs text-text-secondary">
			<span>Move to</span>
			<select
				aria-label={label}
				value={value ?? ""}
				disabled={disabled}
				onChange={(e) => onChange(e.target.value || null)}
				className="h-8 rounded-[6px] border border-border bg-card px-2 text-xs text-text-primary touch:h-11"
			>
				<option value="">Keep in Inbox</option>
				{options.map((f) => (
					<option key={f.id} value={f.id}>
						{f.name}
					</option>
				))}
			</select>
		</label>
	);
}

function PromptRow({ mailboxId, label }: { mailboxId: string; label: LabelPrompt }) {
	const setPrompt = useSetLabelPrompt();
	const [draft, setDraft] = useState(label.prompt ?? "");
	useEffect(() => setDraft(label.prompt ?? ""), [label.prompt]);
	const dirty = draft.trim() !== (label.prompt ?? "");
	const save = (patch: { prompt?: string | null; auto_archive?: boolean; show_tab?: boolean; move_to_folder?: string | null }) =>
		setPrompt.mutate(
			{ mailboxId, labelId: label.id, patch },
			{ onError: (err) => showToast({ kind: "error", message: errorMessage(err, "Could not save the label.") }) },
		);
	return (
		<li className="flex flex-col gap-2 py-2.5 lg:flex-row lg:items-center lg:gap-3">
			<div className="flex min-w-0 items-center gap-2 lg:w-32 lg:shrink-0">
				<span aria-hidden className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ backgroundColor: label.color }} />
				<span className="min-w-0 truncate text-sm font-medium text-text-primary">{label.name}</span>
			</div>
			<div className="flex min-w-0 flex-1 gap-2">
				<input
					value={draft}
					onChange={(e) => setDraft(e.target.value)}
					maxLength={LABEL_PROMPT_MAX_LENGTH}
					placeholder="Describe its mail, or leave empty"
					aria-label={`Prompt for ${label.name}`}
					className="h-9 min-w-0 flex-1 rounded-[6px] border border-border bg-card px-3 text-sm text-text-primary outline-none placeholder:text-text-tertiary focus:ring-2 focus:ring-ring/30 touch:h-11"
				/>
				<button
					type="button"
					disabled={!dirty || setPrompt.isPending}
					onClick={() => save({ prompt: draft.trim() ? draft.trim() : null })}
					className="inline-flex h-9 shrink-0 items-center justify-center rounded-[6px] border border-border px-3 text-xs font-semibold text-text-primary hover:bg-bg-muted disabled:opacity-40 touch:h-11"
				>
					Save
				</button>
			</div>
			<div className="flex flex-wrap items-center gap-x-4">
				<Check checked={label.show_tab} onChange={(v) => save({ show_tab: v })} label="Tab" disabled={setPrompt.isPending} />
				<Check checked={label.auto_archive} onChange={(v) => save({ auto_archive: v })} label="Skip Inbox" disabled={setPrompt.isPending} />
				<MoveSelect
					mailboxId={mailboxId}
					value={label.move_to_folder}
					onChange={(v) => save({ move_to_folder: v })}
					label={`Folder for ${label.name}`}
					disabled={setPrompt.isPending}
				/>
			</div>
		</li>
	);
}

export default function TriageSettings({ mailboxId }: { mailboxId: string }) {
	const { data: mailbox } = useMailbox(mailboxId);
	const update = useUpdateMailbox();
	const { data: view } = useLabelPrompts(mailboxId);
	const setPreset = useSetTriagePreset();
	const backfill = useBackfillTriage();
	const [cap, setCap] = useState("");

	const triage = mailbox?.settings?.triage ?? { enabled: false, dailyAiCap: 200, screenerVerdict: true };
	const screener = mailbox?.settings?.screener ?? "off";
	useEffect(() => setCap(String(triage.dailyAiCap)), [triage.dailyAiCap]);

	const patch = (settings: { triage?: Partial<typeof triage>; screener?: "off" | "unknown_only" }) =>
		update.mutate(
			{ mailboxId, settings },
			{ onError: (err) => showToast({ kind: "error", message: errorMessage(err, "Could not save.") }) },
		);

	const togglePreset = (
		key: TriagePresetKey,
		body: { enabled: boolean; auto_archive?: boolean; show_tab?: boolean; move_to_folder?: string | null },
	) =>
		setPreset.mutate(
			{ mailboxId, key, body },
			{ onError: (err) => showToast({ kind: "error", message: errorMessage(err, "Could not change the preset.") }) },
		);

	const runBackfill = () =>
		backfill.mutate(
			{ mailboxId },
			{
				onSuccess: (r) =>
					showToast({
						kind: "success",
						message: r.capped
							? `Labelled ${r.classified} of ${r.processed}. Daily AI cap reached.`
							: `Labelled ${r.classified} of ${r.processed}. ${r.remaining} left.`,
					}),
				onError: (err) => showToast({ kind: "error", message: errorMessage(err, "Backfill failed.") }),
			},
		);

	const presetLabelIds = new Set((view?.presets ?? []).map((p) => p.label_id).filter(Boolean));
	const customLabels = (view?.labels ?? []).filter((l) => !presetLabelIds.has(l.id));

	return (
		<>
			<SettingsCard
				id="triage"
				className="scroll-mt-28"
				title="AI triage"
				description="Labels new mail by your descriptions. Rules run first."
				action={
					<Switch
						checked={triage.enabled}
						onCheckedChange={(v) => patch({ triage: { enabled: v } })}
						aria-label="AI triage"
					/>
				}
			>
				<div className={cn("space-y-5", !triage.enabled && "opacity-60")}>
					{/* min-w-0: a fieldset is min-content wide by default, which defeated the truncation. */}
					<fieldset className="min-w-0">
						<legend className="mb-1 text-xs font-medium text-text-secondary">Presets</legend>
						<ul className="divide-y divide-border">
							{(view?.presets ?? []).map((p) => (
								<li key={p.key} className="flex flex-col gap-1.5 py-2.5">
									<div className="flex min-w-0 items-center justify-between gap-3">
										<div className="min-w-0">
											<p className="text-sm font-medium text-text-primary">{p.name}</p>
											<p className="truncate text-xs text-text-secondary" title={p.prompt}>
												{p.prompt}
											</p>
										</div>
										<Switch
											checked={p.enabled}
											onCheckedChange={(v) => togglePreset(p.key, { enabled: v })}
											aria-label={`${p.name} preset`}
											disabled={setPreset.isPending}
										/>
									</div>
									{p.enabled && (
										<div className="flex flex-wrap items-center gap-x-4">
											<Check
												checked={p.show_tab}
												onChange={(v) => togglePreset(p.key, { enabled: true, show_tab: v })}
												label="Tab"
											/>
											<Check
												checked={p.auto_archive}
												onChange={(v) => togglePreset(p.key, { enabled: true, auto_archive: v })}
												label="Skip Inbox"
											/>
											<MoveSelect
												mailboxId={mailboxId}
												value={p.move_to_folder}
												onChange={(v) => togglePreset(p.key, { enabled: true, move_to_folder: v })}
												label={`Folder for ${p.name}`}
												disabled={setPreset.isPending}
											/>
										</div>
									)}
								</li>
							))}
						</ul>
					</fieldset>

					{customLabels.length > 0 && (
						<div>
							<p className="text-xs font-medium text-text-secondary">Your labels</p>
							<ul className="divide-y divide-border">
								{customLabels.map((l) => (
									<PromptRow key={l.id} mailboxId={mailboxId} label={l} />
								))}
							</ul>
						</div>
					)}

					<div className="flex flex-col gap-3 border-t border-border pt-4 sm:flex-row sm:items-end">
						<label className="flex flex-col gap-1 text-xs text-text-secondary">
							Daily AI limit
							<input
								type="number"
								inputMode="numeric"
								min={0}
								max={MAX_DAILY_AI_CAP}
								value={cap}
								onChange={(e) => setCap(e.target.value)}
								onBlur={() => {
									const n = Math.max(0, Math.min(MAX_DAILY_AI_CAP, Math.floor(Number(cap) || 0)));
									if (n !== triage.dailyAiCap) patch({ triage: { dailyAiCap: n } });
								}}
								className="h-9 w-28 rounded-[6px] border border-border bg-card px-3 text-sm text-text-primary outline-none focus:ring-2 focus:ring-ring/30"
							/>
						</label>
						<p className="min-w-0 flex-1 text-xs text-text-secondary">
							{view ? `${view.ai_calls_today} of ${view.daily_ai_cap} used today. ` : ""}
							Each message uses 2.
						</p>
						<button
							type="button"
							onClick={runBackfill}
							disabled={!triage.enabled || backfill.isPending}
							className={cn(SECONDARY_BUTTON_CLASS, "justify-center touch:h-11")}
						>
							<InboxIcon size={13} aria-hidden />
							{backfill.isPending ? "Labelling…" : "Label recent mail"}
						</button>
					</div>
					{view && view.backfill_remaining > 0 && triage.enabled && (
						<p className="-mt-3 text-xs text-text-tertiary">
							{view.backfill_remaining} recent message{view.backfill_remaining === 1 ? "" : "s"} not labelled yet.
						</p>
					)}
				</div>
			</SettingsCard>

			<SettingsCard id="screener" className="scroll-mt-28">
				<SettingRows>
					<SettingRow
						id="screener-label"
						title="Screener"
						description="Holds first-time senders until you say Yes or No."
						control={
							<Switch
								checked={screener === "unknown_only"}
								onCheckedChange={(v) => patch({ screener: v ? "unknown_only" : "off" })}
								aria-labelledby="screener-label"
							/>
						}
					/>
					<SettingRow
						id="screener-verdict-label"
						title="AI guess per sender"
						description="For example, Looks like cold sales."
						control={
							<Switch
								checked={triage.screenerVerdict}
								onCheckedChange={(v) => patch({ triage: { screenerVerdict: v } })}
								aria-labelledby="screener-verdict-label"
								disabled={screener !== "unknown_only"}
							/>
						}
					/>
				</SettingRows>
			</SettingsCard>
		</>
	);
}

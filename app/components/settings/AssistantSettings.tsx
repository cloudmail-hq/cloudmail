/**
 * Settings → AI assistant.
 *
 * Two groups. "For you" is per user (`/api/v1/me/assistant`): one-liners in the
 * list, and the daily brief's time, zone and email. "For this instance" is the
 * admin-owned spend control (`/api/v1/ai/settings`), shown read-only to others.
 */

import { useEffect, useMemo, useState } from "react";
import { Loader2 } from "lucide-react";
import { Switch } from "~/components/ui/switch";
import { showToast } from "~/lib/toast";
import {
	useAiSettings,
	useAssistantPrefs,
	useGenerateBrief,
	useUpdateAiSettings,
	useUpdateAssistantPrefs,
	useBrief,
} from "~/queries/assistant";
import { MAX_DAILY_CAP, MAX_EMBED_DAILY_CAP } from "shared/ai-settings";
import { useQuery } from "@tanstack/react-query";
import api from "~/services/api";
import { SaveStatus, SECONDARY_BUTTON_CLASS, SettingRow, SettingRows, SettingsCard, SettingsPageHeader } from "./settings-ui";

/** Every zone the runtime knows, falling back to a short list on old browsers. */
function timeZones(): string[] {
	const intl = Intl as unknown as { supportedValuesOf?: (key: string) => string[] };
	try {
		const list = intl.supportedValuesOf?.("timeZone");
		if (list && list.length > 0) return list.includes("UTC") ? list : ["UTC", ...list];
	} catch {
		// fall through
	}
	return ["UTC", "Europe/London", "Europe/Berlin", "America/New_York", "America/Los_Angeles", "Asia/Kolkata", "Asia/Tokyo", "Australia/Sydney"];
}

const fieldClass =
	"h-9 rounded-[6px] border border-border bg-card px-2 text-sm text-text-primary focus:outline-none focus-visible:ring-2 focus-visible:ring-ring/40 disabled:opacity-50 touch:h-11";

export default function AssistantSettings({ isAdmin }: { isAdmin: boolean }) {
	const { data: prefs, isLoading } = useAssistantPrefs();
	const update = useUpdateAssistantPrefs();
	const { data: ai } = useAiSettings();
	const updateAi = useUpdateAiSettings();
	const { data: briefState } = useBrief(!!prefs?.brief.enabled);
	const generate = useGenerateBrief();
	const zones = useMemo(timeZones, []);
	const [cap, setCap] = useState<string>("");
	const [embedCap, setEmbedCap] = useState<string>("");
	const { data: semantic } = useQuery({
		queryKey: ["ai", "semantic"],
		queryFn: ({ signal }) => api.getSemanticAvailability({ signal }),
		staleTime: 60_000,
	});

	useEffect(() => {
		if (ai) {
			setCap(String(ai.dailyCapPerMailbox));
			setEmbedCap(String(ai.embedDailyCapPerMailbox));
		}
	}, [ai]);

	const noIdentity = !isLoading && prefs === null;
	const save = (patch: Parameters<typeof update.mutate>[0]) =>
		update.mutate(patch, {
			onError: () => showToast({ kind: "error", message: "Could not save that setting." }),
		});
	const saveAi = (patch: Parameters<typeof updateAi.mutate>[0]) =>
		updateAi.mutate(patch, {
			onError: () => showToast({ kind: "error", message: "Could not save that setting." }),
		});

	// Suggest the browser's zone the first time the brief is turned on.
	const browserZone = typeof Intl !== "undefined" ? Intl.DateTimeFormat().resolvedOptions().timeZone : "UTC";
	const brief = prefs?.brief;

	// The newest settled save decides: an old failure on one mutation must not
	// hide a later success on the other.
	const latest = [update, updateAi]
		.filter((m) => m.status !== "idle")
		.sort((a, b) => b.submittedAt - a.submittedAt)[0];
	const status = [update.status, updateAi.status].includes("pending") ? "pending" : (latest?.status ?? "idle");
	const adminOnly = !isAdmin || !ai;

	return (
		<div className="space-y-6">
			<SettingsPageHeader
				title="AI assistant"
				description="Summaries and a daily brief. Summaries can be wrong."
				status={<SaveStatus status={status} />}
			/>
			{noIdentity && (
				<p className="rounded-[6px] bg-amber-500/10 px-3 py-2 text-sm text-text-secondary">
					Sign in to change your personal settings.
				</p>
			)}

			<SettingsCard title="For you">
				<SettingRows>
					<SettingRow
						title="List summaries"
						description="A one-line AI summary instead of the first line."
						control={
							<Switch
								checked={prefs?.listSummaries ?? true}
								onCheckedChange={(listSummaries) => save({ listSummaries })}
								disabled={isLoading || noIdentity}
								aria-label="Summaries in the message list"
							/>
						}
					/>

					<SettingRow
						title="Daily brief"
						description="A Today card each morning: new mail, replies owed, sent mail waiting."
						control={
							<Switch
								checked={brief?.enabled ?? false}
								onCheckedChange={(enabled) =>
									save(
										enabled && brief?.timeZone === "UTC" && browserZone !== "UTC"
											? { brief: { enabled, timeZone: browserZone } }
											: { brief: { enabled } },
									)
								}
								disabled={isLoading || noIdentity}
								aria-label="Daily brief"
							/>
						}
					/>

					{brief?.enabled && (
						<>
							<SettingRow title={<label htmlFor="brief-time">Brief time</label>}>
								<div className="flex flex-wrap items-center gap-2">
									<input
										id="brief-time"
										type="time"
										step={60}
										value={brief.time}
										onChange={(e) => e.target.value && save({ brief: { time: e.target.value.slice(0, 5) } })}
										className={fieldClass}
									/>
									<select
										aria-label="Time zone"
										value={brief.timeZone}
										onChange={(e) => save({ brief: { timeZone: e.target.value } })}
										className={`${fieldClass} min-w-0 max-w-[14rem]`}
									>
										{(zones.includes(brief.timeZone) ? zones : [brief.timeZone, ...zones]).map((z) => (
											<option key={z} value={z}>
												{z}
											</option>
										))}
									</select>
								</div>
							</SettingRow>
							<SettingRow
								title="Email me the brief"
								description="Also sent to your sign-in address."
								control={
									<Switch
										checked={brief.email}
										onCheckedChange={(email) => save({ brief: { email } })}
										aria-label="Email me the brief"
									/>
								}
							/>
							<div className="flex flex-wrap items-center gap-3 py-4 last:pb-0">
								<button
									type="button"
									onClick={() =>
										generate.mutate(undefined, {
											onSuccess: () => showToast({ message: "Brief updated. It is at the top of your inbox." }),
											onError: () => showToast({ kind: "error", message: "Could not build the brief." }),
										})
									}
									disabled={generate.isPending}
									className={SECONDARY_BUTTON_CLASS}
								>
									{generate.isPending && <Loader2 size={13} className="animate-spin" aria-hidden />}
									Build brief now
								</button>
								{briefState?.nextRunAt && (
									<span className="text-xs text-text-secondary">
										{/* In the brief's zone, which may not be this browser's. */}
										Next brief{" "}
										{new Date(briefState.nextRunAt).toLocaleString(undefined, {
											weekday: "short",
											hour: "2-digit",
											minute: "2-digit",
											timeZone: brief.timeZone,
										})}{" "}
										({brief.timeZone})
									</span>
								)}
							</div>
						</>
					)}
				</SettingRows>
			</SettingsCard>

			<SettingsCard
				title="For this deployment"
				description={isAdmin ? "Applies to every mailbox." : "Set by an administrator."}
			>
				<SettingRows>
					<SettingRow
						title="Generate summaries"
						description="Off stops new summaries. Existing ones stay."
						control={
							<Switch
								checked={ai?.summaries ?? true}
								onCheckedChange={(summaries) => saveAi({ summaries })}
								disabled={adminOnly}
								aria-label="Generate summaries"
							/>
						}
					/>
					<SettingRow
						title="Summarise bulk mail"
						description="Newsletters, notifications and noreply senders."
						control={
							<Switch
								checked={ai?.bulkSummaries ?? true}
								onCheckedChange={(bulkSummaries) => saveAi({ bulkSummaries })}
								disabled={adminOnly}
								aria-label="Summarise newsletters and notifications"
							/>
						}
					/>
					<SettingRow
						title={<label htmlFor="ai-cap">Daily summary limit</label>}
						description="Per mailbox per day (UTC). The rest waits a day."
						control={
							<input
								id="ai-cap"
								type="number"
								inputMode="numeric"
								min={0}
								max={MAX_DAILY_CAP}
								value={cap}
								disabled={adminOnly}
								onChange={(e) => setCap(e.target.value)}
								onBlur={() => {
									const n = Number(cap);
									if (Number.isInteger(n) && n >= 0 && n <= MAX_DAILY_CAP && n !== ai?.dailyCapPerMailbox) {
										saveAi({ dailyCapPerMailbox: n });
									} else if (ai) setCap(String(ai.dailyCapPerMailbox));
								}}
								className={`${fieldClass} w-20 tabular-nums`}
							/>
						}
					/>
					<SettingRow
						title="Semantic search and Ask"
						description={
							semantic && !semantic.bound
								? "Not set up: no Vectorize index is bound. See the README."
								: "Search by meaning and ask questions of your inbox."
						}
						control={
							<Switch
								checked={ai?.semantic ?? true}
								onCheckedChange={(on) => saveAi({ semantic: on })}
								disabled={adminOnly}
								aria-label="Semantic search and Ask"
							/>
						}
					/>
					<SettingRow
						title={<label htmlFor="ai-embed-cap">Daily embedding limit</label>}
						description="Passages per mailbox per day (UTC). A message is 1 to 6."
						control={
							<input
								id="ai-embed-cap"
								type="number"
								inputMode="numeric"
								min={0}
								max={MAX_EMBED_DAILY_CAP}
								value={embedCap}
								disabled={adminOnly || ai.semantic === false}
								onChange={(e) => setEmbedCap(e.target.value)}
								onBlur={() => {
									const n = Number(embedCap);
									if (Number.isInteger(n) && n >= 0 && n <= MAX_EMBED_DAILY_CAP && n !== ai?.embedDailyCapPerMailbox) {
										saveAi({ embedDailyCapPerMailbox: n });
									} else if (ai) setEmbedCap(String(ai.embedDailyCapPerMailbox));
								}}
								className={`${fieldClass} w-20 tabular-nums`}
							/>
						}
					/>
				</SettingRows>
			</SettingsCard>
		</div>
	);
}

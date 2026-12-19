/**
 * Vacation auto-responder.
 *
 * The one thing worth saying in the UI is what the responder will *not* do,
 * because that is where trust in an auto-responder lives: it never answers a
 * mailing list, a bounce, another automated message, or the same person twice
 * in a few days.
 */

import { Switch } from "~/components/ui/switch";
import { SettingsCard } from "./settings-ui";
import type { AutoReplySettings as AutoReply } from "shared/auto-reply";

interface AutoReplySettingsProps {
	value: AutoReply;
	onChange: (next: AutoReply) => void;
}

/** `datetime-local` wants local wall-clock time, not an ISO instant. */
function toLocalInput(iso: string | null | undefined): string {
	if (!iso) return "";
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return "";
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(
		date.getDate(),
	)}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function fromLocalInput(value: string): string | null {
	if (!value) return null;
	const parsed = new Date(value);
	return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

type Audience = NonNullable<AutoReply["audience"]>;

const AUDIENCES: { value: Audience; label: string }[] = [
	{ value: "everyone", label: "Everyone" },
	{ value: "known", label: "People you've written to" },
	{ value: "internal", label: "Your own domain" },
];

/**
 * Stored auto-reply settings as this form edits them. The older
 * `knownSendersOnly: true` becomes `audience: "known"`, and the flag is
 * cleared so the next save stores only `audience`. The settings route builds
 * both its form state and its "unchanged" baseline with this, so a mailbox
 * still on the old flag does not open with unsaved changes.
 */
export function normalizeAutoReply(raw: AutoReply | undefined): AutoReply {
	const value: AutoReply = { enabled: false, subject: "", message: "", ...(raw ?? {}) };
	const audience: Audience =
		value.audience === "known" || value.knownSendersOnly ? "known" : (value.audience ?? "everyone");
	return { ...value, audience, knownSendersOnly: false, internalMessage: value.internalMessage ?? "" };
}

const inputClass =
	"w-full rounded-[6px] border border-border bg-card px-2.5 py-1.5 text-sm text-text-primary outline-none focus:ring-2 focus:ring-text-primary/15";

export default function AutoReplySettings({
	value,
	onChange,
}: AutoReplySettingsProps) {
	const enabled = value.enabled ?? false;
	const windowInvalid =
		!!value.startsAt &&
		!!value.endsAt &&
		Date.parse(value.endsAt) <= Date.parse(value.startsAt);

	return (
		<SettingsCard
			id="auto-reply"
			title="Vacation auto-reply"
			description="Sent once per sender every 4 days, never to automated mail, lists or Bcc copies."
			action={
				<Switch
					checked={enabled}
					onCheckedChange={(next) => onChange({ ...value, enabled: next })}
					aria-label="Vacation auto-reply"
				/>
			}
		>
			{enabled && (
				<div className="space-y-2.5">
					<label className="block">
						<span className="mb-1 block text-xs font-medium text-text-secondary">
							Subject
						</span>
						<input
							value={value.subject ?? ""}
							onChange={(e) => onChange({ ...value, subject: e.target.value })}
							placeholder="Automatic reply: <their subject>"
							className={inputClass}
						/>
					</label>

					<label className="block">
						<span className="mb-1 block text-xs font-medium text-text-secondary">
							Message
						</span>
						<textarea
							value={value.message ?? ""}
							onChange={(e) => onChange({ ...value, message: e.target.value })}
							rows={5}
							placeholder={"I'm away until Monday and will reply when I'm back."}
							className={`${inputClass} resize-y`}
						/>
						{!(value.message ?? "").trim() && (
							<p className="mt-1 text-[11px] text-warning-text">
								Add a message to turn it on.
							</p>
						)}
					</label>

					<label className="block">
						<span className="mb-1 block text-xs font-medium text-text-secondary">
							Who gets it
						</span>
						<select
							value={value.audience ?? "everyone"}
							onChange={(e) =>
								onChange({ ...value, audience: e.target.value as Audience, knownSendersOnly: false })
							}
							className={inputClass}
						>
							{AUDIENCES.map((a) => (
								<option key={a.value} value={a.value}>
									{a.label}
								</option>
							))}
						</select>
					</label>

					<label className="block">
						<span className="mb-1 block text-xs font-medium text-text-secondary">
							Message for your own domain (optional)
						</span>
						<textarea
							value={value.internalMessage ?? ""}
							onChange={(e) => onChange({ ...value, internalMessage: e.target.value })}
							rows={3}
							placeholder="Empty sends the message above."
							className={`${inputClass} resize-y`}
						/>
					</label>

					<div className="grid gap-2.5 sm:grid-cols-2">
						<label className="block">
							<span className="mb-1 block text-xs font-medium text-text-secondary">
								Starts (optional)
							</span>
							<input
								type="datetime-local"
								value={toLocalInput(value.startsAt)}
								onChange={(e) =>
									onChange({ ...value, startsAt: fromLocalInput(e.target.value) })
								}
								className={inputClass}
							/>
						</label>
						<label className="block">
							<span className="mb-1 block text-xs font-medium text-text-secondary">
								Ends (optional)
							</span>
							<input
								type="datetime-local"
								value={toLocalInput(value.endsAt)}
								onChange={(e) =>
									onChange({ ...value, endsAt: fromLocalInput(e.target.value) })
								}
								aria-invalid={windowInvalid || undefined}
								className={inputClass}
							/>
						</label>
					</div>

					{windowInvalid ? (
						<p className="text-[11px] text-destructive">The end is before the start.</p>
					) : null}
				</div>
			)}
		</SettingsCard>
	);
}

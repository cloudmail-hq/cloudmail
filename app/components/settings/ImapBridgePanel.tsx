/**
 * Settings → Users & invites → "Mail apps on a computer (IMAP)": the switch
 * for IMAP access, the host mail apps connect to, and the bridge key.
 *
 * IMAP runs in a small separate program, the IMAP bridge, that the
 * administrator starts once (docs/imap.md). Turning IMAP on here makes the key
 * that program needs; it is shown once, with the command to start it.
 */

import { Check, KeyRound, Loader2 } from "lucide-react";
import { Switch } from "~/components/ui/switch";
import { useEffect, useId, useState } from "react";
import { toast } from "~/lib/toast";
import { cn } from "~/lib/utils";
import { useImapBridge, useSetImapBridge } from "~/queries/auth";
import { authErrorMessage } from "~/services/auth-api";
import { PRIMARY_BUTTON_CLASS, SECONDARY_BUTTON_CLASS, SETTINGS_INPUT_CLASS, SecretBox, SettingRow, SettingsCard } from "./settings-ui";

/** The command that starts the bridge, for the key just made. */
export function bridgeRunCommand(input: { appUrl: string; host: string; key: string }): string {
	const run = [
		"docker run -d --name cloudmail-imap --restart unless-stopped -p 993:993 -p 443:443",
		`  -e CLOUDMAIL_URL=${input.appUrl}`,
		`  -e CLOUDMAIL_BRIDGE_KEY=${input.key}`,
		`  -e IMAP_HOST=${input.host}`,
		"  -v cloudmail-imap:/data",
		"  cloudmail-imap",
	].join(" \\\n");
	return `docker build -t cloudmail-imap https://github.com/cloudmail-hq/cloudmail.git#main:bridge\n${run}`;
}

export default function ImapBridgePanel() {
	const config = useImapBridge();
	const save = useSetImapBridge();
	const id = useId();
	const [host, setHost] = useState("");
	const [shownKey, setShownKey] = useState<string | null>(null);
	const [confirmRotate, setConfirmRotate] = useState(false);

	useEffect(() => {
		if (config.data) setHost(config.data.host ?? "");
	}, [config.data?.host]);

	const on = config.data?.enabled === true;
	const appUrl = typeof window === "undefined" ? "" : window.location.origin;
	const busy = config.isLoading || save.isPending;

	async function apply(patch: Parameters<typeof save.mutateAsync>[0], done: string) {
		try {
			const saved = await save.mutateAsync(patch);
			if (saved.key) setShownKey(saved.key);
			toast.success(done);
		} catch (err) {
			toast.error(authErrorMessage(err, "Couldn't change mail app access."));
		}
	}

	return (
		<SettingsCard>
			<SettingRow
				id={`${id}-title`}
				title="Desktop mail apps (IMAP)"
				description="Needs the IMAP bridge running on your server."
				control={
					<Switch
						checked={on}
						busy={busy}
						aria-labelledby={`${id}-title`}
						onCheckedChange={(enabled) => void apply({ enabled }, enabled ? "IMAP is on" : "IMAP is off")}
					/>
				}
			/>

			{on ? (
				<form
					className="mt-4 flex flex-wrap items-end gap-2"
					onSubmit={(e) => {
						e.preventDefault();
						void apply({ host: host.trim() || null }, "IMAP server saved");
					}}
				>
					<div className="min-w-0 flex-1 space-y-1.5">
						<label htmlFor={`${id}-host`} className="block text-[11px] font-medium text-text-secondary">
							IMAP server name
						</label>
						<input
							id={`${id}-host`}
							value={host}
							onChange={(e) => setHost(e.target.value)}
							placeholder="imap.example.com"
							disabled={busy}
							className={SETTINGS_INPUT_CLASS}
						/>
					</div>
					<button type="submit" disabled={busy || host.trim() === (config.data?.host ?? "")} className={SECONDARY_BUTTON_CLASS}>
						{save.isPending ? <Loader2 size={13} className="animate-spin" aria-hidden /> : null}
						Save
					</button>
					<button
						type="button"
						disabled={busy}
						onClick={() => setConfirmRotate(true)}
						className={SECONDARY_BUTTON_CLASS}
					>
						<KeyRound size={13} aria-hidden />
						New bridge key
					</button>
				</form>
			) : null}

			{confirmRotate ? (
				<div className="mt-3 space-y-2 text-sm text-text-secondary" role="alertdialog" aria-label="Make a new bridge key">
					<p>The bridge stops working until you restart it with the new key.</p>
					<div className="flex gap-2">
						<button
							type="button"
							className={cn(PRIMARY_BUTTON_CLASS, "h-8")}
							disabled={busy}
							onClick={() => {
								setConfirmRotate(false);
								void apply({ rotateKey: true }, "New bridge key made");
							}}
						>
							Make a new key
						</button>
						<button type="button" className={SECONDARY_BUTTON_CLASS} onClick={() => setConfirmRotate(false)}>
							Cancel
						</button>
					</div>
				</div>
			) : null}

			{shownKey ? (
				<div className="mt-3">
					<SecretBox label="Bridge key" value={shownKey} what="Bridge key copied" note="Copy it now. It won't be shown again.">
						<p className="pt-1 text-[11px] font-medium text-text-secondary">Start the bridge on your server</p>
						<pre className="overflow-x-auto rounded-[6px] bg-card p-3 font-mono text-[11px] leading-5 text-text-primary ring-1 ring-border">
							{bridgeRunCommand({ appUrl, host: config.data?.host || host.trim() || "imap.example.com", key: shownKey })}
						</pre>
						<p className="text-[11px] text-text-tertiary">
							Point the server name at it (DNS only) and open ports 993 and 443.
						</p>
						<div className="flex justify-end">
							<button type="button" onClick={() => setShownKey(null)} className={cn(PRIMARY_BUTTON_CLASS, "h-8")}>
								<Check size={13} aria-hidden />
								Done
							</button>
						</div>
					</SecretBox>
				</div>
			) : null}
		</SettingsCard>
	);
}

/**
 * The senders whose remote images are allowed to load without asking.
 *
 * The reading pane can add to this list from the blocked-images banner, but a
 * list that can only be added to from a transient banner is a list nobody can
 * audit: the reader has no way to see what they have accumulated, and no way to
 * withdraw a rule once the message that created it has scrolled away. This is
 * that view — add, edit, remove.
 *
 * Saves itself rather than joining the page's Save button, because the store is
 * `localStorage` and not part of the mailbox settings blob.
 */

import { useState } from "react";
import { Check, Pencil, Trash2, X } from "lucide-react";
import { useRemoteImageStore } from "~/hooks/useRemoteImageStore";
import {
	describePattern,
	normalizeRemoteImagePattern,
} from "~/lib/remote-images";
import { showToast } from "~/lib/toast";
import { confirmAction } from "~/lib/confirm";
import { ROW_ACTION_CLASS, SettingsCard } from "./settings-ui";

export default function RemoteImageSettings() {
	const trustedSenders = useRemoteImageStore((s) => s.trustedSenders);
	const add = useRemoteImageStore((s) => s.add);
	const remove = useRemoteImageStore((s) => s.remove);
	const replace = useRemoteImageStore((s) => s.replace);
	const clear = useRemoteImageStore((s) => s.clear);

	const [draft, setDraft] = useState("");
	const [editing, setEditing] = useState<string | null>(null);
	const [editValue, setEditValue] = useState("");

	const submitNew = (event: React.FormEvent) => {
		event.preventDefault();
		const normalized = normalizeRemoteImagePattern(draft);
		// Validated here as well as in the store: the store silently ignores bad
		// input, which is the right behaviour for a programmatic call from the
		// banner but reads as a broken form when someone typed it.
		if (!normalized) {
			showToast({
				kind: "error",
				message: "Enter an address like sam@example.com, or @example.com.",
			});
			return;
		}
		if (trustedSenders.includes(normalized)) {
			showToast({ kind: "info", message: `${normalized} is already on the list.` });
			setDraft("");
			return;
		}
		add(normalized);
		setDraft("");
	};

	const commitEdit = (original: string) => {
		const normalized = normalizeRemoteImagePattern(editValue);
		if (!normalized) {
			showToast({
				kind: "error",
				message: "Enter an address like sam@example.com, or @example.com.",
			});
			return;
		}
		replace(original, normalized);
		setEditing(null);
		setEditValue("");
	};

	return (
		<SettingsCard
			id="remote-images"
			title="Remote images"
			description="Senders whose images load without asking. Saved in this browser only."
			action={
				trustedSenders.length > 0 ? (
					<button
						type="button"
						onClick={async () => {
							const ok = await confirmAction({
								title: "Block remote images from every sender again?",
								description: "You can add senders back at any time.",
								confirmLabel: "Clear all",
								destructive: false,
							});
							if (ok) clear();
						}}
						className={ROW_ACTION_CLASS}
					>
						Clear all
					</button>
				) : null
			}
		>
			<form className="mb-3 flex items-center gap-1.5" onSubmit={submitNew}>
				<input
					value={draft}
					onChange={(e) => setDraft(e.target.value)}
					placeholder="news@example.com or @example.com"
					aria-label="Address or domain to always show images from"
					className="min-w-0 h-9 flex-1 rounded-[6px] border border-border bg-card px-3 text-sm text-text-primary outline-none focus:ring-2 focus:ring-text-primary/15"
				/>
				<button
					type="submit"
					disabled={!draft.trim()}
					className="inline-flex h-9 shrink-0 items-center rounded-[6px] bg-accent px-3.5 text-[13px] font-semibold text-accent-foreground hover:bg-accent-hover disabled:opacity-50"
				>
					Add
				</button>
			</form>

			<ul className="divide-y divide-border">
				{trustedSenders.map((pattern) => (
					<li key={pattern} className="flex min-h-10 items-center gap-2 py-1.5">
						{editing === pattern ? (
							<>
								<input
									value={editValue}
									onChange={(e) => setEditValue(e.target.value)}
									onKeyDown={(e) => {
										if (e.key === "Enter") {
											e.preventDefault();
											commitEdit(pattern);
										}
										if (e.key === "Escape") setEditing(null);
									}}
									aria-label={`Edit ${pattern}`}
									// Focused on appearance: this input replaces the row the user
									// just clicked Edit on, so it is the thing they asked for.
									// Without it, editing takes a second click to reach the field.
									autoFocus
									className="min-w-0 flex-1 rounded-[6px] border border-border bg-card px-2 py-1 font-mono text-[11px] text-text-primary outline-none focus:ring-2 focus:ring-text-primary/15"
								/>
								<button
									type="button"
									onClick={() => commitEdit(pattern)}
									aria-label={`Save changes to ${pattern}`}
									className="shrink-0 rounded-[6px] p-1 text-text-secondary hover:bg-bg-muted hover:text-text-primary"
								>
									<Check size={13} />
								</button>
								<button
									type="button"
									onClick={() => setEditing(null)}
									aria-label="Cancel editing"
									className="shrink-0 rounded-[6px] p-1 text-text-tertiary hover:bg-bg-muted hover:text-text-primary"
								>
									<X size={13} />
								</button>
							</>
						) : (
							<>
								<span className="min-w-0 flex-1 truncate text-sm text-text-primary" title={pattern}>
									{pattern}
								</span>
								{pattern.startsWith("@") && (
									<span className="shrink-0 rounded-[4px] bg-bg-muted px-1.5 py-0.5 text-[10px] font-medium text-text-tertiary">
										Whole domain
									</span>
								)}
								<button
									type="button"
									onClick={() => {
										setEditing(pattern);
										setEditValue(pattern);
									}}
									aria-label={`Edit ${pattern}`}
									className="shrink-0 rounded-[6px] p-1 text-text-tertiary hover:bg-bg-muted hover:text-text-primary"
								>
									<Pencil size={13} />
								</button>
								<button
									type="button"
									onClick={() => remove(pattern)}
									aria-label={`Stop showing images from ${describePattern(pattern)}`}
									className="shrink-0 rounded-[6px] p-1 text-text-tertiary hover:bg-destructive/10 hover:text-destructive"
								>
									<Trash2 size={13} />
								</button>
							</>
						)}
					</li>
				))}
				{trustedSenders.length === 0 && (
					<li className="py-1.5 text-sm text-text-tertiary">No trusted senders yet.</li>
				)}
			</ul>
		</SettingsCard>
	);
}

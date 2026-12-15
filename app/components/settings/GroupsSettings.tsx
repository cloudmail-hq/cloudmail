/**
 * Settings → Groups: addresses like team@ that deliver a copy into each
 * member's own mailbox. For one shared inbox several people answer from
 * (support@), a shared mailbox is the better fit; the help text says so.
 */

import { Check, Plus, Trash2 } from "lucide-react";
import { type FormEvent, useState } from "react";
import { errorMessage, toast } from "~/lib/toast";
import { confirmAction } from "~/lib/confirm";
import { useMailboxes } from "~/queries/mailboxes";
import { type MailGroup, useDeleteGroup, useGroups, useSaveGroup } from "~/queries/groups";
import {
	InlineError,
	ListRow,
	PRIMARY_BUTTON_CLASS,
	ROW_ICON_ACTION_CLASS,
	SECONDARY_BUTTON_CLASS,
	SETTINGS_INPUT_CLASS,
	SettingsCard,
	SettingsPageHeader,
} from "./settings-ui";

const CHIP_ON = "bg-bg-muted text-text-primary ring-primary/50";
const CHIP_OFF = "bg-bg-subtle text-text-secondary ring-border";

export default function GroupsSettings() {
	const groups = useGroups();
	const [editing, setEditing] = useState<MailGroup | "new" | null>(null);

	return (
		<div className="space-y-6">
			<SettingsPageHeader
				title="Groups"
				description="An address like team@ that copies mail to each member's inbox."
				actions={
					editing ? null : (
						<button type="button" onClick={() => setEditing("new")} className={`${SECONDARY_BUTTON_CLASS} h-8`}>
							<Plus size={13} aria-hidden /> New group
						</button>
					)
				}
			/>

			{editing ? (
				<SettingsCard title={editing === "new" ? "New group" : "Edit group"}>
					<GroupForm
						initial={editing === "new" ? null : editing}
						existing={(groups.data ?? []).map((g) => g.address)}
						onDone={() => setEditing(null)}
					/>
				</SettingsCard>
			) : null}

			<SettingsCard>
				{groups.isLoading ? (
					<p className="text-sm text-text-secondary">Loading…</p>
				) : groups.isError ? (
					<InlineError message="Couldn't load groups." />
				) : (groups.data ?? []).length === 0 ? (
					<p className="text-sm text-text-secondary">No groups yet.</p>
				) : (
					<ul className="space-y-1.5">
						{(groups.data ?? []).map((g) => (
							<GroupRow key={g.address} group={g} onEdit={() => setEditing(g)} />
						))}
					</ul>
				)}
				<p className="mt-4 text-xs text-text-secondary">
					For one shared inbox, like support@, share a mailbox in Mailbox access.
				</p>
			</SettingsCard>
		</div>
	);
}

function GroupRow({ group, onEdit }: { group: MailGroup; onEdit: () => void }) {
	const remove = useDeleteGroup();
	return (
		<ListRow
			title={
				<button type="button" onClick={onEdit} className="text-left hover:underline [overflow-wrap:anywhere]">
					{group.address}
				</button>
			}
			badges={group.name ? <span className="text-xs text-text-secondary">{group.name}</span> : null}
			note={`${group.members.length} ${group.members.length === 1 ? "member" : "members"}: ${group.members.join(", ")}`}
			actions={
				<button
					type="button"
					aria-label={`Delete group ${group.address}`}
					disabled={remove.isPending}
					onClick={async () => {
						const ok = await confirmAction({
							title: `Delete ${group.address}?`,
							description: "Mail to it will no longer be delivered.",
							confirmLabel: "Delete group",
						});
						if (!ok) return;
						try {
							await remove.mutateAsync(group.address);
							toast.success(`Deleted ${group.address}`);
						} catch (e) {
							toast.error(errorMessage(e, "Couldn't delete the group."));
						}
					}}
					className={`${ROW_ICON_ACTION_CLASS} hover:text-destructive`}
				>
					<Trash2 size={13} />
				</button>
			}
		/>
	);
}

function GroupForm({ initial, existing, onDone }: { initial: MailGroup | null; existing: string[]; onDone: () => void }) {
	const { data: mailboxes = [] } = useMailboxes();
	const save = useSaveGroup();
	const [address, setAddress] = useState(initial?.address ?? "");
	const [name, setName] = useState(initial?.name ?? "");
	const [members, setMembers] = useState<string[]>(initial?.members ?? []);
	const [error, setError] = useState<string | null>(null);
	const addresses = mailboxes.map((m) => m.email).filter((a) => a !== address.trim().toLowerCase());

	async function onSubmit(e: FormEvent) {
		e.preventDefault();
		setError(null);
		const addr = address.trim().toLowerCase();
		if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(addr)) return setError("Enter the group's full address, e.g. team@example.com.");
		if (!initial && existing.includes(addr)) return setError(`${addr} is already a group.`);
		if (members.length === 0) return setError("Pick at least one member.");
		try {
			await save.mutateAsync({ address: addr, name, members });
			toast.success(initial ? `Saved ${addr}` : `Created ${addr}`);
			onDone();
		} catch (err) {
			setError(errorMessage(err, "Couldn't save the group."));
		}
	}

	return (
		<form onSubmit={onSubmit} className="space-y-4">
			<div className="flex flex-wrap gap-3">
				<label className="min-w-0 flex-1 space-y-1.5 text-[11px] font-medium text-text-secondary sm:max-w-64">
					Address
					<input
						type="email"
						value={address}
						onChange={(e) => setAddress(e.target.value)}
						disabled={!!initial || save.isPending}
						placeholder="team@example.com"
						className={`${SETTINGS_INPUT_CLASS} block`}
					/>
				</label>
				<label className="min-w-0 flex-1 space-y-1.5 text-[11px] font-medium text-text-secondary sm:max-w-48">
					Name (optional)
					<input
						value={name}
						onChange={(e) => setName(e.target.value)}
						disabled={save.isPending}
						placeholder="Everyone"
						className={`${SETTINGS_INPUT_CLASS} block`}
					/>
				</label>
			</div>
			<fieldset className="space-y-2">
				<legend className="text-[11px] font-medium text-text-secondary">Members</legend>
				{addresses.length === 0 ? (
					<p className="text-sm text-text-secondary">No mailboxes yet.</p>
				) : (
					<div className="flex flex-wrap gap-1.5">
						{addresses.map((a) => {
							const on = members.includes(a);
							return (
								<label
									key={a}
									className={`flex cursor-pointer items-center gap-2 rounded-[6px] px-3 py-2 text-xs ring-1 focus-within:ring-2 focus-within:ring-violet/50 max-w-full [overflow-wrap:anywhere] ${on ? CHIP_ON : CHIP_OFF}`}
								>
									<input
										type="checkbox"
										checked={on}
										onChange={() => setMembers((cur) => (on ? cur.filter((m) => m !== a) : [...cur, a]))}
										disabled={save.isPending}
										className="sr-only"
									/>
									{on ? <Check size={12} aria-hidden /> : <Plus size={12} aria-hidden />}
									{a}
								</label>
							);
						})}
					</div>
				)}
			</fieldset>
			<InlineError message={error} />
			<div className="flex gap-2">
				<button type="submit" disabled={save.isPending} className={`${PRIMARY_BUTTON_CLASS} h-8`}>
					{initial ? "Save group" : "Create group"}
				</button>
				<button type="button" onClick={onDone} disabled={save.isPending} className={`${SECONDARY_BUTTON_CLASS} h-8`}>
					Cancel
				</button>
			</div>
		</form>
	);
}

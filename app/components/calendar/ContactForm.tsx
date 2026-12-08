/**
 * Make or change a contact: name, organisation, title, addresses, phones and
 * a note. Fields a contacts app added that this form does not show (photos,
 * postal addresses) are kept by the server.
 */

import { useEffect, useState } from "react";
import { Plus, Trash2, X } from "lucide-react";
import {
	DANGER_BUTTON_CLASS,
	PRIMARY_BUTTON_CLASS,
	SECONDARY_BUTTON_CLASS,
	SETTINGS_INPUT_CLASS,
} from "~/components/settings/settings-ui";
import { toast } from "~/lib/toast";
import { useDeleteContact, useSaveContact } from "~/queries/calendar";
import type { ContactInputBody, ContactView } from "../../../shared/calendar-api";

export interface ContactSeed {
	fn?: string;
	email?: string;
}

function FieldList({
	label,
	values,
	onChange,
	type,
	placeholder,
}: {
	label: string;
	values: string[];
	onChange: (next: string[]) => void;
	type: "email" | "tel";
	placeholder: string;
}) {
	const list = values.length ? values : [""];
	return (
		<fieldset className="space-y-1.5">
			<legend className="text-[11px] font-medium text-text-secondary">{label}</legend>
			{list.map((v, i) => (
				<div key={i} className="flex items-center gap-1.5">
					<input
						type={type}
						aria-label={`${label} ${i + 1}`}
						className={SETTINGS_INPUT_CLASS}
						placeholder={placeholder}
						value={v}
						onChange={(e) => onChange(list.map((x, j) => (j === i ? e.target.value : x)))}
					/>
					{list.length > 1 && (
						<button
							type="button"
							aria-label={`Remove ${label.toLowerCase()} ${i + 1}`}
							className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-[6px] text-text-tertiary hover:bg-bg-muted"
							onClick={() => onChange(list.filter((_, j) => j !== i))}
						>
							<X size={13} aria-hidden />
						</button>
					)}
				</div>
			))}
			<button type="button" className="inline-flex items-center gap-1 text-xs font-medium text-accent hover:underline" onClick={() => onChange([...list, ""])}>
				<Plus size={12} aria-hidden /> Add
			</button>
		</fieldset>
	);
}

export default function ContactForm({
	mailboxId,
	contact,
	seed,
	onDone,
}: {
	mailboxId: string;
	/** The contact being edited, or null for a new one. */
	contact: ContactView | null;
	seed?: ContactSeed;
	onDone: (saved: ContactView | null) => void;
}) {
	const save = useSaveContact();
	const remove = useDeleteContact();
	const [fn, setFn] = useState("");
	const [given, setGiven] = useState("");
	const [family, setFamily] = useState("");
	const [org, setOrg] = useState("");
	const [title, setTitle] = useState("");
	const [emails, setEmails] = useState<string[]>([]);
	const [phones, setPhones] = useState<string[]>([]);
	const [note, setNote] = useState("");
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		setError(null);
		setFn(contact?.fn ?? seed?.fn ?? "");
		setGiven(contact?.given_name ?? "");
		setFamily(contact?.family_name ?? "");
		setOrg(contact?.org ?? "");
		setTitle(contact?.title ?? "");
		setEmails(contact ? contact.emails.map((e) => e.value) : seed?.email ? [seed.email] : []);
		setPhones(contact ? contact.phones.map((p) => p.value) : []);
		setNote(contact?.note ?? "");
		// Filled again when another contact (or a newer copy of it) is opened,
		// not each time the list refetches the same one.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [contact?.id, contact?.etag, seed?.email, seed?.fn]);

	const busy = save.isPending || remove.isPending;

	const submit = async () => {
		const cleanEmails = emails.map((e) => e.trim()).filter(Boolean);
		const name = fn.trim() || [given, family].map((x) => x.trim()).filter(Boolean).join(" ");
		if (!name && cleanEmails.length === 0) {
			setError("Give the contact a name or an address.");
			return;
		}
		const bad = cleanEmails.find((e) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e));
		if (bad) {
			setError(`“${bad}” isn’t an email address.`);
			return;
		}
		const body: ContactInputBody = {
			fn: name || cleanEmails[0]!,
			given_name: given.trim(),
			family_name: family.trim(),
			org: org.trim(),
			title: title.trim(),
			emails: cleanEmails.map((value) => ({ value })),
			phones: phones.map((p) => p.trim()).filter(Boolean).map((value) => ({ value })),
			note,
		};
		try {
			const saved = await save.mutateAsync({ mailboxId, id: contact?.id ?? null, body });
			toast.success(contact ? "Contact saved." : "Added to contacts.");
			onDone(saved);
		} catch (e) {
			setError((e as Error)?.message || "The contact could not be saved.");
		}
	};

	return (
		<form
			className="space-y-3"
			onSubmit={(e) => {
				e.preventDefault();
				void submit();
			}}
		>
			<input aria-label="Name" placeholder="Name" className={`${SETTINGS_INPUT_CLASS} h-10 text-[15px] font-medium`} value={fn} onChange={(e) => setFn(e.target.value)} maxLength={500} />
			<div className="grid gap-2 sm:grid-cols-2">
				<input aria-label="Given name" placeholder="Given name" className={SETTINGS_INPUT_CLASS} value={given} onChange={(e) => setGiven(e.target.value)} maxLength={200} />
				<input aria-label="Family name" placeholder="Family name" className={SETTINGS_INPUT_CLASS} value={family} onChange={(e) => setFamily(e.target.value)} maxLength={200} />
				<input aria-label="Organisation" placeholder="Organisation" className={SETTINGS_INPUT_CLASS} value={org} onChange={(e) => setOrg(e.target.value)} maxLength={500} />
				<input aria-label="Job title" placeholder="Job title" className={SETTINGS_INPUT_CLASS} value={title} onChange={(e) => setTitle(e.target.value)} maxLength={200} />
			</div>
			<FieldList label="Email" type="email" placeholder="name@example.com" values={emails} onChange={setEmails} />
			<FieldList label="Phone" type="tel" placeholder="+1 555 0100" values={phones} onChange={setPhones} />
			<textarea aria-label="Note" placeholder="Note" className={`${SETTINGS_INPUT_CLASS} h-20 py-2`} value={note} onChange={(e) => setNote(e.target.value)} maxLength={10000} />
			{error && (
				<p className="text-sm text-destructive" role="alert">
					{error}
				</p>
			)}
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div>
					{contact && (
						<button
							type="button"
							disabled={busy}
							className={DANGER_BUTTON_CLASS}
							onClick={async () => {
								try {
									await remove.mutateAsync({ mailboxId, id: contact.id });
									toast.success("Contact deleted.");
									onDone(null);
								} catch (e) {
									setError((e as Error)?.message || "The contact could not be deleted.");
								}
							}}
						>
							<Trash2 size={13} aria-hidden /> Delete
						</button>
					)}
				</div>
				<div className="flex gap-2">
					<button type="button" className={SECONDARY_BUTTON_CLASS} onClick={() => onDone(null)} disabled={busy}>
						Cancel
					</button>
					<button type="submit" className={PRIMARY_BUTTON_CLASS} disabled={busy}>
						{contact ? "Save" : "Add contact"}
					</button>
				</div>
			</div>
		</form>
	);
}

import { ImageUp, Loader2 } from "lucide-react";
import { type CSSProperties, type FormEvent, useEffect, useRef, useState } from "react";
import {
	LOOK_NAME_MAX,
	LOOK_TEXT_MAX,
	MAILBOX_ICONS,
	firstGraphemes,
	type MailboxIcon,
	type MailboxLook,
	type MailboxLookKind,
} from "shared/mailbox-look";
import MailboxPicture, { MAILBOX_ICON_SET } from "~/components/mail/MailboxPicture";
import {
	InlineError,
	PRIMARY_BUTTON_CLASS,
	SECONDARY_BUTTON_CLASS,
	SETTINGS_INPUT_CLASS,
} from "~/components/settings/settings-ui";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "~/components/ui/dialog";
import { localPart } from "~/lib/mailbox-groups";
import { PICTURE_FILE_MAX, squarePicture, type PictureFit } from "~/lib/mailbox-image";
import { errorMessage } from "~/lib/toast";
import { cn } from "~/lib/utils";
import { useSaveMailboxLook } from "~/queries/mailboxes";
import type { Mailbox } from "~/types";

const KINDS: { id: MailboxLookKind; label: string }[] = [
	{ id: "auto", label: "Auto" },
	{ id: "icon", label: "Icon" },
	{ id: "text", label: "Letter" },
	{ id: "image", label: "Picture" },
];

const COLORS: [hex: string, label: string][] = [
	["#4F46E5", "Indigo"],
	["#0369A1", "Blue"],
	["#0F766E", "Teal"],
	["#15803D", "Green"],
	["#CA8A04", "Yellow"],
	["#C2410C", "Orange"],
	["#DC2626", "Red"],
	["#BE185D", "Pink"],
	["#7C3AED", "Purple"],
	["#475569", "Grey"],
];

/** Choose how one mailbox looks in the app. Mount it when it opens, so it starts from what is saved. */
export default function MailboxLookDialog({
	mailbox,
	color,
	onClose,
}: {
	mailbox: Mailbox;
	/** The domain's colour, which "Domain colour" returns to. */
	color: string;
	onClose: () => void;
}) {
	const saved = mailbox.look ?? null;
	const [name, setName] = useState(saved?.name ?? "");
	const [kind, setKind] = useState<MailboxLookKind>(saved?.kind ?? "auto");
	const [icon, setIcon] = useState<MailboxIcon>(saved?.icon ?? "star");
	const [text, setText] = useState(saved?.text ?? localPart(mailbox.email).slice(0, 1).toUpperCase());
	const [own, setOwn] = useState<string | null>(saved?.color ?? null);
	const [file, setFile] = useState<File | null>(null);
	const [fit, setFit] = useState<PictureFit>("fill");
	const [picture, setPicture] = useState<{ blob: Blob; url: string } | null>(null);
	const [error, setError] = useState<string | null>(null);
	const picker = useRef<HTMLInputElement>(null);
	const save = useSaveMailboxLook();

	// The square version of the chosen file, made again when the fit changes.
	useEffect(() => {
		if (!file) return;
		let url: string | null = null;
		let stale = false;
		squarePicture(file, fit).then(
			(blob) => {
				if (stale) return;
				url = URL.createObjectURL(blob);
				setPicture({ blob, url });
			},
			() => {
				if (stale) return;
				setFile(null);
				setPicture(null);
				setError("That file couldn't be opened as a picture. Try a PNG or JPEG.");
			},
		);
		return () => {
			stale = true;
			if (url) URL.revokeObjectURL(url);
		};
	}, [file, fit]);

	const imageUrl = picture?.url ?? (saved?.kind === "image" ? saved.imageUrl : null);
	const preview: MailboxLook = { name: null, kind, icon, text: text || "?", color: own, imageUrl };
	// A new file is still being made into a square.
	const preparing = file !== null && picture === null;
	// Not the domain's colour twice, unless that one was picked by hand.
	const palette = COLORS.filter(([hex]) => hex === own || hex.toUpperCase() !== color.toUpperCase());
	const incomplete = (kind === "image" && !imageUrl) || (kind === "text" && !text.trim()) || (kind === "image" && preparing);

	const pick = (chosen: File | undefined) => {
		if (!chosen) return;
		setError(null);
		if (chosen.size > PICTURE_FILE_MAX) return setError("That file is over 20 MB. Choose a smaller one.");
		setPicture(null);
		setFile(chosen);
	};

	const submit = async (e: FormEvent) => {
		e.preventDefault();
		setError(null);
		try {
			await save.mutateAsync({
				mailboxId: mailbox.id,
				patch: {
					name: name.trim() || null,
					color: own,
					...(kind === "image" ? {} : { kind }),
					...(kind === "icon" ? { icon } : {}),
					...(kind === "text" ? { text: text.trim() } : {}),
				},
				picture: kind === "image" ? (picture?.blob ?? null) : null,
			});
			onClose();
		} catch (err) {
			setError(errorMessage(err, "Couldn't save the picture."));
		}
	};

	return (
		<Dialog open onOpenChange={(open) => !open && onClose()}>
			<DialogContent className="max-h-[calc(100dvh-2rem)] max-w-md overflow-y-auto max-sm:max-w-[calc(100vw-1.5rem)]">
				<form onSubmit={submit} className="contents">
					<DialogHeader className="pr-7 text-left touch:pr-10">
						<DialogTitle className="text-base">Picture and name</DialogTitle>
						<DialogDescription className="text-xs">
							Only people with this mailbox see them, never the people you email.
						</DialogDescription>
					</DialogHeader>

					<div className="flex items-center gap-3.5">
						<MailboxPicture mailbox={{ email: mailbox.email, look: preview }} color={color} size="xl" />
						<div className="min-w-0">
							<p className="truncate text-[15px] font-semibold text-text-primary">{name.trim() || localPart(mailbox.email)}</p>
							<p className="truncate text-[13px] text-text-secondary">{mailbox.email}</p>
						</div>
					</div>

					<label className="block">
						<span className="mb-1 block text-xs font-medium text-text-secondary">Internal name (optional)</span>
						<input
							value={name}
							onChange={(e) => setName(e.target.value)}
							maxLength={LOOK_NAME_MAX}
							placeholder="Billing team"
							className={cn(SETTINGS_INPUT_CLASS, "touch:h-11")}
						/>
					</label>

					<div>
						<div role="group" aria-label="Kind of picture" className="grid grid-cols-4 gap-1 rounded-[8px] bg-bg-muted p-1">
							{KINDS.map((k) => (
								<button
									key={k.id}
									type="button"
									aria-pressed={kind === k.id}
									onClick={() => setKind(k.id)}
									className={cn(
										"h-8 truncate rounded-[6px] px-1 text-[13px] font-medium touch:h-11",
										kind === k.id ? "bg-card text-text-primary shadow-sm" : "text-text-secondary hover:text-text-primary",
									)}
								>
									{k.label}
								</button>
							))}
						</div>

						{kind === "auto" && (
							<p className="mt-3 text-[13px] text-text-secondary">
								An icon for what the address is for, or the first letter for a person.
							</p>
						)}
						{kind === "icon" && (
							<div role="group" aria-label="Icon" className="mt-3 grid grid-cols-8 gap-1 max-sm:grid-cols-6">
								{MAILBOX_ICONS.map((id) => {
									const { icon: Icon, label } = MAILBOX_ICON_SET[id];
									return (
										<button
											key={id}
											type="button"
											aria-label={label}
											title={label}
											aria-pressed={icon === id}
											onClick={() => setIcon(id)}
											className={cn(
												"flex h-10 items-center justify-center rounded-[8px] touch:h-11",
												icon === id ? "bg-accent text-accent-foreground" : "text-text-secondary hover:bg-bg-muted hover:text-text-primary",
											)}
										>
											<Icon size={18} aria-hidden />
										</button>
									);
								})}
							</div>
						)}
						{kind === "text" && (
							<label className="mt-3 block">
								<span className="mb-1 block text-xs font-medium text-text-secondary">One or two letters, or an emoji</span>
								<input
									value={text}
									onChange={(e) => {
										// Cutting while an input method is composing would break the character being made.
										const composing = (e.nativeEvent as InputEvent).isComposing;
										setText(composing ? e.target.value : firstGraphemes(e.target.value.trimStart(), LOOK_TEXT_MAX));
									}}
									onCompositionEnd={(e) => setText(firstGraphemes(e.currentTarget.value.trimStart(), LOOK_TEXT_MAX))}
									autoComplete="off"
									className={cn(SETTINGS_INPUT_CLASS, "w-24 touch:h-11")}
								/>
							</label>
						)}
						{kind === "image" && (
							<div className="mt-3 flex flex-wrap items-center gap-2">
								<input
									ref={picker}
									type="file"
									accept="image/png,image/jpeg,image/webp,image/gif,image/avif"
									className="hidden"
									aria-label="Picture file"
									onChange={(e) => {
										pick(e.target.files?.[0]);
										// So choosing the same file again still counts as a change.
										e.target.value = "";
									}}
								/>
								<button type="button" onClick={() => picker.current?.click()} className={cn(SECONDARY_BUTTON_CLASS, "touch:h-11")}>
									{preparing ? <Loader2 size={14} className="animate-spin" aria-hidden /> : <ImageUp size={14} aria-hidden />}
									{imageUrl ? "Choose another" : "Choose a picture"}
								</button>
								{/* A GIF is kept as it is, so there is no cut to choose. */}
								{file && file.type !== "image/gif" && (
									<button
										type="button"
										onClick={() => {
											// The old cut must not be saved while the new one is made.
											setPicture(null);
											setFit(fit === "fill" ? "fit" : "fill");
										}}
										className={cn(SECONDARY_BUTTON_CLASS, "touch:h-11")}
									>
										{fit === "fill" ? "Show all of it" : "Fill the square"}
									</button>
								)}
							</div>
						)}
					</div>

					{kind !== "image" && (
						<div role="group" aria-label="Colour" className="flex flex-wrap items-center gap-2">
							{[[null, "Domain colour"] as const, ...palette].map(([hex, label]) => (
								<button
									key={hex ?? "domain"}
									type="button"
									aria-label={label}
									title={label}
									aria-pressed={own === hex}
									onClick={() => setOwn(hex)}
									style={{ backgroundColor: hex ?? color } as CSSProperties}
									className={cn(
										"touch-exempt h-7 w-7 rounded-full ring-offset-2 ring-offset-card focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet touch:h-9 touch:w-9",
										own === hex && "ring-2 ring-text-primary",
									)}
								/>
							))}
						</div>
					)}

					{error && <InlineError message={error} />}

					<DialogFooter className="gap-2">
						<button type="button" onClick={onClose} className={cn(SECONDARY_BUTTON_CLASS, "justify-center touch:h-11")}>
							Cancel
						</button>
						<button
							type="submit"
							disabled={save.isPending || incomplete}
							className={cn(PRIMARY_BUTTON_CLASS, "justify-center touch:h-11")}
						>
							{save.isPending ? "Saving…" : "Save"}
						</button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}

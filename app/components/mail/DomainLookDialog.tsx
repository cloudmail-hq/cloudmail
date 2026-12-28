import { Globe, ImageUp, Loader2 } from "lucide-react";
import { type CSSProperties, type FormEvent, useEffect, useRef, useState } from "react";
import { MAILBOX_ICONS, type MailboxIcon, type MailboxLook } from "shared/mailbox-look";
import { DomainPicture, MAILBOX_ICON_SET } from "~/components/mail/MailboxPicture";
import {
	InlineError,
	PRIMARY_BUTTON_CLASS,
	SECONDARY_BUTTON_CLASS,
} from "~/components/settings/settings-ui";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "~/components/ui/dialog";
import { PICTURE_FILE_MAX, squarePicture, type PictureFit } from "~/lib/mailbox-image";
import { errorMessage } from "~/lib/toast";
import { cn } from "~/lib/utils";
import { useFetchDomainFavicon, useSetDomainLook, useUploadDomainLookImage } from "~/queries/domains";
import type { MailboxGroup } from "~/lib/mailbox-groups";

type DomainKind = "auto" | "icon" | "image";
const KINDS: { id: DomainKind; label: string }[] = [
	{ id: "auto", label: "Auto" },
	{ id: "icon", label: "Icon" },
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

/**
 * Choose how a domain's mailboxes are headed: an icon and colour, or a
 * picture — uploaded, or fetched from the site's favicon. Shown to everyone
 * who can see the mailboxes, never to the people they email. A logo set for
 * the domain's product (Settings → Products) always wins over this.
 *
 * Mount it when it opens, so it starts from what is saved.
 */
export default function DomainLookDialog({
	group,
	domainId,
	look,
	onClose,
}: {
	/** The group as it is drawn now, so the preview starts from it. */
	group: MailboxGroup;
	/** What the API calls the domain (its hostname or id). */
	domainId: string;
	look: MailboxLook | null;
	onClose: () => void;
}) {
	const [kind, setKind] = useState<DomainKind>(look?.kind === "icon" || look?.kind === "image" ? look.kind : "auto");
	const [icon, setIcon] = useState<MailboxIcon>(look?.icon ?? "globe");
	const [own, setOwn] = useState<string | null>(look?.color ?? null);
	const [file, setFile] = useState<File | null>(null);
	const [fit, setFit] = useState<PictureFit>("fit");
	const [picture, setPicture] = useState<{ blob: Blob; url: string } | null>(null);
	const [error, setError] = useState<string | null>(null);
	const picker = useRef<HTMLInputElement>(null);
	const save = useSetDomainLook();
	const upload = useUploadDomainLookImage();
	const fetchFavicon = useFetchDomainFavicon();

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

	const imageUrl = picture?.url ?? (look?.kind === "image" ? look.imageUrl : null);
	// A new file is still being made into a square.
	const preparing = file !== null && picture === null;
	const incomplete = (kind === "image" && !imageUrl) || (kind === "image" && preparing);
	const busy = save.isPending || upload.isPending || fetchFavicon.isPending;
	const preview = {
		title: group.title,
		color: own ?? group.color,
		// A product's logo always wins; show it so the preview stays honest.
		logoUrl: group.logoUrl,
		domainIcon: kind === "icon" ? icon : null,
		domainImageUrl: kind === "image" ? imageUrl : null,
	};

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
			if (kind === "image") {
				// A new file uploads; the kept picture stays by leaving kind out —
				// naming "auto" here would end it.
				if (picture) {
					const buf = new Uint8Array(await picture.blob.arrayBuffer());
					const content = btoa([...buf].map((b) => String.fromCharCode(b)).join(""));
					await upload.mutateAsync({ id: domainId, content });
				}
				// The colour goes with it: one click, both saved.
				await save.mutateAsync({ id: domainId, patch: { color: own } });
			} else {
				await save.mutateAsync({
					id: domainId,
					patch: { kind, icon: kind === "icon" ? icon : null, color: own },
				});
			}
			onClose();
		} catch (err) {
			setError(errorMessage(err, "Couldn't save the picture."));
		}
	};

	const useFavicon = async () => {
		setError(null);
		try {
			await fetchFavicon.mutateAsync(domainId);
			onClose();
		} catch (err) {
			setError(errorMessage(err, `No favicon found for ${group.domain}. Upload a picture instead.`));
		}
	};

	return (
		<Dialog open onOpenChange={(open) => !open && onClose()}>
			<DialogContent className="max-h-[calc(100dvh-2rem)] max-w-md overflow-y-auto max-sm:max-w-[calc(100vw-1.5rem)]">
				<form onSubmit={submit} className="contents">
					<DialogHeader className="pr-7 text-left touch:pr-10">
						<DialogTitle className="text-base">Site icon and colour</DialogTitle>
						<DialogDescription className="text-xs">
							How {group.domain}'s mailboxes are headed. Only people here see it, never the people you email.
							{group.logoUrl ? " The product's logo is shown instead." : ""}
						</DialogDescription>
					</DialogHeader>

					<div className="flex items-center gap-3.5">
						<DomainPicture group={preview} className="h-16 w-16 rounded-[16px] text-2xl" />
						<div className="min-w-0">
							<p className="truncate text-[15px] font-semibold text-text-primary">{group.title}</p>
							<p className="truncate text-[13px] text-text-secondary">{group.domain}</p>
						</div>
					</div>

					<div>
						<div role="group" aria-label="Kind of picture" className="grid grid-cols-3 gap-1 rounded-[8px] bg-bg-muted p-1">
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
							<p className="mt-3 text-[13px] text-text-secondary">The first letter of the name, on the colour below.</p>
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
								<button
									type="button"
									onClick={() => void useFavicon()}
									disabled={busy}
									className={cn(SECONDARY_BUTTON_CLASS, "touch:h-11")}
								>
									{fetchFavicon.isPending ? <Loader2 size={14} className="animate-spin" aria-hidden /> : <Globe size={14} aria-hidden />}
									Use the site's favicon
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
							{/* Auto: back to the product's accent or a free palette colour. */}
							<button
								type="button"
								aria-label="Automatic colour"
								title="Automatic colour"
								aria-pressed={own === null}
								onClick={() => setOwn(null)}
								style={{ backgroundColor: group.color } as CSSProperties}
								className={cn(
									"touch-exempt flex h-7 w-7 items-center justify-center rounded-full ring-offset-2 ring-offset-card focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet touch:h-9 touch:w-9",
									own === null && "ring-2 ring-text-primary",
								)}
							>
								<span className="text-[11px] font-bold text-white">A</span>
							</button>
							{COLORS.map(([hex, label]) => (
								<button
									key={hex}
									type="button"
									aria-label={label}
									title={label}
									aria-pressed={own === hex}
									onClick={() => setOwn(hex)}
									style={{ backgroundColor: hex } as CSSProperties}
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
							disabled={busy || incomplete}
							className={cn(PRIMARY_BUTTON_CLASS, "justify-center touch:h-11")}
						>
							{busy ? "Saving…" : "Save"}
						</button>
					</DialogFooter>
				</form>
			</DialogContent>
		</Dialog>
	);
}

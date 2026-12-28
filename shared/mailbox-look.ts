/**
 * How a mailbox looks inside the app: its picture and an internal name.
 *
 * For telling two dozen mailboxes apart, and nothing else. It is never sent:
 * the From name is `settings.fromName`, and a product's logo is the public one.
 * Everyone who can open the mailbox sees the same look.
 *
 * Pure and dependency-free, so the Worker, the app and the tests share one rule.
 */

/** Icons to pick from. Drawn in `app/components/mail/MailboxPicture.tsx`. */
export const MAILBOX_ICONS = [
	"support", "hello", "ops", "tech", "team", "people", "billing", "sales",
	"marketing", "security", "legal", "updates", "test", "bot", "shop",
	"mail", "star", "heart", "home", "globe", "rocket", "camera", "book", "calendar",
	"truck", "gift", "music", "code", "phone", "flag", "lightbulb", "graduation",
] as const;
export type MailboxIcon = (typeof MAILBOX_ICONS)[number];

/**
 * - `auto`: chosen from the address (`mailboxRole`)
 * - `icon`, `text`: picked by hand
 * - `image`: uploaded
 */
export const MAILBOX_LOOK_KINDS = ["auto", "icon", "text", "image"] as const;
export type MailboxLookKind = (typeof MAILBOX_LOOK_KINDS)[number];

export interface MailboxLook {
	/** Shown instead of the address's local part. Null: none. */
	name: string | null;
	kind: MailboxLookKind;
	icon: MailboxIcon | null;
	/** One or two letters, or an emoji. */
	text: string | null;
	/** Hex. Null: the domain's colour. */
	color: string | null;
	/** Set while `kind` is `image`. Versioned, and needs access to the mailbox. */
	imageUrl: string | null;
}

/** What a caller may change. `kind: "image"` is set by uploading one. */
export interface MailboxLookPatch {
	name?: string | null;
	kind?: Exclude<MailboxLookKind, "image">;
	icon?: MailboxIcon | null;
	text?: string | null;
	color?: string | null;
}

export const LOOK_NAME_MAX = 60;
/** Characters as people count them: an emoji is one. */
export const LOOK_TEXT_MAX = 2;
/** The app sends about 30 KB; this only stops misuse. */
export const LOOK_IMAGE_MAX_BYTES = 256 * 1024;
export const LOOK_IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;

export const EMPTY_LOOK: Omit<MailboxLook, "imageUrl"> = { name: null, kind: "auto", icon: null, text: null, color: null };

const HEX = /^#[0-9a-fA-F]{6}$/;

/** The first characters as people see them, so an emoji is never cut in half. */
export function firstGraphemes(value: string, max: number): string {
	const parts = [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(value)];
	return parts.slice(0, max).map((p) => p.segment).join("");
}

// Control characters, and the invisible ones that reorder or hide text.
const UNSAFE = /[\p{Cc}\u200b\u200e\u200f\u202a-\u202e\u2060-\u2069\ufeff]/gu;

/**
 * Apply a patch, or say what is wrong with it.
 *
 * Picking an icon or text needs one, from the patch or from before: a look
 * that says "icon" without an icon would draw nothing.
 */
export function mergeLook<T extends Omit<MailboxLook, "imageUrl">>(
	current: T,
	patch: MailboxLookPatch,
): { ok: true; look: T } | { ok: false; error: string } {
	const look = { ...current };
	if (patch.name !== undefined) {
		const name = (patch.name ?? "").replace(UNSAFE, "").trim();
		if (name.length > LOOK_NAME_MAX) return { ok: false, error: `Name must be ${LOOK_NAME_MAX} characters or fewer.` };
		look.name = name || null;
	}
	if (patch.color !== undefined) {
		if (patch.color !== null && !HEX.test(patch.color)) return { ok: false, error: "Colour must be a hex value like #4F46E5." };
		look.color = patch.color;
	}
	if (patch.icon !== undefined) {
		if (patch.icon !== null && !MAILBOX_ICONS.includes(patch.icon)) return { ok: false, error: "That icon doesn't exist." };
		look.icon = patch.icon;
	}
	if (patch.text !== undefined) {
		const text = (patch.text ?? "").replace(UNSAFE, "").trim();
		// Bounded in bytes too: one visible character can carry any number of marks.
		if (text.length > 32 || firstGraphemes(text, LOOK_TEXT_MAX) !== text) {
			return { ok: false, error: `Use ${LOOK_TEXT_MAX} characters or fewer, or an emoji.` };
		}
		look.text = text || null;
	}
	if (patch.kind !== undefined) look.kind = patch.kind;
	if (look.kind === "icon" && !look.icon) return { ok: false, error: "Choose an icon." };
	if (look.kind === "text" && !look.text) return { ok: false, error: "Enter a letter or an emoji." };
	return { ok: true, look };
}

/** Whether it says anything at all; a look that doesn't is not stored. */
export function isDefaultLook(look: Omit<MailboxLook, "imageUrl">): boolean {
	return look.kind === "auto" && !look.name && !look.color;
}

/** The image type the bytes really are, or null. The declared type is only a claim. */
export function sniffLookImage(bytes: Uint8Array): (typeof LOOK_IMAGE_TYPES)[number] | null {
	const at = (offset: number, ...want: number[]) => want.every((b, i) => bytes[offset + i] === b);
	if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
	if (at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
	if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return "image/webp";
	if (at(0, 0x47, 0x49, 0x46, 0x38) && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) return "image/gif";
	return null;
}

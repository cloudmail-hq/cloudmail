import { type CSSProperties, useState } from "react";
import {
	Bell,
	BookOpen,
	Bot,
	BriefcaseBusiness,
	CalendarDays,
	Camera,
	Code,
	CreditCard,
	Flag,
	FlaskConical,
	Gift,
	Globe,
	GraduationCap,
	Headphones,
	Heart,
	House,
	Lightbulb,
	Mail,
	Megaphone,
	MessageCircle,
	Music,
	Phone,
	Rocket,
	Scale,
	Server,
	ShieldCheck,
	ShoppingBag,
	Star,
	TrendingUp,
	Truck,
	Users,
	Wrench,
} from "lucide-react";
import { firstGraphemes, type MailboxIcon, type MailboxLook } from "shared/mailbox-look";
import { localPart, mailboxRole, type MailboxGroup } from "~/lib/mailbox-groups";
import { cn } from "~/lib/utils";

/** Each icon, with the name a screen reader says for it in the picker. */
export const MAILBOX_ICON_SET: Record<MailboxIcon, { icon: React.ElementType; label: string }> = {
	support: { icon: Headphones, label: "Headphones" },
	hello: { icon: MessageCircle, label: "Speech bubble" },
	ops: { icon: Server, label: "Server" },
	tech: { icon: Wrench, label: "Wrench" },
	team: { icon: Users, label: "People" },
	people: { icon: BriefcaseBusiness, label: "Briefcase" },
	billing: { icon: CreditCard, label: "Credit card" },
	sales: { icon: TrendingUp, label: "Rising chart" },
	marketing: { icon: Megaphone, label: "Megaphone" },
	security: { icon: ShieldCheck, label: "Shield" },
	legal: { icon: Scale, label: "Scales" },
	updates: { icon: Bell, label: "Bell" },
	test: { icon: FlaskConical, label: "Flask" },
	bot: { icon: Bot, label: "Robot" },
	shop: { icon: ShoppingBag, label: "Shopping bag" },
	mail: { icon: Mail, label: "Envelope" },
	star: { icon: Star, label: "Star" },
	heart: { icon: Heart, label: "Heart" },
	home: { icon: House, label: "House" },
	globe: { icon: Globe, label: "Globe" },
	rocket: { icon: Rocket, label: "Rocket" },
	camera: { icon: Camera, label: "Camera" },
	book: { icon: BookOpen, label: "Book" },
	calendar: { icon: CalendarDays, label: "Calendar" },
	truck: { icon: Truck, label: "Truck" },
	gift: { icon: Gift, label: "Gift" },
	music: { icon: Music, label: "Music note" },
	code: { icon: Code, label: "Code" },
	phone: { icon: Phone, label: "Phone" },
	flag: { icon: Flag, label: "Flag" },
	lightbulb: { icon: Lightbulb, label: "Light bulb" },
	graduation: { icon: GraduationCap, label: "Graduation cap" },
};

const SIZES = {
	xl: "h-16 w-16 rounded-[16px] text-2xl [&>svg]:h-7 [&>svg]:w-7",
	lg: "h-11 w-11 rounded-[12px] text-lg [&>svg]:h-5 [&>svg]:w-5",
	md: "h-7 w-7 rounded-[8px] text-sm [&>svg]:h-4 [&>svg]:w-4",
	sm: "h-5 w-5 rounded-[6px] text-[11px] [&>svg]:h-3 [&>svg]:w-3",
} as const;

/** A tint of any colour, with the glyph mixed far enough from it to stay readable. */
export const TINT_CLASS = cn(
	"bg-[color-mix(in_srgb,var(--pic)_14%,transparent)] text-[color-mix(in_srgb,var(--pic)_70%,black)]",
	"dark:bg-[color-mix(in_srgb,var(--pic)_30%,transparent)] dark:text-[color-mix(in_srgb,var(--pic)_40%,white)]",
);

/**
 * The picture for a mailbox: what was chosen for it, else an icon for what the
 * address is for (support, billing) or a letter for a person, in its domain's
 * colour.
 *
 * The letter or icon is always there underneath, so a picture that is slow or
 * missing never leaves a hole. Decorative: the name is always next to it.
 */
export default function MailboxPicture({
	mailbox,
	color,
	size = "lg",
	className,
}: {
	mailbox: { email: string; look?: MailboxLook | null };
	/** The domain's colour, used unless the look has its own. */
	color: string;
	size?: keyof typeof SIZES;
	className?: string;
}) {
	const { email, look } = mailbox;
	const [failed, setFailed] = useState<string | null>(null);
	const src = look?.kind === "image" ? look.imageUrl : null;
	const text = look?.kind === "text" ? look.text : null;
	const icon = text ? null : look?.kind === "icon" ? look.icon : mailboxRole(email);
	const Icon = icon ? MAILBOX_ICON_SET[icon].icon : null;
	return (
		<span
			aria-hidden
			style={{ "--pic": look?.color ?? color } as CSSProperties}
			className={cn(
				"relative flex shrink-0 items-center justify-center overflow-hidden whitespace-nowrap font-semibold",
				TINT_CLASS,
				SIZES[size],
				// Two letters need a little less room each than one.
				text && firstGraphemes(text, 1) !== text && "tracking-tight [font-size:80%]",
				className,
			)}
		>
			{text ?? (Icon ? <Icon /> : (localPart(email)[0] ?? "?").toUpperCase())}
			{src && failed !== src && (
				<img
					src={src}
					alt=""
					draggable={false}
					decoding="async"
					onError={() => setFailed(src)}
					// White behind it: logos are often see-through and drawn for a light page.
					className="absolute inset-0 h-full w-full bg-white object-cover"
				/>
			)}
		</span>
	);
}

/**
 * The picture for a domain: its product's logo, else its own uploaded picture
 * or favicon, else its chosen icon, else a letter on its colour.
 *
 * The letter is always there underneath, so a picture that is slow or missing
 * never leaves a hole.
 */
export function DomainPicture({
	group,
	className,
}: {
	group: Pick<MailboxGroup, "title" | "color" | "logoUrl"> & Partial<Pick<MailboxGroup, "domainIcon" | "domainImageUrl">>;
	className?: string;
}) {
	const [failed, setFailed] = useState<string | null>(null);
	const box = cn("relative flex h-7 w-7 shrink-0 items-center justify-center overflow-hidden rounded-[8px] text-sm font-bold", className);
	const src = group.logoUrl ?? group.domainImageUrl ?? null;
	const Icon = !src && group.domainIcon ? MAILBOX_ICON_SET[group.domainIcon].icon : null;
	return (
		<span
			aria-hidden
			style={{ "--pic": group.color } as CSSProperties}
			className={cn(
				box,
				// An uploaded picture or logo sits on white: logos are often
				// see-through and drawn for a light page. An icon or letter is drawn
				// on the domain's colour.
				src && failed !== src ? "bg-white ring-1 ring-border" : "bg-[color-mix(in_srgb,var(--pic)_70%,black)] uppercase text-white",
			)}
		>
			{Icon ? <Icon className="h-[55%] w-[55%]" strokeWidth={2.2} /> : (group.title[0] ?? "?")}
			{src && failed !== src && (
				<img
					src={src}
					alt=""
					draggable={false}
					decoding="async"
					onError={() => setFailed(src)}
					className="absolute inset-0 h-full w-full bg-white object-contain"
				/>
			)}
		</span>
	);
}

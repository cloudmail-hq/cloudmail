import { type CSSProperties, useState } from "react";
import {
	Bell,
	Bot,
	BriefcaseBusiness,
	CreditCard,
	FlaskConical,
	Headphones,
	Megaphone,
	MessageCircle,
	Scale,
	Server,
	ShieldCheck,
	ShoppingBag,
	TrendingUp,
	Users,
	Wrench,
} from "lucide-react";
import { localPart, mailboxRole, type MailboxGroup, type MailboxRole } from "~/lib/mailbox-groups";
import { cn } from "~/lib/utils";

const ROLE_ICONS: Record<MailboxRole, React.ElementType> = {
	support: Headphones,
	hello: MessageCircle,
	ops: Server,
	tech: Wrench,
	team: Users,
	people: BriefcaseBusiness,
	billing: CreditCard,
	sales: TrendingUp,
	marketing: Megaphone,
	security: ShieldCheck,
	legal: Scale,
	updates: Bell,
	test: FlaskConical,
	bot: Bot,
	shop: ShoppingBag,
};

const SIZES = {
	lg: "h-11 w-11 rounded-[12px] text-lg [&>svg]:h-5 [&>svg]:w-5",
	sm: "h-5 w-5 rounded-[6px] text-[11px] [&>svg]:h-3 [&>svg]:w-3",
} as const;

/**
 * The picture for a mailbox: an icon for what the address is for (support,
 * billing), a letter for a person, in its domain's colour.
 *
 * The colour can be any hex an admin picked, so the glyph is that colour mixed
 * towards black (light theme) or white (dark), which keeps it readable on the
 * tint. Decorative: the name is always next to it.
 */
export default function MailboxPicture({
	email,
	color,
	size = "lg",
	className,
}: {
	email: string;
	color: string;
	size?: keyof typeof SIZES;
	className?: string;
}) {
	const role = mailboxRole(email);
	const Icon = role ? ROLE_ICONS[role] : null;
	return (
		<span
			aria-hidden
			style={{ "--pic": color } as CSSProperties}
			className={cn(
				"flex shrink-0 items-center justify-center font-semibold uppercase",
				"bg-[color-mix(in_srgb,var(--pic)_14%,transparent)] text-[color-mix(in_srgb,var(--pic)_70%,black)]",
				"dark:bg-[color-mix(in_srgb,var(--pic)_30%,transparent)] dark:text-[color-mix(in_srgb,var(--pic)_40%,white)]",
				SIZES[size],
				className,
			)}
		>
			{Icon ? <Icon /> : (localPart(email)[0] ?? "?")}
		</span>
	);
}

/** The picture for a domain: its product's logo, else a letter on its colour. */
export function DomainPicture({
	group,
	className,
}: {
	group: Pick<MailboxGroup, "title" | "color" | "logoUrl">;
	className?: string;
}) {
	const [failed, setFailed] = useState<string | null>(null);
	const box = cn("flex h-7 w-7 shrink-0 items-center justify-center overflow-hidden rounded-[8px] text-sm font-bold", className);
	if (group.logoUrl && failed !== group.logoUrl) {
		return (
			<span aria-hidden className={cn(box, "bg-white ring-1 ring-border")}>
				<img
					src={group.logoUrl}
					alt=""
					draggable={false}
					onError={() => setFailed(group.logoUrl)}
					className="h-full w-full object-contain"
				/>
			</span>
		);
	}
	return (
		<span
			aria-hidden
			style={{ "--pic": group.color } as CSSProperties}
			className={cn(box, "bg-[color-mix(in_srgb,var(--pic)_70%,black)] uppercase text-white")}
		>
			{group.title[0] ?? "?"}
		</span>
	);
}

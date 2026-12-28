/**
 * Mailboxes grouped by domain, for the Mailboxes page, Mail's pane and the
 * mailbox switcher.
 *
 * One flat list of addresses works for a handful. With two dozen mailboxes on
 * six domains every row starts with the same few words ("support", "hello"),
 * and a narrow pane cuts off the domain, the only part that tells them apart.
 * Grouped, the domain is the heading and the row is the short name.
 *
 * Pure functions, so the rules have tests without a render.
 */

import type { MailboxIcon, MailboxLook } from "shared/mailbox-look";
import { badgeColor, defaultProductName, domainOfAddress, resolveProduct, type ProductLike } from "shared/products";

/** From this many mailboxes on, lists get a search box and the page its domain buttons. */
export const MAILBOX_SEARCH_FROM = 9;

interface MailboxLike {
	id: string;
	email: string;
	look?: { name: string | null } | null;
}

/** What a domain borrows from its product (Settings → Products). */
export interface GroupProduct extends ProductLike {
	name: string;
	displayName?: string | null;
	accentColor?: string | null;
	logoUrl?: string | null;
}

export interface MailboxGroup<T extends MailboxLike = MailboxLike> {
	domain: string;
	/** The product's name, else one made from the domain. */
	title: string;
	/** `title`, or the domain when two groups share a title. For places that show only one of them. */
	label: string;
	/** Hex. No two groups share one while the palette lasts, unless an admin chose it. */
	color: string;
	logoUrl: string | null;
	productId: string | null;
	/** The domain's own icon and picture, when neither it nor its product set a logo. */
	domainIcon: MailboxIcon | null;
	domainImageUrl: string | null;
	mailboxes: T[];
}

/** The part before the `@`: what is left to say once the domain is a heading. */
export function localPart(email: string): string {
	const at = email.lastIndexOf("@");
	return at > 0 ? email.slice(0, at) : email;
}

/** What to call a mailbox: its internal name, else the part before the `@`. */
export function mailboxName(box: MailboxLike): string {
	return box.look?.name || localPart(box.email);
}

/** Each row is one hue: its second shade is used only when every hue is taken. */
const HUES = [
	["#4F46E5", "#7C3AED"],
	["#C2410C", "#B45309"],
	["#15803D"],
	["#0369A1"],
	["#BE185D"],
	["#0F766E"],
] as const;

const hueOf = (color: string) => HUES.find((shades) => shades.some((s) => s === color)) ?? null;

/** `wanted` when nothing like it is taken, else the first colour that stands apart from the others. */
function freeColor(wanted: string, used: ReadonlySet<string>): string {
	const hueTaken = (color: string) => (hueOf(color) ?? [color]).some((s) => used.has(s));
	if (!hueTaken(wanted)) return wanted;
	const colors = HUES.flat();
	return colors.find((c) => !hueTaken(c)) ?? colors.find((c) => !used.has(c)) ?? wanted;
}

/** What a domain may set about itself (Settings → Domains, or the Mailboxes page). */
export interface DomainLookLike {
	hostname: string;
	look?: MailboxLook | null;
}

/**
 * One group per domain, sorted by title; mailboxes keep the order they came in.
 *
 * A product's choices always win: an accent set in Settings → Products, then
 * the domain's own colour, then a free one from the palette. The same for the
 * picture: the product's logo, then the domain's uploaded picture or favicon,
 * then its icon, then a letter.
 */
export function groupMailboxes<T extends MailboxLike>(
	mailboxes: readonly T[],
	products: readonly GroupProduct[] = [],
	domainLooks: readonly DomainLookLike[] = [],
): MailboxGroup<T>[] {
	const byDomain = new Map<string, T[]>();
	for (const box of mailboxes) {
		const domain = domainOfAddress(box.email);
		const list = byDomain.get(domain);
		if (list) list.push(box);
		else byDomain.set(domain, [box]);
	}
	const lookOf = new Map(domainLooks.map((d) => [d.hostname.toLowerCase(), d.look ?? null]));

	// Without aliases: a product that claims one address of a domain must not
	// rename all of it.
	const owners = products.map((p) => ({ ...p, aliases: [] }));
	const found = [...byDomain.entries()]
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([domain, boxes]) => ({
			domain,
			boxes,
			product: resolveProduct(owners, `x@${domain}`),
			look: lookOf.get(domain) ?? null,
		}));

	const chosen = new Set(
		found.flatMap((g) => (g.product?.accentColor || g.look?.color ? [(g.product?.accentColor ?? g.look?.color)!.toUpperCase()] : [])),
	);
	const used = new Set(chosen);
	const groups = found
		.map(({ domain, boxes, product, look }) => {
			let color = badgeColor({ id: product?.id ?? domain, accentColor: product?.accentColor ?? look?.color });
			if (!product?.accentColor && !look?.color) {
				color = freeColor(color, used);
				used.add(color);
			}
			return {
				domain,
				title: product?.displayName?.trim() || product?.name || defaultProductName(domain),
				color,
				logoUrl: product?.logoUrl ?? null,
				productId: product?.id ?? null,
				domainIcon: look?.kind === "icon" ? look.icon : null,
				domainImageUrl: look?.kind === "image" ? look.imageUrl : null,
				mailboxes: boxes,
			};
		})
		.sort((a, b) => a.title.localeCompare(b.title) || a.domain.localeCompare(b.domain));
	return groups.map((g) => ({
		...g,
		label: groups.some((other) => other.domain !== g.domain && other.title === g.title) ? g.domain : g.title,
	}));
}

/**
 * The groups of some of the mailboxes, looking as they do in `all`.
 *
 * Colours are shared out over the domains in a list, so grouping a filtered
 * list by itself could give a domain another colour than it has elsewhere.
 */
export function pickGroups<T extends MailboxLike>(all: readonly MailboxGroup<T>[], some: readonly T[]): MailboxGroup<T>[] {
	const wanted = new Set(some.map((m) => m.id));
	return all.flatMap((group) => {
		const mailboxes = group.mailboxes.filter((m) => wanted.has(m.id));
		return mailboxes.length ? [{ ...group, mailboxes }] : [];
	});
}

/**
 * Keep what matches a search. Every word has to appear in the address, the
 * internal name or the domain's title, in any order, so "support sell" finds support@sellphotos.
 * Groups left empty are dropped.
 */
export function filterGroups<T extends MailboxLike>(groups: readonly MailboxGroup<T>[], query: string): MailboxGroup<T>[] {
	const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
	if (words.length === 0) return [...groups];
	return groups.flatMap((group) => {
		const mailboxes = group.mailboxes.filter((box) => {
			const text = `${box.email} ${box.look?.name ?? ""} ${group.title}`.toLowerCase();
			return words.every((w) => text.includes(w));
		});
		return mailboxes.length ? [{ ...group, mailboxes }] : [];
	});
}

/** Unread mail over some mailboxes. */
export function unreadIn(mailboxes: readonly MailboxLike[], unread: Record<string, number> | undefined): number {
	return mailboxes.reduce((sum, m) => sum + (unread?.[m.id.toLowerCase()] ?? 0), 0);
}

/** The icons an address can choose by itself. */
export type MailboxRole = Extract<
	MailboxIcon,
	| "support" | "hello" | "ops" | "tech" | "team" | "people" | "billing" | "sales"
	| "marketing" | "security" | "legal" | "updates" | "test" | "bot" | "shop"
>;

const ROLE_WORDS: Record<MailboxRole, readonly string[]> = {
	support: ["support", "help", "helpdesk", "service", "care"],
	hello: ["hello", "hi", "hey", "info", "contact", "enquiries", "inquiries", "office", "mail"],
	ops: ["devops", "ops", "infra", "alerts", "monitoring", "admin", "postmaster", "hostmaster", "webmaster", "root"],
	tech: ["tech", "dev", "developer", "developers", "engineering", "it"],
	team: ["team", "everyone", "all", "staff", "community"],
	people: ["hr", "jobs", "careers", "recruiting", "talent"],
	billing: ["billing", "accounts", "accounting", "finance", "invoices", "invoice", "payments", "payroll"],
	sales: ["sales", "deals", "leads"],
	marketing: ["marketing", "press", "media", "partners", "ads", "pr"],
	security: ["security", "abuse"],
	legal: ["legal", "privacy", "compliance", "dmca"],
	updates: ["updates", "news", "newsletter", "noreply", "no-reply", "donotreply", "notifications"],
	test: ["test", "testing", "qa", "staging", "demo", "sandbox"],
	bot: ["bot", "agent", "ai", "automation"],
	shop: ["orders", "order", "shop", "store", "returns", "shipping"],
};

const ROLE_OF = new Map<string, MailboxRole>(
	(Object.keys(ROLE_WORDS) as MailboxRole[]).flatMap((role) => ROLE_WORDS[role].map((w) => [w, role] as const)),
);

/**
 * What a mailbox is for, read from its address, or null for a person's.
 *
 * The whole local part first, then its last and first word, so
 * `claude-agent@` is a bot and `support-eu@` is support.
 */
export function mailboxRole(email: string): MailboxRole | null {
	const local = localPart(email).toLowerCase().replace(/\+.*$/, "");
	const words = local.split(/[._-]+/).filter(Boolean);
	return ROLE_OF.get(local) ?? ROLE_OF.get(words[words.length - 1] ?? "") ?? ROLE_OF.get(words[0] ?? "") ?? null;
}

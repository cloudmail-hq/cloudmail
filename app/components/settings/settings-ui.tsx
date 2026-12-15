// Copyright (c) 2026 Cloudflare, Inc. Licensed under the Apache License 2.0 (LICENSES/Apache-2.0.txt).
// This file has been modified. This file as a whole is licensed under the Fair Core License (LICENSE).

/**
 * Small shared pieces for the account and user-management panels: a copy
 * button, a "shown once" secret box, a confirm dialog and form primitives that
 * match the existing settings cards.
 */

import { Check, Copy, Loader2 } from "lucide-react";
import { Fragment, useEffect, useId, useRef, useState } from "react";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "~/components/ui/dialog";
import { toast } from "~/lib/toast";
import { cn } from "~/lib/utils";

export const SETTINGS_INPUT_CLASS =
	"h-9 w-full rounded-[6px] border border-border bg-card px-3 text-sm text-text-primary placeholder:text-text-tertiary focus:outline-none focus:ring-2 focus:ring-violet/40 disabled:opacity-60 aria-[invalid=true]:border-destructive/60";

export const PRIMARY_BUTTON_CLASS =
	"inline-flex h-9 items-center gap-1.5 rounded-[6px] bg-primary px-3.5 text-[13px] font-semibold text-primary-foreground hover:bg-accent-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet/60 disabled:opacity-50";

export const SECONDARY_BUTTON_CLASS =
	"inline-flex h-9 items-center gap-1.5 rounded-[6px] bg-card px-3.5 text-[13px] font-medium text-text-primary ring-1 ring-border hover:bg-bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet/60 disabled:opacity-50";

export const DANGER_BUTTON_CLASS =
	"inline-flex h-9 items-center gap-1.5 rounded-[6px] bg-card px-3.5 text-[13px] font-medium text-destructive ring-1 ring-destructive/30 hover:bg-destructive-subtle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-destructive/50 disabled:opacity-50";

export const ROW_ACTION_CLASS =
	"rounded-[6px] px-2 py-1 text-[13px] font-medium text-text-secondary hover:bg-bg-muted hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet/50 disabled:opacity-50";

/** Icon-only row action (rename, revoke). 28px on desktop, 44px on touch. */
export const ROW_ICON_ACTION_CLASS =
	"inline-flex h-7 w-7 items-center justify-center rounded-[6px] text-text-tertiary hover:bg-bg-muted hover:text-text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-violet/50 disabled:opacity-50";

/**
 * One row of an account list: sessions, passkeys, API tokens, connected apps.
 *
 * These were a single wrapping flex line, so where the action landed depended
 * on how long the name and details were: on a phone the details collapsed to
 * a zero-width truncation and the button dropped to its own line, left-aligned
 * under nothing. Now the title line and the details line stack on the left and
 * the actions are pinned top-right, so every row has the same shape at every
 * width.
 */
export function ListRow({
	icon,
	title,
	badges,
	details,
	note,
	actions,
}: {
	icon?: React.ReactNode;
	title: React.ReactNode;
	badges?: React.ReactNode;
	/** Short facts ("used 2 days ago"), joined with dots. */
	details?: (string | null | undefined | false)[];
	/** Longer text under the facts. It wraps, unlike a badge or a fact. */
	note?: React.ReactNode;
	actions?: React.ReactNode;
}) {
	const facts = (details ?? []).filter((d): d is string => !!d);
	return (
		<li className="flex items-start gap-3 rounded-[8px] bg-bg-subtle px-3 py-2.5">
			{icon ? (
				<span className="mt-0.5 shrink-0 text-text-tertiary" aria-hidden>
					{icon}
				</span>
			) : null}
			<div className="min-w-0 flex-1">
				<div className="flex flex-wrap items-center gap-x-2 gap-y-1">
					<span className="min-w-0 break-words text-sm font-medium text-text-primary">
						{title}
					</span>
					{badges}
				</div>
				{facts.length > 0 ? (
					// Each fact is unbreakable, so lines wrap between facts rather
					// than leaving "ago" or a dangling "·" alone on a line.
					<p className="mt-0.5 text-xs text-text-secondary">
						{facts.map((part, i) => (
							// The space between spans is the only break opportunity;
							// the dot stays with the fact before it, so a wrapped line
							// never starts with one.
							<Fragment key={i}>
								{i > 0 ? " " : null}
								<span className="whitespace-nowrap">
									{part}
									{i < facts.length - 1 ? <span aria-hidden>{" ·"}</span> : null}
								</span>
							</Fragment>
						))}
					</p>
				) : null}
				{note ? <p className="mt-1 break-words text-xs text-text-secondary">{note}</p> : null}
			</div>
			{actions ? (
				<div className="-my-1 -mr-1 flex shrink-0 items-center gap-0.5">{actions}</div>
			) : null}
		</li>
	);
}

/**
 * The heading of a settings page: its title, at most one short line under it,
 * and the page's save status or main action on the right.
 */
export function SettingsPageHeader({
	title,
	description,
	status,
	actions,
}: {
	title: string;
	description?: React.ReactNode;
	/** A `SaveStatus` for autosave pages. */
	status?: React.ReactNode;
	actions?: React.ReactNode;
}) {
	return (
		<header className="mb-6 flex flex-wrap items-start gap-x-4 gap-y-2">
			<div className="min-w-0 flex-1">
				<h2 className="text-lg font-semibold tracking-tight text-text-primary">{title}</h2>
				{description ? <p className="mt-1 text-sm text-text-secondary">{description}</p> : null}
			</div>
			{status || actions ? (
				<div className="flex shrink-0 items-center gap-3 pt-1">
					{status}
					{actions}
				</div>
			) : null}
		</header>
	);
}

/**
 * One group of settings. A card from `sm` up; on a phone a plain block with a
 * rule above it, so a list inside it is never a card inside a card.
 */
export function SettingsCard({
	title,
	description,
	action,
	id,
	className,
	children,
}: {
	title?: React.ReactNode;
	description?: React.ReactNode;
	/** A button or switch at the right of the title. */
	action?: React.ReactNode;
	id?: string;
	className?: string;
	children?: React.ReactNode;
}) {
	const headingId = useId();
	return (
		<section
			id={id}
			aria-labelledby={title ? headingId : undefined}
			className={cn(
				"border-t border-border pt-5 first:border-t-0 first:pt-0",
				"sm:rounded-[10px] sm:border-t-0 sm:bg-card sm:p-6 sm:ring-1 sm:ring-border sm:first:p-6",
				className,
			)}
		>
			{title || action ? (
				<div className={cn("flex items-start justify-between gap-4", children ? "mb-4" : null)}>
					<div className="min-w-0">
						{title ? (
							<h3 id={headingId} className="text-[15px] font-semibold text-text-primary">
								{title}
							</h3>
						) : null}
						{description ? <p className="mt-1 text-sm text-text-secondary">{description}</p> : null}
					</div>
					{action ? <div className="shrink-0">{action}</div> : null}
				</div>
			) : null}
			{children}
		</section>
	);
}

/** Rows inside a `SettingsCard`, with a hairline between them. */
export function SettingRows({ children, className }: { children: React.ReactNode; className?: string }) {
	return <div className={cn("divide-y divide-border", className)}>{children}</div>;
}

/**
 * One setting: a name, an optional one-line description, and its control on
 * the right (a switch, a select, a button).
 */
export function SettingRow({
	title,
	description,
	control,
	id,
	children,
}: {
	title: React.ReactNode;
	description?: React.ReactNode;
	control?: React.ReactNode;
	/** Id of the title, for the control's `aria-labelledby`. */
	id?: string;
	/** More controls under the row (a choice list, a field). */
	children?: React.ReactNode;
}) {
	return (
		<div className="py-4 first:pt-0 last:pb-0">
			<div className="flex items-start justify-between gap-4">
				<div className="min-w-0">
					<p id={id} className="text-sm font-medium text-text-primary">
						{title}
					</p>
					{description ? <p className="mt-0.5 text-[13px] text-text-secondary">{description}</p> : null}
				</div>
				{control ? <div className="shrink-0">{control}</div> : null}
			</div>
			{children ? <div className="mt-3">{children}</div> : null}
		</div>
	);
}

/** Section heading row, matching the other settings sections. */
export function SectionHeading({
	icon: Icon,
	title,
	busy,
	children,
}: {
	icon: React.ElementType;
	title: string;
	busy?: boolean;
	children?: React.ReactNode;
}) {
	return (
		<div className="flex items-center gap-2">
			<Icon size={14} className="text-text-tertiary" aria-hidden />
			<h2 className="text-base font-semibold text-text-primary">{title}</h2>
			{busy ? (
				<Loader2 size={12} className="animate-spin text-text-tertiary" aria-label="Working" />
			) : null}
			{children ? <div className="ml-auto">{children}</div> : null}
		</div>
	);
}

/** Labelled input for settings forms. */
export function SettingsField({
	label,
	hint,
	error,
	className,
	inputClassName,
	...props
}: React.InputHTMLAttributes<HTMLInputElement> & {
	label: string;
	hint?: React.ReactNode;
	error?: string | null;
	inputClassName?: string;
}) {
	const id = useId();
	const hintId = `${id}-hint`;
	const errorId = `${id}-error`;
	return (
		<div className={cn("space-y-1.5", className)}>
			<label htmlFor={id} className="block text-[11px] font-medium text-text-secondary">
				{label}
			</label>
			<input
				id={id}
				aria-invalid={error ? true : undefined}
				aria-describedby={[hint ? hintId : "", error ? errorId : ""].filter(Boolean).join(" ") || undefined}
				className={cn(SETTINGS_INPUT_CLASS, inputClassName)}
				{...props}
			/>
			{error ? (
				<p id={errorId} className="text-[11px] text-destructive">
					{error}
				</p>
			) : null}
			{hint ? (
				<div id={hintId} className="text-xs text-text-tertiary">
					{hint}
				</div>
			) : null}
		</div>
	);
}

/** Inline error announced as it appears. */
export function InlineError({ message }: { message: string | null }) {
	return (
		<div aria-live="assertive" aria-atomic="true">
			{message ? (
				<p role="alert" className="text-xs text-destructive">
					{message}
				</p>
			) : null}
		</div>
	);
}

export async function copyText(text: string, what = "Copied"): Promise<boolean> {
	try {
		await navigator.clipboard.writeText(text);
		toast.success(`${what} to the clipboard`);
		return true;
	} catch {
		toast.error("Couldn't copy. Select the text and copy it manually.");
		return false;
	}
}

export function CopyButton({
	text,
	label = "Copy",
	what,
	className,
}: {
	text: string;
	label?: string;
	what?: string;
	className?: string;
}) {
	const [copied, setCopied] = useState(false);
	useEffect(() => {
		if (!copied) return;
		const t = setTimeout(() => setCopied(false), 1500);
		return () => clearTimeout(t);
	}, [copied]);
	return (
		<button
			type="button"
			onClick={async () => setCopied(await copyText(text, what))}
			className={cn(SECONDARY_BUTTON_CLASS, "h-8", className)}
		>
			{copied ? <Check size={13} aria-hidden /> : <Copy size={13} aria-hidden />}
			{copied ? "Copied" : label}
		</button>
	);
}

/**
 * A secret the server returns exactly once (an API token, an invite or reset
 * link). Selected on focus so it is easy to copy by hand too.
 */
export function SecretBox({
	label,
	value,
	what,
	note,
	children,
}: {
	label: string;
	value: string;
	what?: string;
	note?: React.ReactNode;
	children?: React.ReactNode;
}) {
	const ref = useRef<HTMLInputElement>(null);
	const id = useId();
	useEffect(() => {
		ref.current?.focus();
		ref.current?.select();
	}, [value]);
	return (
		<div className="space-y-2 rounded-[6px] bg-accent-subtle/60 p-3 ring-1 ring-accent/25" role="status">
			<label htmlFor={id} className="block text-xs font-medium text-text-primary">
				{label}
			</label>
			<div className="flex items-center gap-2">
				<input
					id={id}
					ref={ref}
					readOnly
					value={value}
					onFocus={(e) => e.currentTarget.select()}
					spellCheck={false}
					className={cn(SETTINGS_INPUT_CLASS, "bg-card font-mono text-xs")}
				/>
				<CopyButton text={value} what={what} />
			</div>
			{note ? <p className="text-xs text-text-secondary">{note}</p> : null}
			{children}
		</div>
	);
}

/** A confirm dialog for destructive actions. */
export function ConfirmDialog({
	open,
	onOpenChange,
	title,
	description,
	confirmLabel,
	cancelLabel = "Cancel",
	onConfirm,
	pending,
	destructive = true,
	onCloseAutoFocus,
	children,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	title: string;
	description: React.ReactNode;
	confirmLabel: string;
	/** "Cancel", unless that word is the action being confirmed ("Cancel enrollment"). */
	cancelLabel?: string;
	onConfirm: () => void;
	pending?: boolean;
	destructive?: boolean;
	/**
	 * Where focus goes when the dialog closes. Radix returns it to a dialog's
	 * own trigger, and a dialog opened from state has none, so focus fell to
	 * the page. Call `preventDefault()` after moving it.
	 */
	onCloseAutoFocus?: (event: Event) => void;
	children?: React.ReactNode;
}) {
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			{/* On a phone: a margin each side. The title is left-aligned and clear of the close button. */}
			<DialogContent className="max-w-md max-sm:max-w-[calc(100vw-1.5rem)]" onCloseAutoFocus={onCloseAutoFocus}>
				<DialogHeader className="pr-7 text-left touch:pr-10">
					<DialogTitle className="text-base leading-snug [overflow-wrap:anywhere]">{title}</DialogTitle>
					<DialogDescription className="text-xs">{description}</DialogDescription>
				</DialogHeader>
				{children}
				<DialogFooter className="gap-2">
					<button
						type="button"
						onClick={() => onOpenChange(false)}
						className={cn(SECONDARY_BUTTON_CLASS, "justify-center")}
						disabled={pending}
					>
						{cancelLabel}
					</button>
					<button
						type="button"
						onClick={onConfirm}
						disabled={pending}
						className={cn(
							"inline-flex h-9 items-center justify-center gap-1.5 rounded-[6px] px-3 text-xs font-semibold text-white focus-visible:outline-none focus-visible:ring-2 disabled:opacity-50",
							destructive
								? "bg-destructive hover:opacity-90 focus-visible:ring-destructive/50"
								: "bg-accent text-accent-foreground hover:bg-accent-hover",
						)}
					>
						{pending ? <Loader2 size={13} className="animate-spin" aria-hidden /> : null}
						{confirmLabel}
					</button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}

/**
 * The status line for an autosaving settings page: "Saving…", then "Saved",
 * or "Not saved" if the write failed. Announced politely, so a screen reader
 * hears each change land without the focus moving.
 */
export function SaveStatus({
	status,
	className,
}: {
	status: "idle" | "pending" | "success" | "error";
	className?: string;
}) {
	return (
		<span
			role="status"
			aria-live="polite"
			className={cn("inline-flex items-center gap-1 text-xs text-text-tertiary", className)}
		>
			{status === "pending" ? (
				<>
					<Loader2 size={12} className="animate-spin" aria-hidden />
					Saving…
				</>
			) : status === "success" ? (
				<>
					<Check size={12} className="text-success" aria-hidden />
					Saved
				</>
			) : status === "error" ? (
				<span className="text-destructive">Not saved</span>
			) : null}
		</span>
	);
}

/** Small pill used for owner / admin / 2FA / disabled markers. */
export function Pill({
	children,
	tone = "muted",
}: {
	children: React.ReactNode;
	tone?: "muted" | "admin" | "success" | "warning" | "violet";
}) {
	return (
		<span
			// A truncated pill still gives its whole text on hover or long-press.
			title={typeof children === "string" ? children : undefined}
			className={cn(
				// One badge shape everywhere: sentence case, full radius. Role is
				// not an error, so "admin" is an outline rather than red.
				// Never wider than its row: an unbreakable pill of long text
				// made the whole page scroll sideways on a phone.
				"max-w-full shrink-0 truncate rounded-full px-2 py-0.5 text-[11px] font-medium leading-4",
				tone === "muted" && "bg-bg-muted text-text-secondary dark:ring-1 dark:ring-inset dark:ring-border",
				tone === "admin" && "border border-border text-text-secondary",
				// No tinted fill: success text on a 10% green tint over the grey
				// row was 4.34:1. On the row's own surface it is 4.8:1 or better.
				tone === "success" && "text-success ring-1 ring-inset ring-success/40",
				tone === "warning" && "bg-warning-bg text-warning-text",
				tone === "violet" && "bg-accent-subtle text-accent-subtle-fg",
			)}
		>
			{children}
		</span>
	);
}

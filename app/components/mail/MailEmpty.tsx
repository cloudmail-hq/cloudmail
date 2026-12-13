import { useId } from "react";
import { cn } from "~/lib/utils";

/**
 * The tilted letter in a dashed circle, after Zero's empty state (Mail-0/Zero,
 * MIT; see LICENSES/MIT-Zero.txt). Zero ships two hard-coded SVGs, white on
 * dark and grey on light; this one draws every shape in `currentColor` at low
 * opacity, so the parent's text colour themes it in both modes.
 *
 * Decorative: the title and text under it say what the state is.
 */
export function EmptyLetter({ className }: { className?: string }) {
	// Gradient and clip ids are per instance, so two on one page don't collide.
	const id = useId().replace(/:/g, "");
	const back = `${id}-back`;
	const front = `${id}-front`;
	const clip = `${id}-clip`;
	const card =
		"M54.4317 48.9696C54.8167 44.5681 58.697 41.3122 63.0985 41.6972L136.817 48.1468C141.218 48.5318 144.474 52.4121 144.089 56.8136L136.594 142.486C136.209 146.888 132.328 150.144 127.927 149.759L54.2086 143.309C49.8071 142.924 46.5512 139.044 46.9363 134.642L54.4317 48.9696Z";
	return (
		<svg viewBox="0 0 192 192" fill="none" className={className} aria-hidden data-empty-art>
			<defs>
				<linearGradient id={back} x1="91" y1="45" x2="100" y2="146.5" gradientUnits="userSpaceOnUse">
					<stop stopColor="currentColor" stopOpacity="0.1" />
					<stop offset="1" stopColor="currentColor" stopOpacity="0.04" />
				</linearGradient>
				<linearGradient id={front} x1="100" y1="45" x2="91" y2="146.5" gradientUnits="userSpaceOnUse">
					<stop stopColor="currentColor" stopOpacity="0.14" />
					<stop offset="1" stopColor="currentColor" stopOpacity="0.05" />
				</linearGradient>
				<clipPath id={clip}>
					<path d={card} />
				</clipPath>
			</defs>
			<rect x="0.5" y="0.5" width="191" height="191" rx="95.5" stroke="currentColor" strokeOpacity="0.2" strokeLinecap="round" strokeDasharray="10 10" />
			<path
				opacity="0.6"
				d="M47.4356 56.7697C47.0746 52.6434 50.127 49.0056 54.2534 48.6446L127.972 42.1951C132.098 41.8341 135.736 44.8865 136.097 49.0129L143.592 134.686C143.953 138.812 140.901 142.45 136.775 142.811L63.0561 149.26C58.9297 149.621 55.292 146.569 54.931 142.442L47.4356 56.7697Z"
				fill={`url(#${back})`}
			/>
			<g clipPath={`url(#${clip})`}>
				<path d={card} fill={`url(#${front})`} />
				<g fill="currentColor" fillOpacity="0.35">
					<path d="M64.63 52.8729C63.8048 52.8007 63.0772 53.4112 63.005 54.2365L62.9359 55.0264C62.9607 55.0377 62.9851 55.0505 63.0091 55.0647L69.3042 58.8128C69.5008 58.9299 69.74 58.9508 69.9539 58.8697L76.8043 56.2717C76.8302 56.2618 76.8564 56.2535 76.8826 56.2467L76.9517 55.4567C77.0239 54.6314 76.4135 53.9038 75.5882 53.8316L64.63 52.8729Z" />
					<path d="M76.7379 57.9011L70.4858 60.2722C69.8441 60.5156 69.1265 60.4528 68.5369 60.1017L62.7912 56.6807L62.3949 61.2098C62.3227 62.0351 62.9332 62.7627 63.7585 62.8349L74.7166 63.7936C75.5419 63.8658 76.2694 63.2553 76.3416 62.43L76.7379 57.9011Z" />
				</g>
				<path fill="currentColor" fillOpacity="0.16" d="M59.2855 85.2807C59.466 83.2175 61.2848 81.6913 63.348 81.8718L113.158 86.2295C115.221 86.41 116.747 88.2289 116.567 90.2921C116.386 92.3553 114.567 93.8815 112.504 93.701L62.6944 89.3432C60.6312 89.1627 59.105 87.3438 59.2855 85.2807Z" />
				<path fill="currentColor" fillOpacity="0.12" d="M57.9349 100.722C58.1154 98.6589 59.9343 97.1327 61.9974 97.3132L128.244 103.109C130.308 103.29 131.834 105.108 131.653 107.172C131.473 109.235 129.654 110.761 127.591 110.58L61.3438 104.785C59.2806 104.604 57.7544 102.785 57.9349 100.722Z" />
				<path fill="currentColor" fillOpacity="0.08" d="M56.5833 116.163C56.7638 114.1 58.5827 112.574 60.6459 112.755L120.218 117.966C122.281 118.147 123.807 119.966 123.627 122.029C123.446 124.092 121.627 125.618 119.564 125.438L59.9922 120.226C57.929 120.046 56.4028 118.227 56.5833 116.163Z" />
				<path fill="currentColor" fillOpacity="0.05" d="M55.2327 131.603C55.4132 129.54 57.2321 128.014 59.2953 128.194L96.6526 131.462C98.7158 131.643 100.242 133.462 100.061 135.525C99.881 137.588 98.0621 139.114 95.9989 138.934L58.6416 135.665C56.5784 135.485 55.0522 133.666 55.2327 131.603Z" />
			</g>
			<path d={card} stroke="currentColor" strokeOpacity="0.18" strokeLinecap="round" />
		</svg>
	);
}

/**
 * Every empty mail list (a folder, a label, a search, a filter with no match,
 * the Screener, Awaiting reply, All inboxes): the letter, a title, one line of
 * text and at most one action. Zero's layout, with our copy.
 */
export function MailEmpty({
	title,
	children,
	action,
	extra,
	className,
}: {
	title: React.ReactNode;
	/** One or two short sentences under the title. */
	children?: React.ReactNode;
	/** A single button, e.g. Compose or Clear filters. Use `MailEmptyButton`. */
	action?: React.ReactNode;
	/** Anything below the action, such as search operator hints. */
	extra?: React.ReactNode;
	className?: string;
}) {
	return (
		<div data-mail-empty className={cn("flex flex-col items-center justify-center px-6 py-16 text-center", className)}>
			<EmptyLetter className="mb-5 h-40 w-40 text-text-primary" />
			<h3 className="text-[15px] font-medium text-text-primary">{title}</h3>
			{children && <p className="mt-1 max-w-[300px] text-[13px] text-text-secondary">{children}</p>}
			{action && <div className="mt-4">{action}</div>}
			{extra}
		</div>
	);
}

/** Zero's quiet pill button for an empty state's one action. */
export function MailEmptyButton({
	className,
	...props
}: React.ButtonHTMLAttributes<HTMLButtonElement>) {
	return (
		<button
			type="button"
			{...props}
			className={cn(
				"inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-card px-3 text-[13px] font-medium text-text-primary transition-colors hover:bg-bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring dark:border-transparent dark:bg-bg-muted dark:hover:bg-border [&_svg]:size-3.5 [&_svg]:text-text-secondary",
				className,
			)}
		/>
	);
}

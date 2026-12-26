/**
 * Shown in place of a part of the page whose code did not load: the network
 * dropped, or a deploy replaced the file while the tab was open. Without this
 * the failure reached the root error page and took the whole app with it,
 * including anything being written elsewhere on the page.
 *
 * Only a reload helps, because React keeps a failed `lazy` component as failed,
 * and nobody is reloaded without asking (see lib/deployed-version.ts).
 */

import type { ComponentType } from "react";
import { Button } from "~/components/ui/button";
import { useUIStore } from "~/hooks/useUIStore";
import { cn } from "~/lib/utils";

function LoadFailed({ what, onClose, className }: { what: string; onClose?: () => void; className?: string }) {
	return (
		<div role="alert" className={cn("flex flex-col items-center justify-center gap-3 p-4 text-center", className)}>
			<p className="text-sm text-text-secondary">{what} could not load. Reload the page to try again.</p>
			<div className="flex gap-2">
				{/* `type`: these can stand inside a form, and must not send it. */}
				<Button type="button" size="sm" onClick={() => window.location.reload()} className="max-sm:h-11">
					Reload
				</Button>
				{onClose ? (
					<Button type="button" size="sm" variant="outline" onClick={onClose} className="max-sm:h-11">
						Close
					</Button>
				) : null}
			</div>
		</div>
	);
}

/**
 * The text stays readable and editable, as HTML: a held message must never be
 * sent from a page that doesn't show what it says.
 */
export function EditorLoadFailed({
	value,
	onChange,
	ariaLabel,
	className,
}: {
	value: string;
	onChange: (value: string) => void;
	ariaLabel?: string;
	className?: string;
}) {
	return (
		<div className={cn("flex min-h-[200px] flex-col rounded-[8px] border border-border bg-card", className)}>
			<LoadFailed what="The editor" className="border-b border-border" />
			<textarea
				aria-label={ariaLabel ? `${ariaLabel} HTML` : "HTML"}
				className="min-h-[160px] w-full flex-1 rounded-b-[8px] bg-card p-3 font-mono text-xs focus:outline-none focus:ring-2 focus:ring-accent"
				value={value}
				onChange={(e) => onChange(e.target.value)}
			/>
		</div>
	);
}

export function ComposerLoadFailed() {
	const closeCompose = useUIStore((s) => s.closeCompose);
	return (
		<LoadFailed
			what="The compose window"
			onClose={closeCompose}
			className="fixed inset-x-4 bottom-[calc(var(--app-tabbar-h)+1rem)] z-50 rounded-[10px] border border-border bg-card shadow-lg sm:left-auto sm:w-[360px]"
		/>
	);
}

export function AgentPanelLoadFailed({ onClose }: { onClose?: () => void }) {
	return <LoadFailed what="The agent" onClose={onClose} className="h-full" />;
}

/** A loader for `React.lazy` that answers with `fallback` when the code can't be fetched. */
export function orLoadFailed<C extends ComponentType<never>>(
	load: () => Promise<{ default: C }>,
	fallback: NoInfer<C> | ComponentType<{ onClose?: () => void }>,
): () => Promise<{ default: C }> {
	return () =>
		load().catch((error) => {
			console.error("Part of the page could not load:", error);
			return { default: fallback as C };
		});
}

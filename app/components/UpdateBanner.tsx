/**
 * Admins only: a strip under the top bar when a newer release fixes a
 * security problem. Ordinary releases show only on Settings → Updates.
 * Dismissed per browser for that release.
 */

import { useState } from "react";
import { Link } from "react-router";
import { ShieldAlert, X } from "lucide-react";
import { useDashboardUser } from "~/queries/people";
import { useUpdates } from "~/queries/updates";

const DISMISS_KEY = "security-update-dismissed";

function readDismissed(): string | null {
	try {
		return localStorage.getItem(DISMISS_KEY);
	} catch {
		return null;
	}
}

export default function UpdateBanner() {
	const isAdmin = useDashboardUser()?.role === "admin";
	const { data } = useUpdates(isAdmin);
	const [dismissed, setDismissed] = useState<string | null>(() => (typeof window === "undefined" ? null : readDismissed()));
	if (!isAdmin || !data?.updateAvailable || !data.security || !data.latest) return null;
	if (dismissed === data.latest) return null;
	const latest = data.latest;
	return (
		<div role="status" className="flex items-start gap-3 border-b border-warning-border bg-warning-bg px-4 py-2 text-sm text-warning-text">
			<ShieldAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
			<p className="min-w-0 flex-1">
				cloudmail {latest} fixes a security problem. You run {data.current}.{" "}
				<Link to="/settings/updates" className="font-medium underline underline-offset-2">
					Update
				</Link>
			</p>
			<button
				type="button"
				aria-label="Dismiss security update notice"
				className="-m-2 inline-flex size-11 shrink-0 items-center justify-center rounded-md hover:bg-black/5 dark:hover:bg-white/10"
				onClick={() => {
					setDismissed(latest);
					try {
						localStorage.setItem(DISMISS_KEY, latest);
					} catch {
						/* private mode: hidden for this page only */
					}
				}}
			>
				<X className="size-4" aria-hidden="true" />
			</button>
		</div>
	);
}

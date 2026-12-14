/** Admin-only. A dismissal never hides a later release or an escalated warning. */
import { useState } from "react";
import { Link, useLocation } from "react-router";
import { CircleArrowUp, ShieldAlert, X } from "lucide-react";
import { useDashboardUser } from "~/queries/people";
import { useUpdates } from "~/queries/updates";

const DISMISS_KEY = "cloudmail-update-dismissed";

function readDismissed(): string | null {
	try {
		return localStorage.getItem(DISMISS_KEY);
	} catch {
		return null;
	}
}

export default function UpdateBanner() {
	const user = useDashboardUser();
	const isAdmin = user?.role === "admin";
	const { data } = useUpdates(isAdmin);
	const location = useLocation();
	const [dismissed, setDismissed] = useState(readDismissed);
	if (!isAdmin || !data?.updateAvailable || !data.latest || location.pathname === "/settings/updates") return null;
	const key = [data.latest, data.security, data.manual, data.incomplete].join("/");
	if (dismissed === key) return null;
	const Icon = data.security ? ShieldAlert : CircleArrowUp;
	return (
		<div role="status" className={`flex shrink-0 items-center gap-3 border-b px-4 py-2 text-sm ${data.security ? "border-warning-border bg-warning-bg text-warning-text" : "border-border bg-bg-muted text-text-primary"}`}>
			<Icon className="size-4 shrink-0" aria-hidden />
			<p className="min-w-0 flex-1">
				cloudmail {data.latest} is available.{" "}
				{data.security && "Includes a security fix. "}
				{data.manual && "Review manual steps. "}
				<Link to="/settings/updates" className="font-medium underline underline-offset-2">
					See what’s new and update
				</Link>
			</p>
			<button
				type="button"
				aria-label="Dismiss update notice"
				className="-m-2 inline-flex size-11 shrink-0 items-center justify-center rounded-md hover:bg-black/5 dark:hover:bg-white/10"
				onClick={() => {
					setDismissed(key);
					try { localStorage.setItem(DISMISS_KEY, key); } catch { /* private mode */ }
				}}
			>
				<X className="size-4" aria-hidden />
			</button>
		</div>
	);
}

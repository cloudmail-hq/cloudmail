/**
 * "Install app": putting cloudmail on the home screen or dock from a button,
 * not only from the browser's own menu.
 *
 * Chromium browsers (Chrome and Edge on Android and desktop, Samsung
 * Internet) fire `beforeinstallprompt` when the page can be installed. The
 * event is kept here and replayed when someone picks Install app. Safari on
 * iPhone and iPad has no such event: the only way is Share → Add to Home
 * Screen, so there the button explains that. Everywhere else (Firefox, Safari
 * on a Mac, an app that is already installed) there is nothing to offer and
 * the button is hidden.
 *
 * The listener is attached when this module loads, because the event can
 * fire before React has mounted anything. `root.tsx` imports it for that.
 */

import { useSyncExternalStore } from "react";
import { isIos } from "~/lib/web-push";

/** The part of Chromium's BeforeInstallPromptEvent this uses. */
export interface InstallPromptEvent extends Event {
	prompt(): Promise<unknown>;
	userChoice?: Promise<{ outcome: "accepted" | "dismissed" }>;
}

export type InstallOption =
	/** The browser handed over an install prompt: one tap installs. */
	| "prompt"
	/** iPhone or iPad in a browser tab: show the Add to Home Screen steps. */
	| "ios"
	/** Already installed, or a browser with no install to offer. */
	| "none";

export interface InstallEnvironment {
	userAgent: string;
	maxTouchPoints: number;
	/** Running as an installed app (its own window). */
	standalone: boolean;
	/** A `beforeinstallprompt` event is held. */
	hasPrompt: boolean;
}

/** What Install app can do here. Pure, so the rules are testable. */
export function installOption(env: InstallEnvironment): InstallOption {
	if (env.standalone) return "none";
	if (env.hasPrompt) return "prompt";
	return isIos(env) ? "ios" : "none";
}

export const IOS_INSTALL_STEPS = "In Safari, tap the Share button, then Add to Home Screen.";

let held: InstallPromptEvent | null = null;
const listeners = new Set<() => void>();
const notify = () => {
	for (const fn of listeners) fn();
};

function isStandalone(): boolean {
	const nav = navigator as Navigator & { standalone?: boolean };
	return window.matchMedia?.("(display-mode: standalone)").matches === true || nav.standalone === true;
}

function currentOption(): InstallOption {
	if (typeof window === "undefined") return "none";
	return installOption({
		userAgent: navigator.userAgent,
		maxTouchPoints: navigator.maxTouchPoints ?? 0,
		standalone: isStandalone(),
		hasPrompt: held !== null,
	});
}

if (typeof window !== "undefined") {
	window.addEventListener("beforeinstallprompt", (event) => {
		// Keep the event for the button. Without this Chromium discards it
		// after showing its own banner, and `prompt()` can't be called later.
		event.preventDefault();
		held = event as InstallPromptEvent;
		notify();
	});
	window.addEventListener("appinstalled", () => {
		held = null;
		notify();
	});
}

function subscribe(fn: () => void): () => void {
	listeners.add(fn);
	return () => listeners.delete(fn);
}

/** What Install app can do on this device right now. "none" while rendering on the server. */
export function useInstallOption(): InstallOption {
	return useSyncExternalStore(subscribe, currentOption, () => "none" as const);
}

/**
 * Show the browser's install prompt. An event can be used once, so it is
 * dropped whatever the answer; the browser fires a new one if the app is
 * still installable.
 */
export async function promptInstall(): Promise<"accepted" | "dismissed" | "unavailable"> {
	const event = held;
	if (!event) return "unavailable";
	held = null;
	notify();
	try {
		await event.prompt();
		// The prompt was shown. Without a `userChoice` the answer is unknown, and
		// "dismissed" is the quiet reading: "unavailable" would tell someone who
		// may have just installed the app to go and install it from the menu.
		return (await event.userChoice)?.outcome === "accepted" ? "accepted" : "dismissed";
	} catch {
		return "unavailable";
	}
}

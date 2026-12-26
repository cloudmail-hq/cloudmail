// Copyright (c) 2026 Cloudflare, Inc. Licensed under the Apache License 2.0 (LICENSES/Apache-2.0.txt).
// This file has been modified. This file as a whole is licensed under the Fair Core License (LICENSE).

import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { LICENCE_REQUIRED_CODE } from "../shared/licence";
import { licenceKey, type LicenceResponse } from "~/queries/licence";
import { AlertTriangle, Loader2 } from "lucide-react";
import { lazy, Suspense, useEffect, useLayoutEffect, useState } from "react";
import {
	isRouteErrorResponse,
	Links,
	Meta,
	Outlet,
	Scripts,
	ScrollRestoration,
} from "react-router";
import BrandingHead from "~/components/BrandingHead";
import Toaster from "~/components/Toaster";
import { DEMO } from "~/demo/flag";
import { demoStorageScript } from "~/demo/storage-script";
import { initThemeSync, restoreTheme, themeInitScript } from "~/hooks/useThemeStore";
import { registerServiceWorker } from "~/lib/service-worker";
import { installChunkRecovery } from "~/lib/deployed-version";
// Imported here for its listener: the browser's install prompt can arrive before any component mounts.
import "~/lib/install-app";
import { ApiError } from "~/services/api";
import { mutationFailureMessage, showToast } from "~/lib/toast";
import "./index.css";

/**
 * The API answered 402 `licence_required` although this tab believed the app
 * was unlocked: the free trial ended, or the licence was revoked, while the
 * tab stayed open. Read the licence again, so the shell shows the lock screen
 * instead of a working-looking app whose every call fails.
 */
function licenceLockNoticed(error: unknown, client: QueryClient): void {
	if (!(error instanceof ApiError) || error.status !== 402 || error.body.code !== LICENCE_REQUIRED_CODE) return;
	const view = client.getQueryData<LicenceResponse>(licenceKey);
	if (view && !view.locked) void client.invalidateQueries({ queryKey: licenceKey });
}

function makeQueryClient() {
	const client: QueryClient = new QueryClient({
		queryCache: new QueryCache({ onError: (error) => licenceLockNoticed(error, client) }),
		defaultOptions: {
			queries: {
				staleTime: 30_000,
				refetchOnWindowFocus: false,
				retry: (failureCount, error) => {
					// Don't retry 4xx errors (not found, unauthorized, etc.)
					if (error instanceof ApiError && error.status >= 400 && error.status < 500) {
						return false;
					}
					return failureCount < 2;
				},
			},
		},
		mutationCache: new MutationCache({
			onError: (error, _variables, _context, mutation) => {
				licenceLockNoticed(error, client);
				// Global fallback for mutations that don't handle errors themselves.
				// Consumers using mutateAsync + try/catch handle their own errors;
				// fire-and-forget ones declare `meta.errorMessage` and get a toast.
				console.error("Mutation failed:", error);
				const message = mutationFailureMessage(mutation.meta, error);
				if (message) showToast({ kind: "error", message });
			},
		}),
	});
	return client;
}

// The public demo's notice. Not in any other build: `DEMO` is a build-time
// constant, so the import below is dropped with the branch.
const DemoBanner = DEMO ? lazy(() => import("~/demo/DemoBanner")) : null;

// Lazy singleton for the browser — avoids module-scope instantiation that
// leaks cache across SSR requests.
let browserQueryClient: QueryClient | undefined;
function getQueryClient() {
	if (typeof window === "undefined") {
		// SSR: always create a fresh client per request to prevent cross-user cache leaks
		return makeQueryClient();
	}
	// Browser: reuse the same client across navigations
	if (!browserQueryClient) browserQueryClient = makeQueryClient();
	return browserQueryClient;
}

export function Layout({ children }: { children: React.ReactNode }) {
	return (
		// The theme class is written onto <html> by the script below, i.e. after
		// the server rendered this markup. React would otherwise flag the extra
		// class as a hydration mismatch.
		<html lang="en" suppressHydrationWarning>
			<head>
				<meta charSet="UTF-8" />
				{/*
					Public demo only: browser storage becomes in-memory before anything
					reads it (the theme script below does), so a reload always starts
					from the same state. The demo is also kept out of search results
					(the site to index is trycloudmail.com).
				*/}
				{DEMO ? (
					<>
						{/* biome-ignore lint/security/noDangerouslySetInnerHtml: fixed, build-time literal with no interpolated input. */}
						<script dangerouslySetInnerHTML={{ __html: demoStorageScript }} />
						<meta name="robots" content="noindex, nofollow" />
						{/* The address can hold what a visitor searched for; never send it along with a request. */}
						<meta name="referrer" content="no-referrer" />
					</>
				) : null}
				{/*
					Applies the saved theme before the first paint.

					It has to be inline and ahead of <Links />: anything async, or any
					attempt to do this from an effect, paints the light theme first and
					then snaps to dark on hydration.
				*/}
				{/* biome-ignore lint/security/noDangerouslySetInnerHtml: fixed, build-time literal with no interpolated input. */}
				<script dangerouslySetInnerHTML={{ __html: themeInitScript }} />
				<link rel="icon" type="image/svg+xml" href="/favicon.svg" />
				<link
					rel="icon"
					type="image/x-icon"
					href="/favicon.ico"
					sizes="48x48 32x32 16x16"
				/>
				{/* Fonts: Geist is bundled with the app CSS (see app/index.css). */}
				{/*
					`use-credentials` is load-bearing, not decoration.

					A manifest is fetched anonymously by default. This one is behind
					Cloudflare Access, which is enforced at the edge, so an anonymous
					fetch is bounced before it reaches the Worker and the browser
					silently reports the app as non-installable. See the route in
					`workers/index.ts`.
				*/}
				{/*
					The demo is a static site with no Worker route, so its manifest is a
					file (scripts/demo-site/static). It can be installed, to try the app
					on a phone, and still keeps nothing: it has no service worker.
				*/}
				{DEMO ? (
					<link rel="manifest" href="/manifest.webmanifest" />
				) : (
					<link
						rel="manifest"
						href="/manifest.webmanifest"
						crossOrigin="use-credentials"
					/>
				)}
				{/*
					`viewport-fit=cover` so an installed app on a notched phone draws edge to
					edge; the chrome pads itself with `env(safe-area-inset-*)` (the `*-safe`
					utilities in index.css) so nothing lands under the notch or the home
					indicator.
				*/}
				<meta
					name="viewport"
					content="width=device-width, initial-scale=1.0, viewport-fit=cover"
				/>
				{/*
					Browser chrome colour per OS theme, matching the top bar (`bg-card`) in
					each. The manifest's single `theme_color` cannot follow the theme, so
					these are what a phone's status bar actually uses while the app is open.
				*/}
				<meta
					name="theme-color"
					media="(prefers-color-scheme: light)"
					content="#ffffff"
				/>
				<meta
					name="theme-color"
					media="(prefers-color-scheme: dark)"
					content="#1a1a1a"
				/>
				{/* iOS ignores manifest icons for the home screen and reads this instead. */}
				<link rel="apple-touch-icon" href="/apple-touch-icon.png" />
				<meta name="apple-mobile-web-app-capable" content="yes" />
				<meta name="mobile-web-app-capable" content="yes" />
				<meta
					name="apple-mobile-web-app-status-bar-style"
					content="default"
				/>
				{/* Pre-hydration default. The configured app name replaces this via
				    `BrandingHead`, which reads the stored branding record. */}
				<title>cloudmail</title>
				<Meta />
				<Links />
			</head>
			<body className="bg-background text-foreground antialiased">
				{children}
				<ScrollRestoration />
				<Scripts />
			</body>
		</html>
	);
}

export function HydrateFallback() {
	return (
		<div className="flex h-screen items-center justify-center">
			<Loader2 className="h-6 w-6 animate-spin text-text-tertiary" />
		</div>
	);
}

export default function App() {
	// useState so each SSR request gets a fresh client while the browser reuses
	// the same singleton across navigations.
	const [queryClient] = useState(getQueryClient);

	// Keeps the "System" preference live: without this, the OS flipping to dark
	// while the tab is open would not be picked up until a reload.
	useEffect(() => initThemeSync(), []);
	// After a deploy, an open tab's lazy chunks may be gone: offer a reload.
	useEffect(() => installChunkRecovery(), []);
	// Production only: a service worker in dev would cache Vite's modules and
	// serve stale code across HMR reloads.
	useEffect(() => {
		// Never in the public demo: an offline cache would outlive the page.
		if (DEMO) return;
		if (import.meta.env.PROD) registerServiceWorker();
	}, []);
	return (
		<QueryClientProvider client={queryClient}>
			{/* Inside the provider: it reads the branding query. Renders nothing. */}
			<BrandingHead />
			<Outlet />
			{/* Mounted at the root so toasts survive route changes — the undo-send
			    window in particular has to outlive navigating away from the composer. */}
			<Toaster />
			{DemoBanner ? (
				<Suspense fallback={null}>
					<DemoBanner />
				</Suspense>
			) : null}
		</QueryClientProvider>
	);
}

export function ErrorBoundary({ error }: { error: unknown }) {
	// Before the first paint, so a dark page doesn't flash light.
	useLayoutEffect(restoreTheme, []);

	let title = "Something went wrong";
	let description = "An unexpected error occurred. Please try again.";
	let status: number | null = null;

	if (isRouteErrorResponse(error)) {
		status = error.status;
		if (error.status === 404) {
			title = "Page not found";
			description =
				"The page you're looking for doesn't exist or has been moved.";
		} else {
			title = `Error ${error.status}`;
			description = error.statusText || description;
		}
	} else if (error instanceof Error && import.meta.env.DEV) {
		description = error.message;
	}

	return (
		<div className="flex min-h-screen items-center justify-center p-8">
			<div className="flex max-w-md flex-col items-center rounded-[10px] border border-border bg-card px-6 py-10 text-center">
				<AlertTriangle
					className="mb-4 h-10 w-10 text-text-tertiary"
					strokeWidth={1.25}
					aria-hidden
				/>
				<h1 className="mb-1.5 text-base font-bold text-text-primary">
					{status === 404 ? "404 — Page not found" : title}
				</h1>
				<p className="mb-5 text-sm font-light text-text-secondary">
					{description}
				</p>
				{status === null ? (
					<p className="mb-4 text-xs text-text-tertiary">If cloudmail was just updated, reloading picks up the new version.</p>
				) : null}
				<div className="flex gap-2">
					{status === null ? (
						<button
							type="button"
							onClick={() => window.location.reload()}
							className="rounded-[6px] border border-border px-3 py-1.5 text-xs font-semibold text-text-primary"
						>
							Reload
						</button>
					) : null}
					<button
						type="button"
						onClick={() => {
							window.location.href = "/";
						}}
						className="rounded-[6px] bg-accent px-3 py-1.5 text-xs font-semibold text-accent-foreground"
					>
						Go to mail
					</button>
				</div>
			</div>
		</div>
	);
}

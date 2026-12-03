/**
 * Install app (app/lib/install-app.ts): when the account menu offers it, and
 * that the browser's one-shot install prompt is kept, replayed once and
 * dropped. The demo's static manifest is checked here too, since the demo has
 * no Worker route to generate one.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installOption, type InstallEnvironment } from "~/lib/install-app";

const ROOT = join(__dirname, "..");
const CHROME_ANDROID = "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Mobile Safari/537.36";
const CHROME_DESKTOP = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36";
const FIREFOX_ANDROID = "Mozilla/5.0 (Android 14; Mobile; rv:132.0) Gecko/132.0 Firefox/132.0";
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";
const SAFARI_MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15";

const env = (over: Partial<InstallEnvironment>): InstallEnvironment => ({ userAgent: CHROME_ANDROID, maxTouchPoints: 5, standalone: false, hasPrompt: false, ...over });

describe("installOption", () => {
	it("offers the browser's prompt once Chrome on Android or desktop hands one over", () => {
		expect(installOption(env({ hasPrompt: true }))).toBe("prompt");
		expect(installOption(env({ userAgent: CHROME_DESKTOP, maxTouchPoints: 0, hasPrompt: true }))).toBe("prompt");
	});

	it("offers nothing before the browser has a prompt, and nothing in a browser that never has one", () => {
		expect(installOption(env({}))).toBe("none");
		expect(installOption(env({ userAgent: FIREFOX_ANDROID }))).toBe("none");
		expect(installOption(env({ userAgent: SAFARI_MAC, maxTouchPoints: 0 }))).toBe("none");
	});

	it("shows the Add to Home Screen steps on iPhone and iPad, which have no prompt", () => {
		expect(installOption(env({ userAgent: IPHONE }))).toBe("ios");
		// iPadOS reports itself as a Mac with a touch screen.
		expect(installOption(env({ userAgent: SAFARI_MAC, maxTouchPoints: 5 }))).toBe("ios");
	});

	it("offers nothing inside the installed app", () => {
		expect(installOption(env({ standalone: true, hasPrompt: true }))).toBe("none");
		expect(installOption(env({ userAgent: IPHONE, standalone: true }))).toBe("none");
	});
});

describe("the held install prompt", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.resetModules();
	});

	/** Loads the module against a stub window and returns what it registered. */
	async function load() {
		const handlers = new Map<string, (event: unknown) => void>();
		vi.stubGlobal("window", {
			addEventListener: (type: string, fn: (event: unknown) => void) => handlers.set(type, fn),
			matchMedia: () => ({ matches: false }),
		});
		vi.stubGlobal("navigator", { userAgent: CHROME_ANDROID, maxTouchPoints: 5 });
		vi.resetModules();
		const mod = await import("~/lib/install-app");
		return { mod, handlers };
	}

	function promptEvent(outcome: "accepted" | "dismissed") {
		return { preventDefault: vi.fn(), prompt: vi.fn(async () => undefined), userChoice: Promise.resolve({ outcome }) };
	}

	it("keeps the browser's event, stops its own banner, and replays it once", async () => {
		const { mod, handlers } = await load();
		expect(await mod.promptInstall()).toBe("unavailable");

		const event = promptEvent("accepted");
		handlers.get("beforeinstallprompt")!(event);
		expect(event.preventDefault).toHaveBeenCalledOnce();

		expect(await mod.promptInstall()).toBe("accepted");
		expect(event.prompt).toHaveBeenCalledOnce();
		// A prompt event can be used once.
		expect(await mod.promptInstall()).toBe("unavailable");
		expect(event.prompt).toHaveBeenCalledOnce();
	});

	it("reports a dismissed prompt, and a prompt the browser refuses to show", async () => {
		const { mod, handlers } = await load();
		handlers.get("beforeinstallprompt")!(promptEvent("dismissed"));
		expect(await mod.promptInstall()).toBe("dismissed");

		const broken = { preventDefault: vi.fn(), prompt: vi.fn(async () => Promise.reject(new Error("not allowed"))) };
		handlers.get("beforeinstallprompt")!(broken);
		expect(await mod.promptInstall()).toBe("unavailable");
	});

	it("drops the event once the app is installed", async () => {
		const { mod, handlers } = await load();
		const event = promptEvent("accepted");
		handlers.get("beforeinstallprompt")!(event);
		handlers.get("appinstalled")!({});
		expect(await mod.promptInstall()).toBe("unavailable");
		expect(event.prompt).not.toHaveBeenCalled();
	});
});

describe("where it is wired", () => {
	const read = (file: string) => readFileSync(join(ROOT, file), "utf8");

	it("root.tsx loads the listener before any component mounts", () => {
		expect(read("app/root.tsx")).toContain('import "~/lib/install-app";');
	});

	it("the account menu shows Install app only when there is something to offer", () => {
		const nav = read("app/components/TopNav.tsx");
		expect(nav).toMatch(/installOption !== "none" && \(\s*<DropdownMenuItem onClick=\{\(\) => void installApp\(\)\}[\s\S]{0,200}Install app/);
	});
});

describe("the demo's manifest", () => {
	const manifest = JSON.parse(readFileSync(join(ROOT, "scripts/demo-site/static/manifest.webmanifest"), "utf8"));

	it("has what Chrome on Android needs to install a page", () => {
		expect(manifest.name).toBe("cloudmail demo");
		expect(manifest.short_name.length).toBeLessThanOrEqual(15);
		expect(manifest).toMatchObject({ start_url: "/", scope: "/", display: "standalone" });
		const sizes = manifest.icons.filter((i: { purpose: string }) => i.purpose === "any").map((i: { sizes: string }) => i.sizes);
		expect(sizes).toEqual(expect.arrayContaining(["192x192", "512x512"]));
		expect(manifest.icons.some((i: { purpose: string }) => i.purpose === "maskable")).toBe(true);
	});

	it("names only icons the app ships", () => {
		for (const icon of manifest.icons) {
			expect(icon.type).toBe("image/png");
			expect(readFileSync(join(ROOT, "public", icon.src)).subarray(1, 4).toString()).toBe("PNG");
		}
	});

	it("the demo build ships it, links it without credentials, and still ships no service worker", () => {
		const build = readFileSync(join(ROOT, "scripts/demo-site/build.mjs"), "utf8");
		expect(build).toContain('"manifest.webmanifest"]) cpSync(');
		expect(build).toContain('rmSync(join(client, "sw.js")');
		const root = readFileSync(join(ROOT, "app/root.tsx"), "utf8");
		expect(root).toMatch(/DEMO \? \(\s*<link rel="manifest" href="\/manifest\.webmanifest" \/>/);
		expect(root).toMatch(/if \(DEMO\) return;\s*if \(import\.meta\.env\.PROD\) registerServiceWorker\(\);/);
	});
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { APP_VERSION } from "../shared/app-version";
import { TOAST_EVENT } from "../app/lib/toast";

class FakeWindow extends EventTarget {
	location = { reload: vi.fn() };
}

describe("deployed version notice", () => {
	let win: FakeWindow;
	let toasts: unknown[];

	beforeEach(() => {
		vi.resetModules();
		win = new FakeWindow();
		toasts = [];
		win.addEventListener(TOAST_EVENT, (e) => toasts.push((e as CustomEvent).detail));
		vi.stubGlobal("window", win);
		vi.stubGlobal("CustomEvent", class extends Event {
			detail: unknown;
			constructor(type: string, init?: { detail?: unknown }) { super(type); this.detail = init?.detail; }
		});
	});
	afterEach(() => vi.unstubAllGlobals());

	it("offers one reload when the Worker runs another version", async () => {
		const { noticeDeployedVersion } = await import("../app/lib/deployed-version");
		noticeDeployedVersion(APP_VERSION);
		noticeDeployedVersion(null);
		noticeDeployedVersion("not a version");
		expect(toasts).toHaveLength(0);
		noticeDeployedVersion("99.0.0");
		noticeDeployedVersion("99.0.0");
		expect(toasts).toHaveLength(1);
		expect(toasts[0]).toMatchObject({ message: "cloudmail 99.0.0 is live.", durationMs: 0 });
	});

	it.each([
		["a new deploy", async () => new Response("{}", { headers: { "X-Cloudmail-Version": "99.0.0" } }), 1],
		["the same deploy", async () => new Response("{}", { headers: { "X-Cloudmail-Version": APP_VERSION } }), 0],
		["no network", async () => { throw new TypeError("offline"); }, 0],
	])("a missing chunk after %s never reloads by itself", async (_, fetcher, expected) => {
		const { installChunkRecovery } = await import("../app/lib/deployed-version");
		installChunkRecovery(fetcher as typeof fetch);
		const e = new Event("vite:preloadError", { cancelable: true });
		win.dispatchEvent(e);
		await new Promise((r) => setTimeout(r, 0));
		expect(e.defaultPrevented).toBe(false);
		expect(win.location.reload).not.toHaveBeenCalled();
		expect(toasts).toHaveLength(expected);
	});
});

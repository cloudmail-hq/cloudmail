import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { APP_VERSION } from "../shared/app-version";
import { TOAST_EVENT } from "../app/lib/toast";

class FakeWindow extends EventTarget {
	location = { reload: vi.fn() };
}

describe("deployed version notice", () => {
	let win: FakeWindow;
	let toasts: unknown[];
	const store = new Map<string, string>();

	beforeEach(() => {
		vi.resetModules();
		win = new FakeWindow();
		toasts = [];
		win.addEventListener(TOAST_EVENT, (e) => toasts.push((e as CustomEvent).detail));
		store.clear();
		vi.stubGlobal("window", win);
		vi.stubGlobal("sessionStorage", {
			getItem: (k: string) => store.get(k) ?? null,
			setItem: (k: string, v: string) => store.set(k, v),
		});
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

	it("reloads once on a missing chunk, never in a loop", async () => {
		const { installChunkRecovery } = await import("../app/lib/deployed-version");
		installChunkRecovery();
		const fire = () => {
			const e = new Event("vite:preloadError", { cancelable: true });
			win.dispatchEvent(e);
			return e.defaultPrevented;
		};
		expect(fire()).toBe(true);
		expect(win.location.reload).toHaveBeenCalledTimes(1);
		expect(fire()).toBe(false);
		expect(win.location.reload).toHaveBeenCalledTimes(1);
	});
});

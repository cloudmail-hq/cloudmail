import { describe, expect, it } from "vitest";
import { idlePreloadPlan, readPreloadEnvironment } from "~/lib/idle-preload";

const desktop = { coarsePointer: false, saveData: false };

describe("idlePreloadPlan", () => {
	it("preloads the agent panel and the composer on a desktop", () => {
		expect(idlePreloadPlan(desktop, { alsoComposer: true })).toEqual({
			agentPanel: true,
			composer: true,
		});
	});

	it("leaves the composer out unless the page asks for it", () => {
		expect(idlePreloadPlan(desktop)).toEqual({ agentPanel: true, composer: false });
	});

	it("skips the composer on a touch-primary device but keeps the agent panel", () => {
		expect(
			idlePreloadPlan({ coarsePointer: true, saveData: false }, { alsoComposer: true }),
		).toEqual({ agentPanel: true, composer: false });
	});

	it("preloads nothing with Data Saver on, pointer aside", () => {
		for (const coarsePointer of [false, true]) {
			expect(
				idlePreloadPlan({ coarsePointer, saveData: true }, { alsoComposer: true }),
			).toEqual({ agentPanel: false, composer: false });
		}
	});
});

describe("readPreloadEnvironment", () => {
	const fakeWindow = (over: {
		coarse?: boolean;
		matchMedia?: false;
		connection?: { saveData?: boolean };
	}) =>
		({
			matchMedia:
				over.matchMedia === false
					? undefined
					: (query: string) => ({
							matches: query === "(pointer: coarse)" && !!over.coarse,
						}),
			navigator: { connection: over.connection },
		}) as unknown as Window;

	it("reads a coarse pointer and Data Saver", () => {
		expect(
			readPreloadEnvironment(fakeWindow({ coarse: true, connection: { saveData: true } })),
		).toEqual({ coarsePointer: true, saveData: true });
	});

	it("reads a fine pointer with no Network Information API as a desktop", () => {
		expect(readPreloadEnvironment(fakeWindow({}))).toEqual(desktop);
	});

	it("treats a missing matchMedia as a fine pointer", () => {
		expect(readPreloadEnvironment(fakeWindow({ matchMedia: false }))).toEqual(desktop);
	});

	it("only counts saveData when it is exactly true", () => {
		expect(
			readPreloadEnvironment(fakeWindow({ connection: {} })).saveData,
		).toBe(false);
	});
});

/**
 * The auto-sized frame's height controller (`HEIGHT_CONTROLLER_SOURCE`).
 *
 * The frame is sized to what the message reports, so a message whose height
 * follows the frame's viewport used to grow the frame without end. These drive
 * the controller with a simulated frame: each posted height becomes the next
 * viewport, and the content's height is a function of that viewport. That is
 * the loop in the browser, minus the browser. `scripts/frame-lab` runs the same
 * cases through the real pipeline in headless Chromium.
 */
import { describe, expect, it } from "vitest";
import {
	buildEmailDocument,
	HEIGHT_CONTROLLER_SOURCE,
	HOLD_FLOOR,
	MAX_FRAME_HEIGHT,
} from "~/lib/email-document";

interface Controller {
	step(v: number, h: number, sig: string): number | null;
	holding(): boolean;
}

const create = new Function(`${HEIGHT_CONTROLLER_SOURCE}; return createHeightController;`)() as (
	max: number,
	floor: number,
) => Controller;

/**
 * Run the loop: the frame starts at 100px, every posted height is applied, and
 * the content is measured again at the new viewport.
 */
function simulate(
	content: (v: number, round: number) => number,
	{ rounds = 200, sig = (_r: number) => "s", short = 0 } = {},
) {
	const c = create(MAX_FRAME_HEIGHT, HOLD_FLOOR);
	let v = 100;
	let posts = 0;
	for (let r = 0; r < rounds; r++) {
		const next = c.step(v, content(v, r), sig(r));
		if (next !== null) {
			posts++;
			// \`short\`: the viewport the frame reports back, below 100% zoom, is
			// often a pixel under the height that was set.
			v = next - short;
		}
	}
	return { frame: v, holding: c.holding(), posts, need: content(v, rounds) };
}

describe("frame height controller", () => {
	it("follows ordinary mail to its full height", () => {
		const r = simulate(() => 480);
		expect(r).toMatchObject({ frame: 480, holding: false, posts: 1 });
	});

	it.each([
		["v + 1", (v: number) => v + 1],
		["ceil(v + 0.3)", (v: number) => Math.ceil(v + 0.3)],
	])("holds a follower that grows by a pixel or less (%s)", (_name, content) => {
		// Held as soon as the 1px growth is confirmed, not pushed up to the
		// floor: the message is only a pixel taller than the frame.
		const r = simulate(content);
		expect(r.holding).toBe(true);
		expect(r.frame).toBeLessThan(200);
		expect(r.posts).toBeLessThan(20);
	});

	it("holds a 2px follower even when the viewport comes back a pixel short", () => {
		const r = simulate((v) => v + 2, { short: 1 });
		expect(r.holding).toBe(true);
		expect(r.frame).toBeGreaterThanOrEqual(HOLD_FLOOR - 1);
		expect(r.frame).toBeLessThanOrEqual(HOLD_FLOOR);
	});

	it("follows a message that changes height on its own", () => {
		// A details element opening, a font arriving: content changes, viewport
		// did not cause it.
		const r = simulate((_v, round) => (round < 5 ? 300 : 900));
		expect(r).toMatchObject({ frame: 900, holding: false });
	});

	it.each([
		["100vh", (v: number) => 200 + v],
		["200vh", (v: number) => 200 + 2 * v],
	])("stops a message that follows the frame (%s)", (_name, content) => {
		const r = simulate(content);
		expect(r.holding).toBe(true);
		expect(r.frame).toBe(HOLD_FLOOR);
	});

	it("settles a steep follower instead of taking turns with the floor", () => {
		// A probe that still follows the frame must not be probed again: that
		// alternates the frame between the probe height and the floor forever.
		const r = simulate((v) => 200 + v, { rounds: 400 });
		expect(r.holding).toBe(true);
		expect(r.frame).toBe(HOLD_FLOOR);
		expect(r.posts).toBeLessThan(30);
	});

	it("holds vmax at the floor, probing once", () => {
		const r = simulate((v) => 200 + Math.max(v, 640));
		expect(r.holding).toBe(true);
		expect(r.frame).toBeGreaterThanOrEqual(HOLD_FLOOR);
		expect(r.frame).toBeLessThanOrEqual(HOLD_FLOOR + 200);
	});

	it("leaves min-height: 100vh over taller content alone, since it converges", () => {
		// The viewport only matters while the frame is shorter than the text, so
		// the first report already fits and nothing grows after it.
		const r = simulate((v) => Math.max(v, 300));
		expect(r).toMatchObject({ frame: 300, holding: false });
	});

	it.each([
		["min-height 50vh in a short message", (v: number) => 100 + Math.max(50, 0.5 * v), 200],
		["60vh", (v: number) => 200 + 0.6 * v, 500],
		["80vh", (v: number) => 100 + 0.8 * v, 500],
	])("sizes a shallow follower to the height it needs (%s)", (_name, content, fits) => {
		// Below a slope of 1 a height fits, and the frame goes there: the whole
		// message, without a blank band under it or a scrollbar inside.
		const r = simulate(content);
		expect(r.frame).toBeGreaterThanOrEqual(fits);
		expect(r.frame).toBeLessThanOrEqual(fits * 1.03 + 10);
		expect(r.need).toBeLessThanOrEqual(r.frame + 1);
	});

	it("follows again when a jump lands well past what the content needs", () => {
		// Looked like 0.5vh in the first two measurements, then a reflow that has
		// nothing to do with the viewport left it at 120px.
		const r = simulate((v, round) => (round < 2 ? 100 + 0.5 * v : 120));
		expect(r).toMatchObject({ frame: 120, holding: false });
	});

	it("keeps a held frame at least HOLD_FLOOR tall when the message needs it", () => {
		const r = simulate((v) => 200 + v);
		expect(r.frame).toBeGreaterThanOrEqual(HOLD_FLOOR);
	});

	it("signs which details elements are open, not how many", () => {
		const doc = buildEmailDocument({ cleanBody: "<p>Hi</p>", autoSize: true, theme: "light" });
		expect(doc).not.toContain('querySelectorAll("details[open]").length');
		expect(doc).toMatch(/details\[j\]\.open \? "1" : "0"/);
	});

	it("does not mistake images arriving during a resize for following", () => {
		// Each round an image lands and the content grows by more than the frame
		// just did. The signature changes with it, so the growth is not judged.
		const r = simulate((_v, round) => 300 + 250 * Math.min(round, 6), { sig: (round) => `img${Math.min(round, 6)}` });
		expect(r).toMatchObject({ frame: 1800, holding: false });
	});

	it("follows a height change that does not touch the signature", () => {
		// A 60vh block is fitted, then a transition grows another block to a
		// fixed 700px with nothing in the signature changing.
		const r = simulate((v, round) => (round < 10 ? 200 + 0.6 * v : 700));
		expect(r).toMatchObject({ frame: 700, holding: false });
	});

	it("shrinks a held frame back when the content shrinks, signature unchanged", () => {
		const r = simulate((v, round) => (round < 10 ? 200 + v : 300));
		expect(r).toMatchObject({ frame: 300, holding: false });
	});

	it("lets a held message go back to following once it stops tracking", () => {
		// Follows the viewport until round 20, then an image changes the
		// signature and the content is a fixed 1500px.
		const r = simulate((v, round) => (round < 20 ? 200 + v : 1500), { sig: (round) => (round < 20 ? "a" : "b") });
		expect(r).toMatchObject({ frame: 1500, holding: false });
	});

	it("re-checks a held message on every change and holds again if it still follows", () => {
		const r = simulate((v) => 200 + v, { sig: (round) => `s${Math.floor(round / 10)}` });
		expect(r.holding).toBe(true);
		expect(r.frame).toBe(HOLD_FLOOR);
	});

	it.each([
		["100vh", (v: number) => 200 + v],
		["200vh", (v: number) => 200 + 2 * v],
	])("does not ratchet when srcdoc is reassigned over a held frame (%s)", (_name, content) => {
		// Each reassignment is a fresh document, so a fresh controller, in a frame
		// still at the height the last one left it.
		let v = 100;
		const seen: number[] = [];
		for (let doc = 0; doc < 6; doc++) {
			const c = create(MAX_FRAME_HEIGHT, HOLD_FLOOR);
			for (let r = 0; r < 50; r++) {
				const next = c.step(v, content(v), "s");
				if (next !== null) v = next;
			}
			seen.push(v);
		}
		expect(seen).toEqual(Array(6).fill(HOLD_FLOOR));
	});

	it("falls back to the floor when an estimate lands where the content turns steep", () => {
		// calc(50vh + 50vmax) at a 640px column: half a slope below 640px, a full
		// one above it, so the estimate from the shallow part never fits. The
		// frame holds at the floor and probes the full height once, so it ends on
		// the probe.
		const r = simulate((v) => 200 + 0.5 * v + 0.5 * Math.max(v, 640));
		expect(r.holding).toBe(true);
		expect(r.frame).toBeGreaterThanOrEqual(HOLD_FLOOR);
		expect(r.frame).toBeLessThanOrEqual(HOLD_FLOOR + 200);
	});

	it.each([
		["min(100vh, 600px) over 300px of text", (v: number) => 300 + Math.min(v, 600), 900],
		["vmin on a 640px column", (v: number) => 120 + Math.min(v, 640), 760],
		["100vh with max-height: 600px", (v: number) => 100 + Math.min(v, 600), 700],
	])("fits a follower with a cap once the frame is past it (%s)", (_name, content, fits) => {
		// Follows at a slope of 1 below the cap and not at all above it, so a
		// height fits there. On main the loop found it; the hold must too.
		const r = simulate(content);
		expect(r).toMatchObject({ frame: fits, holding: false });
	});

	it("holds a follower whose cap is more than one probe above the floor", () => {
		// The limit of a single probe: at the floor this content asks for 740px,
		// still under its 900px cap, so the probe still sees it follow. It is
		// held and scrolls inside rather than probing up step by step, which
		// would make every viewport follower bounce on every image load.
		const r = simulate((v) => 100 + Math.min(v, 900));
		expect(r).toMatchObject({ frame: HOLD_FLOOR, holding: true });
	});

	it("holds a steep turn below the floor at the floor, and keeps it across srcdoc", () => {
		// calc(50vh + 50vmax + 50px) at a 420px column: the estimate from the
		// shallow part is 590px, where the content has already turned steep.
		const content = (v: number) => 78 + 0.5 * v + 0.5 * Math.max(v, 420);
		const first = simulate(content);
		expect(first).toMatchObject({ frame: HOLD_FLOOR, holding: true });
		let v = first.frame;
		for (let doc = 0; doc < 4; doc++) {
			const c = create(MAX_FRAME_HEIGHT, HOLD_FLOOR);
			for (let r = 0; r < 50; r++) {
				const next = c.step(v, content(v), "s");
				if (next !== null) v = next;
			}
			expect(v).toBe(HOLD_FLOOR);
		}
	});

	it("reports when a details element toggles, even with no change in size", () => {
		const doc = buildEmailDocument({ cleanBody: "<p>Hi</p>", autoSize: true, theme: "light" });
		expect(doc).toContain('addEventListener("toggle", schedule, true)');
	});

	describe("when the viewport comes back a pixel short (below 100% zoom)", () => {
		it("still fits a follower with a cap", () => {
			const r = simulate((v) => 300 + Math.min(v, 600), { short: 1 });
			expect(r.holding).toBe(false);
			expect(r.frame).toBeGreaterThanOrEqual(899);
		});

		it("still lets a held message go back to following", () => {
			const r = simulate((v, round) => (round < 20 ? 200 + v : 1500), { short: 1, sig: (round) => (round < 20 ? "a" : "b") });
			expect(r.holding).toBe(false);
			expect(r.frame).toBeGreaterThanOrEqual(1499);
			expect(r.frame).toBeLessThanOrEqual(1502);
		});

		it("still sizes a shallow follower whose image arrives later", () => {
			const r = simulate((v, round) => 200 + 0.6 * v + (round < 20 ? 0 : 400), { short: 1, sig: (round) => (round < 20 ? "a" : "b") });
			expect(r.need).toBeLessThanOrEqual(r.frame + 1);
			expect(r.frame - r.need).toBeLessThanOrEqual(40);
		});

		it("still holds a steep follower at the floor", () => {
			const r = simulate((v) => 200 + v, { short: 1 });
			expect(r.holding).toBe(true);
			expect(r.frame).toBeGreaterThanOrEqual(HOLD_FLOOR - 1);
			expect(r.frame).toBeLessThanOrEqual(HOLD_FLOOR);
		});
	});

	it("follows a capped message down once it fits under the cap", () => {
		// 30,000px of content, capped, then a reflow to 900px with nothing in the
		// signature changing.
		const r = simulate((_v, round) => (round < 5 ? 30000 : 900));
		expect(r).toMatchObject({ frame: 900, holding: false });
	});

	it("follows again when a hold turns out far taller than the content", () => {
		// A shallow follower whose rounding makes the last step look steep: it
		// must not be left at the floor with a blank band under it.
		const r = simulate((v) => Math.ceil(54 + 0.5 * v));
		expect(r.holding).toBe(false);
		expect(r.frame - r.need).toBeLessThanOrEqual(12);
		expect(r.need).toBeLessThanOrEqual(r.frame);
	});

	it("caps a message taller than MAX_FRAME_HEIGHT", () => {
		const r = simulate(() => 50000);
		expect(r).toMatchObject({ frame: MAX_FRAME_HEIGHT, holding: true });
	});

	it("is embedded in the auto-sized document and not in the fixed one", () => {
		const auto = buildEmailDocument({ cleanBody: "<p>Hi</p>", autoSize: true, theme: "light" });
		const fixed = buildEmailDocument({ cleanBody: "<p>Hi</p>", theme: "light" });
		expect(auto).toContain("function createHeightController(");
		expect(auto).toContain(`createHeightController(${MAX_FRAME_HEIGHT}, ${HOLD_FLOOR})`);
		expect(fixed).not.toContain("createHeightController");
	});
});

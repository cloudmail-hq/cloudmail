import { describe, expect, it, vi } from "vitest";
import { filterGroups, groupMailboxes, localPart, mailboxRole, pickGroups, unreadIn } from "~/lib/mailbox-groups";
import { pinnedMailboxes } from "~/hooks/useMailboxListStore";
import { collectUnread } from "~/queries/products";

const box = (email: string) => ({ id: email, email });
const product = (id: string, domains: string[], extra: object = {}) => ({ id, name: id, domains, aliases: [], ...extra });

const boxes = ["hello@acme.example", "support@acme.example", "support@zeta.example", "tech@beta.example"].map(box);

describe("groupMailboxes", () => {
	it("makes one group per domain, sorted by title, and loses no mailbox", () => {
		const groups = groupMailboxes(boxes, [product("p1", ["zeta.example"], { displayName: "Able" })]);
		expect(groups.map((g) => g.title)).toEqual(["Able", "Acme", "Beta"]);
		expect(groups.flatMap((g) => g.mailboxes).length).toBe(boxes.length);
		expect(groups[1].mailboxes.map((m) => m.email)).toEqual(["hello@acme.example", "support@acme.example"]);
	});

	it("does not name a domain after a product that only claims one of its addresses", () => {
		const other = { ...product("other", ["else.example"]), aliases: ["hello@acme.example", "x@acme.example"] };
		expect(groupMailboxes(boxes, [other]).find((g) => g.domain === "acme.example")?.title).toBe("Acme");
	});

	it("labels groups that share a title by their domain", () => {
		const shared = product("p", ["acme.example", "zeta.example"], { displayName: "Acme" });
		expect(groupMailboxes(boxes, [shared]).map((g) => g.label)).toEqual(["acme.example", "zeta.example", "Beta"]);
	});

	it("keeps an accent the admin chose and gives the other domains different colours", () => {
		const many = Array.from({ length: 8 }, (_, i) => box(`support@d${i}.example`));
		const groups = groupMailboxes(many, [product("p", ["d3.example"], { accentColor: "#c2410c" })]);
		expect(groups.find((g) => g.domain === "d3.example")?.color).toBe("#c2410c");
		expect(new Set(groups.map((g) => g.color.toUpperCase())).size).toBe(8);
	});

	it("does not give two domains shades of one hue while other hues are free", () => {
		const alike = [["#C2410C", "#B45309"], ["#4F46E5", "#7C3AED"]];
		for (let run = 0; run < 40; run++) {
			const six = Array.from({ length: 6 }, (_, i) => box(`a@r${run}d${i}.example`));
			const colors = groupMailboxes(six).map((g) => g.color);
			for (const pair of alike) expect(pair.every((c) => colors.includes(c))).toBe(false);
		}
	});

	it("still groups when there are more domains than colours", () => {
		const many = Array.from({ length: 30 }, (_, i) => box(`a@d${i}.example`));
		expect(groupMailboxes(many).every((g) => /^#[0-9a-f]{6}$/i.test(g.color))).toBe(true);
	});

	it("lets a domain's own colour and icon fill in what its product doesn't set", () => {
		const look = (kind: string, extra: object = {}) => ({ hostname: "zeta.example", look: { name: null, kind, icon: "globe", text: null, color: "#0f766e", imageUrl: null, ...extra } });
		const byDomain = (groups: ReturnType<typeof groupMailboxes>) => groups.find((g) => g.domain === "zeta.example")!;
		const zeta = byDomain(groupMailboxes(boxes, [], [look("icon")]));
		expect(zeta).toMatchObject({ color: "#0f766e", domainIcon: "globe", domainImageUrl: null });
		// A product's accent still wins over the domain's colour.
		const withProduct = byDomain(groupMailboxes(boxes, [product("p", ["zeta.example"], { accentColor: "#be185d" })], [look("icon")]));
		expect(withProduct.color).toBe("#be185d");
		expect(withProduct.domainIcon).toBe("globe");
		// An uploaded picture rides along; a product's logo wins over it.
		const withImage = byDomain(groupMailboxes(boxes, [], [look("image", { imageUrl: "/api/v1/domains/zeta.example/look/image?v=1" })]));
		expect(withImage.domainImageUrl).toBe("/api/v1/domains/zeta.example/look/image?v=1");
		const both = byDomain(groupMailboxes(boxes, [product("p", ["zeta.example"], { logoUrl: "/p/prd_1/logo?v=2" })], [look("image", { imageUrl: "/x" })]));
		expect(both.logoUrl).toBe("/p/prd_1/logo?v=2");
	});

	it("counts a domain's colour as taken, like a product's accent", () => {
		const many = Array.from({ length: 8 }, (_, i) => box(`support@d${i}.example`));
		const groups = groupMailboxes(many, [], [{ hostname: "d3.example", look: { name: null, kind: "auto", icon: null, text: null, color: "#c2410c", imageUrl: null } }]);
		expect(groups.find((g) => g.domain === "d3.example")?.color).toBe("#c2410c");
		expect(new Set(groups.map((g) => g.color.toUpperCase())).size).toBe(8);
	});
});

describe("pickGroups", () => {
	it("keeps each domain's colour and label when only some mailboxes are listed", () => {
		const shared = product("p", ["acme.example", "zeta.example"], { displayName: "Acme" });
		const all = groupMailboxes(boxes, [shared]);
		const zeta = all.find((g) => g.domain === "zeta.example")!;
		const [picked, ...rest] = pickGroups(all, [boxes[2]]);
		expect(rest).toEqual([]);
		expect(picked).toEqual({ ...zeta, mailboxes: [boxes[2]] });
		// Grouped by itself it would take the first domain's colour.
		expect(groupMailboxes([boxes[2]], [shared])[0].color).not.toBe(zeta.color);
	});
});

describe("filterGroups", () => {
	const groups = groupMailboxes(boxes, [product("p1", ["zeta.example"], { displayName: "Photo Shop" })]);
	const find = (q: string) => filterGroups(groups, q).flatMap((g) => g.mailboxes.map((m) => m.email));

	it("matches every word against the address and the domain's title, in any order", () => {
		expect(find("support")).toEqual(["support@acme.example", "support@zeta.example"]);
		expect(find("PHOTO supp")).toEqual(["support@zeta.example"]);
		expect(find("acme hello")).toEqual(["hello@acme.example"]);
	});

	it("drops empty groups, and shows everything for a blank search", () => {
		expect(filterGroups(groups, "nothing")).toEqual([]);
		expect(find("  ")).toHaveLength(boxes.length);
	});
});

describe("mailboxRole", () => {
	it("reads the purpose from the address", () => {
		expect(mailboxRole("support@a.example")).toBe("support");
		expect(mailboxRole("support-eu@a.example")).toBe("support");
		expect(mailboxRole("claude-agent@a.example")).toBe("bot");
		expect(mailboxRole("billing+x@a.example")).toBe("billing");
		expect(mailboxRole("no-reply@a.example")).toBe("updates");
	});

	it("leaves a person alone", () => {
		expect(mailboxRole("maya@support.example")).toBeNull();
		expect(mailboxRole("maya.lee@a.example")).toBeNull();
	});
});

describe("small helpers", () => {
	it("splits and counts", () => {
		expect(localPart("a.b@c.example")).toBe("a.b");
		expect(unreadIn([box("Hello@acme.example"), box("x@acme.example")], { "hello@acme.example": 3 })).toBe(3);
		expect(unreadIn(boxes, undefined)).toBe(0);
	});

	it("lists pins in pin order and skips mailboxes that are gone", () => {
		const ids = ["tech@beta.example", "gone@acme.example", "hello@acme.example"];
		expect(pinnedMailboxes(boxes, ids).map((m) => m.id)).toEqual(["tech@beta.example", "hello@acme.example"]);
	});
});

describe("collectUnread", () => {
	it("asks for the mailboxes past the cap, so the total has all of them", async () => {
		const all = Array.from({ length: 150 }, (_, i) => `m${i}@acme.example`);
		const fetchPage = vi.fn(async (p: Record<string, string>) => {
			const asked = p.mailboxes ? p.mailboxes.split(",") : all;
			return {
				unreadByMailbox: Object.fromEntries(asked.slice(0, 60).map((m) => [m, 1])),
				truncated: asked.slice(60),
				degraded: [],
			};
		});
		expect(Object.keys(await collectUnread(fetchPage))).toHaveLength(150);
		expect(fetchPage).toHaveBeenCalledTimes(4);
	});

	it("keeps the counts it got, and the last known ones, when a follow-up fails", async () => {
		const fetchPage = async (p: Record<string, string>) => {
			if (p.mailboxes) throw new Error("offline");
			return { unreadByMailbox: { a: 1 }, truncated: ["c", "d"], degraded: ["b"] };
		};
		expect(await collectUnread(fetchPage, { a: 9, b: 4, c: 5, gone: 7 })).toEqual({ a: 1, b: 4, c: 5 });
	});

	it("makes one request when nothing was left out", async () => {
		const fetchPage = vi.fn(async () => ({ unreadByMailbox: { a: 2 }, truncated: [], degraded: [] }));
		expect(await collectUnread(fetchPage)).toEqual({ a: 2 });
		expect(fetchPage).toHaveBeenCalledTimes(1);
	});
});

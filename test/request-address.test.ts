/**
 * Every check and the router must read one request's address the same way.
 * See workers/lib/request-address.ts.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { plainPathname, requestWithPlainAddress, withPlainAddress } from "../workers/lib/request-address";

const ORIGIN = "https://mail.example.com";
const hex = (c: string) => `%${c.charCodeAt(0).toString(16)}`;

/** An app whose middleware records the path a check would read, and whose routes answer what matched. */
function probe() {
	const seen: { check: string; router: string }[] = [];
	const app = new Hono();
	app.use("*", async (c, next) => {
		seen.push({ check: new URL(c.req.url).pathname, router: c.req.path });
		await next();
	});
	app.all("/api/v1/mailboxes/:mailbox/emails/:email", (c) => c.json([c.req.param("mailbox"), c.req.param("email")]));
	app.all("/api/v1/me", (c) => c.text("me"));
	app.all("*", (c) => c.text("page", 404));
	return { seen, fetch: withPlainAddress((r: Request) => app.fetch(r)) };
}

describe("plain address", () => {
	it("passes ordinary addresses on as the very same request", () => {
		for (const path of [
			"/",
			"/api/v1/mailboxes/support%40example.com/emails/%3CCAF%2Bx%3D1%40mail.example.com%3E",
			"/api/v1/mailboxes/a%2Bb%40example.com/files/Q4%20report%20%28final%29.pdf",
			"/dav/addressbooks/me%40example.com/default/%E5%BC%A0.vcf",
			"/dav/calendars/me/default/2026%2F12%2Fparty.ics",
			"/Microsoft-Server-ActiveSync?Cmd=Sync&User=me%40example.com&DeviceId=%41%42",
			"/img/abc-DEF_123.sig~x?u=https%3A%2F%2Fcdn.example%2Fa%2Eb",
			"/t/c/eyJ1.x_y-z",
			"/mail/a%25b%40example.com/inbox",
			"/search/100%25%20off",
			"/odd/%zz/%4",
		]) {
			const request = new Request(ORIGIN + path);
			expect(requestWithPlainAddress(request), path).toBe(request);
		}
	});

	it("reads every spelling of a route as that route, in checks and in the router", async () => {
		const plain = "/api/v1/me";
		for (let i = 1; i < plain.length; i++) {
			if (plain[i] === "/") continue;
			for (const escape of [hex(plain[i]!), hex(plain[i]!).toUpperCase()]) {
				const { seen, fetch } = probe();
				const path = plain.slice(0, i) + escape + plain.slice(i + 1);
				const res = await fetch(new Request(ORIGIN + path), {}, {});
				expect(await res.text(), path).toBe("me");
				expect(seen, path).toEqual([{ check: plain, router: plain }]);
			}
		}
	});

	it("leaves the escapes that carry meaning alone, next to ones that do not", async () => {
		const { fetch } = probe();
		const res = await fetch(new Request(`${ORIGIN}/api/v1/m%61ilboxes/a%2Fb%40example%2Ecom/emails/%2541`), {}, {});
		expect(await res.json()).toEqual(["a/b@example.com", "%41"]);
		expect(plainPathname("/a%2Fb%3F%23%25%20%40")).toBe("/a%2Fb%3F%23%25%20%40");
	});

	it("keeps the method, headers, body and query", async () => {
		const request = new Request(`${ORIGIN}/%61pi/v1/me?q=%61&next=%2F`, { method: "POST", headers: { "x-a": "1", "content-type": "text/plain" }, body: "hello" });
		const plain = requestWithPlainAddress(request)!;
		expect(plain.url).toBe(`${ORIGIN}/api/v1/me?q=%61&next=%2F`);
		expect([plain.method, plain.headers.get("x-a"), await plain.text()]).toEqual(["POST", "1", "hello"]);
	});

	it("hands on the address as it is parsed, when the runtime gives it unparsed", () => {
		// `new Request()` parses its address; a runtime need not.
		const unparsed = (path: string) => ({ url: ORIGIN + path, method: "GET", headers: new Headers() }) as unknown as Request;
		for (const [path, plain] of [
			["/api/v1/x/../me", "/api/v1/me"],
			["/mcp/../img/x", "/img/x"],
			["/mcp/%2e%2E/img/x", "/img/x"],
			["/api\\v1\\me", "/api/v1/me"],
		] as const) {
			expect(requestWithPlainAddress(unparsed(path))!.url, path).toBe(ORIGIN + plain);
		}
	});

	it("refuses an address that is still written two ways after that", async () => {
		const { seen, fetch } = probe();
		for (const path of ["/%6%31pi/v1/me", "/%%361pi/v1/me", "/api/%2%45%2%45/v1/me"]) {
			const res = await fetch(new Request(ORIGIN + path), {}, {});
			expect(res.status, path).toBe(400);
			expect(res.headers.get("x-content-type-options"), path).toBe("nosniff");
		}
		expect(seen).toEqual([]);
	});

	it("gives an address one route, however it is spelled", async () => {
		const routes = ["/one", "/one/two", "/one/two/three", "/one/:id/four", "/five"];
		/** The route, read off the path. */
		const asChecked = (path: string) => routes.find((r) => new RegExp(`^${r.replace(":id", "[^/]+")}/?$`).test(path)) ?? null;
		const app = new Hono({ strict: false });
		let checked: string | null = null;
		app.use("*", async (c, next) => {
			checked = asChecked(new URL(c.req.url).pathname);
			await next();
		});
		for (const route of routes) app.all(route, (c) => c.text(route));
		app.all("*", (c) => c.text("none"));
		const fetch = withPlainAddress((r: Request) => app.fetch(r));

		let tried = 0;
		for (const route of routes) {
			const segments = route.replace(":id", "a%40b.example").split("/");
			for (let i = 1; i < segments.length; i++) {
				const s = segments[i]!;
				if (!/^[a-z0-9]+$/.test(s)) continue;
				const [first, rest] = [s[0]!, s.slice(1)];
				const code = hex(first).slice(1);
				for (const spelling of [
					[...s].map(hex).join(""), [...s].map((c, k) => (k % 2 ? hex(c).toUpperCase() : c)).join(""),
					`%25${code}${rest}`, `%2525${code}${rest}`, `%${[...code].map(hex).join("")}${rest}`, `%%3${code[0]}${code[1]}${rest}`,
					s.toUpperCase(), `${s};a=b`, `${s}%3Ba`, `${s}%zz`, `%zz${s}`, `${s}%C3`, `%E0%80${s}`, `${s}%00`, `${s}%0A`, `${s}%20`, `%20${s}`, `${s}.`, `${s}%2E`, `${s}%3F`, `${s}%23x`, `${s}.js`, `${s}%2Ejs`,
					`./${s}`, `%2e/${s}`, `x/../${s}`, `x/%2E%2e/${s}`, `x/.%2E/${s}`, `x%2F..%2F${s}`, `x/%252e%252e/${s}`, `x%5C..%5C${s}`, `x\\..\\${s}`, `/${s}`, `%2F${s}`, `%5C${s}`, `${s}/`, `${s}//`, `${s}%2F`,
				]) {
					const path = [...segments.slice(0, i), spelling, ...segments.slice(i + 1)].join("/");
					checked = null;
					const res = await fetch(new Request(ORIGIN + path), {}, {});
					tried++;
					if (res.status === 400) continue;
					const routed = await res.text();
					if (routed !== "none") expect(checked, path).toBe(routed);
				}
			}
		}
		expect(tried).toBeGreaterThan(300);
	});

	it("is settled before any middleware of the app runs", () => {
		const source = readFileSync(join(__dirname, "../workers/app.ts"), "utf8");
		const entry = source.slice(source.indexOf("export default {"));
		const code = entry.replace(/^[ \t]*\/\/.*$/gm, "").replace(/\s+/g, " ");
		expect(code.startsWith("export default { fetch: withPlainAddress<")).toBe(true);
		expect(entry).not.toMatch(/fetch: app\.fetch/);
	});
});

import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { APP_VERSION } from "../shared/app-version";
import { updateRepository } from "../shared/updates";
import { systemRoutes } from "../workers/routes/system";
import type { AuthMethod, MailboxContext } from "../workers/lib/mailbox";
import { resetUpdateCache } from "../workers/lib/updates";

const base = "/api/v1/system/updates";
const latest = "9.0.1";
const confirmed = { version: latest, confirmed: true };

function setup(method: AuthMethod = "session", role = "admin", kind = "user") {
	const app = new Hono<MailboxContext>();
	app.use("*", async (c, next) => {
		c.set("authMethod", method);
		c.set("accessIdentity", { kind, id: "user@example.invalid", subject: "id" } as never);
		c.set("principal", { role, identity: c.var.accessIdentity } as never);
		return next();
	});
	app.route("/", systemRoutes);
	const github = vi.fn(async (url: string, init: RequestInit) => {
		if (url.includes("/v1/releases?")) return Response.json({
			current: APP_VERSION, latest, update_available: true, security: false, manual: false,
			releases: [{ version: latest, notes: "Release" }],
		});
		if (url.endsWith("/dispatches")) return Response.json({ workflow_run_id: 123 });
		return Response.json({ full_name: "org/mail", default_branch: "production" });
	});
	vi.stubGlobal("fetch", github);
	const auth = {
		getAuthEpoch: async () => 1,
		claimUpdate: vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false),
		releaseUpdate: vi.fn(async () => {}),
		verifiedSchemaVersion: vi.fn(async () => APP_VERSION),
	};
	const env = {
		CLOUDMAIL_UPDATE_REPOSITORY: "org/mail", CLOUDMAIL_UPDATE_TOKEN: "fixture",
		AUTH_STORE: { idFromName: String, get: () => auth },
		BUCKET: { head: async () => null, put: vi.fn(async () => ({})), list: vi.fn(async ({ cursor }) =>
			cursor ? { truncated: false, objects: [] } : {
				truncated: true, cursor: "next", objects: ["one", "old", "broken"].map((id) => ({ key: "mailboxes/" + id + "@example.invalid.json" })),
			}) },
		MAILBOX: { idFromName: String, get: (id: string) => ({ verifiedSchemaVersion: async () => {
			if (id.startsWith("broken")) throw new Error("migration failed");
			return id.startsWith("old") ? "0.0.1" : APP_VERSION;
		} }) },
	};
	const post = (part: string, body: unknown) => app.request(base + "/" + part, {
		method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" },
	}, env as never);
	return { app, env, github, auth, post };
}

afterEach(() => { vi.unstubAllGlobals(); resetUpdateCache(); });

describe("guided upgrades", () => {
	it.each(["org/..", "https://github.com/org/mail/issues", "https://example.org/x/y", "Cloudmail-HQ/cloudmail.git", "x/y?ref=z", "x/%2e"])("rejects %s", (value) => {
		expect(updateRepository(value)).toBeNull();
	});

	it.each([["token", "admin"], ["oauth", "admin"], ["session", "member"], ["dev", "admin"], ["access", "admin", "service"]] as const)("refuses %s %s %s", async (method, role, kind) => {
		const { post, github } = setup(method, role, kind);
		for (const action of ["prepare", "verify"]) expect((await post(action, confirmed)).status).toBe(403);
		expect(github).not.toHaveBeenCalled();
	});

	it("dispatches only to the operator's repository, real default branch and confirmed version", async () => {
		const { app, env, github, post } = setup("access");
		const response = await app.request(base, {}, env as never);
		expect(await response.clone().text()).not.toContain("fixture");
		expect(await response.json()).toMatchObject({ repository: "org/mail", canPrepare: true });
		const replies = await Promise.all([post("prepare", { ...confirmed, repository: "untrusted/other" }), post("prepare", confirmed)]);
		expect(replies.map((r) => r.status).sort()).toEqual([202, 409]);
		expect(await replies.find((r) => r.status === 202)!.json()).toEqual({ version: latest, runId: 123 });
		const sent = github.mock.calls.filter(([u]) => u.endsWith("/dispatches"));
		expect(sent).toHaveLength(1);
		expect(sent[0][0]).toBe("https://api.github.com/repos/org/mail/actions/workflows/cloudmail-update.yml/dispatches");
		expect(sent[0][1].redirect).toBe("manual");
		expect(JSON.parse(String(sent[0][1].body))).toEqual({ ref: "production", inputs: { version: latest }, return_run_details: true });
	});

	it("requires confirmation, active configuration, a fresh matching target and working bindings", async () => {
		const { post, auth, env } = setup();
		expect((await post("prepare", { version: latest })).status).toBe(400);
		expect((await post("prepare", { ...confirmed, version: "1.0.0" })).status).toBe(409);
		env.BUCKET.head = async () => { throw new Error("offline"); };
		expect((await post("prepare", confirmed)).status).toBe(409);
		env.CLOUDMAIL_UPDATE_TOKEN = "";
		expect((await post("prepare", confirmed)).status).toBe(409);
		expect(auth.claimUpdate).not.toHaveBeenCalled();
	});

	it("never echoes a provider error or reports a failed dispatch as a deployment", async () => {
		const { post, github } = setup();
		const original = github.getMockImplementation()!;
		github.mockImplementation((u, init) => u.endsWith("/dispatches") ? Promise.resolve(new Response("private details", {status: 403})) : original(u, init));
		const res = await post("prepare", confirmed);
		expect(res.status).toBe(502);
		expect(await res.text()).not.toContain("private details");
	});

	it("frees the two-minute claim when GitHub refuses, but keeps it when the answer is unknown", async () => {
		const refused = setup();
		const ok = refused.github.getMockImplementation()!;
		refused.github.mockImplementation((u, init) => u.endsWith("/dispatches") ? Promise.resolve(new Response("", { status: 404 })) : ok(u, init));
		expect((await refused.post("prepare", confirmed)).status).toBe(502);
		expect(refused.auth.releaseUpdate).toHaveBeenCalledTimes(1);

		const unknown = setup();
		const ok2 = unknown.github.getMockImplementation()!;
		unknown.github.mockImplementation((u, init) => u.endsWith("/dispatches") ? Promise.reject(new Error("timeout")) : ok2(u, init));
		expect((await unknown.post("prepare", confirmed)).status).toBe(502);
		expect(unknown.auth.releaseUpdate).not.toHaveBeenCalled();
	});

	it("never follows a redirect: workerd has no redirect: error", async () => {
		const { post, github } = setup();
		expect((await post("prepare", confirmed)).status).toBe(202);
		for (const [, init] of github.mock.calls.filter(([u]) => String(u).startsWith("https://api.github.com/"))) {
			expect((init as RequestInit).redirect).toBe("manual");
		}
	});

	it("reports partial failures and resumes on a cursor, stopping if the Worker changes", async () => {
		const { post, env, auth } = setup();
		expect((await post("verify", confirmed)).status).toBe(409);
		expect(env.BUCKET.list).not.toHaveBeenCalled();
		const page = await (await post("verify", { version: APP_VERSION })).json() as any;
		expect(page).toMatchObject({ checked: 3, cursor: "next" });
		expect(page.failed.sort()).toEqual(["broken@example.invalid", "old@example.invalid"]);
		expect(await (await post("verify", { version: APP_VERSION, cursor: page.cursor })).json()).toMatchObject({ checked: 0, cursor: null, failed: [] });
		auth.verifiedSchemaVersion.mockResolvedValueOnce("0.0.1");
		expect((await post("verify", { version: APP_VERSION })).status).toBe(503);
	});
});

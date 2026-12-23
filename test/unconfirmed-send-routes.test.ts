/**
 * The two routes behind the notice's buttons, through the real app:
 * "Send again" and "It was sent" for a send whose outcome is not known.
 * A signed-in person who may send from the mailbox, and nobody else: an API
 * token or connected app is refused, so no program sends such a message
 * again. Also what Send now answers when the provider gave no clear reply.
 */

import { beforeEach, describe, expect, it } from "vitest";
import { UNCONFIRMED_SEND_NOTICE } from "../shared/send-errors";
import { Hono } from "hono";
import { app } from "../workers/index";
import { ADMIN, MEMBER, SUPPORT, as, ctx, json, makeHarness, type Caller } from "./fixtures/ai-gateway/harness";

const BASE = `/api/v1/mailboxes/${encodeURIComponent(SUPPORT)}/scheduled-sends/m1`;

let h: ReturnType<typeof makeHarness>;
/** Calls the routes made on the mailbox object. */
let calls: string[];
/** What the mailbox object answers; set per test. */
let answers: Record<string, unknown>;

beforeEach(() => {
	h = makeHarness();
	h.bucket.store.set(`mailboxes/${SUPPORT}.json`, { body: "{}", etag: "s" });
	calls = [];
	answers = {
		sendUnconfirmedAgain: { status: "sent" },
		markUnconfirmedSent: { status: "sent" },
		sendScheduledNow: { status: "sent" },
	};
	const stub = new Proxy(
		{},
		{
			get: (_t, name: string) => {
				if (name === "then") return undefined;
				return async (...args: unknown[]) => {
					calls.push(`${name}(${args.join(",")})`);
					return answers[name];
				};
			},
		},
	);
	h.env.MAILBOX = { idFromName: (n: string) => n, get: () => stub };
});

const person = (caller: Caller = { kind: "session" }) => as(ADMIN, h.env, caller);
const post = (call: ReturnType<typeof as>, path: string, body: unknown = { attempts: 1 }) => call(path, { method: "POST", body });

describe("who may use Send again and It was sent", () => {
	for (const action of ["send-again", "mark-sent"]) {
		it(`${action}: an API token is refused, however wide its scopes`, async () => {
			for (const scopes of [null, ["admin"], ["mail:send", "mail:read", "mailboxes:manage"]]) {
				const res = await post(person({ kind: "token", scopes }), `${BASE}/${action}`);
				expect(res.status, String(scopes)).toBe(403);
			}
			// The unscoped token passes every other check, so this is the person rule itself.
			const res = await post(person({ kind: "token", scopes: null }), `${BASE}/${action}`);
			expect(await json(res)).toMatchObject({ code: "person_required" });
			expect(calls).toEqual([]);
		});

		it(`${action}: a connected app is refused`, async () => {
			const res = await post(person({ kind: "oauth" }), `${BASE}/${action}`);
			expect(res.status).toBe(403);
			expect(await json(res)).toMatchObject({ code: "person_required" });
			expect(calls).toEqual([]);
		});

		it(`${action}: a person who may only read the mailbox is refused`, async () => {
			const res = await post(as(MEMBER, h.env, { kind: "session" }), `${BASE}/${action}`);
			expect(res.status).toBe(403);
			expect(calls).toEqual([]);
		});

		it(`${action}: a signed-in person who may send, and one behind Cloudflare Access, are let through`, async () => {
			expect((await post(person(), `${BASE}/${action}`)).status).toBe(200);
			expect((await post(person({ kind: "access" }), `${BASE}/${action}`)).status).toBe(200);
			expect(calls).toHaveLength(2);
		});
	}
});

describe("the state the decision was made on", () => {
	for (const action of ["send-again", "mark-sent"]) {
		it(`${action}: needs the attempt count that was shown, and nothing else`, async () => {
			for (const body of [{}, { attempts: "1" }, { attempts: -1 }, { attempts: 1.5 }, { attempts: 1, force: true }]) {
				const res = await post(person(), `${BASE}/${action}`, body);
				expect(res.status, JSON.stringify(body)).toBe(400);
			}
			expect(calls).toEqual([]);
		});
	}
});

describe("anything that is not a signed-in person", () => {
	it("is refused on both, whatever it is allowed to do otherwise", async () => {
		const outer = new Hono();
		outer.use("*", async (c, next) => {
			(c as any).set("accessIdentity", { kind: "service", id: "ci-bot.access", subject: "svc" });
			return next();
		});
		outer.route("/", app as never);
		// With the right to send from the mailbox, so only the person rule is left.
		h.bucket.store.set(`access/services/ci-bot.access.json`, {
			body: JSON.stringify({ id: "ci-bot.access", role: "admin", mailboxes: [] }),
			etag: "svc",
		});
		for (const action of ["send-again", "mark-sent"]) {
			const res = await outer.fetch(
				new Request(`https://mailer.example.com${BASE}/${action}`, {
					method: "POST",
					body: JSON.stringify({ attempts: 1 }),
					headers: { "Sec-Fetch-Site": "same-origin", "Content-Type": "application/json" },
				}),
				h.env,
				ctx,
			);
			expect(res.status, action).toBe(403);
		}
		expect(calls).toEqual([]);
	});
});

describe("the list the notice reads", () => {
	it("asks the mailbox only for sends still waiting for a person", async () => {
		answers.listUnconfirmedSends = [{ email_id: "m1", status: "unconfirmed", attempts: 1 }];
		answers.listScheduledSends = [{ email_id: "m0", status: "sent" }, { email_id: "m1", status: "unconfirmed" }];
		const some = await person()(`/api/v1/mailboxes/${encodeURIComponent(SUPPORT)}/scheduled-sends?status=unconfirmed`);
		expect(await json(some)).toEqual([{ email_id: "m1", status: "unconfirmed", attempts: 1 }]);
		const all = await person()(`/api/v1/mailboxes/${encodeURIComponent(SUPPORT)}/scheduled-sends`);
		expect(await json(all)).toHaveLength(2);
		// A token may read it: an agent sees the state.
		const token = await person({ kind: "token", scopes: null })(`/api/v1/mailboxes/${encodeURIComponent(SUPPORT)}/scheduled-sends?status=unconfirmed`);
		expect(token.status).toBe(200);
	});
});

describe("Send again", () => {
	it("sent: 200", async () => {
		const res = await post(person(), `${BASE}/send-again`);
		expect(res.status).toBe(200);
		expect(await json(res)).toEqual({ status: "sent" });
		// The attempt count the person's screen showed goes with the request.
		expect(calls).toEqual(["sendUnconfirmedAgain(m1,1)"]);
	});

	it("someone else got there first: 409, in words the app shows as done", async () => {
		answers.sendUnconfirmedAgain = { status: "already", current: "sending" };
		const res = await post(person(), `${BASE}/send-again`);
		expect(res.status).toBe(409);
		expect(await json(res)).toMatchObject({ code: "already_handled", error: "This message has already been dealt with." });
	});

	it("no clear answer again: 502 with the notice's own words, never 'failed'", async () => {
		answers.sendUnconfirmedAgain = { status: "unconfirmed", error: "It is not known… (E_INTERNAL_SERVER_ERROR)" };
		const res = await post(person(), `${BASE}/send-again`);
		expect(res.status).toBe(502);
		const body = await json(res);
		expect(body).toMatchObject({ code: "send_unconfirmed", error: UNCONFIRMED_SEND_NOTICE });
		expect(JSON.stringify(body)).not.toMatch(/failed/i);
	});

	it("refused by the provider: 502, saying nothing was sent", async () => {
		answers.sendUnconfirmedAgain = { status: "refused", error: "This sending address isn't verified (E_SENDER_NOT_VERIFIED)" };
		const res = await post(person(), `${BASE}/send-again`);
		expect(res.status).toBe(502);
		expect(await json(res)).toMatchObject({ code: "send_refused" });
	});

	it("over the send cap: 503; no such message: 404", async () => {
		answers.sendUnconfirmedAgain = { status: "deferred", error: "Send quota reached" };
		expect((await post(person(), `${BASE}/send-again`)).status).toBe(503);
		answers.sendUnconfirmedAgain = null;
		expect((await post(person(), `${BASE}/send-again`)).status).toBe(404);
	});
});

describe("It was sent", () => {
	it("200, then 409 for the second request, 404 for an unknown message", async () => {
		expect((await post(person(), `${BASE}/mark-sent`)).status).toBe(200);
		expect(calls).toEqual(["markUnconfirmedSent(m1,1)"]);
		answers.markUnconfirmedSent = { status: "already", current: "sent" };
		const again = await post(person(), `${BASE}/mark-sent`);
		expect(again.status).toBe(409);
		expect(await json(again)).toMatchObject({ code: "already_handled" });
		answers.markUnconfirmedSent = null;
		expect((await post(person(), `${BASE}/mark-sent`)).status).toBe(404);
	});
});

describe("Send now, when the provider gave no clear answer", () => {
	it("answers 502 send_unconfirmed, not 'delivery failed, saved to Drafts'", async () => {
		answers.sendScheduledNow = { status: "unconfirmed", error: "It is not known…" };
		const res = await post(person(), `${BASE}/send-now`);
		expect(res.status).toBe(502);
		const body = await json(res);
		expect(body).toMatchObject({ code: "send_unconfirmed", error: UNCONFIRMED_SEND_NOTICE });
		expect(body.error).not.toMatch(/failed|Drafts|already/i);
	});

	it("a message settled as unconfirmed meanwhile is not reported as 'already', which the app reads as sent", async () => {
		answers.sendScheduledNow = { status: "already", current: "unconfirmed" };
		const res = await post(person(), `${BASE}/send-now`);
		expect(res.status).toBe(502);
		expect((await json(res)).error).not.toMatch(/already/i);
	});

	it("still answers 409 'already' when the alarm is sending it or has sent it", async () => {
		for (const current of ["sending", "sent"]) {
			answers.sendScheduledNow = { status: "already", current };
			const res = await post(person(), `${BASE}/send-now`);
			expect(res.status).toBe(409);
			expect((await json(res)).error).toMatch(/already/);
		}
	});

	it("a token may still use Send now, as before", async () => {
		const res = await post(person({ kind: "token", scopes: null }), `${BASE}/send-now`);
		expect(res.status).toBe(200);
	});
});

/**
 * The inbound handler's part of "one ticket per group message": a message to a
 * group with no Message-ID gives every member's ticket job the same received
 * id, and a message that has one needs none.
 */

import { expect, it } from "vitest";
import { receiveEmail } from "../workers/index";
import type { Env } from "../workers/types";

const CON = `con_${"a".repeat(24)}`;

async function deliverToGroup(messageId: string | null) {
	const stored: { mailbox: string; jobs: Record<string, unknown>[] }[] = [];
	const members = ["ann@x.example", "bob@x.example"];
	const rule = {
		id: "r1",
		name: "Support",
		enabled: true,
		sort_order: 0,
		match_type: "all",
		conditions: [{ field: "subject", operator: "contains", value: "order" }],
		actions: [{ type: "create_ticket", value: CON }],
		stop_processing: false,
		trigger: "received",
		unless: [],
	};
	const stub = (mailbox: string) =>
		new Proxy(
			{},
			{
				get: (_t, name: string) => {
					if (name === "then") return undefined;
					return async (...args: any[]) => {
						if (name === "getEnabledRules") return [rule];
						if (name === "createEmail") stored.push({ mailbox, jobs: args[4]?.jobs ?? [] });
						if (["isSenderBlocked", "isSenderAllowed", "hasMessageId", "isThreadMuted"].includes(name)) return false;
						return null;
					};
				},
			},
		);
	const isMailbox = (k: string) => members.some((m) => k === `mailboxes/${m}.json`);
	const env = {
		DOMAINS: "x.example",
		EMAIL_ADDRESSES: [],
		EMAIL: { send: async () => ({ messageId: "p" }) },
		BUCKET: {
			head: async (k: string) => (isMailbox(k) ? {} : null),
			get: async (k: string) => (isMailbox(k) ? { json: async () => ({}) } : null),
			put: async () => {},
			list: async () => ({ objects: [], truncated: false }),
		},
		MAILBOX: { idFromName: (n: string) => n, get: stub },
		EMAIL_AGENT: { idFromName: (n: string) => n, get: () => ({ fetch: async () => new Response("{}") }) },
		AUTH_STORE: {
			idFromName: () => "g",
			get: () => ({ listDomains: async () => [], routingLookup: async () => ({ aliases: {}, catchAll: {}, groups: { "team@x.example": members } }) }),
		},
	} as unknown as Env;
	const raw = [
		"From: Sender <sender@else.example>",
		"To: team@x.example",
		"Subject: An order",
		...(messageId ? [`Message-ID: ${messageId}`] : []),
		"Date: Mon, 21 Dec 2026 09:00:00 +0000",
		"Content-Type: text/plain",
		"",
		"Hello there",
	].join("\r\n");
	const bytes = new TextEncoder().encode(raw);
	const waits: Promise<unknown>[] = [];
	const ctx = { waitUntil: (p: Promise<unknown>) => waits.push(p), passThroughOnException: () => {} } as unknown as ExecutionContext;
	await receiveEmail({ raw: new Response(bytes).body!, rawSize: bytes.length, to: "team@x.example", from: "sender@else.example" }, env, ctx);
	await Promise.allSettled(waits);
	return stored;
}

it("gives every member's copy the same received id when there is no Message-ID", async () => {
	const stored = await deliverToGroup(null);
	expect(stored.map((s) => s.mailbox)).toEqual(["ann@x.example", "bob@x.example"]);
	const jobs = stored.flatMap((s) => s.jobs);
	expect(jobs).toHaveLength(2);
	expect(jobs[0]).toMatchObject({ kind: "ticket", target: CON, deliveredTo: "team@x.example", receivedId: expect.stringMatching(/^evt_recv_[0-9a-f]{32}$/) });
	expect(jobs[1]!.receivedId).toBe(jobs[0]!.receivedId);
});

it("leaves the id out when the message has a Message-ID, which already says which copies are one message", async () => {
	const jobs = (await deliverToGroup("<m1@else.example>")).flatMap((s) => s.jobs);
	expect(jobs).toHaveLength(2);
	for (const job of jobs) expect(job.receivedId).toBeNull();
});

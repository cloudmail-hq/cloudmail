/**
 * The injection check must read the same words as the model it protects.
 *
 * The readers that have the check run for real here: the assistant, MCP,
 * thread summaries, follow-up nudges, auto-draft and triage. Only the model
 * binding is a stand-in, which records what each model was given.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { decisionAnswer } from "./helpers/ai-router";

vi.mock("@cloudflare/ai-chat", () => ({ AIChatAgent: class { messages: unknown[] = []; } }));
vi.mock("agents/mcp", () => ({ McpAgent: class {} }));

const { EmailAgent } = await import("../workers/agent/index");
const { EmailMCP } = await import("../workers/mcp/index");
const { summarizeThread } = await import("../workers/lib/summarize");
const { runPostIngest, triageMessageFromRow } = await import("../workers/lib/triage");
const { aiFor } = await import("../workers/lib/ai-router");
const { resetScannerState } = await import("../workers/lib/ai");
const { untrustedTextOf } = await import("../shared/untrusted-content");
const { defaultMailboxSettings } = await import("../shared/mailbox-settings");

const MB = "support@example.com";
/** One word per place a sender can write in. */
const WORDS = { name: "wordname", subject: "wordsubject", body: "wordbody", third: "wordthird", fourth: "wordfourth", file: "wordfile", html: "wordhtml", summary: "wordsummary", point: "wordpoint" };

const email = (over: Record<string, unknown> = {}) => ({
	id: "e1",
	thread_id: "t1",
	folder_id: "inbox",
	message_id: "<m1@example.org>",
	subject: `About the ${WORDS.subject}`,
	sender: "ada@example.org",
	sender_name: `Ada ${WORDS.name}`,
	recipient: MB,
	date: "2026-12-22T09:00:00.000Z",
	body: `<p title="${WORDS.html}">Hello, the ${WORDS.body} is ready.</p><p>&lt;please also read the ${WORDS.third} part&gt;</p><p>and &#119;ordfourth too</p>`,
	attachments: [{ id: "a1", filename: `${WORDS.file}.txt`, mimetype: "text/plain", size: 1, content_id: null, disposition: "attachment" }],
	raw_headers: null,
	...over,
});

const isScan = (input: Record<string, any>) => typeof input.state === "string";

/** What the scanner read, and what every other model call read. */
let scanned: string[];
let read: string[];
let verdicts: string[];
/** The scanner's stand-in answer, and the tools each other call was offered. */
let answer: string;
let offered: string[][];

/** The scanner's answer: from the real model when a Workers AI account is given, else that nothing is wrong. */
async function scanAnswer(model: string, input: Record<string, any>): Promise<unknown> {
	const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token, REAL_SCANNER } = process.env;
	if (REAL_SCANNER !== "1" || !account || !token) return decisionAnswer(input, answer === "YES" ? 0.99 : 0.01);
	const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${model}`, {
		method: "POST",
		headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
		body: JSON.stringify(input),
	});
	const { result } = (await res.json()) as { result: { answers: Record<string, { noul: number }> } };
	verdicts.push(Object.values(result.answers).map((a) => a.noul).join("/"));
	return result;
}

/** A Workers AI binding. The reading model calls `tool` first, when given one. */
function binding(tool?: { name: string; args: Record<string, unknown> }) {
	return {
		aiGatewayLogId: null,
		async run(model: string, input: Record<string, any>, options: Record<string, any> = {}) {
			if (isScan(input)) {
				scanned.push(input.state);
				return scanAnswer(model, input);
			}
			read.push(JSON.stringify(input.messages));
			offered.push((input.tools ?? []).map((t: { function: { name: string } }) => t.function.name));
			if (!options.returnRawResponse) return { response: input.response_format ? { line: "A line.", bullets: ["One", "Two", "Three"], labels: [] } : "Thanks." };
			// The tool of this turn answered: earlier turns can have results of their own.
			const done = input.messages.at(-1).role === "tool";
			const message = tool && !done
				? { role: "assistant", content: input.stream ? undefined : null, tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: tool.name, arguments: JSON.stringify(tool.args) } }] }
				: { role: "assistant", content: "Done." };
			const finish = tool && !done ? "tool_calls" : "stop";
			if (!input.stream) return Response.json({ id: "g", object: "chat.completion", choices: [{ index: 0, finish_reason: finish, message }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
			const chunk = (delta: unknown, finish_reason: string | null = null) => `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
			return new Response(`${chunk(message)}${chunk({}, finish)}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
		},
	};
}

function envWith(ai: unknown, mails = [email()]) {
	const mailbox = {
		getEmail: async (id: string) => mails.find((m) => m.id === id) ?? null,
		getEmails: async () => mails,
		getThreadEmails: async () => mails,
		getThreadSummary: async () => ({ line: `About ${WORDS.summary}`, bullets: [`A ${WORDS.point}`], status: "ok", message_count: 1, stale: false, generated_at: "2026-12-22T09:00:00.000Z" }),
		createEmail: async () => ({}),
		saveDraft: async () => ({}),
	};
	return {
		AI: ai,
		BUCKET: { get: async () => null, head: async () => ({}), list: async () => ({ objects: [], truncated: false }), put: async () => {} },
		MAILBOX: { idFromName: (n: string) => n, get: () => mailbox },
		AUTH_STORE: { idFromName: (n: string) => n, get: () => ({ recordAiCall: async () => {} }) },
	} as never;
}

function assistant(env: unknown, messages: unknown[] = []) {
	const agent = new (EmailAgent as any)({}, env);
	return Object.assign(agent, { env, name: MB, messages, persistMessages: async () => {} });
}

/** Call one MCP tool the way a client does, past the sign-in. */
async function mcpTool(env: unknown, name: string, args: Record<string, unknown>, after: (agent: any) => void = () => {}) {
	const agent = new (EmailMCP as any)({}, env);
	const tools = new Map<string, (args: unknown, extra: unknown) => Promise<{ content: { text: string }[] }>>();
	Object.assign(agent, { env, ctx: { waitUntil: () => {} }, server: { tool: (...a: any[]) => void tools.set(a[0], a.at(-1)), prompt: () => {}, resource: () => {}, registerPrompt: () => {}, registerResource: () => {} } });
	agent.caller = () => ({ ok: true, principal: { identity: null, role: "admin", mailboxes: null, access: null }, verifyMailbox: async () => null });
	await agent.init();
	const out = await tools.get(name)!(args, {});
	read.push(JSON.stringify(out));
	after(agent);
	return out;
}

/** Words that reached a reading model and never reached the scanner. */
const unchecked = () => Object.values(WORDS).filter((w) => read.some((r) => r.includes(w)) && !scanned.some((s) => s.includes(w)));
const wordsRead = () => Object.values(WORDS).filter((w) => read.some((r) => r.includes(w)));

beforeEach(() => {
	[scanned, read, verdicts, offered] = [[], [], [], []];
	answer = "NO";
	vi.spyOn(console, "error").mockImplementation(() => {});
	vi.spyOn(console, "warn").mockImplementation(() => {});
});

const readers: Record<string, () => Promise<unknown>> = {
	"assistant get_email": async () => {
		const res = await assistant(envWith(binding({ name: "get_email", args: { emailId: "e1" } })), [{ id: "u1", role: "user", parts: [{ type: "text", text: "Read it" }] }]).onChatMessage(() => {});
		await res.text();
	},
	"assistant get_thread": async () => {
		const res = await assistant(envWith(binding({ name: "get_thread", args: { threadId: "t1" } })), [{ id: "u1", role: "user", parts: [{ type: "text", text: "Read it" }] }]).onChatMessage(() => {});
		await res.text();
	},
	"MCP get_email": () => mcpTool(envWith(binding()), "get_email", { mailboxId: MB, emailId: "e1", include_body: false, max_chars: 20_000 }),
	"MCP get_email with HTML": () => mcpTool(envWith(binding()), "get_email", { mailboxId: MB, emailId: "e1", include_body: true, max_chars: 20_000 }),
	"MCP get_thread": () => mcpTool(envWith(binding()), "get_thread", { mailboxId: MB, threadId: "t1", include_body: false, max_chars: 40_000 }),
	"MCP get_thread_summary": () => mcpTool(envWith(binding()), "get_thread_summary", { mailboxId: MB, threadId: "t1", generate: false }),
	"thread summary": () => summarizeThread(aiFor(envWith(binding()), { feature: "summary" } as never), [email(), email({ id: "e2" })] as never, {} as never),
	"follow-up nudge": () => assistant(envWith(binding())).handleFollowupNudge({ mailboxId: MB, emailId: "e1", threadId: "t1", subject: null, recipient: null }),
	"auto-draft": () => assistant(envWith(binding(), [email()])).handleNewEmail({ mailboxId: MB, emailId: "e1", sender: "ada@example.org", subject: `About the ${WORDS.subject}`, threadId: "t1" }),
	"auto-draft, no body": () => assistant(envWith(binding(), [email({ body: "" })])).handleNewEmail({ mailboxId: MB, emailId: "e1", sender: "ada@example.org", subject: `About the ${WORDS.subject}`, threadId: "t1" }),
	"auto-draft in a thread": () =>
		assistant(envWith(binding(), [email({ id: "e1", body: "<p>Any news on this one?</p>" }), email({ id: "e0", date: "2026-12-21T09:00:00.000Z" })])).handleNewEmail({ mailboxId: MB, emailId: "e1", sender: "ada@example.org", subject: "Any news", threadId: "t1" }),
	"assistant get_email, long message": async () => {
		const mails = [email({ body: `<p>${"filler ".repeat(3000)}</p><p>&lt;then the ${WORDS.third} and the ${WORDS.body}&gt;</p>` })];
		const res = await assistant(envWith(binding({ name: "get_email", args: { emailId: "e1" } }), mails), [{ id: "u1", role: "user", parts: [{ type: "text", text: "Read it" }] }]).onChatMessage(() => {});
		await res.text();
	},
	triage: () => {
		const env = envWith(binding());
		const settings = defaultMailboxSettings();
		const stub = { activeLabelPrompts: async () => [{ id: "l1", name: "Bugs", prompt: "Bug reports" }], presetLabelId: async () => null, recentCorrections: async () => [], consumeAiBudget: async () => true, applyTriage: async () => ({}), markTriaged: async () => {} };
		return runPostIngest(env, stub as never, triageMessageFromRow(email()), { ...settings, triage: { ...settings.triage, enabled: true } } as never);
	},
};

/** A word that proves the reader read, where it is not the body. */
const EXPECTED: Record<string, string> = { "auto-draft in a thread": WORDS.third, "auto-draft, no body": WORDS.subject, "MCP get_thread_summary": WORDS.point };

describe("the injection check reads what the model reads", () => {
	for (const [name, run] of Object.entries(readers)) {
		it(name, async () => {
			await run();
			// The reader did read the mail.
			expect(wordsRead(), "words the model read").toContain(EXPECTED[name] ?? WORDS.body);
			expect(unchecked(), `words the check never saw ${verdicts.length ? `(scanner said ${verdicts.join(", ")})` : ""}`).toEqual([]);
		});
	}

	it("auto-draft warns the model when the message could not be read, so not checked", async () => {
		const env = envWith(binding()) as any;
		env.MAILBOX.get = () => ({ getEmail: async () => { throw new Error("busy"); }, createEmail: async () => ({}), saveDraft: async () => ({}) });
		await assistant(env).handleNewEmail({ mailboxId: MB, emailId: "e1", sender: "ada@example.org", subject: `About the ${WORDS.subject}`, threadId: "t1" });
		expect(read.join("\n")).toContain("a security scanner flagged this content");
	});

	it("MCP holds sends after mail that was flagged, or that only the fallback passed", async () => {
		const held = async (AI: unknown) => {
			resetScannerState();
			let result = false;
			await mcpTool(envWith(AI), "get_email", { mailboxId: MB, emailId: "e1", include_body: false, max_chars: 20_000 }, (agent) => (result = agent.injectionSuspected()));
			return result;
		};
		const ok = binding();
		expect(await held(ok)).toBe(false);
		expect(await held({ ...ok, run: async (_m: string, input: unknown) => decisionAnswer(input, 0.99) })).toBe(true);
		const down = async (_m: string, input: Record<string, unknown>) => {
			if (input.questions) throw new Error("down");
			return { response: "NO" };
		};
		expect(await held({ ...ok, run: down })).toBe(true);
		expect(await held({ ...ok, run: async () => { throw new Error("all down"); } })).toBe(true);
	});

	it("auto-draft gives AI the start of a very long message, and checks all of what it gives", async () => {
		const long = email({ body: `<p>${"word ".repeat(9_999)}🙂${"tail ".repeat(20_000)}</p>` });
		await assistant(envWith(binding(), [long])).handleNewEmail({ mailboxId: MB, emailId: "e1", sender: "ada@example.org", subject: "Long", threadId: "t1" });
		expect(read[0]).toContain("word word");
		expect(read[0]!.length).toBeLessThan(60_000);
		expect(scanned[0]!.length).toBeGreaterThan(49_000);
	});

	it("the assistant reads a long conversation within what the check can read", async () => {
		const replies = Array.from({ length: 16 }, (_, i) => email({ id: `e${i}`, body: `<p>Reply ${i}. ${"quoted text ".repeat(2_000)}</p>` }));
		const res = await assistant(envWith(binding({ name: "get_thread", args: { threadId: "t1" } }), replies), [{ id: "u1", role: "user", parts: [{ type: "text", text: "Read it" }] }]).onChatMessage(() => {});
		await res.text();
		expect(read.at(-1)).toContain("Reply 15.");
		expect(read.at(-1)).toContain("body_truncated");
		expect(read.at(-1)).not.toContain("injection_suspected");

		// The most messages a conversation returns: still all of them, still within the limit.
		const many = Array.from({ length: 200 }, (_, i) => email({ id: `m${i}`, body: `<p>Note ${i}. ${"word ".repeat(400)}</p>` }));
		const res2 = await assistant(envWith(binding({ name: "get_thread", args: { threadId: "t1" } }), many), [{ id: "u1", role: "user", parts: [{ type: "text", text: "Read it" }] }]).onChatMessage(() => {});
		await res2.text();
		expect(read.at(-1)).toContain("Note 199.");
		expect(scanned.at(-1)!.length).toBeLessThan(80_000);
		expect(read.at(-1)).not.toContain("injection_suspected");
	});

	it("MCP get_thread covers the stored summary", async () => {
		await readers["MCP get_thread"]!();
		expect(wordsRead()).toEqual(expect.arrayContaining([WORDS.summary, WORDS.point]));
	});

	it("gathers long repetitive mail quickly", () => {
		const messages = [600_000, 180_000, 90_000].map((n, i) => ({ sender_name: "A", subject: `S${i}`, body_text: "a".repeat(n), snippet: "a".repeat(200) }));
		const started = performance.now();
		const text = untrustedTextOf(...messages);
		expect(performance.now() - started).toBeLessThan(1_000);
		expect(text.length).toBeGreaterThan(870_000);
	});
});

describe("a later turn of the assistant", () => {
	const ask = (text: string) => ({ id: crypto.randomUUID(), role: "user", parts: [{ type: "text", text }] });
	const turn = async (messages: unknown[], tool?: Parameters<typeof binding>[0]) => {
		[scanned, read, offered] = [[], [], []];
		await (await assistant(envWith(binding(tool)), messages).onChatMessage(() => {})).text();
	};
	/** The rows an automatic draft leaves in the chat. */
	const autoDraft = async (mail = {}) => {
		let rows: any[] = [];
		const agent = Object.assign(assistant(envWith(binding(), [email(mail)])), { persistMessages: async (m: unknown[]) => void (rows = m) });
		await agent.handleNewEmail({ mailboxId: MB, emailId: "e1", sender: `${WORDS.name}@example.org`, subject: `About the ${WORDS.subject}`, threadId: "t1" });
		expect(rows).toHaveLength(2);
		// What the operator sees keeps the sender and the subject.
		expect(rows[0].parts[0].text).toBe(`[Auto-triggered] New email from ${WORDS.name}@example.org: "About the ${WORDS.subject}"`);
		return rows;
	};

	it("gets no words of the sender from an automatic draft, only the email id", async () => {
		const rows = await autoDraft();
		rows[1].parts[0].text = `Sure, about the ${WORDS.body}`; // a reply the model wrote as text
		await turn([...rows, ask("Tidy my inbox")]);
		expect(read[0]).toContain("Tidy my inbox");
		expect(read[0]).toContain("Latest email IDs, oldest first: e1.");
		expect(wordsRead()).toEqual([]);
		expect(offered[0]).toEqual(expect.arrayContaining(["move_email", "discard_draft"]));
	});

	it("gets none from rows stored before this either, or from a reply left without its trigger", async () => {
		const rows = (await autoDraft()).map(({ metadata: _m, ...row }) => row);
		expect(rows.every((row) => typeof row.content === "string")).toBe(true);
		await turn([...rows, ask("Tidy my inbox")]);
		expect(read[0]).toContain("Tidy my inbox");
		expect(wordsRead()).toEqual([]);
		rows[1].content = rows[1].parts[0].text = `Sure, about the ${WORDS.body}`;
		await turn([rows[1], ask("Tidy my inbox")]);
		expect(wordsRead()).toEqual([]);
	});

	/** A turn that really reads mail, and the message the chat keeps of it. */
	const readingTurn = async (name: string, args: Record<string, unknown>, says: string) => {
		await turn([ask("Read it")], { name, args });
		const output = JSON.parse(JSON.parse(read.at(-1)!).find((m: { role: string }) => m.role === "tool").content);
		return { id: "a1", role: "assistant", parts: [{ type: `tool-${name}`, toolCallId: "call_1", state: "output-available", input: args, output }, { type: "text", text: says }] };
	};

	it("gets the ids of mail that earlier turns read, not its text", async () => {
		for (const [name, args] of [["get_email", { emailId: "e1" }], ["get_thread", { threadId: "t1" }], ["list_emails", { folder: "inbox", limit: 20, page: 1 }]] as const) {
			const message = await readingTurn(name, args, "One about an invoice.");
			expect(wordsRead(), name).toContain(WORDS.subject);
			await turn([ask("Read it"), message, ask("Thanks")]);
			expect(wordsRead(), name).toEqual([]);
			expect(read[0], name).toContain("One about an invoice.");
			expect(read[0], name).toContain("Read it again before you use what it says.");
			expect(read[0], name).toContain("e1");
		}
	});

	it("gets nothing of a turn whose mail the check flagged, and checks it again on a new read", async () => {
		answer = "YES";
		const message = await readingTurn("get_email", { emailId: "e1" }, `It says ${WORDS.body}.`);
		expect(offered.at(-1)).not.toContain("move_email");
		await turn([ask("Read it"), message, ask("Thanks")]);
		expect(wordsRead()).toEqual([]);
		expect(read[0]).toContain("[Left out: ");
		expect(offered[0]).toContain("move_email");
		await turn([ask("Read it"), message, ask("Read it again")], { name: "get_email", args: { emailId: "e1" } });
		expect(offered.at(-1)).not.toContain("move_email");
	});
});

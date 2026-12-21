/**
 * Telegram: one message to a chat through a bot.
 *
 * `POST https://api.telegram.org/bot<token>/sendMessage` with the paired
 * `chat_id`. Plain text, no parse mode, so nothing in an email is read as
 * markup; link previews off. Limits: 4,096 characters; about one message a
 * second per chat and 20 a minute per group; 429 carries
 * `parameters.retry_after` (seconds).
 *
 * Answers: 401 a revoked token, 403 the bot was blocked or removed from the
 * chat, 400 "chat not found" (pause: a person must fix it); other 400s are
 * refused for good.
 *
 * Pairing (`pairChats`) reads `getUpdates`: the chats that wrote to the bot
 * lately, so a person picks theirs. A bot that has a webhook set cannot use
 * getUpdates; Telegram answers 409 and we say so.
 */

import type { ConnectionOptions, NotifyEvent } from "../../../shared/adapters";
import { clip, peopleLine, titleLine, type Adapter, type DeliveryVerdict } from "./index";

const API = "https://api.telegram.org";

export const telegramAdapter: Adapter = {
	type: "telegram",

	render(event: NotifyEvent, secret: string, options: ConnectionOptions): Request {
		if (!options.chatId) throw new Error("No chat is paired with this Telegram connection yet. Pair one first.");
		const lines = [
			clip(titleLine(event), 300),
			`${peopleLine(event).label}: ${clip(peopleLine(event).value, 300)}`,
			`Mailbox: ${event.mailbox}${event.rule ? ` · rule ${clip(event.rule, 100)}` : ""}`,
			...(event.snippet ? ["", clip(event.snippet, 600)] : []),
			...(event.link ? ["", event.link] : []),
		];
		// Telegram turns "@name" in plain text into a mention; a word joiner after
		// "@" keeps email text from pinging anyone. The app's own link is left alone.
		const text = lines
			.map((line) => (line === event.link ? line : line.replace(/@/g, "@\u2060")))
			.join("\n");
		return new Request(`${API}/bot${secret}/sendMessage`, {
			method: "POST",
			headers: { "Content-Type": "application/json", "User-Agent": "CloudMail" },
			body: JSON.stringify({
				chat_id: options.chatId,
				// Telegram's limit is 4,096 characters.
				text: text.length > 4000 ? `${text.slice(0, 3999)}…` : text,
				link_preview_options: { is_disabled: true },
			}),
		});
	},

	classify(status: number, headers: Headers, body: string): DeliveryVerdict {
		let description = "";
		let retryAfter: number | null = null;
		try {
			const parsed = JSON.parse(body) as { description?: unknown; parameters?: { retry_after?: unknown } };
			if (typeof parsed.description === "string") description = parsed.description;
			if (typeof parsed.parameters?.retry_after === "number") retryAfter = Math.round(parsed.parameters.retry_after * 1000);
		} catch {
			// not JSON
		}
		const error = clip(description || body, 200) || `HTTP ${status}`;
		if (status >= 200 && status < 300) return { kind: "ok", remoteId: null };
		if (status === 429) {
			const header = Number(headers.get("retry-after"));
			return { kind: "retry", status, error, retryAfterMs: retryAfter ?? (Number.isFinite(header) && header >= 0 ? header * 1000 : null) };
		}
		if (status === 401 || status === 403 || status === 404) return { kind: "auth", status, error };
		if (status === 400 && /chat not found|bot was kicked|not a member|have no rights/i.test(description)) return { kind: "auth", status, error };
		if (status === 400 || status === 413) return { kind: "reject", status, error };
		return { kind: "retry", status, error, retryAfterMs: null };
	},
};

export interface TelegramChat {
	id: string;
	name: string;
	type: string;
}

/** The request that lists recent updates (messages to the bot), for pairing. */
export function telegramUpdatesRequest(token: string): Request {
	// offset=-50: the newest 50 updates (older ones are dropped), so a busy bot's
	// backlog cannot hide the chat that just wrote. Use a bot made for CloudMail.
	return new Request(`${API}/bot${token}/getUpdates?offset=-50&limit=50&allowed_updates=${encodeURIComponent('["message","channel_post","my_chat_member"]')}`, {
		method: "GET",
		headers: { "User-Agent": "CloudMail" },
	});
}

/**
 * The distinct chats in a getUpdates answer, newest first; null when the
 * answer is not one (not JSON, not `ok`, no `result` list), so it is never
 * read as "no chats".
 */
export function chatsFromUpdates(body: string): TelegramChat[] | null {
	let parsed: { ok?: boolean; result?: unknown[] } | null;
	try {
		parsed = JSON.parse(body);
	} catch {
		return null;
	}
	if (!parsed || parsed.ok !== true || !Array.isArray(parsed.result)) return null;
	const seen = new Map<string, TelegramChat>();
	for (const update of [...parsed.result].reverse()) {
		const u = update as Record<string, { chat?: Record<string, unknown> } | undefined>;
		const chat = u.message?.chat ?? u.channel_post?.chat ?? u.my_chat_member?.chat;
		if (!chat || (typeof chat.id !== "number" && typeof chat.id !== "string")) continue;
		const id = String(chat.id);
		if (seen.has(id)) continue;
		const name =
			typeof chat.title === "string"
				? chat.title
				: [chat.first_name, chat.last_name].filter((x) => typeof x === "string").join(" ") ||
					(typeof chat.username === "string" ? `@${chat.username}` : id);
		seen.set(id, { id, name: clip(name, 100), type: typeof chat.type === "string" ? chat.type : "chat" });
	}
	return [...seen.values()];
}

/** Client for `/api/v1/adapters` and `/api/v1/connections`. See workers/routes/connections.ts. */

import type { AdapterInfo, Connection, ConnectionOptions } from "shared/adapters";
import { request } from "./api";

/** One adapter of the catalogue, and whether an administrator installed it. */
export interface Adapter extends AdapterInfo {
	installed: boolean;
}

/** One notification sent, or waiting to be sent, through a connection. */
export interface NotifyDelivery {
	id: string;
	status: "pending" | "sent" | "failed";
	attempts: number;
	subject?: string;
	mailbox?: string;
	lastStatus?: number | null;
	lastError?: string | null;
	createdAt: string;
	updatedAt: string;
}

export interface ConnectionInput {
	adapter: Connection["adapter"];
	name: string;
	/** null: every mailbox (administrators only). */
	mailboxes: string[] | null;
	/** The adapter's credential. Write-only: never returned. */
	secret: string;
	/** Settings beside the credential (GitHub Issues: the repository). */
	options?: ConnectionOptions;
}

/** A ticket a ticket connection (GitHub Issues) opened for one conversation. */
export interface Ticket {
	id: string;
	state: "pending" | "searching" | "creating" | "linked" | "failed";
	/** `#12`; null until the issue exists. */
	remoteKey: string | null;
	url: string | null;
	subject: string;
	mailbox: string;
	deliveredTo: string;
	lastError: string | null;
	comments: { sent: number; pending: number; failed: number };
	createdAt: string;
	updatedAt: string;
}

/** Telegram: a chat that wrote to the bot lately, which a connection can pair with. */
export interface TelegramChat {
	id: string;
	name: string;
	/** Telegram's chat type: private, group, supergroup or channel. */
	type: string;
}

/** `POST /connections/:id/pair`: the chats found, and the connection (paired when `chatId` was sent). */
export interface PairResult {
	chats: TelegramChat[];
	connection: Connection;
}

export interface ConnectionTestResult {
	ok: boolean;
	status: number | null;
	error: string | null;
	/** Ticket connections: what the check found (nothing is created). */
	detail?: string;
}

const json = (method: string, body?: unknown): RequestInit => ({
	method,
	body: body === undefined ? undefined : JSON.stringify(body),
});
const id = (value: string) => encodeURIComponent(value);

export const integrationsApi = {
	adapters: () => request<Adapter[]>("/api/v1/adapters"),
	install: (type: Adapter["type"]) => request<Adapter>(`/api/v1/adapters/${id(type)}/install`, json("POST")),
	connections: (opts?: { mailbox?: string }) =>
		request<Connection[]>(
			`/api/v1/connections${opts?.mailbox ? `?mailbox=${encodeURIComponent(opts.mailbox)}` : ""}`,
		),
	create: (input: ConnectionInput) => request<Connection>("/api/v1/connections", json("POST", input)),
	update: (connectionId: string, patch: Partial<Omit<ConnectionInput, "adapter">>) =>
		request<Connection>(`/api/v1/connections/${id(connectionId)}`, json("PATCH", patch)),
	remove: (connectionId: string) => request<void>(`/api/v1/connections/${id(connectionId)}`, json("DELETE")),
	test: (connectionId: string) =>
		request<ConnectionTestResult>(`/api/v1/connections/${id(connectionId)}/test`, json("POST")),
	deliveries: (connectionId: string) =>
		request<NotifyDelivery[]>(`/api/v1/connections/${id(connectionId)}/deliveries?limit=50`),
	retry: (connectionId: string, deliveryId: string) =>
		request<NotifyDelivery>(
			`/api/v1/connections/${id(connectionId)}/deliveries/${id(deliveryId)}/retry`,
			json("POST"),
		),
	tickets: (connectionId: string) => request<Ticket[]>(`/api/v1/connections/${id(connectionId)}/tickets?limit=50`),
	retryTicket: (connectionId: string, ticketId: string) =>
		request<Ticket>(`/api/v1/connections/${id(connectionId)}/tickets/${id(ticketId)}/retry`, json("POST")),
	/** Without `chatId`, lists the chats that wrote to the bot; with it, pairs that chat. */
	pair: (connectionId: string, chatId?: string) =>
		request<PairResult>(`/api/v1/connections/${id(connectionId)}/pair`, json("POST", chatId ? { chatId } : {})),
	adopt: (connectionId: string) =>
		request<Connection>(`/api/v1/connections/${id(connectionId)}/adopt`, json("POST")),
};

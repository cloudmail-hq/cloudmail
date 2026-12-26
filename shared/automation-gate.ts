/**
 * The automation gate: does anything on this deployment listen to mailbox
 * events right now?
 *
 * Every inbound message used to be handed to the webhook object and the
 * realtime stream, even on a deployment with no webhook endpoint and no stream
 * client: three Durable Object requests and a few row writes per message for
 * features nobody had switched on. The gate lets a mailbox skip that work.
 *
 * The webhook object (the registry of endpoints) computes the gate and pushes
 * it to every mailbox. A mailbox that has not received one yet behaves as it
 * always did, so the gate can only ever save work, never lose an event:
 * inbound events are still recorded with the message, and wait while the gate
 * is shut, so a push that arrives late releases them instead of dropping them.
 *
 * Pure: no storage, no network. Shared by the registry, the mailbox and tests.
 */

import { WEBHOOK_EVENT_TYPES, type WebhookEventType } from "./webhooks";

export interface AutomationGate {
	v: 1;
	/**
	 * Random id of the registry that issued it. A mailbox compares epochs only
	 * within one lineage, so a registry whose storage was reset (epoch back at
	 * 1) is still believed.
	 */
	lineage: string;
	/** Bumped by the registry on every change; a mailbox keeps the highest it has seen. */
	epoch: number;
	/** Event types at least one enabled webhook endpoint wants, for any mailbox. */
	webhookTypes: WebhookEventType[];
	/** The realtime stream is fed until this time (ms). Renewed while clients connect. */
	streamUntil: number;
	/**
	 * When each consumer last went from nothing to something (ms; 0 = always on).
	 * Waiting events older than this, less a grace period, predate the consumer
	 * and are dropped rather than sent late.
	 */
	inboundSince: number;
	webhookLedgerSince: number;
	streamSince: number;
}

const HOUR = 60 * 60 * 1000;

/** How long the stream stays fed after a client connects. Matches its 24-hour replay log. */
export const STREAM_GATE_WINDOW_MS = 24 * HOUR;
/** A connection renews the window only when less than this is left, so renewals are rare. */
export const STREAM_GATE_REFRESH_MS = 12 * HOUR;
/** Events this much older than a consumer's start are still sent: covers clock skew and the push delay. */
export const GATE_SINCE_GRACE_MS = 5 * 60 * 1000;
/** A mailbox asks the registry again after this long, in case a push was lost. */
export const GATE_STALE_MS = 24 * HOUR;

const RECEIVED: WebhookEventType = "message.received";
const REPLY_RECEIVED: WebhookEventType = "message.reply_received";
/** Event types read from a mailbox's delivery ledger (see webhookTypeForLedgerEvent). */
const LEDGER_TYPES: readonly WebhookEventType[] = [
	"message.sent",
	"message.delivery_failed",
	"message.delivery_unconfirmed",
	"message.bounced",
	"message.opened",
	"message.clicked",
];

export function streamOn(gate: AutomationGate, now: number): boolean {
	return now < gate.streamUntil;
}

/** Some webhook endpoint wants an inbound event: `message.received` or `message.reply_received`. */
export function hooksWantInbound(gate: AutomationGate): boolean {
	return gate.webhookTypes.includes(RECEIVED) || gate.webhookTypes.includes(REPLY_RECEIVED);
}

/** Some webhook endpoint wants `message.reply_received`. */
export function hooksWantReply(gate: AutomationGate): boolean {
	return gate.webhookTypes.includes(REPLY_RECEIVED);
}

/**
 * Some webhook endpoint wants an event read from the delivery ledger (sent,
 * bounced, opened...). Deployment-level types (deliverability, usage) are not
 * mailbox events, so they do not open a mailbox's ledger.
 */
export function hooksWantLedger(gate: AutomationGate): boolean {
	return gate.webhookTypes.some((type) => LEDGER_TYPES.includes(type));
}

/** Anything wants inbound events: a webhook endpoint or the stream. */
export function wantsInbound(gate: AutomationGate, now: number): boolean {
	return hooksWantInbound(gate) || streamOn(gate, now);
}

/**
 * From when on inbound events have somebody waiting for them: 0 for always (or
 * no gate yet, which means the same), null when nothing listens. Older events
 * predate the listener and are never sent to it.
 */
export function inboundWantedSince(gate: AutomationGate | null, now: number): number | null {
	if (!gate) return 0;
	if (!wantsInbound(gate, now)) return null;
	return gate.inboundSince > 0 ? gate.inboundSince - GATE_SINCE_GRACE_MS : 0;
}

function finite(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

/**
 * Whether a mailbox holding `current` should take `next`: always from another
 * lineage, otherwise when its epoch is not older.
 */
export function gateSupersedes(current: AutomationGate | null, next: AutomationGate): boolean {
	if (!current || current.lineage !== next.lineage) return true;
	return next.epoch >= current.epoch;
}

/** A stored or received gate, validated; null when it is not one. */
export function parseGate(raw: unknown): AutomationGate | null {
	if (!raw || typeof raw !== "object") return null;
	const g = raw as Record<string, unknown>;
	if (g.v !== 1 || !Array.isArray(g.webhookTypes)) return null;
	if (typeof g.lineage !== "string" || g.lineage.length === 0 || g.lineage.length > 64) return null;
	const known = new Set<string>(WEBHOOK_EVENT_TYPES);
	if (!g.webhookTypes.every((t) => typeof t === "string" && known.has(t))) return null;
	const epoch = finite(g.epoch);
	const streamUntil = finite(g.streamUntil);
	const inboundSince = finite(g.inboundSince);
	const webhookLedgerSince = finite(g.webhookLedgerSince);
	const streamSince = finite(g.streamSince);
	if (epoch === null || streamUntil === null || inboundSince === null || webhookLedgerSince === null || streamSince === null) {
		return null;
	}
	return {
		v: 1,
		lineage: g.lineage,
		epoch,
		webhookTypes: [...new Set(g.webhookTypes as WebhookEventType[])].sort(),
		streamUntil,
		inboundSince,
		webhookLedgerSince,
		streamSince,
	};
}

/**
 * The registry's next gate from what it knows now. Returns `prev` itself when
 * nothing changed, so the caller can tell whether to push.
 *
 * With no previous gate (the first run after an upgrade) every consumer that
 * is on counts as always on (`since` 0), and the stream is kept on for one
 * window: the app used to feed every consumer all the time, so nothing waiting
 * may be dropped and a client already connected must keep its events.
 */
export function nextGate(
	prev: AutomationGate | null,
	input: { webhookTypes: readonly WebhookEventType[]; streamUntil?: number; lineage: string },
	now: number,
): AutomationGate {
	const webhookTypes = [...new Set(input.webhookTypes)].sort();
	const streamUntil = input.streamUntil ?? prev?.streamUntil ?? now + STREAM_GATE_WINDOW_MS;
	const draft: AutomationGate = {
		v: 1,
		lineage: prev?.lineage ?? input.lineage,
		epoch: prev ? prev.epoch : 1,
		webhookTypes,
		streamUntil,
		inboundSince: prev?.inboundSince ?? 0,
		webhookLedgerSince: prev?.webhookLedgerSince ?? 0,
		streamSince: prev?.streamSince ?? 0,
	};
	if (!prev) return draft;

	// A consumer that was off (at `now`, so an expired stream counts as off)
	// and is on in the next gate starts now.
	if (!wantsInbound(prev, now) && wantsInbound(draft, now)) draft.inboundSince = now;
	if (!hooksWantLedger(prev) && hooksWantLedger(draft)) draft.webhookLedgerSince = now;
	if (!streamOn(prev, now) && streamOn(draft, now)) draft.streamSince = now;

	const same =
		draft.webhookTypes.join(",") === prev.webhookTypes.join(",") &&
		draft.streamUntil === prev.streamUntil &&
		draft.inboundSince === prev.inboundSince &&
		draft.webhookLedgerSince === prev.webhookLedgerSince &&
		draft.streamSince === prev.streamSince;
	if (same) return prev;
	return { ...draft, epoch: prev.epoch + 1 };
}

/** The webhook types every enabled endpoint wants, as one list. */
export function unionWebhookTypes(endpoints: readonly { enabled: boolean; events: readonly WebhookEventType[] }[]): WebhookEventType[] {
	const out = new Set<WebhookEventType>();
	for (const endpoint of endpoints) {
		if (!endpoint.enabled) continue;
		for (const type of endpoint.events) out.add(type);
	}
	return [...out].sort();
}

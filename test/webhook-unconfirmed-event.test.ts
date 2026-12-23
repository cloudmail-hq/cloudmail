// An endpoint that asked for failed sends is not told about unconfirmed ones
// until it asks. Webhook settings point that out on such an endpoint and
// offer to add the event; nothing is sent to an endpoint that has not.

import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import {
	UNCONFIRMED_EVENT_HINT,
	WEBHOOK_EVENT_TYPES,
	lacksUnconfirmedEvent,
	withUnconfirmedEvent,
	type WebhookEventType,
} from "../shared/webhooks";
import { WebhookStore, type WebhookSql } from "../workers/lib/webhooks-store";

const T0 = Date.UTC(2026, 11, 23, 12);

function sqliteAdapter(db: DatabaseSync): { sql: WebhookSql; tx: <T>(fn: () => T) => T } {
	return {
		sql: {
			exec(query: string, ...bindings: unknown[]) {
				const rows = db.prepare(query).all(...(bindings as never[])) as any[];
				return { toArray: () => rows };
			},
		},
		tx<T>(fn: () => T): T {
			db.exec("SAVEPOINT tx");
			try {
				const out = fn();
				db.exec("RELEASE tx");
				return out;
			} catch (e) {
				db.exec("ROLLBACK TO tx");
				db.exec("RELEASE tx");
				throw e;
			}
		},
	};
}

describe("the line on an endpoint in webhook settings", () => {
	it("shows only when the endpoint has Delivery failed and not Delivery not confirmed", () => {
		expect(lacksUnconfirmedEvent(["message.delivery_failed"])).toBe(true);
		expect(lacksUnconfirmedEvent(["message.sent", "message.delivery_failed", "message.bounced"])).toBe(true);

		// Never asked about failed sends: nothing to point out.
		expect(lacksUnconfirmedEvent(["message.received"])).toBe(false);
		expect(lacksUnconfirmedEvent(["message.sent", "message.bounced"])).toBe(false);
		expect(lacksUnconfirmedEvent([])).toBe(false);
		// Has it already, with or without the other.
		expect(lacksUnconfirmedEvent(["message.delivery_failed", "message.delivery_unconfirmed"])).toBe(false);
		expect(lacksUnconfirmedEvent(["message.delivery_unconfirmed"])).toBe(false);
		expect(lacksUnconfirmedEvent([...WEBHOOK_EVENT_TYPES])).toBe(false);
	});

	it("says what is missing without saying anything failed", () => {
		expect(UNCONFIRMED_EVENT_HINT).toBe("This endpoint hears of failed sends, but not of sends we can't confirm.");
	});

	it("the button adds that one event and leaves the rest as they were", () => {
		const before: WebhookEventType[] = ["message.bounced", "message.delivery_failed", "message.received"];
		const after = withUnconfirmedEvent(before);
		expect([...after].sort()).toEqual([...before, "message.delivery_unconfirmed"].sort());
		// In the order the settings page lists them.
		expect(after).toEqual(WEBHOOK_EVENT_TYPES.filter((t) => after.includes(t)));
		expect(lacksUnconfirmedEvent(after)).toBe(false);
		// Pressing it twice changes nothing more.
		expect(withUnconfirmedEvent(after)).toEqual(after);
	});
});

describe("an endpoint in the store", () => {
	let store: WebhookStore;

	beforeEach(() => {
		const { sql, tx } = sqliteAdapter(new DatabaseSync(":memory:"));
		store = new WebhookStore(sql, tx, { random: () => 0.5 });
	});

	function endpoint(events: WebhookEventType[]) {
		return store.createEndpoint({
			name: "Backend",
			url: "https://hooks.example.com/",
			secret: "whsec_abcd1234",
			events,
			mailboxes: null,
			enabled: true,
			createdBy: "owner@example.com",
			now: T0,
		});
	}

	function unconfirmed(id: string) {
		return {
			eventId: id,
			type: "message.delivery_unconfirmed" as const,
			mailbox: "ada@example.com",
			payload: `{"id":"${id}"}`,
			now: T0,
		};
	}

	it("gets nothing for an unconfirmed send while it has not added the event", () => {
		const ep = endpoint(["message.sent", "message.delivery_failed"]);
		expect(lacksUnconfirmedEvent(ep.events)).toBe(true);

		expect(store.wantedTypes("ada@example.com")).not.toContain("message.delivery_unconfirmed");
		expect(store.enqueue(unconfirmed("evt_1"))).toBe(0);
		expect(store.listDeliveries(ep.id)).toEqual([]);
		// And it is not passed off as a failure either: nothing was queued at all.
		expect(store.pendingCount()).toBe(0);
	});

	it("the line is gone once the event is added, and the next one is delivered", () => {
		const ep = endpoint(["message.sent", "message.delivery_failed"]);
		store.enqueue(unconfirmed("evt_before"));

		const saved = store.updateEndpoint(ep.id, { events: withUnconfirmedEvent(ep.events), now: T0 + 1 })!;
		expect(saved.events).toEqual(["message.sent", "message.delivery_failed", "message.delivery_unconfirmed"]);
		expect(lacksUnconfirmedEvent(saved.events)).toBe(false);
		expect(lacksUnconfirmedEvent(store.listEndpoints()[0]!.events)).toBe(false);

		expect(store.wantedTypes("ada@example.com")).toContain("message.delivery_unconfirmed");
		expect(store.enqueue(unconfirmed("evt_after"))).toBe(1);
		// Only the one that happened after it asked.
		expect(store.listDeliveries(ep.id).map((d) => d.eventId)).toEqual(["evt_after"]);
	});

	it("adding it on one endpoint sends nothing to another that has not", () => {
		const asked = endpoint(["message.delivery_failed"]);
		const notAsked = endpoint(["message.delivery_failed"]);
		store.updateEndpoint(asked.id, { events: withUnconfirmedEvent(asked.events), now: T0 + 1 });

		expect(store.enqueue(unconfirmed("evt_1"))).toBe(1);
		expect(store.listDeliveries(asked.id)).toHaveLength(1);
		expect(store.listDeliveries(notAsked.id)).toEqual([]);
	});
});

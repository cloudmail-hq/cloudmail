/**
 * What Settings -> Webhooks says after Retry on a delivery. Kept apart from
 * the component so the wording for each outcome is unit tested.
 */

import type { WebhookRetryResult } from "~/services/webhooks-api";

export function retryToast(result: WebhookRetryResult): { kind: "success" | "warning" | "error"; message: string } {
	// Nothing was sent, so the delivery's last error is old news: say why instead.
	if (result.outcome === "paused") {
		return {
			kind: "warning",
			message: "Nothing was sent: this webhook is paused because its owner lost access. An administrator can adopt it to resume.",
		};
	}
	if (result.outcome === "locked") {
		return { kind: "warning", message: "Nothing was sent: webhook deliveries are on hold until the licence check passes." };
	}
	// Anything else that is not "sent" (none today) also sent nothing.
	if (result.outcome !== undefined && result.outcome !== "sent") {
		return { kind: "warning", message: "Nothing was sent. Try again shortly." };
	}
	const delivery = result.delivery;
	if (delivery?.status === "delivered") return { kind: "success", message: "Delivered" };
	return { kind: "error", message: `Still failing: ${delivery?.lastError ?? "no response"}` };
}

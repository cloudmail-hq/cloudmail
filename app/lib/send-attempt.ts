/**
 * One send, however often Send has to be pressed for it.
 *
 * A send whose answer never arrived (a timeout, a dropped connection) has
 * usually reached the server. Pressed again it must not go out twice, so the
 * same message repeats the very same request with the same Idempotency-Key, and
 * the server answers it from the first one (workers/lib/idempotency.ts). A
 * message that was changed since is another request with a key of its own.
 */
import { ApiError } from "~/services/api";

/** Whether the server has refused this request for good: repeating it gets the same answer for a day. */
function refusedForGood(error: unknown): boolean {
	if (!(error instanceof ApiError)) return false;
	// The server is still working on the first one, or could not take it now.
	if (error.status === 409) return error.body.code !== "idempotency_request_in_progress";
	return error.status >= 400 && error.status < 500 && ![401, 403, 408, 429].includes(error.status);
}

export class SendAttempts<Request> {
	/** By draft: two drafts with the same words are two messages. */
	#open = new Map<unknown, { message: string; key: string; request: Request }>();

	/**
	 * The request to make for `message`, written in `draft`: the one already
	 * tried, when that send of the same message has not been answered, else a new
	 * one. Tell {@link end} its key.
	 */
	begin(draft: unknown, message: string, make: () => Request): { key: string; request: Request } {
		let open = this.#open.get(draft);
		if (open?.message !== message) {
			open = { message, key: crypto.randomUUID(), request: make() };
			this.#open.set(draft, open);
		}
		return open;
	}

	/** That send was answered, or failed with `error`. Without a clear answer it stays open. */
	end(draft: unknown, key: string, error?: unknown): void {
		if (this.#open.get(draft)?.key !== key) return;
		if (error === undefined || refusedForGood(error)) this.#open.delete(draft);
	}
}

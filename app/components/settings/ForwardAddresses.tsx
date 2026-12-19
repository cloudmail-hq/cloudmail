/**
 * Forward addresses of one mailbox, under the forwarding switch.
 *
 * Every outside address mail may be forwarded to, by mailbox forwarding or by a
 * rule, confirms from its own inbox first. This lists them with where each one
 * stands, adds new ones (which emails the confirmation link) and removes them.
 * It saves itself, like aliases and sender lists, outside the page's Save.
 */

import { useState } from "react";
import type { ForwardAddress } from "shared/forward-addresses";
import type { ForwardAddressRequest } from "~/types";
import { errorMessage, showToast } from "~/lib/toast";
import { confirmAction } from "~/lib/confirm";
import { cn } from "~/lib/utils";
import {
	InlineError,
	Pill,
	PRIMARY_BUTTON_CLASS,
	ROW_ACTION_CLASS,
	SETTINGS_INPUT_CLASS,
} from "./settings-ui";
import {
	useAddForwardAddress,
	useForwardAddresses,
	useRemoveForwardAddress,
} from "~/queries/forward-addresses";

/** What to tell the person after an address was asked to confirm. */
export function forwardRequestNotice(request: ForwardAddressRequest): string | null {
	if (request.status !== "pending") return null;
	if (request.confirmation_error) {
		return `We could not email a confirmation link to ${request.address}. Use Resend to try again.`;
	}
	return `We emailed a confirmation link to ${request.address}. Forwarding to it starts once it is confirmed.`;
}

function statusPill(address: ForwardAddress, now: number) {
	if (address.status === "verified") {
		return address.source === "grandfathered" ? (
			<Pill>Kept from before</Pill>
		) : (
			<Pill tone="success">Confirmed</Pill>
		);
	}
	const expired = address.expiresAt !== null && Date.parse(address.expiresAt) < now;
	return <Pill tone="warning">{expired ? "Link expired" : "Waiting for confirmation"}</Pill>;
}

export default function ForwardAddresses({
	mailboxId,
	notice,
	onNotice,
}: {
	mailboxId: string;
	/** A confirmation message to show, from here or from saving the settings. */
	notice: string | null;
	onNotice: (notice: string | null) => void;
}) {
	const { data: addresses = [], isPending, isError } = useForwardAddresses(mailboxId);
	const addAddress = useAddForwardAddress();
	const removeAddress = useRemoveForwardAddress();
	const [draft, setDraft] = useState("");
	const [error, setError] = useState<string | null>(null);
	const now = Date.now();

	const request = (address: string, onDone?: () => void) => {
		setError(null);
		addAddress.mutate(
			{ mailboxId, address },
			{
				onSuccess: (result) => {
					onNotice(forwardRequestNotice(result));
					if (result.status === "verified") {
						showToast({ kind: "success", message: `${result.address} is already confirmed.` });
					}
					onDone?.();
				},
				onError: (err) => setError(errorMessage(err, "Could not add that address.")),
			},
		);
	};

	// A person who cannot manage this mailbox's settings gets a 403 here; the
	// forwarding switch above is theirs to see, the address list is not.
	if (isError) return null;

	return (
		<div className="mt-4 border-t border-border pt-4">
			<p className="text-sm font-medium text-text-primary">Forward addresses</p>
			<p className="mt-0.5 text-[13px] text-text-secondary">
				Forwarding and rules send only to confirmed addresses.
			</p>

			<ul className="mt-2 divide-y divide-border">
				{addresses.map((address) => (
					<li key={address.address} className="flex min-h-10 items-center gap-2 py-1.5">
						<div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
							<span className="min-w-0 break-all text-sm text-text-primary">{address.address}</span>
							{statusPill(address, now)}
						</div>
						{address.status === "pending" && (
							<button
								type="button"
								onClick={() => request(address.address)}
								disabled={addAddress.isPending}
								aria-label={`Resend the confirmation link to ${address.address}`}
								className={cn(ROW_ACTION_CLASS, "shrink-0")}
							>
								Resend
							</button>
						)}
						<button
							type="button"
							onClick={async () => {
								const ok = await confirmAction({
									title: `Remove ${address.address}?`,
									description: "Forwarding and rules stop sending mail there.",
									confirmLabel: "Remove",
								});
								if (!ok) return;
								removeAddress.mutate(
									{ mailboxId, address: address.address },
									{
										onError: (err) =>
											showToast({
												kind: "error",
												message: errorMessage(err, "Could not remove that address."),
											}),
									},
								);
							}}
							aria-label={`Remove ${address.address}`}
							className={cn(ROW_ACTION_CLASS, "shrink-0")}
						>
							Remove
						</button>
					</li>
				))}
				{addresses.length === 0 && isPending && (
					<li aria-busy="true" className="h-9 animate-pulse rounded-[6px] bg-bg-muted" />
				)}
				{addresses.length === 0 && !isPending && (
					<li className="py-1.5 text-sm text-text-tertiary">No forward addresses yet.</li>
				)}
			</ul>

			<form
				className="mt-2 flex items-center gap-2"
				onSubmit={(e) => {
					e.preventDefault();
					const address = draft.trim();
					if (!address) return;
					request(address, () => setDraft(""));
				}}
			>
				<input
					type="email"
					value={draft}
					onChange={(e) => {
						setDraft(e.target.value);
						setError(null);
					}}
					placeholder="name@example.com"
					aria-label="Address to add"
					aria-invalid={error ? true : undefined}
					className={cn(SETTINGS_INPUT_CLASS, "min-w-0 flex-1")}
				/>
				<button
					type="submit"
					disabled={!draft.trim() || addAddress.isPending}
					className={cn(PRIMARY_BUTTON_CLASS, "shrink-0")}
				>
					Add address
				</button>
			</form>
			<div className="mt-1.5 space-y-1">
				<InlineError message={error} />
				{notice ? (
					<p role="status" className="text-xs text-text-secondary">
						{notice}
					</p>
				) : null}
			</div>
		</div>
	);
}

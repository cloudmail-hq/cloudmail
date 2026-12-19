/**
 * What one saved rule did lately, and why it did not act on a given message.
 *
 * Opened from a rule's row in the rules list, under that row. Recent matches
 * come from `GET /rules/{id}/runs`; "Why not?" asks `POST /rules/{id}/test`
 * about one stored message and lists every condition with whether it matched.
 * Plain rows only: on a phone this sits inside the rules section, which is
 * itself the only card.
 */

import { useState } from "react";
import {
	describeCondition,
	type RuleActionType,
	type RuleCondition,
} from "shared/rules";
import type { RuleTest } from "~/types";
import { readSelectedId } from "~/lib/mail-url";
import { errorMessage } from "~/lib/toast";
import { cn, formatListDate } from "~/lib/utils";
import { useRuleRuns, useTestRule } from "~/queries/rules";
import { InlineError, Pill, ROW_ACTION_CLASS, SECONDARY_BUTTON_CLASS, SETTINGS_INPUT_CLASS } from "./settings-ui";

/** A run stores actions as `type` or `type:target`. */
function describeRunAction(stored: string, nameFor: (type: RuleActionType, value?: string) => string): string {
	const colon = stored.indexOf(":");
	if (colon === -1) return nameFor(stored as RuleActionType);
	return nameFor(stored.slice(0, colon) as RuleActionType, stored.slice(colon + 1));
}

/**
 * A message id from what was pasted: the id itself, or a link to the open
 * message (`…?m=<id>`).
 */
function messageIdFrom(input: string): string {
	const text = input.trim();
	if (!text.includes("?")) return text;
	try {
		const url = new URL(text, typeof window === "undefined" ? "http://localhost" : window.location.origin);
		return readSelectedId(url.searchParams) ?? text;
	} catch {
		return text;
	}
}

function YesNo({ matched }: { matched: boolean }) {
	return matched ? <Pill tone="success">Yes</Pill> : <Pill>No</Pill>;
}

function ConditionResults({
	title,
	rows,
}: {
	title: string;
	rows: { condition: RuleCondition; matched: boolean }[];
}) {
	if (rows.length === 0) return null;
	return (
		<div className="mt-2">
			<p className="text-[11px] font-medium text-text-secondary">{title}</p>
			<ul className="divide-y divide-border">
				{rows.map((row, i) => (
					<li key={i} className="flex items-center gap-2 py-1.5">
						<span className="min-w-0 flex-1 break-words text-xs text-text-primary">
							{describeCondition(row.condition)}
						</span>
						<YesNo matched={row.matched} />
					</li>
				))}
			</ul>
		</div>
	);
}

function verdict(result: RuleTest): string {
	if (result.matched) return "This rule acts on that message.";
	if (!result.triggerMatched) return "Not a reply to mail you sent, so this rule skips it.";
	const conditionsMatch =
		result.match_type === "any"
			? result.conditions.some((c) => c.matched)
			: result.conditions.every((c) => c.matched);
	if (!conditionsMatch) {
		return result.match_type === "any" ? "None of the conditions match." : "Not every condition matches.";
	}
	if (result.unless.some((c) => c.matched)) return "An exception matches, so this rule skips it.";
	if (!result.enabled) return "It would match, but the rule is off.";
	return "This rule does not act on that message.";
}

export default function RuleActivity({
	mailboxId,
	ruleId,
	describeStoredAction,
}: {
	mailboxId: string;
	ruleId: string;
	/** Names an action the way the rules list does (folder and label names, not ids). */
	describeStoredAction: (type: RuleActionType, value?: string) => string;
}) {
	const { data: runs = [], isPending, isError, error } = useRuleRuns(mailboxId, ruleId);
	const testRule = useTestRule();
	const [messageId, setMessageId] = useState("");
	const [result, setResult] = useState<RuleTest | null>(null);
	const [testError, setTestError] = useState<string | null>(null);

	const check = (input: string) => {
		const emailId = messageIdFrom(input);
		if (!emailId) return;
		setMessageId(emailId);
		setResult(null);
		setTestError(null);
		testRule.mutate(
			{ mailboxId, ruleId, emailId },
			{
				onSuccess: setResult,
				onError: (err) => setTestError(errorMessage(err, "Could not check that message.")),
			},
		);
	};

	return (
		<div className="mt-2 border-t border-border pt-2">
			<p className="text-[11px] font-medium text-text-secondary">Recent matches</p>
			<ul className="divide-y divide-border">
				{runs.map((run, i) => (
					<li key={`${run.emailId}-${i}`} className="flex items-start gap-2 py-1.5">
						<div className="min-w-0 flex-1">
							<p className="truncate text-sm text-text-primary">{run.subject || "(no subject)"}</p>
							<p className="truncate text-xs text-text-secondary">
								{[run.sender, formatListDate(run.at)].filter(Boolean).join(" · ")}
							</p>
							{run.actions.length > 0 && (
								<p className="break-words text-xs text-text-tertiary">
									{run.actions.map((a) => describeRunAction(a, describeStoredAction)).join(", ")}
								</p>
							)}
						</div>
						<button
							type="button"
							onClick={() => check(run.emailId)}
							aria-label={`Check “${run.subject || "(no subject)"}” against this rule`}
							className={cn(ROW_ACTION_CLASS, "shrink-0")}
						>
							Check
						</button>
					</li>
				))}
				{runs.length === 0 && isPending && (
					<li aria-busy="true" className="my-1.5 h-8 animate-pulse rounded-[6px] bg-bg-muted" />
				)}
				{runs.length === 0 && !isPending && !isError && (
					<li className="py-1.5 text-xs text-text-tertiary">No matches yet.</li>
				)}
				{isError && (
					<li className="py-1.5 text-xs text-destructive">
						{errorMessage(error, "Could not load recent matches.")}
					</li>
				)}
			</ul>

			<form
				className="mt-3"
				onSubmit={(e) => {
					e.preventDefault();
					check(messageId);
				}}
			>
				<label className="block text-[11px] font-medium text-text-secondary" htmlFor={`why-not-${ruleId}`}>
					Why not?
				</label>
				<div className="mt-1 flex items-center gap-2">
					<input
						id={`why-not-${ruleId}`}
						value={messageId}
						onChange={(e) => {
							setMessageId(e.target.value);
							setResult(null);
							setTestError(null);
						}}
						placeholder="Message id or link"
						className={cn(SETTINGS_INPUT_CLASS, "min-w-0 flex-1")}
					/>
					<button
						type="submit"
						disabled={!messageId.trim() || testRule.isPending}
						className={cn(SECONDARY_BUTTON_CLASS, "shrink-0")}
					>
						{testRule.isPending ? "Checking…" : "Check"}
					</button>
				</div>
			</form>

			<div className="mt-1.5">
				<InlineError message={testError} />
			</div>

			{result && (
				<div role="status" className="mt-2">
					<p className="text-xs font-medium text-text-primary">{verdict(result)}</p>
					{result.trigger === "reply_received" && (
						<ul className="divide-y divide-border">
							<li className="flex items-center gap-2 py-1.5">
								<span className="min-w-0 flex-1 text-xs text-text-primary">A reply to mail you sent</span>
								<YesNo matched={result.triggerMatched} />
							</li>
						</ul>
					)}
					<ConditionResults
						title={result.match_type === "any" ? "If any of these match" : "If all of these match"}
						rows={result.conditions}
					/>
					<ConditionResults title="Unless any of these match" rows={result.unless} />
				</div>
			)}
		</div>
	);
}

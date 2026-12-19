/**
 * Inbound filter rules and muted conversations.
 *
 * Both live in the mailbox Durable Object and both change how future mail is
 * filed, so a change here invalidates the message lists as well as its own
 * cache — a new rule does not retroactively move mail, but muting a thread does
 * change what the current list should show.
 */

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { Rule, RuleAction, RuleCondition, RuleTrigger } from "shared/rules";
import type { RuleRun } from "~/types";
import api from "~/services/api";
import { queryKeys } from "./keys";

export interface RuleInput {
	name: string;
	enabled?: boolean;
	match_type?: "all" | "any";
	conditions: RuleCondition[];
	actions: RuleAction[];
	stop_processing?: boolean;
	/** What starts the rule; absent means `received`. */
	trigger?: RuleTrigger;
	/** If any of these matches, the rule is skipped. An empty list clears them. */
	unless?: RuleCondition[];
}

export function useRules(mailboxId: string | undefined) {
	return useQuery<Rule[]>({
		queryKey: mailboxId
			? queryKeys.rules.list(mailboxId)
			: ["rules", "_disabled"],
		queryFn: () => api.listRules(mailboxId!),
		enabled: !!mailboxId,
	});
}

function useInvalidateRules() {
	const qc = useQueryClient();
	return (mailboxId: string) =>
		qc.invalidateQueries({ queryKey: queryKeys.rules.list(mailboxId) });
}

export function useCreateRule() {
	const invalidate = useInvalidateRules();
	return useMutation({
		mutationFn: ({
			mailboxId,
			rule,
		}: { mailboxId: string; rule: RuleInput }) => api.createRule(mailboxId, rule),
		onSuccess: (_data, { mailboxId }) => invalidate(mailboxId),
	});
}

export function useUpdateRule() {
	const invalidate = useInvalidateRules();
	return useMutation({
		mutationFn: ({
			mailboxId,
			ruleId,
			patch,
		}: {
			mailboxId: string;
			ruleId: string;
			patch: Partial<RuleInput>;
		}) => api.updateRule(mailboxId, ruleId, patch),
		onSuccess: (_data, { mailboxId }) => invalidate(mailboxId),
	});
}

export function useDeleteRule() {
	const invalidate = useInvalidateRules();
	return useMutation({
		mutationFn: ({ mailboxId, ruleId }: { mailboxId: string; ruleId: string }) =>
			api.deleteRule(mailboxId, ruleId),
		onSuccess: (_data, { mailboxId }) => invalidate(mailboxId),
	});
}

/** Takes the whole id sequence, so reordering is one request. */
export function useReorderRules() {
	const invalidate = useInvalidateRules();
	return useMutation({
		mutationFn: ({ mailboxId, ids }: { mailboxId: string; ids: string[] }) =>
			api.reorderRules(mailboxId, ids),
		onSuccess: (_data, { mailboxId }) => invalidate(mailboxId),
	});
}

/**
 * Try an unsaved rule on the newest stored mail. A mutation, not a query: it
 * runs when asked, and its answer is about a rule that exists only in the form.
 */
export function useRulePreview() {
	return useMutation({
		mutationFn: ({
			mailboxId,
			rule,
		}: {
			mailboxId: string;
			rule: Omit<RuleInput, "name" | "enabled" | "stop_processing">;
		}) => api.previewRule(mailboxId, rule),
	});
}

/** What a saved rule matched lately. Only fetched while its list is open. */
export function useRuleRuns(mailboxId: string, ruleId: string | null) {
	return useQuery<RuleRun[]>({
		queryKey: ruleId ? queryKeys.rules.runs(mailboxId, ruleId) : ["rules", mailboxId, "runs", "_disabled"],
		queryFn: ({ signal }) => api.listRuleRuns(mailboxId, ruleId!, { signal }),
		enabled: !!ruleId,
	});
}

/** Why a saved rule does or does not match one stored message. Changes nothing. */
export function useTestRule() {
	return useMutation({
		mutationFn: ({ mailboxId, ruleId, emailId }: { mailboxId: string; ruleId: string; emailId: string }) =>
			api.testRule(mailboxId, ruleId, emailId),
	});
}

// ── Muted conversations ────────────────────────────────────────────

export function useMutedThreads(mailboxId: string | undefined) {
	return useQuery<string[]>({
		queryKey: mailboxId
			? queryKeys.mutedThreads.list(mailboxId)
			: ["muted-threads", "_disabled"],
		queryFn: () => api.listMutedThreads(mailboxId!),
		enabled: !!mailboxId,
	});
}

/**
 * Mute or unmute a conversation.
 *
 * Also invalidates the message lists: muting archives the replies that arrive
 * later, and the folder counts shift with it.
 */
export function useSetThreadMuted() {
	const qc = useQueryClient();
	return useMutation({
		mutationFn: ({
			mailboxId,
			threadId,
			muted,
		}: { mailboxId: string; threadId: string; muted: boolean }) =>
			muted
				? api.muteThread(mailboxId, threadId)
				: api.unmuteThread(mailboxId, threadId),
		onSuccess: (_data, { mailboxId }) => {
			qc.invalidateQueries({ queryKey: queryKeys.mutedThreads.list(mailboxId) });
			qc.invalidateQueries({ queryKey: ["emails", mailboxId] });
			qc.invalidateQueries({ queryKey: queryKeys.folders.list(mailboxId) });
		},
	});
}

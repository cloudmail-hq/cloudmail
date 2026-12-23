/**
 * The model router over a mocked Workers AI binding, for tests that used to
 * hand a raw `Ai` mock to the AI helpers. The real router runs, so the mock
 * still sees exactly the `run(model, body)` calls production makes. No
 * config file and no usage counter.
 */

import { aiFor, type AiHandle } from "../../workers/lib/ai-router";

/**
 * A mocked binding's answer when `input` is a decision model's call (the
 * injection scanner): every question gets the probability `yes`. Null for any
 * other call.
 */
export function decisionAnswer(input: unknown, yes = 0.01): { answers: Record<string, { type: "noul"; noul: number }> } | null {
	const questions = (input as { questions?: Record<string, unknown> } | null)?.questions;
	return questions ? { answers: Object.fromEntries(Object.keys(questions).map((id) => [id, { type: "noul" as const, noul: yes }])) } : null;
}

export function routerOver(binding: unknown, options: { summaryModel?: string } = {}): AiHandle {
	return aiFor({ AI: binding as Ai, SUMMARY_MODEL: options.summaryModel }, { config: null, recorder: null });
}

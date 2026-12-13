/**
 * Default per-user assistant preferences, without zod.
 *
 * `shared/ai-settings.ts` validates prefs with a zod schema. The mail list only
 * needs the defaults (as placeholder data), and importing them from there put
 * zod (about 12 KB gzip) on the inbox route. `shared/ai-settings.ts`
 * re-exports this; `test/daily-brief.test.ts` checks it equals the schema's
 * own defaults.
 */

import type { AssistantPrefs } from "./ai-settings";

export const DEFAULT_ASSISTANT_PREFS: AssistantPrefs = {
	listSummaries: true,
	brief: { enabled: false, time: "07:00", timeZone: "UTC", email: false },
};

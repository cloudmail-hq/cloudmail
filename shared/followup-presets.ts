/**
 * The follow-up constants the browser needs, without zod.
 *
 * `shared/followups.ts` holds the request schema (zod) for the Worker and the
 * composer. The reading pane's follow-up banner only needs these values, and
 * importing them from there put zod (about 12 KB gzip) on the inbox route.
 * `shared/followups.ts` re-exports everything here.
 */

export const DAY_SECONDS = 24 * 60 * 60;

/** The composer's choices, in menu order. */
export const FOLLOWUP_PRESETS = [
	{ id: "1d", label: "1 day", seconds: DAY_SECONDS },
	{ id: "3d", label: "3 days", seconds: 3 * DAY_SECONDS },
	{ id: "1w", label: "1 week", seconds: 7 * DAY_SECONDS },
] as const;

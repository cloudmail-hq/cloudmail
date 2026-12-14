/**
 * Which code-split chunks to fetch once a page has settled.
 *
 * Pure, so the decision can be tested without a browser; `~/components/lazy`
 * reads the environment and acts on the answer.
 *
 * - The composer (TipTap and ProseMirror, about 434 KB of script before
 *   compression) is skipped on touch-primary devices. A phone parses it several
 *   times slower than a laptop, and the idle preload lands two seconds after
 *   load, which is when the first tap or scroll usually comes. Phones still get
 *   it on demand: `composerPreloadProps` starts the fetch on the Compose
 *   button's `pointerenter`, which a touch fires as the finger goes down.
 * - The agent panel (about 45 KB) is kept on touch devices: it is small, and
 *   the agent toggle opens it with no hover beforehand to preload from.
 * - Data Saver (`navigator.connection.saveData`) skips both. The reader asked
 *   for fewer bytes, and both chunks still load when their surface is opened.
 */
export interface PreloadEnvironment {
	/** `matchMedia("(pointer: coarse)").matches`: the primary pointer is a finger. */
	coarsePointer: boolean;
	/** `navigator.connection?.saveData`, where the browser reports it. */
	saveData: boolean;
}

export interface IdlePreloadPlan {
	agentPanel: boolean;
	composer: boolean;
}

export function idlePreloadPlan(
	env: PreloadEnvironment,
	options: { alsoComposer?: boolean } = {},
): IdlePreloadPlan {
	if (env.saveData) return { agentPanel: false, composer: false };
	return {
		agentPanel: true,
		composer: !!options.alsoComposer && !env.coarsePointer,
	};
}

/**
 * Read the environment from the browser.
 *
 * Missing APIs read as "no": `matchMedia` is absent in some embedded webviews,
 * and `navigator.connection` exists only in Chromium browsers. Without them
 * the page keeps today's behaviour, preloading as on a desktop.
 */
export function readPreloadEnvironment(w: Window): PreloadEnvironment {
	const connection = (w.navigator as Navigator & { connection?: { saveData?: boolean } })
		.connection;
	return {
		coarsePointer: !!w.matchMedia?.("(pointer: coarse)").matches,
		saveData: connection?.saveData === true,
	};
}

/** Shared by the settings page and the Worker. A feed is never a deployment target. */
export interface ReleaseInfo {
	version: string;
	published_at: string;
	security: boolean;
	manual: boolean;
	notes: string;
	url: string;
}

export interface UpdateStatus {
	current: string;
	latest: string | null;
	updateAvailable: boolean;
	security: boolean;
	manual: boolean;
	releases: ReleaseInfo[];
	checkedAt: number | null;
	error: string | null;
	incomplete?: boolean;
	repository?: string | null;
	canPrepare?: boolean;
}

export interface MigrationPage {
	version: string;
	checked: number;
	failed: string[];
	cursor: string | null;
}

/** On every /api response: the version the Worker runs. Lets an open tab notice a deploy. */
export const APP_VERSION_HEADER = "X-Cloudmail-Version";

export function isVersion(value: unknown): value is string {
	return typeof value === "string" && /^\d{1,9}\.\d{1,9}\.\d{1,9}$/.test(value);
}

export function compareVersions(a: string, b: string): number {
	const [x, y, z] = a.split(".").map(Number);
	const [i, j, k] = b.split(".").map(Number);
	return x - i || y - j || z - k;
}

/** Only a customer's own github.com repository. No credentials, paths or alternate hosts. */
export function updateRepository(input?: string): string | null {
	const repo = input?.trim().replace(/^https:\/\/github\.com\//i, "").replace(/\/$/, "").replace(/\.git$/i, "");
	if (!repo || !/^[a-z\d][a-z\d-]{0,38}\/[a-z\d_.-]{1,100}$/i.test(repo) || /\/\.{1,2}$/.test(repo)) return null;
	return repo.toLowerCase() === "cloudmail-hq/cloudmail" ? null : repo;
}

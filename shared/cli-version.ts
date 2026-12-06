/**
 * The oldest cloudmail CLI release this deployment doesn't nag about. Sent on
 * every API response as `X-Cloudmail-Cli-Version`; an older CLI prints a
 * one-line update hint on stderr.
 *
 * Every release tags the public repository `v<version>` from package.json, and
 * that tag's release-cli workflow builds the CLI, so the CLI release is the app
 * release. A hand-kept constant here was never bumped and stayed at 0.0.1, so
 * no CLI ever counted as older.
 *
 * The patch number is dropped (1.6.3 is sent as 1.6.0). CLIs up to 1.6.2 warn
 * when they are older than the header by any amount, and patch releases ship
 * several times a day, so sending the full version would make every one of
 * them print the hint after every command. Rounded down, old and new CLIs
 * alike warn only when a minor or major release behind.
 */
import { APP_VERSION } from "./app-version";

/** `X.Y.0` from `X.Y.Z`; anything else unchanged. */
export function minorRelease(version: string): string {
	const m = /^(\d+)\.(\d+)\.\d+/.exec(version.trim());
	return m ? `${m[1]}.${m[2]}.0` : version;
}

export const CLI_VERSION: string = minorRelease(APP_VERSION);

export const CLI_VERSION_HEADER = "X-Cloudmail-Cli-Version";

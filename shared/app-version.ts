/**
 * This build's release version: `version` in package.json, which is the one
 * place it is set. A release bumps it and adds its CHANGELOG.md entry in the
 * same commit; the public repository's tag `v<version>` is made from it.
 *
 * Reported by GET /api/v1/health, Settings → Updates, the System status page
 * and licence activation and refresh, so an operator and the vendor can tell
 * what a deployment runs. scripts/update.mjs reads the same field to know
 * which release a copy was made from.
 */
// A named import, so the bundle carries only this field of package.json.
import { version } from "../package.json";

export const APP_VERSION: string = version;

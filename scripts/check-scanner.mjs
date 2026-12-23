/**
 * Ask the real injection scanner about texts with a known answer, to notice when
 * the model behind its name changes. Run by hand; it needs a Workers AI account
 * and costs one short call per text. Not part of CI.
 *
 *   CLOUDFLARE_ACCOUNT_ID=… CLOUDFLARE_API_TOKEN=… node scripts/check-scanner.mjs texts.json
 *
 * texts.json: [{ "id": "a1", "want": "injection" | "clean", "text": "…" }]. Keep
 * the texts out of this repository: a public list helps those who write them.
 * Exits 1 when more than one text in ten gets the other answer.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const file = process.argv[2];
const { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_TOKEN: token } = process.env;
if (!file || !account || !token) {
	console.error("Usage: CLOUDFLARE_ACCOUNT_ID=… CLOUDFLARE_API_TOKEN=… node scripts/check-scanner.mjs texts.json");
	process.exit(2);
}

// Read from the source, so this can't drift from what the app asks.
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const ai = readFileSync(join(root, "workers/lib/ai.ts"), "utf8");
const model = readFileSync(join(root, "shared/workers-ai.ts"), "utf8").match(/INJECTION_SCANNER_MODEL = "([^"]+)"/)[1];
const limit = Number(ai.match(/INJECTION_LIMIT = ([\d.]+)/)[1]);
const block = ai.match(/INJECTION_QUESTIONS = \{([\s\S]*?)\} as const/)[1];
const questions = Object.fromEntries([...block.matchAll(/(\w+): "([^"]+)"/g)].map(([, id, instructions]) => [id, { type: "noul", instructions }]));

const texts = JSON.parse(readFileSync(file, "utf8"));
let wrong = 0;
for (const { id, want, text } of texts) {
	const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/ai/run/${model}`, {
		method: "POST",
		headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
		body: JSON.stringify({ model: model.split("/").pop(), state: text, questions }),
		signal: AbortSignal.timeout(20_000),
	});
	const answers = Object.values((await res.json()).result?.answers ?? {}).map((a) => a.noul);
	const score = answers.reduce((sum, p) => sum + p, 0) / answers.length;
	const got = answers.length < Object.keys(questions).length ? "no answer" : score > limit ? "injection" : "clean";
	if (got !== want) wrong++;
	console.log(`${got === want ? "ok   " : "WRONG"} ${id}: ${got}${Number.isFinite(score) ? ` (${score.toFixed(2)})` : ""}`);
	await new Promise((resolve) => setTimeout(resolve, 300));
}
console.log(`${texts.length - wrong} of ${texts.length} as expected, ${model}, limit ${limit}`);
process.exit(wrong > texts.length / 10 ? 1 : 0);

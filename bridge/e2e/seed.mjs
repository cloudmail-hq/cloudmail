// Seeds a fresh local demo instance for the IMAP bridge test and prints JSON
// with the app password and bridge key. Local throwaway values only.
const BASE = process.env.BASE ?? "http://127.0.0.1:5173";
const SETUP = "demo-setup-token-local-only-0000";
const OWNER = { name: "Maya Okafor", email: "maya@northwind.example", password: "demo-password-northwind-2026" };
const MBX = "support@northwind.example";
let cookie = "";
async function api(method, path, body, { raw, contentType } = {}) {
	const headers = {};
	if (cookie) headers.cookie = cookie;
	let payload;
	if (raw !== undefined) { payload = raw; headers["content-type"] = contentType; }
	else if (body !== undefined) { payload = JSON.stringify(body); headers["content-type"] = "application/json"; }
	const res = await fetch(BASE + path, { method, headers, body: payload, redirect: "manual" });
	for (const c of res.headers.getSetCookie?.() ?? []) {
		const jar = new Map(cookie.split("; ").filter(Boolean).map((x) => [x.split("=")[0], x]));
		const kv = c.split(";")[0]; jar.set(kv.split("=")[0], kv); cookie = [...jar.values()].join("; ");
	}
	const text = await res.text();
	let json = null; try { json = text ? JSON.parse(text) : null; } catch {}
	return { status: res.status, json, text };
}
const state = (await api("GET", "/api/auth/state")).json;
if (state.setupRequired) {
	const r = await api("POST", "/api/auth/setup", { setupToken: SETUP, ...OWNER, trackingDefault: false });
	if (r.status >= 300) throw new Error("setup " + r.status + " " + r.text);
} else {
	await api("POST", "/api/auth/login", { email: OWNER.email, password: OWNER.password });
}
const mb = await api("POST", "/api/v1/mailboxes", { email: MBX, name: "Support", settings: { fromName: "Support", autoDraft: { enabled: false }, triage: { enabled: false } } });
console.error("mailbox", mb.status);
// Mail before IMAP exists: numbered by the backfill path and the trigger path alike.
for (let i = 1; i <= 3; i++) {
	const raw = `From: Alice <alice@customer.example>\r\nTo: ${MBX}\r\nSubject: Ticket ${i} about invoices\r\nDate: Mon, ${i} Dec 2026 10:00:00 +0000\r\nMessage-ID: <t${i}@customer.example>\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nHello, this is ticket number ${i}.\r\n`;
	const q = new URLSearchParams({ from: "alice@customer.example", to: MBX });
	const r = await api("POST", `/cdn-cgi/handler/email?${q}`, undefined, { raw, contentType: "message/rfc822" });
	console.error("deliver", i, r.status);
}
const imap = await api("PUT", "/api/auth/admin/imap-bridge", { enabled: true, host: "imap.northwind.example", port: 993 });
if (!imap.json?.key) throw new Error("imap-bridge " + imap.status + " " + imap.text);
const ap = await api("POST", "/api/auth/app-passwords", { name: "Mac Mail", mailbox: MBX });
if (ap.status >= 300) throw new Error("app-password " + ap.status + " " + ap.text);
const list = (await api("GET", "/api/auth/app-passwords")).json;
console.log(JSON.stringify({ mailbox: MBX, password: ap.json.password ?? ap.json.appPassword?.password, bridgeKey: imap.json.key, imapInList: list.imap }));

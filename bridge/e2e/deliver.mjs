const BASE = process.env.BASE ?? "http://127.0.0.1:5173";
const MBX = "support@northwind.example";
const n = process.argv[2] ?? "9";
const raw = `From: Bob <bob@customer.example>\r\nTo: ${MBX}\r\nSubject: Live message ${n}\r\nDate: ${new Date().toUTCString()}\r\nMessage-ID: <live${n}.${Date.now()}@customer.example>\r\n\r\nArrived while IDLE.\r\n`;
const q = new URLSearchParams({ from: "bob@customer.example", to: MBX });
const r = await fetch(`${BASE}/cdn-cgi/handler/email?${q}`, { method: "POST", headers: { "content-type": "message/rfc822" }, body: raw });
console.log("delivered", r.status);

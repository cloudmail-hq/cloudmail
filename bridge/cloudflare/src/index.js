// The IMAP bridge as a Cloudflare Container behind Spectrum (docs/imap.md,
// option B). Spectrum hands each IMAPS connection to this Worker's connect()
// handler; the Worker passes it to one Durable Object, which pipes it to the
// bridge in its container. TLS ends in the container: the Worker and the
// Durable Object only move encrypted bytes.
//
// The container is kept warm by an alarm, because a cold start takes longer
// than mail apps wait.
import { DurableObject } from "cloudflare:workers";

const PORT = 993;
const WARM_MS = 4 * 60 * 1000;

export class ImapBridge extends DurableObject {
	/** A short fingerprint of the certificate secret, so a new one restarts the container. */
	async certStamp() {
		const bytes = new TextEncoder().encode(this.env.TLS_CERT_PEM ?? "");
		const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
		return [...hash.slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
	}

	async ensureStarted() {
		const c = this.ctx.container;
		const stamp = await this.certStamp();
		// After `wrangler secret put TLS_CERT_PEM`, a running container still
		// holds the old certificate: stop it so it starts with the new one.
		if (c.running && (await this.ctx.storage.get("certStamp")) !== stamp) {
			await c.destroy();
			for (let i = 0; i < 50 && c.running; i++) await scheduler.wait(100);
		}
		if (!c.running) {
			c.start({
				image: c.images.bridge,
				instance: "lite",
				enableInternet: true,
				env: {
					CLOUDMAIL_URL: this.env.CLOUDMAIL_URL,
					CLOUDMAIL_BRIDGE_KEY: this.env.CLOUDMAIL_BRIDGE_KEY,
					TLS: "pem",
					TLS_CERT_PEM: this.env.TLS_CERT_PEM,
					TLS_KEY_PEM: this.env.TLS_KEY_PEM,
					IMAP_LISTEN: `:${PORT}`,
				},
			});
			await this.ctx.storage.put("certStamp", stamp);
		}
		await c.setInactivityTimeout(30 * 60 * 1000);
		if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + WARM_MS);
		for (let i = 0; i < 300; i++) {
			try {
				const probe = c.getTcpPort(PORT).connect(`10.0.0.1:${PORT}`, { secureTransport: "off" });
				await probe.opened;
				await probe.close();
				return;
			} catch {
				await scheduler.wait(200);
			}
		}
		throw new Error("the IMAP bridge did not start");
	}

	async alarm() {
		await this.ensureStarted();
		await this.ctx.storage.setAlarm(Date.now() + WARM_MS);
	}

	async connect(socket) {
		await this.ensureStarted();
		const upstream = this.ctx.container.getTcpPort(PORT).connect(`10.0.0.1:${PORT}`, { allowHalfOpen: true, secureTransport: "off" });
		try {
			await upstream.opened;
			await Promise.all([socket.readable.pipeTo(upstream.writable), upstream.readable.pipeTo(socket.writable)]);
		} finally {
			await Promise.allSettled([socket.close(), upstream.close()]);
		}
	}

	async fetch() {
		await this.ensureStarted();
		return new Response("warm");
	}
}

export default {
	async connect(socket, env) {
		const box = env.IMAP_BRIDGE.getByName("bridge");
		const upstream = box.connect(`imap-bridge:${PORT}`, { allowHalfOpen: true, secureTransport: "off" });
		try {
			await upstream.opened;
			await Promise.all([socket.readable.pipeTo(upstream.writable), upstream.readable.pipeTo(socket.writable)]);
		} finally {
			await Promise.allSettled([socket.close(), upstream.close()]);
		}
	},
	async fetch(request, env) {
		if (new URL(request.url).pathname === "/warm") return env.IMAP_BRIDGE.getByName("bridge").fetch(request);
		return new Response("Not found", { status: 404 });
	},
};

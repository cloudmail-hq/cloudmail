# The IMAP bridge on Cloudflare

Option B in [docs/imap.md](../../docs/imap.md): the bridge runs as a Cloudflare
Container, and Spectrum carries port 993 to it. Everything stays on
Cloudflare. It needs:

- a zone on the Pro plan or higher for the IMAP host name (Spectrum is not on
  Free plans; a Pro zone gets one Worker-origin port, so this carries IMAP only),
- Workers Paid (cloudmail already uses it),
- Docker on the machine that deploys, to build the image,
- a TLS certificate for the IMAP host name, renewed every 60–90 days.

## Deploy

1. In `wrangler.jsonc`, set `CLOUDMAIL_URL` to your deployment's address.
2. Deploy, then add the secrets:

   ```bash
   npx wrangler deploy
   printf '%s' 'cmb_...' | npx wrangler secret put CLOUDMAIL_BRIDGE_KEY
   npx wrangler secret put TLS_CERT_PEM < fullchain.pem
   npx wrangler secret put TLS_KEY_PEM < privkey.pem
   ```

   One way to get the certificate is [lego](https://go-acme.github.io/lego/)
   with a Cloudflare DNS-01 challenge:
   `lego --dns cloudflare --domains imap.example.com --email you@example.com run`.

3. In the zone's dashboard, **Spectrum → Create an application**: TCP port
   993, the IMAP host name, origin **Worker**, and pick `cloudmail-imap-bridge`.
   Leave TLS off: the bridge does TLS itself.
4. Warm it once: `curl https://cloudmail-imap-bridge.<your-subdomain>.workers.dev/warm`.
   An alarm keeps it running from then on.

When the certificate is renewed, put the two secrets again. The next
connection or warm-up restarts the container with the new certificate, and
connected apps reconnect by themselves.

## Cost

About $1.70 a month for the `lite` container kept on (memory and disk; CPU is
billed only while it works), plus the Durable Object while mail apps are
connected, at most about $4 a month, plus the Pro zone.

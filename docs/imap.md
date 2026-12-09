# Mail apps on a computer (IMAP)

Apple Mail on a Mac, Outlook (classic and new) and Thunderbird read mail over
IMAP. cloudmail offers IMAP through the **IMAP bridge**, a small program you
run next to your deployment. It is optional and off until an administrator
turns it on.

Phones don't need it: the mail apps on iPhone, iPad and Android connect over
Exchange ActiveSync with an app password (Settings → Account & security → App
passwords).

## What works

- Every folder, with Inbox, Sent, Drafts, Archive, Junk and Trash matched to
  the app's own folders. Scheduled, Snoozed and the Screener are not shown.
- Read, flagged and answered state, both ways and right away with the web app
  and phones.
- Moving mail between folders, deleting (to Trash first, then for good from
  Trash), and making, renaming and deleting your own folders.
- New mail shows up within seconds (IMAP IDLE).
- Search in the app, through cloudmail's own search.
- Drafts the app saves are stored in Drafts.
- Messages are served as they arrived, byte for byte, for mail received or
  imported since 1.8.0. Older mail and mail sent from cloudmail is rebuilt
  from what cloudmail stored.

Sending from these apps is not supported yet. Send from the web app or a
phone; an app may say it has no outgoing server, which is expected.

## How it works

```
Mail app ──IMAPS 993──► IMAP bridge ──HTTPS──► your cloudmail deployment
```

The bridge speaks IMAP to mail apps and calls your deployment's
`/imap-bridge/v1` routes for every command. It stores no mail and no
passwords. Each mail app signs in with the mailbox address and an app
password, and the bridge passes that sign-in to cloudmail on every call, so
revoking the app password stops the app at once. The bridge also sends a
**bridge key**, made when IMAP is turned on, so an app password alone can't
reach the IMAP routes from anywhere else.

A Worker can't run IMAP itself: an IMAP server holds TLS connections open for
hours, and a Worker can't be the TLS server on an incoming connection. That
is why the bridge is a separate program.

## 1. Turn IMAP on

Settings → Users & invites → **Mail apps on a computer (IMAP)**. Tick it, then
enter the IMAP server name: the host name mail apps will connect to, such as
`imap.example.com`. Copy the **bridge key** shown: it is shown once. "New
bridge key" makes another and stops the old one.

While IMAP is off, the `/imap-bridge/v1` routes answer 404 to everyone, and IMAP costs nothing: no bridge runs, and mail changes do no IMAP work. A mailbox that used IMAP before keeps only one short row per message a mail app marked answered or labelled, so those come back if IMAP is turned on again. A mailbox starts keeping it (message numbers for IMAP) on its first IMAP sign-in. The daily cleanup removes it again when IMAP is turned off, or after 30 days without IMAP use; a mail app that connects after that downloads its folders again.

## 2. Run the bridge

Pick one.

### A. On a small server (simplest)

Any Linux server with Docker and a public IP: a $4–6 a month VPS is plenty for
a team. Point a DNS **A** record for the IMAP server name at it (in
Cloudflare, set it to **DNS only**, grey cloud: Cloudflare's proxy does not
carry IMAP). Open ports 993 and 443. Then:

```bash
docker build -t cloudmail-imap https://github.com/cloudmail-hq/cloudmail.git#main:bridge
```

```bash
docker run -d --name cloudmail-imap --restart unless-stopped \
  -p 993:993 -p 443:443 \
  -e CLOUDMAIL_URL=https://mail.example.com \
  -e CLOUDMAIL_BRIDGE_KEY=cmb_... \
  -e IMAP_HOST=imap.example.com \
  -v cloudmail-imap:/data \
  cloudmail-imap
```

The bridge gets a Let's Encrypt certificate for `IMAP_HOST` by itself and
renews it. Port 443 is used only for Let's Encrypt's check (TLS-ALPN-01); if
something else already uses 443 on that server, give the bridge your own
certificate instead (`TLS=files`, below).

The first command builds the image from the public repository. To build it
from your own copy instead, run `docker build -t cloudmail-imap bridge/` in
it. To update the bridge, build again, then remove and rerun the container.

### B. On Cloudflare (Container behind Spectrum)

This keeps everything on Cloudflare but needs a zone on the **Pro plan or
higher** ($25 a month; Spectrum, which carries non-web ports, is not on Free
plans). A Pro zone gets one such port, so it carries IMAP only. Running it:

- Workers Paid, which cloudmail already uses.
- One `lite` container that stays on: about $1.70 a month for memory and
  disk, with CPU billed only while it works.
- The Durable Object in front of it, billed while a mail app is connected:
  at most about $4 a month.

The container runs the same image with `TLS=pem`: the certificate and key
are Worker secrets, renewed outside it (for example with lego and a DNS-01
challenge). It must stay
warm: a cold start takes about 40 seconds, longer than mail apps wait. Setup
is more involved than option A; follow the example in
`bridge/cloudflare/README.md`.

### Settings

| Variable | Meaning |
|---|---|
| `CLOUDMAIL_URL` | Your deployment's address, `https://…`. Required. Use the address itself, not one that redirects: the bridge refuses redirects so the bridge key never goes elsewhere. |
| `CLOUDMAIL_BRIDGE_KEY` | The bridge key from Settings. Required. |
| `IMAP_HOST` | The name mail apps connect to. With it, TLS is automatic. |
| `TLS` | `acme` (default with `IMAP_HOST`), `files`, `pem`, or `off`. |
| `TLS_CERT_FILE`, `TLS_KEY_FILE` | PEM files for `TLS=files`. Re-read when they change. |
| `TLS_CERT_PEM`, `TLS_KEY_PEM` | The PEM text itself, for `TLS=pem`. |
| `ACME_EMAIL` | Optional contact address for Let's Encrypt. |
| `IMAP_LISTEN` | Where to listen, `:993` by default. |
| `PROXY_PROTOCOL` | `v1` or `v2` when a load balancer in front sends the PROXY header. |
| `TLS_OFF_I_KNOW` | `yes`, required with `TLS=off`, for when TLS ends in front of the bridge. |

## 3. Add the account in the mail app

Make an app password for the mailbox (Settings → Account & security → App
passwords). With IMAP on, the box that shows the new password lists the IMAP
settings too.

| Field | Value |
|---|---|
| Account type | IMAP |
| Email and user name | The mailbox address |
| Password | The app password |
| Incoming server | Your IMAP server name, port 993, SSL/TLS |
| Outgoing server | Leave empty, or the app's default; sending isn't supported yet |

**Apple Mail:** Mail → Add Account → Other Mail Account. Enter the address and
app password; when it asks, choose IMAP and enter the server name for both
incoming and outgoing.

## Notes

- Moving mail into Sent is refused for mail the mailbox didn't send, and into
  Drafts for anything, the same as in the web app.
- A message copied (not moved) to another folder becomes a second copy.
- The bridge can serve many mailboxes and deployments' worth of connections;
  each mail app keeps one to three connections open.
- Turning IMAP off, revoking an app password, or switching app passwords off
  for the deployment ends access within a minute.

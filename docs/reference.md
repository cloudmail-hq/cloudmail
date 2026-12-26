# cloudmail reference

Everything the [README](../README.md) leaves out: configuration, the security and
authorization model, every feature's settings, the API, webhooks and the legacy
Cloudflare Access mode. For installing see [self-deploy.md](self-deploy.md), for
problems [troubleshooting.md](troubleshooting.md), for updates [upgrade.md](upgrade.md).

## The UI

There is one mail interface. The older kumo-based `/mailbox/:id/*` screens have
been removed, so anything the workspace cannot do
is a gap in the product rather than a reason to reach for another surface.

| Route | What it is |
| --- | --- |
| `/` | Mailbox chooser. Redirects straight into the inbox when there is only one mailbox |
| `/mail/:mailboxId/:folder` | The workspace: folder rail (including Spam), message list, reading pane, compose tray |
| `/mail/:mailboxId/label/:labelId` | Everything carrying one label, across folders |
| `/mail/:mailboxId/search?q=` | Search results (`from:`, `to:`, `subject:`, `is:`, `has:`, `before:`, `after:`) |
| `/mail/:mailboxId/settings` | Per-mailbox identity, signatures, block rules, filter rules, vacation auto-reply, forwarding, auto-draft, agent prompt |
| `/people` | The same mail grouped by correspondent, across every mailbox |
| `/templates`, `/sequences`, `/settings` | Shared resources and app-level settings (including who may reach which mailbox) |

## Stack

- **Frontend:** React 19, React Router v7, Tailwind CSS v4, Zustand, TanStack Query, TipTap, Radix primitives, `lucide-react`
- **Backend:** Hono, Cloudflare Workers, Durable Objects (SQLite), R2, Email Routing
- **AI Agent:** Cloudflare Agents SDK (`AIChatAgent`), AI SDK v7, Workers AI (`@cf/openai/gpt-oss-120b`), `react-markdown` + `remark-gfm`
- **Auth:** Built-in email + password sign-in (scrypt, TOTP 2FA, API tokens) with per-mailbox authorization; Cloudflare Access as an optional legacy mode. See [Security model](#security-model) and [Authorization](#authorization)

## Local development

The quickest start needs no Cloudflare account and no licence key. It runs offline with fictional mail, without the AI model, semantic search or real sending:

```bash
npm ci
npm run dev:demo
```

To run against your own Cloudflare account, with Workers AI and Vectorize, sign in with `npx wrangler login` first. Without it `npm run dev` stops with "You must be logged in to use wrangler dev in remote mode".

```bash
npm ci
cp .dev.vars.example .dev.vars
npm run dev
```

Run `npm run secrets -- --dev` to fill `SETUP_TOKEN` and `AUTH_SECRET` in `.dev.vars` (it prints the setup token), then visit `/setup`. If `SETUP_TOKEN` is empty, a random one is generated and printed in the terminal. Password auth runs for real in dev; set `DEV_AUTH_BYPASS=1` in `.dev.vars` to skip sign-in and treat every local request as an admin.

To deploy from a checkout instead of the button, follow [Deploy from the command line](self-deploy.md#deploy-from-the-command-line).

### Multi-Domain Support

cloudmail supports multiple domains (Cloudflare zones). You can configure this in two ways:

**Simple:** Comma-separated domains in `DOMAINS`:
```
DOMAINS=example.com,mycompany.org,startup.io
```

**Advanced:** JSON array in `ZONES` for richer metadata:
```json
ZONES=[
  {"domain":"example.com","name":"Example Corp"},
  {"domain":"mycompany.org","name":"My Company","zoneId":"abc123"},
  {"domain":"startup.io","name":"Startup Inc"}
]
```

When multiple domains are configured:
- A domain selector appears in the top navigation
- Mailboxes are filtered by the selected domain
- Each domain can have its own mailboxes and email routing
- The selector persists across sessions

Domains can also be managed at runtime from **Settings → Domains** (admins only), `cloudmail domain …`, or `/api/v1/domains`. They are stored in the auth Durable Object and served alongside `DOMAINS`/`ZONES`; env domains appear there too (marked `env`) and cannot be deleted until removed from config.

Each domain page shows:
- the exact DNS records it needs (MX, SPF, DKIM, the `cf-bounce` sending records, DMARC) with copy buttons;
- a live DNS audit over DNS-over-HTTPS, with pass/warn/fail per record ("Re-check DNS"). DMARC is a warning when missing and when one already exists (keep yours; never publish two). SPF without `include:_spf.mx.cloudflare.net` is a warning;
- a catch-all mailbox: mail to an unknown address on the domain goes there instead of being dropped;
- **Provision on Cloudflare** when `CF_API_TOKEN` is set: finds the zone, enables Email Routing, points the catch-all at this Worker (`WORKER_SCRIPT_NAME`, default `cloudmail`), and creates the Email Sending domain. Idempotent and reports each step. Any existing catch-all rule, including Cloudflare's default disabled one, is left alone unless you tick "overwrite catch-all": with it off Cloudflare bounces unknown addresses, with it on they reach this Worker and are dropped unless the domain has a catch-all mailbox. Domains from `DOMAINS`/`ZONES` are already live, so provisioning one asks for confirmation (`confirmEnvDomain` in the API). Without the token the page lists the dashboard steps instead.

**Aliases.** A mailbox can receive extra addresses, including ones on other domains (mailbox settings → Addresses). One `support@` inbox can take `support@producta.com` and `support@productb.com`; replies default to the alias the message was sent to, and the composer's From picker lists every alias.

Inbound mail is routed on the envelope recipient (the `To:` header is used only when the envelope recipient is missing or on a domain this deployment does not serve): exact mailbox, then alias, then the domain's catch-all mailbox, else dropped and logged as before. If the alias lookup fails the message is retried rather than guessed. `EMAIL_ADDRESSES`, when set, keeps the old exact-mailbox-only behaviour. A mailbox cannot be created at an address that is an alias; remove the alias first.

**Note:** Each domain must have Email Routing configured in Cloudflare to receive emails (provisioning does this for you).

**Sending provider per domain.** Outgoing mail goes through Cloudflare Email Service unless an administrator switches a domain to your own **Amazon SES** account or **Resend** account (Settings → Domains → Sending, `cloudmail domain sending`, or `/api/v1/domains/:id/sending`). Receiving is unchanged. A domain set to SES or Resend never falls back to Cloudflare. Bounces and complaints come back through a signed webhook into the same delivery timeline, suppression list and spam-rate breaker. Setup, DNS records, the IAM policy and limits: [docs/ses-sending.md](ses-sending.md).

### Products

A product is the identity a group of domains and aliases sends as. Every domain gets a product of its own automatically, named after the domain. In **Settings → Products** (admins), `cloudmail product …` or `/api/v1/products` you can group several domains into one product, claim extra aliases, and set:

- display name, accent colour and logo (raster only, served publicly at `/p/:id/logo` so emails and the unsubscribe page can show it);
- a default signature. The composer adds it when you write from that product's address and swaps it in place when you change From. It is never duplicated, and a signature you inserted by hand is left alone. An alias of another product also sends under that product's display name;
- a reply tone and a knowledge snippet (text, or an https URL fetched into R2 with "Fetch now") for the agent. Auto-drafts and follow-up nudges append them after the mailbox's own prompt and rules, framed as reference material that cannot override them;
- default templates, listed first in the composer for that product.

A From address resolves to its product by alias first, then domain, then parent domain (`mail.acme.com` uses `acme.com`'s product). The unsubscribe page (`/u/:token`) uses the sending product's name, accent and logo. Templates can use `{{product_name}}`, `{{product_accent}}` and `{{product_logo_url}}`. `/api/v1/analytics/overview` accepts `product=<id|slug>` and filters to that product's domains.

**All inboxes** (`/mail/all/inbox`, on the dashboard and in ⌘K) lists conversations across every mailbox you can read, newest first. Each row shows the picture and name of its mailbox, and chips filter by product. Read, star and archive go to the owning mailbox, and opening a row goes to that mailbox's reader. One request fans out to at most 60 mailboxes; the rest are named in `truncated` (filter by product to reach them). It is also available as `GET /api/v1/inbox` (cursor-paged), MCP `list_emails` with `mailboxId: "*"`, and `cloudmail mail list --all`. MCP `list_products` lists products.

## Configuration

Secrets are set with `wrangler secret put NAME` or in the dashboard (Worker → Settings → Variables and Secrets). Vars can live in `wrangler.jsonc`.

| Name | Type | Purpose |
| --- | --- | --- |
| `SETUP_TOKEN` | secret | Authorizes creating the owner at `/setup` and break-glass recovery at `/recover`. If unset, a random token is generated once and written to the Worker logs while setup is pending; `/recover` stays disabled. `/recover` also stays disabled unless the value is at least 16 characters (`openssl rand -base64 24` works). |
| `AUTH_SECRET` | secret | Key material for encrypting TOTP secrets at rest. If unset, one is generated and stored in the auth Durable Object. Set it before anyone enables 2FA: setting or changing it later makes existing TOTP secrets undecryptable (see [Troubleshooting](troubleshooting.md)). |
| `AUTH_MODE` | var | `password` or `access`. Unset: `access` when both `POLICY_AUD` and `TEAM_DOMAIN` are set, otherwise `password`. |
| `APP_URL` | var | Optional. Public base URL used in invite and reset links, the hostname passkeys are bound to, and the origin of tracking and unsubscribe links in mail sent with no request (scheduled sends, sequences, agent sends). Unset: invite and reset links use the request origin, and the app records the https origin you sign in on (a custom domain wins over `*.workers.dev`; localhost only in dev). Until an origin is known, scheduled and sequence mail goes out without tracking and unsubscribe links. Changing it (or the domain) invalidates existing passkeys. |
| `AUTH_EMAIL_FROM` | var | Optional. From address of "Forgot password?" emails, e.g. `cloudmail <no-reply@example.com>`. Unset: `no-reply@` the first domain in `ZONES`/`DOMAINS`. With neither, reset by email is off and the sign-in page tells people to ask an administrator. The domain must be onboarded to Email Service (see [Password reset by email](#password-reset-by-email)). |
| `ADMIN_EMAILS` | var | Comma-separated addresses that are always administrators. |
| `TURNSTILE_SITE_KEY` / `TURNSTILE_SECRET_KEY` | var / secret | Optional. When both are set, setup, sign-in and invite acceptance require a [Turnstile](https://developers.cloudflare.com/turnstile/) challenge (fails closed), as does "Forgot password?". |
| `DOMAINS` / `ZONES` | var | Domains you receive mail for. See [Multi-Domain Support](#multi-domain-support). |
| `EMAIL_ADDRESSES` | var | Optional allowlist of addresses mailboxes may be created for. |
| `EMAIL_ANALYTICS_TOKEN` | secret | API token with Analytics Read; lets the cron reconciler pull delivery verdicts from Email Service. Inert when unset. |
| `EMAIL_ANALYTICS_ZONE_TAG` | var | Zone id the reconciler queries in addition to any zone ids from `ZONES` and managed domains. |
| `CF_ANALYTICS_TOKEN` | secret | Optional, read-only. Powers the **Analytics** console (`/api/v1/analytics/*`): Cloudflare sending, reputation, quota, sending domains, routing, DMARC and suppressions. Needs **Account Analytics: Read**, **Zone Analytics: Read**, **Email Sending: Read**, **Email Routing Rules: Read**, **Email Routing Addresses: Read** and **DMARC Reports: Read**. GraphQL falls back to `EMAIL_ANALYTICS_TOKEN`; with neither, the page shows local data only. Responses are cached for 5 minutes. `CF_ACCOUNT_ID` is used when set, otherwise the account is read from the zone. |
| `CF_API_TOKEN` | secret | Optional. Lets **Settings → Domains → Provision** configure Cloudflare for you. Create a custom token with **Zone → Zone: Read**, **Zone → Zone Settings: Edit** (Write), **Zone → Email Routing Rules: Edit** (Write), **Account → Email Sending: Edit**, and **Zone → DNS: Read**, scoped to the zones you want managed. Unset: manual mode, the UI shows the records and dashboard steps. |
| `CF_ACCOUNT_ID` | secret / var | Optional. Scopes zone lookups to one account when the token can see several. |
| `WORKER_SCRIPT_NAME` | var | Optional. Script name the catch-all rule targets. Default `cloudmail`; set it on a deployment under another name. |
| `SEMANTIC_INDEX_NAME` | var | Optional. Name of the Vectorize index the `SEMANTIC_INDEX` binding names, used by onboarding to check and create its metadata index. Default `cloudmail-semantic`; set it if your index has another name. |
| `MIGRATION_TOKEN` | secret | Gates the one-off `/api/v1/_migrate/*` consolidation routes. Unset on a normal deployment (routes 404). |
| `POLICY_AUD` / `TEAM_DOMAIN` | secret | Legacy Cloudflare Access mode only. See [Legacy: Cloudflare Access mode](#legacy-cloudflare-access-mode). |
| `DEV_AUTH_BYPASS` | var | Local dev only. `1` skips sign-in and makes every request an admin. Ignored in production. |
| `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` | secret | Optional. Web Push key pair (base64url: the 65-byte public point and the 32-byte private scalar). Unset: a pair is generated once and kept in the auth Durable Object. Changing it drops every device's subscription; each browser resubscribes when the app is next opened. |
| `VAPID_SUBJECT` | var | Optional. Contact push services can reach (`mailto:` or `https:`). Default: `APP_URL`. |
| `LICENCE_SERVER_URL` | var | Optional. Base URL of the licence server. Default: the vendor's licence server, which may be unreachable for any length of time without locking an activated deployment. With another server here, the app locks 37 days after its last successful check-in. |

## Security model

- **Passwords** are hashed with scrypt (N=2^15, r=8, p=1) via native `node:crypto`, NFKC-normalized, compared in constant time. Unknown accounts take the same time to reject as wrong passwords.
- **Sessions** are opaque random tokens in a `__Host-` cookie (`HttpOnly`, `Secure`, `SameSite=Lax`), with a 14-day idle and 30-day absolute lifetime. Every sign-in issues a fresh session; changing a password revokes your other sessions, a reset revokes all of them.
- **Storage**: sessions, API tokens, invites and reset links are stored only as SHA-256 hashes, in a single SQLite Durable Object. TOTP secrets are encrypted with AES-GCM under a key derived from `AUTH_SECRET`.
- **Brute force**: per-IP rate limits on every auth endpoint (per email + IP for sign-in). Behind them, lockouts in the auth Durable Object that hold even without the rate limiter binding: wrong passwords lock an email + IP pair after 5 failures (30 s, doubling to 15 min), so an attacker elsewhere cannot lock you out; unknown emails lock the same way and take the same time, so lockout reveals nothing about which accounts exist. More than 100 failures for one account within an hour is logged as a warning, not locked. Optional Turnstile on top.
- **2FA**: on when the account has an authenticator app (TOTP) or a passkey. A password sign-in then always asks for a second step (a passkey, an app code or a recovery code); signing in with a passkey directly is two factors on its own. Ten one-time recovery codes (80 bits each) come with the first factor of either kind. Wrong codes count per account across sign-in attempts and lock the second factor with the same backoff; after 100 in a row, app codes stop working for a day, or until a passkey or recovery code signs in. While "require two-factor" is on, nobody can remove their last factor. An admin can reset a member's two-factor (Users & invites → Reset two-factor). The account holder gets an email whenever an authenticator app, passkey or recovery code set is added or removed, the password changes, a recovery code is used, or someone with the password fails the second step 5 times in a row. **Trust this browser for 30 days** (a box on the second step) lets later password sign-ins on that browser skip the second step for 30 days from when it was ticked. It is a separate `HttpOnly` cookie stored as a hash, works only for the account that ticked it, and does not count as a second factor for changing factors. Settings → Trusted browsers lists and forgets them. Signing a session out under Active sessions forgets the browser it ran in. "Sign out all others", a password change, and removing the app or a passkey forget every other trusted browser; a reset forgets them all. TOTP secrets are encrypted under `AUTH_SECRET`, so set it before anyone enables 2FA and never change it afterwards.
- **Passkeys** (WebAuthn, via `@simplewebauthn`): sign in with no email or password, or use one as the second factor after a password. Every passkey ceremony requires user verification (fingerprint, face or device PIN), so a passkey sign-in is a complete sign-in and skips the TOTP step. Challenges are server-side, single use, valid 5 minutes and bound to their purpose and user. Signature counters that go backwards are refused and logged as a possible cloned authenticator. Changing how an account signs in needs proof from a factor it already has: adding or removing a passkey, adding the authenticator app, and new recovery codes ask for a passkey or app code used in the last 5 minutes (signing in with one counts). The password is not enough, so someone holding a signed-in browser and the password cannot add their own passkey. An account with no second factor yet adds its first one within 15 minutes of signing in or confirming its password. A new passkey is named after where it is kept ("Google Password Manager", "1Password", "YubiKey 5") when the authenticator reports it. Removing one tells the browser's passkey provider (Chrome 132+, Safari 26+) so it stops offering it; so does signing in with a passkey this deployment no longer has. Someone who signs in with a password and has no passkey sees a dismissible "Add a passkey" suggestion on devices that can make one; "Not now" hides it for 30 days. Passkeys are bound to the deployment's hostname (`APP_URL` if set, else the address you use): **moving to another domain makes existing passkeys stop working**, and users sign in with their password and add new ones. Disabling or deleting a user removes their passkeys, and so does `/recover` for the owner: a lost passkey would otherwise keep the owner out after recovery.
- **API tokens** act as their user for mail, the CLI and MCP, narrowed by optional scopes and a mailbox allowlist (see [Programmatic access](#programmatic-access)). They cannot change credentials or accounts: changing the password or 2FA, revoking sessions and every change under user administration need a browser session. Admins can still list users and invites with an unscoped or `admin`-scoped token. A scoped token may mint only a narrower child token, which dies with it.
- **CSRF**: state-changing requests are checked against `Sec-Fetch-Site` / `Origin`.
- **Account lifecycle**: invites and admin reset links are one-time links an admin generates and shares, so neither needs outbound auth email. Disabled or deleted users lose their sessions and tokens immediately.
- **Reset by email**: `/forgot` emails a one-time link valid for 30 minutes. The response is the same 202 whether or not the account exists, and the lookup and send run after it, so neither the body nor the timing reveals which addresses have accounts. Rate limited per IP and per address, and capped at 3 emails per account per hour so the form cannot be used to flood someone's inbox. Disabled accounts get nothing. Using the link revokes every session but leaves 2FA on (unlike `/recover`), so an inbox alone does not get past an authenticator. The email omits the requester's IP and time.
- **Account lifecycle (admins)**: only the owner can generate a reset link for the owner, and nobody can generate one for themselves (use the password change instead).
- **Break-glass**: `/recover` resets the owner's password, disables owner 2FA and revokes the owner's sessions, given `SETUP_TOKEN`. It only works when `SETUP_TOKEN` is set as a secret of at least 16 characters. Wrong tokens are logged, and after 10 within an hour `/recover` closes for an hour for everyone.

## Inbound mail trust

- **Authentication results** come only from our own MX. The reading pane, the spam score, and every automatic action use the topmost `Authentication-Results` header, and only when its authserv-id is `mx.cloudflare.net` (Cloudflare Email Routing). Any other `Authentication-Results`, and any `ARC-Authentication-Results`, was written by the sender or an earlier hop and could be forged. ARC is never used to show a sender as verified, only to report a failure. With no trusted result, the trust level is `unknown`.
- **Actions on the sender's say-so** need an authenticated sender. A mailto unsubscribe (`subject: unsubscribe`) and the vacation auto-reply act only when our MX reports DMARC pass, or an SPF or DKIM pass aligned with the From domain. Forwarding skips mail whose authentication failed (DMARC fail, or SPF and DKIM both failing). Email Routing already rejects SPF+DKIM double failures and DMARC-reject mail before the Worker runs; the `email()` handler receives no verdict of its own, so the header is the only verdict available.
- **Reader warnings** are computed at delivery and stored with the message: look-alike sender domains (IDN homographs, mixed scripts, one or two edits from your own domains or regular correspondents), a display name that shows another address or domain or reuses a known person's name from a different address, links whose text shows one domain and open another, and first contact. The reader shows a banner, the list shows an icon, and MCP `get_email` returns `warnings[]` and `sender_trust`.
- **Remote images** stay blocked until you allow them. Allowed images load through `/img/:sig`, a proxy in the Worker, so senders see Cloudflare's address instead of yours. Each URL is HMAC-signed by the Worker inside an authenticated read and expires within two days. The proxy fetches https only, refuses private, loopback, link-local and metadata addresses (including IPv4-mapped, NAT64 and 6to4 forms) and this deployment's own hosts, re-checks every redirect (at most 3), and accepts only raster images up to 5 MB within 10 s. It sends no cookies or referrer, and caches results with the Cache API. Known tracking pixels (1×1 or hidden images, and open-tracking hosts such as Mailchimp, HubSpot and SendGrid) stay blocked even after you allow images, and the reader says how many were blocked. The page CSP allows images only from `'self' data: blob:`.
- **Sender pictures** appear next to each sender in the list and the reader, on the People page, and in the contact pickers (recipient suggestions, sequence enrolment). On People and in the pickers a correspondent counts as authenticated when their most recent message was. The first that exists is used: the brand's own logo from DNS (BIMI, preferring a record with a mark certificate; the domain's DMARC policy must be `quarantine` or `reject`), the website icon of the sender's domain (through Google's favicon service), the sender's Gravatar (which covers personal addresses such as Gmail; only a SHA-256 hash of the address is sent), then a drawn face generated on the deployment. Personal mail providers skip the logo and icon steps. Real logos and photos are shown only for a message whose sender was authenticated (DMARC pass, or an aligned SPF or DKIM pass); anything else gets a drawn face, and role addresses such as `noreply@` keep their initials. Every lookup is made by the Worker, never by the reader's browser, through the same SSRF guard as the image proxy, and is cached for a week (a day when nothing was found, ten minutes when a lookup timed out or errored, so a slow logo host does not pin a lesser picture). The mark certificate itself is not validated. Administrators can turn the whole feature or any single source off under Settings > Privacy & retention; all are on by default, and the public privacy notice lists the ones that are on.
- **Link cleaning**: `utm_*`, `fbclid`, `gclid`, `mc_eid` and similar parameters are removed from links in received mail when it is displayed. Turn this off under Settings → Display preferences. Our own outbound click tracking is unaffected.

Optional secret: `IMAGE_PROXY_SECRET` signs image proxy URLs. When it's unset, a key is generated once and kept in the AuthDO. Rotating it only makes open messages re-sign their images on the next read.

**HSTS**: the Worker and `public/_headers` (for static assets, which the Worker never sees) both send `Strict-Transport-Security: max-age=31536000; includeSubDomains`. If the zone's own HSTS setting (SSL/TLS → Edge Certificates) is on, Cloudflare replaces that header on every response. Turn on **Include subdomains** there, or turn zone HSTS off.

## Authorization

The built-in sign-in decides *who* gets in. Grants decide *what they can reach*. In password mode enforcement is always on:

- **Administrators** are the owner, every address in `ADMIN_EMAILS`, and anyone holding a grant with `role: "admin"`. They reach every mailbox. `ADMIN_EMAILS` lives in configuration rather than beside the grants it protects, so a bad grant cannot lock those addresses out.
- Everyone else is a **member** and reaches only the mailboxes granted to them. No grant means no access. Accepting an invite writes the grant chosen when the invite was created.
- Manage grants at **Settings → Access**, or via `GET /api/v1/access`, `PUT /api/v1/access`, `DELETE /api/v1/access/{kind}/{id}`. Grants are keyed by email address.

Every way into a mailbox is covered by the same rule:

| Surface | Where it is enforced |
| --- | --- |
| REST API | `requireMailbox` decides *whether*, `requireCapability` decides *how far* — mounted as path middleware, so a route added under an already-gated path inherits its gate |
| Mailbox list, person views | Narrowed to what the caller may see, so a member never sees an address they cannot open |
| MCP (`/mcp`) | The principal is handed to the agent as props by the Worker, never by the client; `list_mailboxes` is filtered, and `verifyMailbox` takes the capability each tool needs as a required argument so a new tool cannot inherit read-only authority by omission |
| Agent (`/agents/*`) | The instance is addressed by mailbox name, so the name is authorized before routing. The socket also requires `draft`, because every tool the agent has writes a draft or files mail and HTTP middleware cannot see individual messages once the socket is open |
| Sequence enrollment | `fromAddress` is checked, because the cron dispatcher sends it later with no caller attached |

### Per-mailbox roles

Reaching a mailbox is not the same as having authority over all of it. Granting
someone a shared `support@` inbox should let them answer mail, not rewrite its
forwarding address to one they control. So a grant carries a role:

| Role | May |
| --- | --- |
| `viewer` | Read only |
| `agent` | Read, draft, reply *on behalf of* the mailbox, file mail, move to Trash |
| `manager` | The above plus send *as* the mailbox, empty the Trash, manage rules and blocking |
| `owner` | Everything, including identity, signatures, forwarding, the agent prompt, and handing the mailbox to somebody else |

The vocabulary is borrowed from [Exchange mailbox permissions](https://learn.microsoft.com/en-us/exchange/recipients/mailbox-permissions)
(`FullAccess` / `Send As` / `Send on Behalf`) and [Gmail delegation](https://support.google.com/mail/answer/138350),
so a grant means what an operator expects. The two send capabilities differ in
attribution rather than in power: `sendOnBehalf` emits an RFC 5322 `Sender:`
header naming the person who actually sent it, which Outlook renders as
"<sender> on behalf of <mailbox>"; `sendAs` deliberately emits nothing, so the
message is indistinguishable from one the mailbox owner sent. Where a principal
holds both, Send As wins — the same precedence Exchange applies.

A grant can also add or remove individual capabilities on top of a role, for the
cases a preset cannot express — giving one agent `sendAs`, or taking
`deletePermanently` off a manager. Revocations are applied last, so a record that
contradicts itself resolves the restrictive way.

**A bare mailbox address in a grant means full access.** Grants written before
roles existed list plain addresses, and reading them as anything narrower would
silently revoke authority people are relying on. Narrowing is opt-in per mailbox,
and a full-access entry is still stored as a plain string so enabling this does
not rewrite every existing record. `GET /api/v1/me` reports the expanded
capability list per mailbox, and `GET /api/v1/access` serves the role vocabulary
the Worker actually enforces so the UI cannot offer a role that would be rejected
on save.

Administrator-only: creating and deleting mailboxes, branding, and instance-wide
grant management. Deleting a mailbox also strips it from every grant that named
it, so re-creating the address later does not silently restore access.

### Delegating your own mailbox

`PUT /api/v1/access` is admin-only for a structural reason: a grant record is keyed
by *grantee* and lists every mailbox they can reach, so writing one wholesale is
authority over the whole deployment. On its own that made the most ordinary
delegation there is impossible — the person whose mailbox it is could not give their
own assistant access without an administrator doing it for them, which is not how
either product this vocabulary comes from behaves.

So `owner` carries a `manageDelegates` capability, and a second set of routes is
scoped to one mailbox:

| Route | Who |
| --- | --- |
| `GET /api/v1/mailboxes/{id}/delegates` | Whoever holds `manageDelegates` there |
| `PUT /api/v1/mailboxes/{id}/delegates` | Same — grant one principal, or change their role |
| `DELETE /api/v1/mailboxes/{id}/delegates/{kind}/{principal}` | Same — revoke |

Available in the UI at **that mailbox's settings → Who else can use this mailbox**.

These are scoped by construction rather than by checking. They read and write
exactly one entry of one grant — the mailbox in the path — so:

- an owner cannot touch another mailbox's entry even by asking, and a delegate who
  holds mailboxes from other owners keeps those untouched;
- the grant's own role is pinned to `member`, so this can never be a promotion
  route;
- reading the list returns only this mailbox's entry for each delegate, because the
  other mailboxes in someone's grant are not the owner's to see;
- `manageDelegates` belongs to `owner` alone, so an agent or manager on a shared
  inbox cannot re-delegate it — Gmail's rule that a delegate cannot re-delegate;
- an existing administrator is refused rather than given an entry, since their
  reach comes from their role and an entry would change nothing while reading in
  the UI like a demotion.

Administrators reach every mailbox without an entry, so the list names them
explicitly: a short list would otherwise imply nobody else can get in.

### Access log

Delegated access without a record of its use is half a feature. Once someone other
than the owner can send from a mailbox, the message carries the *mailbox's*
address, so "who sent that as us" is not answerable from the mail — and a deleted
message leaves nothing at all.

Every entry is classified by the actor's relationship to the mailbox — `owner`,
`delegate`, `admin` or `system` — mirroring how
[Exchange audits mailbox access](https://learn.microsoft.com/en-us/purview/audit-mailboxes)
by sign-in type. That is the distinction that makes the log answerable: the same
person is an owner on their own mail and a delegate on the shared inbox, and only
the second needs explaining.

Recorded: sends (with the attribution used), deletions, destructions, settings
writes, mailbox creation and deletion, and every grant change. Reads are not — a
mail client reads constantly, so recording every message opened would bury the
entries an operator is looking for and cost a write per message view. Neither
subjects, bodies, nor the forwarding address are stored: a log that quoted mail
would be a second copy of the mailbox, readable by whoever can read the log.

| Scope | Where | Who can read it |
| --- | --- | --- |
| Deployment | **Settings → Access log**, `GET /api/v1/access/audit` | Administrators |
| One mailbox | `GET /api/v1/mailboxes/{id}/audit` | Whoever holds `manageSettings` on it — an agent works in a shared inbox without seeing who else has |

Entries are one R2 object each under `audit/{mailbox|_instance}/`, keyed by an
*inverted* timestamp so R2's own key order is newest-first. Reading a page is
therefore one list of exactly the rows returned rather than a scan, which is what
keeps the log usable as it grows. Append-only by construction, so two concurrent
writers cannot lose each other's entry, and neither a failed write nor an
unavailable `ExecutionContext` can fail the action being recorded — a logging
outage must not become a mail outage. Deleting a mailbox destroys its log but
keeps the deletion itself in the deployment scope, so a re-created address does
not inherit history from its predecessor.

## Password reset by email

"Forgot password?" on the sign-in page sends a reset link from `AUTH_EMAIL_FROM` (or `no-reply@<first domain>`) through the same `EMAIL` binding the mailboxes use. It is sent directly, not from a mailbox: it is not stored in any Sent folder, does not count against a mailbox's outbound quota, and is not tracked.

What Cloudflare requires ([Email Service docs](https://developers.cloudflare.com/email-service/platform/limits/), [pricing](https://developers.cloudflare.com/email-service/platform/pricing/)):

- The sender address must be on a domain onboarded to Email Service sending (Compute → Email Service → Email Sending, which adds the SPF/DKIM/DMARC records). A `no-reply@` address on that domain needs no mailbox.
- Until a sending domain is onboarded, Email Service only delivers to **verified destination addresses** in your Cloudflare account. Sending to arbitrary recipients needs an onboarded domain and the Workers Paid plan (sends to verified destinations are free and do not count against quotas).
- New accounts start with a conservative daily sending quota that grows with reputation. A failed send is logged (`[auth] Failed to send a password reset email`) and is not reported to the requester, by design.

There is no separate on/off switch: any deployment with `DOMAINS` (or `AUTH_EMAIL_FROM`) and the `EMAIL` binding offers the form. If its domain is not onboarded for sending, requests still get the generic 202 but nothing arrives; the failure appears only in the Worker logs. Admin-issued reset links keep working either way.

## Suppressions and unsubscribe

The deployment keeps one suppression list (in the AuthDO). Each entry is an address, a scope (`global`, or a single sending domain so unsubscribing from one product doesn't silence the others), a reason (`unsubscribed`, `hard_bounce`, `complaint`, `manual`), a source and a timestamp.

Every outbound message passes one pre-send gate (`workers/lib/pre-send.ts`): Cloudflare's per-message limits, the mailbox's send caps, the spam-rate circuit breaker, and the suppression list. `sendEmail` will not run without the gate's clearance, and a test enumerates every send path. How suppressions apply depends on the kind of mail:

| Kind | Paths | Blocked by |
| --- | --- | --- |
| Bulk | Sequence steps, template sends (REST `POST /mailboxes/:id/template-sends` and MCP `send_template`), `POST /emails` with `transactional: false` or `list: true` | Every suppression. A suppressed recipient is dropped (a sequence enrollment is cancelled); no To left is a 422. |
| Transactional | The composer (including scheduled and undo-send), replies and forwards, `POST /emails` (default), agent and MCP `send_email`/`send_reply`/`forward_email` | `hard_bounce`, `complaint` and `manual` entries. An `unsubscribed` address still gets one-to-one mail, and the response lists it in `suppression_warnings`; the composer shows a chip. |
| Automated | Vacation auto-reply, automatic forwarding | Every suppression. |
| System | Password reset | Never filtered. |

Someone who unsubscribed from a drip campaign and then writes to support still gets an answer. Someone who reported you as spam does not.

How it fills up:

- Sequence mail, template sends and single-recipient bulk API sends carry RFC 8058 headers: `List-Unsubscribe: <https://<host>/u/<token>>, <mailto:<mailbox>?subject=unsubscribe>` and `List-Unsubscribe-Post: List-Unsubscribe=One-Click`. They also get a small footer unless the template places `{{unsubscribe_url}}` itself, or `UNSUBSCRIBE_FOOTER=off` is set.
- `/u/:token` is public. GET shows a confirmation page and records nothing, so link scanners can't unsubscribe anyone. POST (the button, or a provider's one-click request) suppresses the address for that sending domain and stops its sequences. The token is HMAC-signed, and the path is exempt from the CSRF guard because it reads no cookie.
- A reply to the mailto link with the subject `unsubscribe` does the same.
- Permanent, address-level bounces (DSN 5.1.x and 5.2.1 for a message the mailbox really sent, and reconciler verdicts such as `user_unknown`) add a global `hard_bounce` and stop sequences. Policy rejections (5.7.x) and full mailboxes don't.
- When Email Service refuses a send with `E_RECIPIENT_SUPPRESSED`, the address is mirrored locally as a `hard_bounce`.
- Spam complaints become a permanent `complaint` entry for the sending domain and stop that domain's sequences. They arrive three ways: feedback-loop reports (ARF, `multipart/report; report-type=feedback-report`) sent to a mailbox, which only count when they name a message that mailbox really sent to that recipient; `complained` verdicts from the delivery reconciler; and, hourly, Cloudflare's own `complaint` suppressions (`CF_ANALYTICS_TOKEN`). A complaint for an address that had only unsubscribed upgrades the entry.

Bulk mail also carries `List-Id: <slug.domain>` (the template slug, or the sequence name), which Gmail uses to group feedback per stream.

**Unsubscribe processing time.** Gmail and Yahoo require unsubscribes to be honoured within 48 hours. Ours take effect at once: the one-click `POST /u/:token` (no session, exempt from CSRF, mounted before authentication) writes the suppression before it answers 200, and the next send to the address is refused. If the write fails it answers 503 so the provider retries, rather than claiming success.

### Spam-rate circuit breaker

Hourly (on the cron), the app computes each sending domain's spam complaint rate over the last 7 days: complaints ÷ delivered, from the local delivery ledger and, when `CF_ANALYTICS_TOKEN` is set, Cloudflare's `emailComplaintsAdaptiveGroups` and `emailSendingAdaptiveGroups` plus the account reputation status. The worse of the two wins. Below 100 delivered messages the rate is not acted on.

- **Above 0.1%:** a warning banner across the app and a `deliverability.warning` webhook.
- **Above 0.3%** (the Gmail and Yahoo limit), or Cloudflare reporting the account `at_risk`: bulk sends from that domain (sequences, template sends, `transactional:false`) pause. Sequence steps wait; template and bulk API sends answer 423 `bulk_paused`. Transactional and one-to-one mail continue.
- **Resume:** an administrator resumes from Analytics → Spam complaints or Settings → Domains, or `POST /api/v1/sending-health/:domain/resume`. It is audited (`sending.resume`). The breaker does not re-pause for 24 hours, since the 7-day window still holds the complaints that tripped it.

`GET /api/v1/sending-health` lists every domain's rate, level and pause state; `POST /api/v1/sending-health/evaluate` runs it now; `POST /api/v1/sending-health/:domain/pause` pauses by hand.

Sequences also stop on reply: an inbound message from someone enrolled in a sequence sent from that mailbox cancels the enrollment. Auto-replies don't count.

Manage the list at Settings → Suppressions (admins), through `/api/v1/suppressions` (`GET ?q=&scope=&reason=&limit=&offset=`; `POST {address, scope?, reason?}` or `{entries: [...]}`; `POST /import` with a CSV body or `{csv}`; `DELETE /:id`; `POST /check {addresses, from?}`), or with `cloudmail suppression list|add|remove|import`. Browsing the list and changing it need an admin; any signed-in user can check specific addresses with `POST /check` before sending.

Optional secret: `UNSUBSCRIBE_SECRET` signs the unsubscribe tokens. When it's unset, a key is generated once and kept in the AuthDO. Rotating it breaks every unsubscribe link already sent.

## Open and click tracking

Every message you send gets a 1×1 open pixel and wrapped links, unless the mailbox turns them off (Settings → Tracking). This covers the composer (including undo-send and scheduled sends), replies and forwards, `POST /emails`, template sends, sequences, and the agent/MCP send tools.

- **Not tracked:** vacation auto-replies, automatic forwarding of received mail, password-reset and system mail, and plain-text messages.
- **Your copy stays clean.** Only the recipient's copy carries the pixel and rewritten links. Sent shows the message as you wrote it, and the reading pane never loads one of the app's own pixels, even one quoted back in a reply.
- **Self-opens are ignored.** If a pixel or link request carries a session cookie for someone who can read the mailbox, it isn't counted.
- **Opened is not read.** A pixel load means the image was fetched. Apple Mail Privacy Protection fetches it ahead of time, and the Gmail, Yahoo and Outlook proxies fetch it when the message renders. Each open records the user agent and, when one is recognised, which proxy fetched it. The UI then says "likely via a mail-privacy proxy".
- **One pixel per message.** A message to several To/Cc/Bcc recipients is one MIME body, so its opens and clicks are counted for the message and not for any one recipient. Template sends and sequences send one message per recipient, so those are counted per person.

The Sent list shows a status per message: a clock while sending, ✓ sent, ✓✓ delivered, ✓✓ plus an eye once opened, and a link icon once clicked. The REST list and get responses carry `opened_at`, `last_opened_at`, `open_count`, `open_proxy_count`, `clicked_at` and `click_count`. MCP `list_emails` and `get_email` add an `engagement` object for sent mail, and `cloudmail mail list --folder sent` adds a status column. Tracking URLs use the request's origin. Cron and scheduled sends use the origin captured at queue time, then `APP_URL`, then the origin recorded from signed-in requests; with none of those they go out untracked and without an unsubscribe link, and the Worker logs one warning.

## Privacy and data controls

The defaults are unchanged for existing deployments: tracking stays on, no disclosure line is added, and nothing is deleted except what Trash already cleared after 30 days. The operator is responsible for having a lawful basis for tracking recipients and for the wording of the privacy notice. Have both reviewed by counsel; nothing here is legal advice.

**Tracking controls.**
- **Per mailbox:** mailbox Settings → Tracking & privacy has switches for open, click and attachment tracking. The API is `GET`/`PATCH /api/v1/mailboxes/:id/settings/tracking`, and changing it needs `manageSettings`.
- **Per message:** the composer's "Don't track this message" switch sends that message without a pixel or wrapped links. The API equivalent is `"track": false` on `POST /emails`, scheduled sends and template sends; for the CLI it's `cloudmail mail send --no-track`, and the MCP send, reply, forward and schedule tools take `track: false`. `track: true` can't turn tracking on for a mailbox that has it off.
- **Recipient opt-out:** the unsubscribe page (`/u/:token`) has an "Also stop tracking my opens and clicks" box. Ticking it records the address for the sending domain, and later mail from that domain to that address goes out untracked. When a message has several recipients and any of them opted out, the whole message is untracked. If the lookup fails, the message is sent untracked. The RFC 8058 one-click unsubscribe never sets the opt-out, because mail clients send it without asking the person.
- **Disclosure line:** an optional line, "This message may track opens and clicks." or your own text (300 characters at most), added to the end of tracked mail. It's off by default and set per mailbox in the same settings section.
- **New mailboxes:** setup asks whether new mailboxes start with tracking on (the default) or off. Admins can change this later under Settings → Privacy & retention. Existing mailboxes keep their own setting.

**Privacy notice.** `/privacy` is a public page built from Settings → Privacy & retention. It covers the controller and contact, the Grievance Officer, what's processed (including tracking and AI on Workers AI), the retention periods actually enforced, and users' rights. Sign-in, the unsubscribe page and the account menu link to it. Fill in the controller and Grievance Officer before you go live; the page says "not yet published" until you do. The API is `GET /api/v1/privacy`, with `PUT` for admins.

**Retention.** A daily pass, driven by the 5-minute cron, deletes:

| Data | Default | Bounds |
| --- | --- | --- |
| Open, click and download events | 13 months (395 days) | 1 to 3650 days |
| Delivery events (sent, delivered, bounced) | 13 months | 1 to 3650 days |
| AI assistant chat | 90 days | 1 to 3650 days |
| Audit log (R2 `audit/`) | 1 year | 365 to 3650 days (DPDP Rule 6 floor) |
| Trash | 30 days | 1 to 365 days |

The pass is bounded so it never runs long. Each cron run handles 25 mailboxes and 1000 audit entries, and each mailbox deletes 500 events per batch, continuing by alarm until it's done. Counts are logged as `retention:`. A row exactly at the cutoff is kept.

**Export and delete (Settings → Account & security → Your data).**
- **Export my data** builds a zip in R2 in the background. It contains `account.json` (profile, sessions, API token and passkey metadata, but never secrets or hashes; connected apps, mailbox access and settings) plus one `.mbox` file per mailbox the user owns, or every mailbox for an admin. The download link is signed, works only for the signed-in user, and expires after 24 hours, when the file is deleted. Starting an export needs a recent sign-in.
- **Delete my account** needs a password or passkey confirmation within the last 15 minutes. It immediately signs the user out everywhere and revokes their API tokens, connected apps and reset links. The account, its grant and its exports are purged after a 7-day grace period, and signing in during that time and choosing "Keep my account" cancels it. Mailboxes are never deleted with an account: they stay with the deployment, reachable only by administrators, who can give them to someone else or delete them.
  - What's purged: the account row, the user's access grant and their exports. No mailbox is deleted, including ones only this user could reach; the response's `mailboxesKept` lists those so an administrator can reassign or delete them.
  - The owner can't delete their own account, because the deployment always has exactly one owner. To retire the deployment, delete it in Cloudflare instead.
  - The API is `GET`/`POST /api/v1/account/exports`, `DELETE /api/v1/account` and `POST /api/v1/account/deletion/cancel`. These routes need a browser session; API tokens can't use them.

No new secrets are needed. Export links are signed with a key derived from `UNSUBSCRIBE_SECRET` (or its generated fallback), so rotating that secret also invalidates outstanding export links.

If you suspect a breach, follow [docs/security/breach-runbook.md](security/breach-runbook.md).

## Follow-up reminders

"Remind me if no reply" on sent mail. Pick 1 day, 3 days, 1 week, Auto, a custom time or Off from the bell beside Send. If nobody else writes into the thread by then, the message returns to the Inbox unread with a **Follow up** label, and **Sent → Awaiting reply** lists every reminder by due date.

- **Cancelled by a reply.** Any inbound message in the thread ends the reminder. Out-of-office replies, bounces, list mail and Spam don't count. Replying again yourself restarts the same clock. Dismissing a fired reminder puts the message back where it was.
- **Auto** runs a small Workers AI yes/no classifier (`@cf/meta/llama-4-scout-17b-16e-instruct`) on your text with quoted history stripped. It sets a 3-day reminder only when the message asks a question or requests an action. If the model fails, no reminder is set.
- **Per mailbox** (Settings → Follow-up reminders): the default for new messages (off, 3 days or auto), and an optional nudge draft written by the agent when a reminder fires. The draft goes to Drafts and is never sent automatically.
- **API:** send bodies take `followup: {mode: "off"|"manual"|"auto", delay_seconds?|at?}`. Omit it to use the mailbox default. The routes are `GET /mailboxes/:id/followups`, `POST /emails/:id/followup` and `POST /emails/:id/followup/cancel`. MCP adds `list_awaiting_reply` and `set_followup`. The CLI is `cloudmail followup list|set|cancel`.

Reminders share the mailbox's one Durable Object alarm with snoozes and scheduled sends.

## Importing mail

Settings → Import brings old mail into a mailbox, from a file or from an IMAP account.

- **Files:** an `.mbox` (Google Takeout's Mail export is one), a `.zip` of `.eml` files, or a single `.eml`, up to 50 GB. The browser or CLI uploads it to R2 in parts (R2 multipart, through the Worker, so no S3 credentials are needed), and the mailbox's Durable Object alarm imports it in bounded batches.
- **IMAP:** host, username and an app password. The import connects with TLS on port 993 only, and opens folders read-only (`EXAMINE`, `BODY.PEEK[]`), so nothing on the old account changes. Private, loopback, link-local and metadata hosts are refused by the same guard webhook URLs use. The password is encrypted with a key derived from `AUTH_SECRET` (AES-GCM, bound to the job) and stored in the AuthDO. It is deleted when the import completes, fails or is cancelled.
- **What is kept:** the original Date and Message-ID, threading by Message-ID (no subject guessing for old mail), read and starred state, attachments, and Gmail labels from `X-Gmail-Labels`: Inbox, Sent, Spam and Trash become folders, user labels and categories become labels, and drafts get a Drafts label in Archive. IMAP folders map the same way, and `[Gmail]/All Mail` is read last, so a message seen in a labelled folder first keeps that label.
- **Deduplicated** by Message-ID, or by content hash when there is none, across every folder including Sent. Re-running an import adds nothing.
- **No side effects.** Imported rows are flagged `imported`. They skip the inbound pipeline: no forwarding, auto-replies, webhooks, realtime events, desktop notifications, triage, follow-ups, sequence stops or bounce handling. They also don't count against the send cap or in analytics. The one-off summary backfill may still summarise the newest conversations within the usual daily cap.
- **Resumable.** The cursor (byte offset, zip entry, or per-folder UID) is saved after every message. An interrupted run picks up where it stopped. Pause, resume and cancel are in the UI, the API and the CLI. Messages over 25 MB are counted as skipped.
- **API:** `POST /mailboxes/:id/imports` (honours `Idempotency-Key`), `PUT /imports/:id/parts/:n`, `POST /imports/:id/complete|pause|resume|cancel`, and `GET /imports` and `GET /imports/:id` for progress. Writes need `manageSettings`. There is no MCP tool: agents do not start imports.
- **CLI:** `cloudmail import mbox <file> --mailbox you@example.com` streams the file in 5 MiB parts. `cloudmail import imap --host … --user …` reads the password from a hidden prompt or `--password-stdin`. `cloudmail import status [id] [--wait]` shows progress.

There is no Gmail API import yet. The next step is an OAuth import behind an operator's own `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET`. Until then, use Takeout or IMAP with an app password.

## AI summaries and the daily brief

Every conversation gets a one-line AI summary (at most 120 characters) and 3 bullets, like Gmail's summary card. The message list shows the one-liner in place of the snippet, marked with a sparkle. The reader shows a collapsible "Summary" card at the top with the bullets, which cover the whole thread so far. A message with only 2 real points shows 2; nothing is invented to fill the third. Messages with almost no text (under about 20 characters) get none. A conversation without bullets yet shows a **Summarize** button that generates them on demand, within the daily cap.

- **When:** in the background, a few seconds after mail is received or sent, from a per-mailbox queue drained by the mailbox Durable Object's alarm. A summary is only regenerated when the conversation's message count changes. The newest 200 conversations of an existing mailbox are backfilled once, under the same cap.
- **Models:** Workers AI through the existing `AI` binding. One call to `@cf/meta/llama-4-scout-17b-16e-instruct` in JSON mode returns `{line, bullets}`. If JSON mode fails, the call is retried once as plain text. Set the optional `SUMMARY_MODEL` var to use another model; pick one that supports JSON mode. Input is cut down first: quoted replies, signatures and markup are stripped, each message is truncated, and the whole thread is capped at about 6,000 characters.
- **Safety:** Spam and Trash are never summarised. The prompt-injection scanner runs on exactly the text the summariser would see. If it trips, the stored summary is "Summary unavailable: message contains instructions aimed at AI". Summaries are display text and are rendered as plain text only.
- **Cost:** one model call per summary (plus the small injection scan), and the per-mailbox daily cap (default 300) counts each one, whether it comes from live mail, the backfill or the Summarize button. Bulk or automated mail (`List-Id`, `List-Unsubscribe`, `Precedence: bulk`, `Auto-Submitted`, `noreply` senders) is summarised by default. Admins can switch it off (`bulkSummaries`; the old `bulkOneLiners` name is still accepted), switch summaries off entirely, and change the cap. These live at Settings → AI assistant, or `GET`/`PUT /api/v1/ai/settings`.

Each user can turn list summaries off, and can turn on a **daily brief** (off by default) at a local time and time zone (default 07:00). At that time a per-user Durable Object alarm builds a brief across every mailbox the user can read now. It covers new mail since the previous brief grouped by importance, conversations that need a reply, sent mail still waiting on others, and top senders. The alarm is DST-aware: 07:00 stays 07:00 local. The brief shows as a dismissible "Today" card at the top of the inbox. It starts as one line with the counts (new, to reply, waiting); opening it, or pressing a count, shows that list, and the choice is remembered on the device. It can also be emailed to you from the `AUTH_EMAIL_FROM` sender (off by default).

"Waiting on others" lists pending and fired follow-up reminders first (see [Follow-up reminders](#follow-up-reminders)). It then fills in conversations whose latest message is one you sent, between 1 and 14 days old, skipping any the reminder feature has already marked replied or dismissed.

API: `GET /api/v1/mailboxes/:mailboxId/threads/:threadId/summary` (and `POST …/summary/refresh`, `POST …/summary/generate`), `GET`/`PUT /api/v1/me/assistant`, `GET /api/v1/me/brief`, `POST /api/v1/me/brief/generate` and `POST /api/v1/me/brief/:briefId/dismiss`. In MCP, `get_thread` returns `summary`, `list_emails` rows carry `summary_line`, and `get_daily_brief` builds a brief live.

New binding: the `ASSISTANT` Durable Object (`AssistantDO`, migration `v6`). `wrangler deploy` creates it, so there is nothing to provision. Local development has no Workers AI, so set `LOCAL_AI_MOCK=1` in a local wrangler config to get deterministic stand-in summaries. A production build ignores that variable.

## AI labels, split inbox and the Screener

Off by default. Turn them on per mailbox in **Settings → AI triage**.

- **Auto-labels.** A label with a prompt ("Customer bug reports") is applied to new mail it fits. Presets for founders can be switched on individually: Customers, Billing, Investors, Vendors, Notifications, Newsletters and Cold outreach. One Workers AI JSON-mode call (`@cf/meta/llama-3.3-70b-instruct-fp8-fast`) per message classifies against every active prompt, after the existing injection scanner. The email is passed as fenced, untrusted data, and the model can only pick from your labels.
- **Labels that move mail.** A label can file its matches in a folder: the Spam preset in Spam, Cold outreach in Sales pitch. An AI label moves a message only when the model says it is sure, and never when the sender is someone the mailbox has written to, is on the allowlist, or is replying in a conversation the mailbox took part in, nor when it comes from the mailbox's own domain and passed sender authentication (your own product's notifications). Those messages get the label and stay where they are. A label applied from headers alone (see below) moves its matches without asking the model.
- **What runs first.** Rules win: a message a rule labelled is left alone. Spam and Trash are never touched. `List-Id` / `List-Unsubscribe`, `Auto-Submitted`, no-reply senders and known billing senders (Stripe, Paddle and others) are labelled Newsletters, Notifications or Billing from headers alone, with no model call.
- **When.** New mail is queued and classified by the mailbox alarm, in the same job that refreshes thread summaries. Screened mail isn't summarised until you say Yes.
- **Cost.** Each message costs 2 AI calls (scan plus classify), counted against a per-mailbox daily cap (default 200, UTC day). Past the cap, mail is still delivered, just not labelled. **Label recent mail** backfills the last 14 days: at most the newest 300 messages, 25 per step, within the same cap.
- **Split inbox.** Mark a label **Tab** and it becomes a tab above the Inbox. Primary is everything not carrying a tab label. Tabs are saved searches on `label:` (`GET /mailboxes/:id/inbox-tabs`). **Skip the Inbox** files matches straight to Archive.
- **Learning.** Removing an AI label, or pulling an auto-archived message back to the Inbox, records a correction. The newest 8 of the last 50 become examples in the prompt.
- **Screener** (`screener: unknown_only`). Mail from someone you have never written to, outside a known thread and not on the allowlist, waits in **Inbox → Screener**, grouped by sender with an optional AI guess ("Looks like cold sales (high)"). The domain's own mailboxes, bounces, and automated mail that already has a preset tab are never screened. **Yes** allowlists the sender and moves their mail to the Inbox. **No** blocklists them and moves it to Spam or Trash.
- **API:** `GET /mailboxes/:id/label-prompts`, `PUT /labels/:labelId/prompt`, `PUT /triage/presets/:key`, `POST /triage/backfill`, `GET /screener`, `POST /screener/:sender`. MCP adds `list_label_prompts`, `set_label_prompt`, `list_screener` and `screen_sender`. `get_email` now carries `labels[]` with each label's `source` (`ai`, `heuristic`, `rule`). The CLI is `cloudmail label prompt list|set|clear|preset|backfill` and `cloudmail screener list|allow|block`. In the command palette, use **Screener** (`g` then `s`) and **AI labels and Screener**.

## Usage and cost

**Analytics → Usage** (admins) shows this month's Cloudflare bill in one place, projected to month end at the same daily rate:

- **Email Service:** sends this month against the 3,000 included on Workers Paid, then $0.35 per 1,000. With `CF_ANALYTICS_TOKEN` this is Cloudflare's account-wide count (per recipient, as billed); without it, this app's own sent messages.
- **Workers AI:** this app's calls per feature (summaries, triage, follow-up check, agent drafts, draft checks, injection scan), counted locally in the AuthDO, plus Cloudflare's neuron count for the account (10,000 a day free, then $0.011 per 1,000). Neurons are account-wide: other Workers' AI use is included.
- **R2 storage** for the bucket (`R2_BUCKET_NAME`, default the Worker name, `cloudmail`), this Worker's **Durable Object requests**, and the daily send **quota**.
- Each mailbox's AI triage cap and send caps, read-only, linking to the mailbox settings that edit them.
- A **budget alert**: set a monthly USD threshold for AI and for email. Past it, the tab shows a banner and a `usage.budget_exceeded` webhook fires once per month per kind.

API: `GET /api/v1/usage`, `PUT /api/v1/usage/budget` (admin). Cloudflare numbers need `CF_ANALYTICS_TOKEN` with Account Analytics Read and are cached for 5 minutes.

## AI model routing

Every model call goes through one router, `workers/lib/ai-router.ts`. Each call site names a role: `agent_chat`, `auto_draft`, `nudge`, `summary`, `triage`, `followup_classifier`, `injection_scanner`, `draft_verifier`, `embeddings`, `ask_answer`, `daily_brief` or `compose_assist`. The router turns the role into a model, applies a per-role timeout, and counts the call once for the Usage tab. A test fails the build if any other file calls `env.AI.run` or builds a model itself.

- **Models.** With no config, each role uses the Workers AI model listed in `WORKERS_AI_DEFAULTS` (`shared/workers-ai.ts`), the same models as before the router. An administrator can pick another Workers AI model per role (see below).
- **Timeouts.** The classifier, injection scan and triage get 15 s. Summaries get 25 s, embeddings 15 s and Ask 45 s. The agent panel gets an idle timeout between streamed chunks. A timeout counts as a failure: the scanner fails closed, summaries stay queued, and triage leaves the labels off.
- **Alarm budget.** The post-ingest alarm (triage, push, summaries, semantic indexing) stops starting AI work after about 25 s of wall time and re-arms for whatever is left.
- **Provider config.** Settings → AI providers writes R2 `ai/providers.json` (schema: `shared/ai-providers.ts`). With no file, or no active provider, behaviour is unchanged.
- **Injection scanner.** `@cf/cloudflare/clef-2` is a decision model: it answers two fixed questions about the text with a probability each. A text over 60,000 bytes is checked in up to three parts; a longer one counts as not checked. When the model can't be reached, `@cf/meta/llama-4-scout-17b-16e-instruct` stands in with a yes/no prompt, and Settings → System status says so. It finds much less, so MCP sends that follow such a read are held for approval. When the model fails on one text only, that text counts as not checked. Text that nothing could check counts as suspicious.
- **Circuit breaker** (gateway calls only). After 5 consecutive failures, or one 401/403, the router pauses that provider for 5 minutes, then lets one trial call through. Each isolate keeps its own state. The isolate that opens the breaker also writes `ai/breaker/<provider>.json` to R2, and other isolates check that file at most every 30 s. The file also holds why the last call failed (a kind and an HTTP status, never the gateway's text). It stays until a call succeeds, and saving a change to the provider makes it void.
- **When a gateway fails.** Settings → AI providers shows that reason next to the gateway. Settings → System status shows it too; while calls aren't paused, it asks the gateway itself, with one tiny fixed prompt per model in use, and names the features that stopped. With the fallback on, a failed call is made again on Workers AI, except for agent chat, auto-draft, the follow-up nudge and embeddings. The assistant says why it can't answer.

## Workers AI models (the built-in provider)

Settings → AI providers always lists **Cloudflare Workers AI** as the built-in provider. It is marked Active whenever no gateway is, and a line at the top says where AI runs ("All AI runs on Cloudflare Workers AI", or the gateway's name) plus the exceptions. Each provider card shows this month's model calls from the router's counters.

The built-in card has one row per role, with its model and a picker fed by Cloudflare's live catalogue:
- **Task filter.** Embeddings only offers Text Embeddings models; every other role offers Text Generation models. You can also enter a custom `@cf/…` id. **Reset** goes back to the default.
- **Badges.** Tools (function calling), JSON mode, reasoning, vision, context window and price per million tokens, from the catalogue. Tested values come from **Test**, which sends a text, a JSON-mode and a tool-call request (or one embedding) to that model and records the result.
- **Checks.** The same rules as gateway picks. Agent chat and auto-draft need function calling. Triage needs JSON mode that is either documented or tested: Cloudflare's catalogue doesn't list JSON mode, so for function-calling models it is only inferred until Test passes. A refused pick says why.
- **Prompt-injection scanner.** The default is made for this check. Any other text model you pick is asked with a yes/no prompt, and finds less.
- **Embeddings.** Only models that return 1024-dimension vectors (the search index's size) are accepted. Even a same-size model maps text differently, so a change needs confirmation. Each mailbox then notices the new model on its next semantic run, queues its old vectors for deletion and re-embeds its indexed mail in the background, under the daily embedding cap. Full-text search keeps working while that runs. A mailbox that hasn't switched yet is searched with full-text only, so a query is never compared with another model's vectors. A temporary Workers AI fallback for a failing gateway never triggers a re-index. Models of another size are refused instead of re-creating the Vectorize index.
- **Retiring models.** When a role's model is no longer in Cloudflare's catalogue, the row shows "Not in Cloudflare's current catalogue — may be retired" and suggests the nearest newer listed model. Nothing switches automatically. A retired model fails every call (Workers AI error 5028), so pick a listed one.

The picks are stored additively in `ai/providers.json` as `workersAi.models` and apply wherever a role runs on Workers AI: no active gateway, the embeddings exception, or fallback. Precedence for summaries is: the pick, then the `SUMMARY_MODEL` var, then the default.

The catalogue comes from `GET /accounts/{account}/ai/models/search` using `CF_ANALYTICS_TOKEN`, which needs **Workers AI Read**. The account is taken from `CF_ACCOUNT_ID`, or else from the first zone. It is cached for an hour. Without the token or the permission, the page uses a short built-in list and says why.

CLI:

```sh
cloudmail ai status                         # where AI runs, each role's model, calls this month
cloudmail ai models list --task text        # or --task embeddings
cloudmail ai route agent_chat @cf/openai/gpt-oss-120b --provider workers-ai
cloudmail ai route summary --reset --provider workers-ai
cloudmail ai route embeddings @cf/baai/bge-large-en-v1.5 --provider workers-ai --confirm-reindex
```

API: `GET /api/v1/ai/providers` (now with `workersAi`, `status` and `usage`), `GET /api/v1/ai/providers/workers-ai/models?task=`, `PATCH /api/v1/ai/providers/workers-ai/routing`, `POST /api/v1/ai/providers/workers-ai/test`. These are admin-only. Changing models needs a signed-in person and is written to the audit log.

## Bring your own AI gateway

An administrator can send every AI feature to their own Anthropic-compatible or OpenAI-compatible gateway: Settings → AI providers (**Add provider**), or `cloudmail ai provider`. Only one provider is active at a time. Turning a gateway on lists any feature it can't serve yet and asks you to confirm. **Use built-in** on the Workers AI card switches back in one click, and your gateway stays saved.

1. **Add a provider.** Pick the wire (Anthropic Messages or OpenAI Chat Completions), paste the base URL, and choose how the token is sent: `Authorization: Bearer`, `x-api-key`, `api-key` (Azure), a custom header, or none. Extra headers are optional (up to 8; a value can be marked secret).
2. **Discover** reads the gateway's `/v1/models`, follows Anthropic's pagination, and fills in what each model can do from the list, or from a curated hints table (shown as "inferred"). OpenAI-shape lists drop image, speech and moderation models and keep embedding models.
3. **Test** sends one tiny request per check (text, JSON, a tool call, embeddings) and records the result as "tested". You can also set a capability yourself, or add a model id the list doesn't show, such as an Azure deployment name or a Cloudflare AI Gateway id.
4. **Route.** Pick a model per feature, then turn on **Active**. The page refuses a pick that doesn't meet its feature's needs, and says why: agent chat and auto-draft need tool calling that's tested or set by you, and triage needs JSON. Inferred values don't count.

With a provider active, every AI feature runs on it, with two exceptions you can choose:
- **The prompt-injection check** runs on your gateway's model unless you turn on "Prompt-injection check on Workers AI" (or run `cloudmail ai provider route --injection-check workers-ai`). Workers AI has a model made for this check, and it finds more. The text of messages is then sent to Workers AI to be checked.
- **Embeddings**, when the gateway has none (Anthropic-wire gateways have no embeddings API). You choose between "Workers AI (stated exception)" and "Semantic search off". An embedding model must return 1024-dimension vectors, the size of the search index.

If a gateway call fails, that feature pauses. Fallback to Workers AI is off unless you turn it on. The Usage tab shows calls and tokens per provider and per role, and a cost when the gateway publishes prices.

Base URL examples (the app adds `/v1` where the gateway wants it; "use base URL exactly as entered" turns that off):

| Gateway | Base URL | Wire |
|---|---|---|
| Anthropic | `https://api.anthropic.com` | Anthropic |
| OpenAI | `https://api.openai.com` | OpenAI |
| OpenRouter | `https://openrouter.ai/api` | OpenAI |
| Groq | `https://api.groq.com/openai` | OpenAI |
| Gemini (OpenAI compatibility) | `https://generativelanguage.googleapis.com/v1beta/openai` | OpenAI |
| Azure OpenAI | `https://<resource>.openai.azure.com` (auth `api-key`, deployment names as custom ids) | OpenAI |
| DeepSeek | `https://api.deepseek.com/anthropic` or `https://api.deepseek.com` | Anthropic or OpenAI |
| Cloudflare AI Gateway | `https://gateway.ai.cloudflare.com/v1/<account>/<gateway>/openai` (or `/anthropic`) | per path |
| LiteLLM, vLLM, Ollama and other proxies | the proxy's URL | usually OpenAI |

Security:
- Tokens and secret header values are encrypted at rest with AES-GCM. The key is derived from `AUTH_SECRET` under its own label, and the provider id is bound into the ciphertext. No API ever returns them; you see only the last four characters. Set `AUTH_SECRET`: without it, the key is stored in the app's own database.
- Gateway URLs must be public `https://` hosts on port 443. Private addresses, this app's own host and `*.workers.dev` are refused. The check runs again on every request, redirects are never followed, and requests can't leave the provider's base URL.
- Errors and logs carry a status and a redacted message, never the token, the request or the gateway's response body.
- Only a signed-in administrator can change providers or routing. An API token with the `admin` scope can list, discover and test, but not change anything. No MCP tool can change the AI provider.
- With a gateway active, the `/privacy` notice names its host.

## Push notifications

**Settings → Notifications** turns on Web Push per device: new mail, sends waiting in Pending approval, and follow-up reminders that come due, each with its own switch. It works with the app closed, from the installed PWA or a browser tab.

- **What notifies.** Only mail that lands in an Inbox you can read. Never Spam, the Screener, muted threads, or mail a rule or triage auto-archive filed away (when a label auto-archives, the push waits for triage, at most 5 minutes). Choose all mail, only needs-reply or VIP (threads you wrote in, high priority, VIP senders or `@domains`), or only some products, and override it per mailbox.
- **Privacy.** A notification shows the sender name and subject, end-to-end encrypted to the device (RFC 8291). **Hide message content** reduces it to "New mail in support@…". Quiet hours hold notifications in your time zone (the AI assistant's zone unless you set one), and stay right across DST.
- **Bursts.** At most one push per thread per minute, and 20 per user per 10 minutes.
- **Actions.** Archive and Mark read work from the notification. Each button carries a signed token valid for 12 hours, for that one message, action and user, usable once; your access is re-checked when it is used.
- **Installing the app.** The account menu (your initials, top right) has **Install app** in Chrome, Edge and Samsung Internet, on Android and on a computer. It opens the browser's install prompt, and the app then has its own icon and window. The browser's own menu does the same (Chrome on Android: ⋮ → Add to Home screen → Install). Installing needs a signed-in browser, since everything in the app is behind sign-in. Firefox and Safari on a Mac have no install prompt, so the item is not shown there.
- **iPhone and iPad.** Web Push needs iOS 16.4 or later and the app added to the Home Screen (Share → Add to Home Screen, which **Install app** explains), then turned on from the installed app.
- **Devices.** The page lists your devices with revoke and **Send test notification**. A device the push service reports gone (404/410) is removed automatically.

API: `GET /api/v1/push/vapid-key`, `GET`/`POST`/`DELETE /api/v1/push/subscriptions`, `GET`/`PUT /api/v1/push/preferences`, `POST /api/v1/push/test`. The service worker posts to the public `/push/action` (the token is the credential) and `/push/resubscribe` (the old subscription's auth secret is). Access-mode deployments need a path-scoped **Bypass** application for `/push`, like `/t` and `/img`.

## Semantic search and "Ask my inbox"

Search understands meaning as well as words, and you can ask questions of your mail ("when is my flight to Lisbon?") and get a short answer citing the messages it came from as `[1] [2]`, each linking to the message.

**One-time setup.** Vectorize is not auto-provisioned by `wrangler deploy`, so create the index and its metadata index once per account, **before the first deploy** that includes the `SEMANTIC_INDEX` binding in `wrangler.jsonc` (a deploy whose binding names a missing index fails):

```sh
npx wrangler vectorize create cloudmail-semantic --dimensions=1024 --metric=cosine
npx wrangler vectorize create-metadata-index cloudmail-semantic --property-name=mailbox --type=string
```

1024 is the output size of `@cf/baai/bge-m3`. Create the metadata index before any mail is indexed: Vectorize only filters on properties that were indexed when the vector was inserted. If you would rather not use the feature, delete the `vectorize` block from `wrangler.jsonc`. Everything degrades: search is keyword-only and Ask retrieves with keywords.

- **Indexing.** New mail is chunked (quotes, signatures and markup stripped, up to 6 passages of about 1,200 characters each) and embedded with `@cf/baai/bge-m3` in the same post-ingest alarm job as triage and summaries. Vectors go into Vectorize in a per-mailbox namespace with `{mailbox, thread_id, email_id, date, folder}` metadata. Spam, Trash, Drafts, Scheduled and the Screener are never indexed, and moving mail into them removes its vectors. The newest 300 conversations of an existing mailbox (up to 10 messages each) are backfilled once, lazily, when its inbox is first opened.
- **Deletes.** Every message deletion (Empty Trash, the retention sweep, a permanent delete) queues its vectors for removal through a SQLite trigger, so no path can forget. Deleting a mailbox, expiring an agent inbox or deleting an account removes all of its vectors.
- **Hybrid search.** `GET /api/v1/mailboxes/:id/search?mode=hybrid` and `GET /api/v1/search?q=&mailbox=*&product=` merge full-text and vector results by reciprocal rank fusion. Only mailboxes the caller may read are queried (grants and token mailbox allowlists apply), each in its own namespace with a `mailbox` metadata filter. Every match is re-checked against the readable set and hydrated from its own mailbox, so a vector can never surface mail from elsewhere.
- **Ask.** `POST /api/v1/ask {question, mailbox?: <address>|"*", product?}` retrieves the top passages with hybrid search and answers with the agent model. Passages are fenced as untrusted data behind the fixed safety preamble. When the mail does not answer the question the response has `insufficient: true` rather than a guess. In the UI, type a question into the search box (or start with `?`) and choose **Ask: …**. The answer appears above the results.
- **Cost.** Admins can switch it off and set a per-mailbox daily embedding cap (default 500 passages, UTC day) at Settings → AI assistant, or with `semantic` / `embedDailyCapPerMailbox` on `PUT /api/v1/ai/settings`. Usage per mailbox is at `GET /api/v1/mailboxes/:id/semantic`.
- **Agents.** MCP adds `semantic_search` and `ask_inbox`, both needing `mail:read`. The CLI is `cloudmail ask "…"`.

## Mail apps (Exchange ActiveSync)

The iPhone, iPad and Android mail apps connect over Exchange ActiveSync (EAS): mail, calendars and contacts over HTTPS. Workers serve HTTP, and EAS is the mail protocol that runs over it. Apple Mail on a Mac, Outlook and Thunderbird don't speak it: they read and file mail over IMAP through the optional [IMAP bridge](imap.md), and can't send through cloudmail yet, because there is no SMTP server.

**Connecting.** Each person makes an app password for one mailbox at Settings → Account & security → App passwords. In the mail app, add an Exchange account: the email address is the mailbox, the password is the app password, and the server is this deployment's host (for example `mail.example.com`). Autodiscover answers at `/autodiscover/autodiscover.xml` on the app's own host. Apps that look up `autodiscover.<domain>` first need the server typed in by hand. An administrator can turn app passwords off for everyone with "Allow app passwords" in Settings → Users & invites.

**What works.** Protocol versions 12.1, 14.0 and 14.1. Folder list, folder create, rename and delete, sync of every mail folder with read and flag changes both ways, move, delete (to Trash; only Trash and Spam are ever emptied for good), whole-message and attachment download, search in the mailbox, send, reply and forward, and push (Ping, and Sync with `Wait`/`HeartbeatInterval`). The Snoozed, Scheduled and Screener folders are not shown to mail apps. Tasks, notes, out-of-office changes and remote wipe are not served over ActiveSync. Recipient lookup (ResolveRecipients) reads the deployment's directory and the mailbox's contacts; global address list search reads the directory.

**Calendars and contacts.** Since 1.11.0 every calendar and address book of the mailbox is a folder too (ids `cal.<id>` and `book.<id>`; the default calendar is type 8, the default address book type 9), so the phone's own Calendar and Contacts apps show them. They are the same events and cards the web app and CalDAV and CardDAV clients see, and a change in any of them reaches the others on their next sync. Events carry their time zone, recurrence (daily, weekly, monthly by date or weekday, yearly), deleted and moved occurrences, the first reminder, attendees with their answers, and the description. Contacts carry names, up to three addresses, phone numbers, company and title, home, work and other addresses, birthday, web page and nickname. An edit from a phone changes only what ActiveSync has a field for: alarms beyond the first, photos, Apple labels and other properties a calendar or contacts app wrote stay as they were. Accept, Tentative and Decline on a phone (MeetingResponse) record the answer on the event. The phone mails the reply to the organiser itself, as a normal send, so the organiser gets one reply. Calendars and address books are made and removed in the web app or over CalDAV and CardDAV, not from a phone. Changing calendars or contacts from a phone needs the "Organise" capability, as for folders; without it the phone's change is put back.

**How an app password is checked.** Every request carries it (HTTP Basic). The username must be the mailbox the password was made for. The password reaches mail, calendars and contacts in that one mailbox and nothing else: no API, no settings, no other mailbox. It holds the account's own rights there, so a person who may only read a shared mailbox gets a read-only phone. A revoked password, a disabled account, a removed mailbox grant or a locked licence stops the next request, and a long push wait re-checks the password every minute. Failed sign-ins count toward the sign-in rate limit. Revoking a password also drops the sync state of the phones that used it.

**Sending.** Mail from an app goes through the same checks as the web app: licence, sending caps, suppressions and provider limits. It leaves from the mailbox address (or an alias the app picked), whatever `From` the app wrote, and it is filed in Sent with its delivery status. A retried send with the same `ClientId` is answered "already sent" instead of going out twice. Executable attachments are refused, as in the web app. App-password sends are never held for agent approval: they are a person sending.

**Push and cost.** A waiting request (Ping) runs in the Worker. The mailbox's Durable Object wakes it over a hibernating WebSocket when mail changes, and the Worker checks the mailbox at most every 2 minutes as a backstop. The heartbeat a device asks for must be 60 to 900 seconds. Each wait makes a few subrequests per minute: fine on Workers Paid, but a Free account's 50 subrequests per request can end a long wait early, and the device then simply asks again.

**Bodies.** The app stores each body once, as HTML or plain text. Since 1.8.0 it also keeps the original bytes of inbound and imported mail (see [Original messages and storage](#original-messages-and-storage)), but a device that asks for MIME still gets the message rebuilt from its stored parts: the same headers, body and attachments, not the same bytes.

**Microsoft's patents.** Microsoft publishes the EAS specifications and states that it holds patents on the protocol. Microsoft licenses EAS to client makers; whether running an EAS server needs a licence is a question for your own counsel. Open-source EAS servers (Z-Push, grommunio-sync, SOGo) have been published for many years.

## Original messages and storage

**Originals.** Since 1.8.0 every inbound and imported message keeps its original bytes in R2, at `raw/<message-id>.eml`, exactly as received. Download one from the message's **Download original** button, `GET /api/v1/mailboxes/:id/emails/:emailId/original`, or `cloudmail mail original <message-id>`. Mail this app sent and mail received before 1.8.0 has none; the button then builds a `.eml` from the stored parts, and the API answers `404` with `stored_original: false`. An original is deleted with its message: deleting from Trash or Spam, Empty Trash, the bin's retention sweep and deleting the mailbox all remove it.

**Storage.** Each mailbox is one Durable Object, and its database holds at most 10 GB on Workers Paid. Message text, headers and the search index count toward that; attachments and originals are in R2 and don't. At the limit new mail can't be stored. Settings → mailbox → Storage shows the database size against the limit, and warns from 8 GB (80%) and urgently from 9.5 GB. The same numbers come from `GET /api/v1/mailboxes/:id/storage` and `cloudmail mailbox storage`.

**Cost.** Originals roughly double what R2 stores for inbound mail. R2 charges about $0.015 per GB-month after the free 10 GB, so 10 GB of extra originals costs about $0.15 a month.

## Calendars and contacts (CalDAV and CardDAV)

Each mailbox has calendars and address books. Calendar and contacts apps sync them over CalDAV and CardDAV, the web app and the API read and change the same data, and every change shows up everywhere on the next sync.

**Connecting.** Use the mailbox address and an app password (Settings → Account & security → App passwords), the same one a mail app uses. The server is this deployment's host: apps look up `/.well-known/caldav` and `/.well-known/carddav`, which point at `/dav/`. When an app asks for a full URL, give `https://<host>/dav/`.

- Apple Calendar and Contacts on a Mac: System Settings → Internet Accounts → Add Other Account → CalDAV account (and again for CardDAV), account type Advanced, server `<host>`, path `/dav/`, port 443, SSL on.
- iPhone and iPad: Settings → Apps → Calendar → Calendar Accounts → Add Account → Other → Add CalDAV Account (Contacts: Add CardDAV Account), server `<host>`.
- Thunderbird: New Calendar → On the Network, username the mailbox, location `https://<host>/dav/`. Address books: New Address Book → Add CardDAV Address Book, same location.
- Android: DAVx⁵, "Login with URL and user name", base URL `https://<host>/dav/`.

**What is there.** A calendar called Calendar and an address book called Contacts, made on first use. Apps can make more calendars and address books with extended MKCOL (RFC 5689), up to 50 of each per mailbox, rename and recolour them, and delete all but the last. Cloudflare's runtime answers the `MKCALENDAR` method with 501 before the Worker sees it, so an app that makes calendars only that way (Apple Calendar's New Calendar) can't; make the calendar with the API instead and the app picks it up on its next sync. The read-only Directory address book lists every mailbox and group address on the domains this deployment serves, with display names; ActiveSync mail apps use it to complete recipients and as the global address list.

**What is stored.** An event is the iCalendar object the app sent, and a contact is its vCard. The app reads the title, times, place, attendees, names, addresses and phone numbers out of them for its own pages, and changes only what an edit names, so alarms, photos, labels and anything else an app wrote survive. An object is at most 512 KB (an event) or 256 KB (a contact), and a calendar or address book holds at most 20,000 items. Tasks (VTODO) and journals are refused.

**Supported.** PROPFIND, PROPPATCH, GET, HEAD, PUT with `If-Match` / `If-None-Match`, DELETE, MOVE between your own collections, MKCOL, and the REPORTs calendar-query (time range and UID), calendar-multiget, addressbook-query (text match), addressbook-multiget and sync-collection. Sync tokens come from a per-collection change counter, and deletions are kept for 90 days so an app that was away still learns about them; an older token makes the app sync from scratch. Recurring events are expanded for time-range queries and for the web app (DAILY, WEEKLY, MONTHLY, YEARLY with INTERVAL, COUNT, UNTIL, BYDAY, BYMONTHDAY, BYMONTH and BYSETPOS; EXDATE, RDATE and changed single occurrences). Time zones are IANA names or Outlook's Windows names, read with the runtime's own zone data.

**In the web app.** Calendar (month, week, day) and Contacts are in the top bar. Each shows one mailbox at a time; with several mailboxes a picker chooses which. The To, Cc and Bcc fields and an event's attendees suggest the mailbox's contacts and the directory, then people you have mailed (`GET /api/v1/mailboxes/:id/recipient-suggestions`).

**Invitations (iTIP, RFC 5546).** "Save and send invitations" on an event you organise mails each attendee a `METHOD:REQUEST` (an iMIP message with a `text/calendar` part), the format Gmail, Outlook and Apple Mail turn into their own Accept and Decline buttons. Deleting it can send `METHOD:CANCEL`. Over the API: `POST /api/v1/mailboxes/:id/events/:eventId/invite` (`{ "cancel": true }` to cancel), which needs send rights. A guest list longer than 50 goes in several messages. If one fails, or the first is held for approval, the error lists the guests not reached yet in `remaining`; send to them with `attendees`, and nobody gets the invitation twice. The dialog does this when you send again. Answers come back as `METHOD:REPLY` mail: an answer from an authenticated sender who is on the guest list sets that attendee's status. An answer naming someone other than its sender is ignored, so a forged message cannot mark a guest as coming.

**Answering an invitation.** An invitation in the inbox shows Accept, Maybe and Decline. The answer is a `METHOD:REPLY` to the organiser, threaded under the invitation, sent through the normal send checks and filed in Sent, and the event goes into the default calendar with your answer (a declined event stays there, marked declined, so a later update still finds it). Over the API it is `POST /api/v1/mailboxes/:id/emails/:emailId/rsvp` with `status` `ACCEPTED`, `TENTATIVE` or `DECLINED`. It needs a signed-in person: an API token or connected app gets 403 `person_required`. When the email provider refuses the reply, the call fails with 502 `send_failed` and the calendar is left as it was. When an approval rule holds the reply, it answers `pending_approval`, and nothing is sent or stored until it is approved.

**Not supported.** Sharing calendars between people, free/busy lookups, server-side scheduling (CalDAV `schedule-inbox`, so a calendar app's own Accept button does not send a reply), booking pages and tasks.

**Access.** An app password reaches the calendars and address books of its one mailbox, plus the directory. A person who may only read the mailbox gets read-only calendars; changing anything needs the "Organise" capability. Over the API, `/api/v1/mailboxes/:id/calendars`, `/events`, `/address-books`, `/contacts` and `/directory` need `read` to read and `organise` to change, the same as folders and labels.

## Rate limits

| What | Limit | Where |
| --- | --- | --- |
| Sign-in, setup, 2FA, invite, reset, recover | 10/min per IP and per email, plus per-account lockout | `AUTH_RATE_LIMITER` binding and the auth Durable Object |
| Passkey sign-in, registration, re-confirmation | 10/min per IP and per credential (sign-in) or per user, plus the shared second-factor lockout | `AUTH_RATE_LIMITER` binding and the auth Durable Object |
| Reset emails (`/forgot`) | 10/min per IP and per address, plus 3/hour per account | `AUTH_RATE_LIMITER` binding and the auth Durable Object |
| API requests | 600/min per caller | `API_RATE_LIMITER` binding, also applied to the agent handshake |
| MCP requests | 120/min per caller | `MCP_RATE_LIMITER` binding, tighter because one call can reach Workers AI and the send path |
| Outbound mail | 20/hour and 100/day per mailbox by default; an administrator can set up to 1,000/hour and 10,000/day | Exact counter in the mailbox Durable Object. Mailbox settings → Send caps shows usage and, for admins, the Cloudflare account's daily quota. `GET`/`PUT /api/v1/mailboxes/:id/send-limits` |

API budgets are charged per authenticated caller rather than per IP: a team behind one office address should not share a bucket, and an attacker holding a credential can change address freely. IP is only the fallback for a request that could not be attributed.

The `ratelimits` bindings allow a 10- or 60-second window, so they are burst protection rather than a monthly budget — the long-window control is the send quota. They are also treated as **optional**: a deployment without them logs once and runs unlimited, because a rate limiter that can take the whole mailbox offline through misconfiguration is worse than none. The per-account lockout in the auth Durable Object does not depend on them.

Not covered: work done over an established WebSocket. `/agents/*` upgrades to a socket and the model is then invoked per message, which is not an HTTP request. Limiting the handshake bounds reconnection, not AI spend; metering invocations belongs inside the agent.

## Programmatic access

Create a **personal API token** at **Settings → Account & security → API tokens** (or `cloudmail token create`). Tokens look like `ttk_<id>_<secret>`, are shown once and can expire.

A token can be limited to **scopes** and to specific **mailboxes**. Its effective permission is *your grants ∩ its scopes ∩ its mailboxes*; a scope never adds anything you could not already do. The settings screen offers presets: *Read only* (`mail:read`), *Send only* (`mail:send`) and *Full access* (every scope).

| Scope | Allows |
|---|---|
| `mail:read` | list, read, search, attachments, export; people, analytics; read templates and sequences |
| `mail:send` | send, reply, forward, scheduled sends; sequence writes and enrollment |
| `mail:draft` | drafts; template writes |
| `mail:organize` | move, label, read/star, snooze, mute, priority, delete and empty Trash |
| `mailboxes:manage` | mailbox settings, signatures, rules, sender lists, delegates; create or delete mailboxes (admins) |
| `domains:manage` | domains, DNS verify/provision, catch-all and mailbox aliases, plus the MCP domain tools (administrators only; `admin` also covers it) |
| `webhooks:manage` | reserved for the webhook API |
| `forwarding:manage` | add forward addresses, and point mailbox forwarding at a new address. Never implied, not even by full access: give it on purpose. The address still has to confirm |
| `admin` | administrator routes: access grants, audit log, branding, preferences, migration, user admin |

Tokens created with neither scopes nor mailboxes keep acting with your full authority, as every token did before scopes existed. A token limited to mailboxes but given no scopes holds only the `mail:*` scopes: `admin`, `domains:manage`, `webhooks:manage` and `mailboxes:manage` are never implied and must be listed explicitly. Template and sequence-definition writes from a mailbox-limited token need `admin`, since those are shared by every mailbox. Each token records when and from which IP it was last used. Enforcement is central: scopes are folded into the request's principal, so the REST API, MCP and the agent socket all apply the same intersection. For a bot, you can also invite a dedicated user and grant it only the mailboxes it needs.

The API is described by an **OpenAPI 3.1** document at [`/api/v1/openapi.json`](https://mail.example.com/api/v1/openapi.json) (public, no auth; it describes the API, never your data), with documentation at `/docs`: guides, and one page per endpoint generated from that document. Every page is also served as Markdown at the same address with `.md` appended, and `/llms.txt` lists them all. Each operation lists the token scope it needs as `x-token-scope`.

```bash
curl https://mail.example.com/api/v1/mailboxes \
  -H "Authorization: Bearer ttk_..."
```

**MCP clients** connect to `https://<host>/mcp` (Streamable HTTP) and sign in through your browser with OAuth, so no token needs pasting. For Claude Code:

```bash
claude mcp add --transport http cloudmail https://mail.example.com/mcp
```

The first time the client connects, a browser opens on `/oauth/authorize` (after signing in if needed). It shows the app's name and where access will be sent; **Approve** connects it, and the app then acts as you, with your mailbox access, on `/mcp` only (never `/api/*`). Cursor, Claude.ai connectors and other clients that follow the [MCP authorization spec](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization) work the same way: OAuth 2.1 with PKCE (S256), dynamic client registration, discovery via `/.well-known/oauth-protected-resource/mcp` and `/.well-known/oauth-authorization-server`, and refresh tokens that rotate on every use, valid for up to 30 days. Connected apps are listed under **Settings → Account & security → Connected apps**, where you can disconnect each one. Disabling or deleting a user, resetting their password, or **Sign out all others** also disconnects every app.

The full tool list, the safety model and setup for Claude Desktop and Cursor are in [docs/mcp.md](mcp.md).

A `ttk_` token still works, for clients without OAuth support or for headless use:

```bash
claude mcp add --transport http cloudmail https://mail.example.com/mcp \
  --header "Authorization: Bearer ttk_..."
```

OAuth needs the `OAUTH_KV` KV namespace binding from `wrangler.jsonc`. `wrangler deploy` creates it on the first deploy. If it is missing, OAuth stays off and `/mcp` accepts only `ttk_` tokens. It is available in password mode only. In Access mode, Access already sits in front of `/mcp`.

**CLI** (`cli/`): export `CLOUDMAIL_TOKEN=ttk_...` and `CLOUDMAIL_BASE_URL=https://mail.example.com`. See [cli/README.md](../cli/README.md).

**SDKs** (`sdk/`): [TypeScript](../sdk/typescript/README.md) (`npm install @cloudmail/sdk`, types generated from the OpenAPI document) and [Python](../sdk/python/README.md) (`pip install cloudmail`). Both cover every REST operation an API token can use; each README lists the browser-only routes left out, and a coverage test fails when a new operation has no method. Both send an idempotency key with every send and create and retry with that same key, but never retry a send on a 5xx. A 202 `pending_approval` comes back as a typed result, and an agent can `revise` its held send. Both include `verifyWebhook` / `verify_webhook` and a reconnecting event-stream client (SSE in Python, SSE or WebSocket in TypeScript). They are published as [`@cloudmail/sdk`](https://www.npmjs.com/package/@cloudmail/sdk) on npm and [`cloudmail`](https://pypi.org/project/cloudmail/) on PyPI.

## Idempotency keys

Agents retry, and a retried send must not reach the customer twice. Every send and create accepts an **`Idempotency-Key`** header (1–256 printable ASCII characters; a UUID per logical operation works well). The semantics match Resend's:

- The first request with a key runs. Its status code and body are kept for **24 hours**.
- A repeat with the same key and the same body returns the stored response with **`Idempotent-Replayed: true`**. Nothing runs again.
- The same key with a different body is **409** with `code: idempotency_key_reused`.
- A repeat that arrives while the first is still running is **409** with `code: idempotency_request_in_progress` and `Retry-After: 1`.
- **5xx** responses are not kept, so a retry can succeed. **4xx** responses are kept and replayed, except 401, 403, 408 and 429, which describe the caller's situation (a grant, a rate limit) rather than the request.

Keys are scoped to the caller (user plus API token, so two tokens never collide) and to the route. A caller with no identity (an unenforced Access deployment) is not keyed at all, rather than sharing one slot with every other such caller. The body is compared as canonical JSON, so key order does not matter, and the concrete path is part of the comparison, so the same key on another mailbox or message is a mismatch.

| Route (POST) | Keys stored in |
|---|---|
| `/api/v1/mailboxes/:id/emails`, `/emails/:id/reply`, `/emails/:id/forward` | the mailbox |
| `/api/v1/mailboxes/:id/drafts`, `/scheduled-sends`, `/scheduled-sends/:emailId/send-now`, `/template-sends` | the mailbox |
| `/api/v1/mailboxes`, `/webhooks`, `/domains`, `/suppressions`, `/sequences/:id/enroll`, `/agent-inboxes` | the instance |
| `/api/auth/tokens` | the instance |

Secrets are shown once and are never kept in the replay store. A replayed token, webhook or agent inbox create returns the same record with `secret: null` (for an agent inbox, `token.secret` and `webhook.secret`) and `secret_redacted: true`; a caller that lost the first response revokes and recreates the token, or rotates the webhook secret.

```bash
curl https://mail.example.com/api/v1/mailboxes/support@example.com/emails \
  -H "Authorization: Bearer ttk_..." \
  -H "Idempotency-Key: order-1234-confirmation" \
  -H "Content-Type: application/json" \
  -d '{"to":"customer@example.org","subject":"Your order","html":"<p>Thanks</p>"}'
```

MCP send, create and schedule tools take an optional `idempotency_key` argument with the same rules (see [docs/mcp.md](mcp.md)). The CLI sends a fresh key with every send, reply, forward, schedule and create, so its own retries after a lost response are safe; pass `--idempotency-key` to make a retried *command* safe too, and `--verbose` prints the key in use. Keys live in the owning Durable Object's SQLite (`idempotency_keys`) and expire lazily on read, with sweeps on the mailbox alarm and on sign-in.

## Agent sends and approval

Anyone can email a mailbox, and an AI that reads that email can be steered by it. So sends made with an **agent credential** are checked on the server, by a rule in the shared pre-send gate (`workers/lib/pre-send.ts`) that every outbound path passes. An agent credential is an API token (`ttk_…`) or a connected app's OAuth grant, on any surface: MCP tools, the in-app assistant, and the REST API. Mail a person sends from the app with a browser session is never held.

The rule covers every path such a credential can send through: `POST /emails`, reply and forward, `POST /scheduled-sends` (checked when queued, so a short delay is not a way around it), template sends, sequence enrollment, and the MCP `send_email`, `send_reply`, `forward_email`, `schedule_send` and `send_template` tools.

Each mailbox has an **agent send mode** (Mailbox settings → Agent and MCP sends). Only a signed-in person can change it: `agentSend` in `PUT /api/v1/mailboxes/:id` is refused (403 `person_required`) for API tokens and connected apps, so a credential cannot release its own sends.

| Mode | What an agent-credential send does |
|---|---|
| `draft_only` | Refused (403 `draft_only`). Agents can still write drafts. |
| `approve` (default, including every existing mailbox) | Held in **Pending approval**. REST answers **202 `{status: "pending_approval", approval_id, approval_url}`**; MCP tools return the same object. Nothing is sent until a person approves. |
| `auto` | Sent directly, but only by a credential trusted to: an API token with both `mail:send` and `mail:send:auto`, or a connected app with "Send without approval" ticked. Everything else is still held. |

**Behaviour change for API clients.** Before this, a `ttk_` token's `POST /emails` returned `{status: "sent"}`. On a mailbox in `approve` mode (the default) it now returns 202 `pending_approval` unless the token holds `mail:send:auto` and the mailbox is set to `auto`, or every recipient is allowlisted. Integrations that must send unattended need that setup (below).

A per-mailbox **recipient allowlist** (addresses, or a domain for anyone there) lets sends where every recipient is listed go straight out, even in `approve` mode. Sends that follow a read the injection check flagged are held for approval, in `auto` mode too. No check catches everything, so keep approval on for mail that agents send. Suppressions, send caps and the bulk breaker run before the approval rule, so nobody is asked to approve undeliverable mail, and run again when an approved send is released.

**What you approve is what is sent.** A hold stores the fully composed message: the quoted reply, the forward with its attachments, the rendered template (one message per recipient) and the verified agent draft. The preview shows those bytes and approving sends them; only open and click tracking is added at send, and the preview says so. Editing (PATCH `/approvals/:id`, or Edit in the app) re-runs the draft check and replaces the stored message. If the check gives no answer within 10 seconds, the text is stored as written and marked `edit_unchecked`: the page says so, and only a signed-in person can approve it. A held sequence enrollment previews the sequence and each step rendered for the person.

**Exactly once.** Approving claims the item with a fencing token before the provider is called. A definite provider refusal is `failed` and can be retried. A timeout or any ambiguous error is `sent_unconfirmed`: it may have been delivered, so it is final and never sent again.

**Who can decide.** Review held sends in the sidebar's **Pending approval** view, with `cloudmail approval list|show|edit|approve|reject`, or at `/api/v1/mailboxes/:id/approvals`. Deciding needs a signed-in browser session, or an API token with the `approvals:manage` scope (never in a preset). Such a token can never decide a send that it, a token it was created from, or a token it created asked for. Connected (OAuth) apps can never decide. There is no MCP tool to approve. Every hold, send, refusal, approval and rejection is in the mailbox's access log with the user and the token or app.

**Letting a trusted integration send without approval**

1. A person sets the mailbox to *Send automatically* in Mailbox settings → Agent and MCP sends.
2. Give the integration a credential that is allowed to:
   - API token: create one with **Send mail** and **Send without approval** (`cloudmail token create billing-bot --scope mail:read,mail:send,mail:send:auto --mailbox billing@example.com`). No preset includes `mail:send:auto`, and legacy unscoped tokens never qualify.
   - Connected app (OAuth): tick **Send without approval** next to it in Account → Connected apps.

Prefer the allowlist when an integration only ever writes to a known set of recipients.

## Rules and forwarding

Rules act on mail as it arrives: where it is filed, how it is flagged, and whether a copy goes elsewhere. They run top to bottom; `stop_processing` ends the pass. They apply to new mail only.

**When.** `trigger` is `received` (any new mail, the default) or `reply_received` (only replies to a message this mailbox sent, found from the message's `In-Reply-To` and `References`). Four more triggers run on mail this mailbox sent: `sent`, `bounced` (once per bounced recipient), `opened` (the first open only) and `followup_due` (a follow-up reminder came due with no reply; it fires for any reminder, usually one set on sent mail). Their conditions look at the sent message (its recipients in `to`, its subject and so on; for a reminder set on received mail, that message, with its sender in `from`), and they can only `notify` ([Integrations](#integrations)); the card says what happened ("Bounced: …") and who it went to. A mailbox reads its delivery ledger for them only while it has such a rule, and a new rule starts from now, not from past mail.

**If.** Conditions are `field · operator · value`, all or any of them (`match_type`). Any `unless` condition that matches skips the rule. Text compares ignore case.

| Field | Operators | Notes |
|---|---|---|
| `from`, `to`, `cc`, `recipient`, `delivered_to` | contains, not_contains, equals, not_equals, starts_with, ends_with, matches, domain_is | `delivered_to` is the address that routed the mail here: the group, alias or catch-all. `domain_is .example.com` also matches subdomains |
| `from_domain`, `from_name`, `subject`, `list_id`, `attachment_name`, `attachment_type` | the text operators | `attachment_type` matches the MIME type or the file extension |
| `body` | contains, not_contains, equals, not_equals, starts_with, ends_with | The plain-text part (or the HTML), first 32 KB |
| `header` (with `name`) | exists, and the text operators | First 1 KB of the value |
| `auth` | equals, not_equals | `pass`, `fail` or `none`, from this deployment's own Authentication-Results |
| `size` | greater_than, less_than | Bytes, or `500k`, `10mb` |
| `is_list`, `automated`, `is_reply`, `reply_to_sent`, `has_attachment`, `spam`, `sender_known`, `always` | is_true, is_false | `always` matches every message, so "all new mail" is deliberate |

`matches` takes `*` and `?` wildcards and compares the whole value (each address, for address lists). It is not offered for the body. There are no regular expressions. Limits per mailbox: 100 rules; per rule, 20 conditions, 10 `unless` conditions and 20 actions; 25 body or header conditions across all rules.

**Then.** Filing actions: `move_to_folder`, `archive`, `trash`, `mark_spam`, `apply_label`, `mark_read`, `star`, `set_priority`, `mute_thread`, `skip_auto_draft`. Job actions run after the message is stored:

- `forward` sends it to a **confirmed** forward address of this mailbox (below). It is recorded in the same transaction as the message and retried up to three times (1, 5 and 15 minutes), but not when the mail service gave no clear answer: it may have gone out. It is not sent for mail whose sender authentication failed, mail forwarded once already, mail filed as spam or binned, or an address that is a mailbox here.
- `copy_to_mailbox` delivers a copy into another mailbox here that the rule's author can read. The copy gets that mailbox's own rules and events with `via: "copy"`. It does not copy again, and it never draws a vacation reply.
- `reply_with_template` sends a saved template (its slug) back to the sender: an acknowledgement such as "We got your message", or a canned answer. Templates can use `{{sender_name}}`, `{{sender_email}}`, `{{subject}}` and `{{mailbox}}`. It follows the vacation reply's rules below, and goes only to an authenticated sender, only for a new conversation (not a reply in a thread the mailbox already has), not for spam, binned or muted mail, not for group or rule copies (each member would answer), and at most once per sender per rule per day. Only the first matching rule's template is sent.
- `notify` posts a short card (sender, subject, a snippet and a link to the message) through a **connection**: its value is the connection's id, such as `notify:con_…`. See [Integrations](#integrations). It is not sent for mail filed as spam or binned, or mail whose sender authentication failed.
- `create_ticket` opens an issue through a **ticket connection** (GitHub Issues), one per conversation: its value is the connection's id, such as `create_ticket:con_…`. A reply to a message that already has a ticket is added to it as a comment. It is only for `received` and `reply_received` rules, and is not sent for mail filed as spam or binned, or mail whose sender authentication failed. It never acts on automated mail, mailing-list mail, or mail from `github.com`, `linear.app`, `atlassian.net` and `zendesk.com` (and their subdomains), whatever the rule's own `unless` conditions say, so a ticket system's own email never opens a ticket of its own. The rule's other actions still run on such mail. See [Tickets](#tickets).

**Vacation reply (out of office).** Mailbox settings → Auto-reply, with a start and end date. `audience` decides who gets it: `everyone`, `known` (people this mailbox has written to) or `internal` (people at the deployment's own domains). `internalMessage` replaces the message for senders at your own domains. It is sent once per sender every 4 days, and never to: automated mail (`Auto-Submitted`, `X-Auto*`, `Precedence: bulk|list|junk`), mailing lists, system senders (`MAILER-DAEMON`, `postmaster`, `owner-*`, `*-request`, no-reply addresses), unauthenticated senders, mail where this mailbox was not in To or Cc (a Bcc copy), a bounce (empty envelope sender), or a bulk sender's bounce address (an envelope sender from another organisation than the From address). It goes to the envelope sender (RFC 3834) with `Auto-Submitted: auto-replied`, `X-Auto-Response-Suppress: All`, `Precedence: auto_reply`, `In-Reply-To` and `References`.

One message causes at most 5 jobs and forwards to at most 3 addresses.

**Try before you save.** `POST /api/v1/mailboxes/:id/rules/preview` runs an unsaved rule over the newest 50 stored messages (up to 200) and says which match and what it would do. `POST /rules/:ruleId/test` with `email_id` explains one message condition by condition. `GET /rules/:ruleId/runs` lists what a rule matched lately (the last 200 matches per mailbox are kept). The CLI is `cloudmail rule preview|test|runs`; MCP has `preview_rule`, `test_rule` and `list_rule_runs`.

**Forward addresses.** Mail is forwarded only to addresses that confirmed from their own inbox, as Gmail does. `POST /api/v1/mailboxes/:id/forward-addresses` with `address` emails it a link from the mailbox, valid for 7 days. The page at the link changes nothing until **Confirm** is pressed, so link scanners cannot confirm. The mailbox's people (administrators, the owner account, and everyone granted the mailbox) are told by email and push when an address is added and when it confirms. With an API token, adding an address, or pointing mailbox forwarding at a new one, needs the `forwarding:manage` scope. Mailbox forwarding (`forwarding.email` in settings) uses the same list: saving a new address returns `forwarding_address` with `status: "pending"`, and nothing is forwarded until it confirms. A forward that was set before confirmation existed keeps working (`source: "grandfathered"`), and the mailbox's people get a one-time email naming it while it is the active forward. If nobody could be emailed or pushed, it is tried again 6 hours later, up to 5 times. `GET` lists the addresses; `DELETE /forward-addresses/:address` removes one. The CLI is `cloudmail forward-address list|add|remove`; MCP has `list_forward_addresses`, `add_forward_address` and `remove_forward_address`.

## Integrations

Integrations send to services other than email. Each kind is an **adapter**, and none costs anything until a rule uses it: a deployment that installs nothing does no extra work per message. Five post messages (`kind: "notify"`): Discord, Slack, Telegram, Microsoft Teams and ntfy. One opens tickets (`kind: "ticket"`): GitHub Issues. A Linear adapter is built but not yet enabled.

**Install.** An administrator installs an adapter once: Workspace settings → Integrations, `POST /api/v1/adapters/:type/install`, `cloudmail adapter install discord`, or MCP `install_adapter`. `GET /api/v1/adapters` lists what is offered and installed. `DELETE /api/v1/adapters/:type` removes it and every connection made with it.

**Connect.** A **connection** is one destination, such as a Discord channel. `POST /api/v1/connections` takes `adapter`, `name`, `mailboxes` (or `null` for every mailbox) and `secret`, the adapter's credential:

| Adapter | Credential | Where it comes from |
|---|---|---|
| Discord | Channel webhook URL (`discord.com/api/webhooks/…`) | Server settings → Integrations → Webhooks |
| Slack | Incoming webhook URL (`hooks.slack.com/services/…`) | A Slack app with Incoming Webhooks turned on, added to one channel |
| Telegram | Bot token | @BotFather's `/newbot`; then pair a chat (below) |
| Microsoft Teams | Workflows URL (on `logic.azure.com` or `powerplatform.com`) | The channel's Workflows → "Post to a channel when a webhook request is received". The old Office 365 connector webhooks were retired in May 2026. A workflow belongs to the person who made it |
| GitHub Issues | A fine-grained access token (`github_pat_…`) with Issues: read and write on one repository, plus `options.repo` (`owner/name`) | GitHub → Settings → Developer settings → Fine-grained tokens |
| ntfy | Topic URL, such as `https://ntfy.sh/a-long-random-name` | ntfy.sh or your own server (any public https host). For a protected topic add ntfy's `?auth=` parameter. The public ntfy.sh limits anonymous messages per sending IP, and Cloudflare Workers share their outgoing IPs, so it can answer 429 ("daily message quota reached"): use an ntfy.sh access token in `?auth=`, which counts against your own account, or your own ntfy server |

Each adapter calls only its own service's hosts (for ntfy, the host in its topic URL), checked again before every request. Sender-written text never pings anyone: Discord's `allowed_mentions` is empty, Slack's `<!channel>` is escaped, Telegram gets plain text, and Teams' card text is escaped.

**Telegram pairing.** A Telegram connection sends nothing until a chat is paired. Send any message to the bot (or add it to a group), then `POST /api/v1/connections/:id/pair` lists the chats that wrote to it lately (Telegram's `getUpdates`), and the same call with `chatId` pairs one (a chat that never wrote to the bot is refused; if you already know a chat id, `options.chatId` on create or update sets it directly). Use a bot made for CloudMail: pairing reads the newest 50 updates and drops older ones, and a bot with a webhook set cannot be read this way. Replacing the bot token clears the paired chat. The CLI is `cloudmail connection pair <id>`; MCP has `pair_connection`.

The credential is encrypted at rest with the same key as AI provider keys (from `AUTH_SECRET`, or a key the deployment stores) and is never returned; the API shows its last four characters. Who may manage a connection is the same as for a webhook endpoint covering those mailboxes (see [Webhooks](#webhooks)). A deployment has at most 50 connections.

**Use.** A rule action `notify` with the connection's id sends a card for each matching message, only while the connection covers that message's mailbox (checked when it is sent). Delivery is queued per connection and sent 20 at a time. A failed send is retried on the webhook schedule (1 minute, 5 minutes, 30 minutes, then hours apart), sooner or later if the service asks (`retry_after`), and given up after 3 days. If the service says the credential is gone (401, 403 or 404), or the saved credential can no longer be opened (the deployment's key changed), the connection is paused with the reason and its notifications wait; replacing the credential (`PATCH /api/v1/connections/:id` with `secret`) sends them, if they are under 3 days old. A connection whose creator no longer has settings access to its mailboxes is paused the same way, and an administrator can take it over with `POST /api/v1/connections/:id/adopt`.

`POST /api/v1/connections/:id/test` sends a sample card now (Telegram: once a chat is paired; GitHub Issues: only checks that the token can reach the repository, and opens nothing; it warns when the repository is public, since tickets copy email text into it, and when the token's account cannot set labels). `GET /api/v1/connections/:id/deliveries` lists recent deliveries for the mailboxes it covers now (`limit`, default 50, up to the 200 kept), and `POST /api/v1/connections/:id/deliveries/:deliveryId/retry` sends a failed one again. The CLI is `cloudmail connection list|create|show|update|delete|test|pair|deliveries|retry|tickets|retry-ticket|adopt`; MCP has `list_adapters`, `install_adapter`, `list_connections`, `create_connection`, `test_connection`, `pair_connection`, `list_connection_tickets`, `retry_ticket` and `delete_connection`.

### Tickets

A rule's `create_ticket` action hands each matching message to a ticket connection (GitHub Issues), which keeps its own queue like any other connection.

- **One conversation, one ticket.** A new message opens an issue. A message whose `In-Reply-To` or `References` names one the connection already has, for the same delivered-to address, is added to that issue as a comment. Copies of a group message (one per member mailbox) share their Message-ID, so they make one issue. The same message sent to two different addresses makes one issue for each.
- **Conversations are remembered for a year.** The link between a conversation and its issue is kept for 365 days after the last message in it. A reply that comes later opens a new issue, where the connection points then.
- **Replies wait for their ticket.** A reply that arrives while its issue is still being opened waits, up to an hour, instead of opening a second one. If the issue opens later, the reply is still added.
- **No duplicates.** Each GitHub issue carries a label `cm-…` and the same marker in its last line. If a request to open it fails in a way that leaves it unclear whether GitHub made the issue (a timeout, a dropped connection, a 5xx), the connection first lists the repository's issues with that label, and only opens a new one when there is none. If that check fails too, it waits and tries again later; it never opens an issue on a guess. If GitHub refuses to let the token search at all, the ticket stops as failed, with a note to look in the repository before pressing Retry. GitHub keeps labels on a new issue only when the token's account can push to the repository (or triage it). Without that the label is dropped and no check can find the issue, so after an unclear answer the ticket stops as failed, with a note to look in the repository before pressing Retry; that Retry then opens the issue. A reply is added at least once: after GitHub confirms a comment, it is never sent again. If the confirmation is lost (a timeout, a 5xx), the reply is sent again, so the issue can then show it twice.
- **What it sends.** The title is the subject. The body says who wrote and when, the text they wrote (quoted history left out, up to 20,000 characters) and a link to the message in CloudMail. An `@` in the email is broken up so it mentions nobody on GitHub.
- **Errors.** A refused token, or a repository that is gone (401, 403 or 404), pauses the connection; changing the token or the repository (`PATCH` with `options.repo`) lifts the pause. A rate limit makes the connection wait as long as GitHub asks.

`GET /api/v1/connections/:id/tickets` lists recent tickets for the mailboxes the connection covers now (`limit`, default 50, up to 200): `state` (`pending`, `creating`, `searching`, `linked` or `failed`), `remoteKey` (such as `#12`), `url`, `lastError` and how many replies were added. `POST /api/v1/connections/:id/tickets/:ticketId/retry` tries a failed one again (checking first for an issue it may already have made), or, for an open one, sends its failed replies again. The CLI is `cloudmail connection tickets <id>` and `cloudmail connection retry-ticket <id> <ticket-id>`; MCP has `list_connection_tickets` and `retry_ticket`.

## Webhooks

Webhooks let a SaaS backend or an agent react to mail without polling. Add an endpoint at **Settings → Webhooks**, with `cloudmail webhook create`, or through the API, and the app POSTs a signed JSON event to it.

| Event | Fires when |
| --- | --- |
| `message.received` | Inbound mail was stored in a mailbox. Mail filed to Spam is included with `data.spam: true`; mail from blocked senders is not sent. The event is recorded in the same write as the message, so a stored message always gets its event, even if the Worker stops straight after. |
| `message.reply_received` | A received message replies to one this mailbox sent (its `In-Reply-To` or `References` names it). Sent as well as `message.received`, with id `evt_reply_<32 hex>`. |
| `message.sent` | Email Service accepted an outgoing message. |
| `message.delivery_failed` | The send threw, the recipient was suppressed, or the provider reported a failure. |
| `message.bounced` | A permanent bounce arrived, from a DSN or the delivery reconciler. |
| `message.opened` | The tracking pixel was loaded. |
| `message.clicked` | A tracked link was followed (`data.detail.url` names it). |
| `followup.due` | A follow-up reminder came due with no reply (`data` is the message the reminder was on, usually sent mail; `data.detail.recipient` who it went to). Sent once when the reminder fires, id `evt_followup_<email id>_<due time digits>`. Unlike other events it is handed over once and not retried if that hand-off fails (the reminder itself is already back in the inbox). |
| `deliverability.warning` | A sending domain's 7-day spam complaint rate crossed 0.1%, or its bulk sending was paused at 0.3%. Sent once per rise. `data` is `{domain, level, spam_rate, complaints, delivered, window_days, bulk_paused, reason, source}` instead of a message summary. |
| `usage.budget_exceeded` | The projected monthly Workers AI or Email Service cost passed the budget set in **Analytics → Usage**. Checked hourly, sent once per month per kind. `data` is `{kind, month, projected_usd, threshold_usd, used, unit}`. |

Each endpoint has a name, an `https://` URL, the events it wants, and either every mailbox or a list. Private, loopback, link-local and internal hosts are refused, and redirects are not followed.

**Groups and aliases.** An endpoint's mailbox list may name a group or alias address, such as `support@`. For `message.received` it then matches mail sent to that address, whichever member mailboxes store a copy. Every member copy of one group message carries the same event `id`, and each endpoint gets it once. The payload says where the mail was addressed: `delivered_to` (the group, alias or catch-all address) and `via` (`direct`, `alias`, `group`, `catch_all`, or `copy` for a copy a rule delivered from another mailbox). An endpoint that names member mailboxes still matches each member copy it covers, but is sent the event once.

**Payload.** The body never includes the message itself, only a summary:

```json
{
  "id": "evt_support@example.com_42",
  "type": "message.bounced",
  "created_at": "2026-10-25T12:00:00.000Z",
  "mailbox": "support@example.com",
  "data": {
    "id": "8c0e…", "thread_id": "8c0e…",
    "from": "support@example.com", "from_name": "Example Support",
    "to": ["bob@example.org"], "cc": [],
    "subject": "Your invoice", "snippet": "Hi Bob, your invoice for October…",
    "has_attachments": true, "labels": ["Billing"], "folder": "sent", "spam": false,
    "detail": { "recipient": "bob@example.org", "reason": "550 5.1.1 user unknown" }
  }
}
```

A `message.received` event also carries `delivered_to` and `via` (see above), and its `id` looks like `evt_recv_<32 hex>`. It is derived from the address and the Message-ID (or a hash of the raw message when it has none), so a redelivered message keeps its id.

The "Send test" button and `POST /:id/test` send the same shape with `"test": true`. A test is sent once, even to a paused endpoint, since it carries only sample data. Its result never counts toward the endpoint's failure streak, sends a notice or switches it off.

**Headers.** `X-Cloudmail-Event`, `X-Cloudmail-Delivery` (stable across retries; use it to drop repeats), `X-Cloudmail-Timestamp` (Unix seconds), `X-Cloudmail-Attempt`, and `X-Cloudmail-Signature: v1=<hex>`. These names are sent from 1.3.0; each delivery also carries the same values under the names earlier versions used, so older receivers keep working. The signature is HMAC-SHA256 of `${timestamp}.${raw body}` keyed with the endpoint secret (`whsec_…`, shown once on create and on rotate). Verify it against the raw body and reject timestamps more than five minutes old:

```js
import crypto from "node:crypto";
const expected = "v1=" + crypto.createHmac("sha256", secret).update(`${ts}.${rawBody}`).digest("hex");
const ok = crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected)); // check lengths first
```

Settings → Webhooks shows the same check in Node and Go.

**Each endpoint's own queue.** Since 1.31.0 every endpoint is sent from its own queue (a Durable Object), so a slow or failing receiver delays only itself. After an update, endpoints move one at a time, about every 15 seconds. Ids, URLs, secrets, payloads, signatures, event ids and the retry schedule are the same. Deliveries queued before an endpoint moved still go out from the shared queue, and its delivery log shows both. A delivery from an endpoint's own queue has a longer id (`whd_<endpoint>_<uuid>`). If an endpoint's queue cannot be reached for 15 minutes, its waiting events are sent from the shared queue instead and it stays there for an hour. In that rare case an event can arrive twice under two delivery ids, so drop repeats by the event `id`. Administrators see the state with `GET /api/v1/webhooks/engine` (or `cloudmail webhook engine`): the target, how many endpoints are on each engine, and deliveries still waiting on each. `PUT /api/v1/webhooks/engine` with `{"target": "legacy"}` (`cloudmail webhook engine --set legacy`) moves every endpoint back to the shared queue at once; their own queues still send what they already have. Do that, and wait until `pending.shard` is 0, before deploying a version older than 1.31.0, which cannot read the endpoints' own queues.

**Delivery and retries.** Answer with any 2xx within 10 seconds. Delivery is at least once: a receiver that handled a request but answered late gets it again, so drop repeats by `X-Cloudmail-Delivery` or the event `id`.

| Answer | What happens |
| --- | --- |
| 2xx | Delivered. |
| 410 Gone | The delivery fails and the endpoint is switched off at once. |
| Header `webhook-delivery: abort-message` | That one delivery fails and is not retried. The endpoint stays on. |
| 429 or 503 with `Retry-After` | Retried when asked (seconds or an HTTP date), at least 1 minute and at most 24 hours later. |
| Anything else, timeouts and 3xx included | Retried after 1 minute, 5 minutes, 30 minutes, 2 hours, 6 hours, 12 hours, 24 hours and 24 hours, each moved by up to 20% either way. Nine attempts over about three days. |

Retries are scheduled by the webhook Durable Object's alarm, with the five-minute cron as a backstop. Each endpoint keeps its last 100 deliveries with status code, duration, error and every attempt; failed ones can be retried from the UI, the CLI or the API. An event id an endpoint already received in the last 14 days is never queued for it again. An endpoint that fails 20 times in a row over at least three days is switched off automatically and marked in the UI; switching it back on resets the count. Events are handed off in the background, so a slow or broken endpoint never delays or fails mail handling. If the hand-off itself fails, the mailbox retries it after 1, 5 and then every 15 minutes, for up to three days.

**Notices.** After an hour of failed deliveries, and again when an endpoint is switched off, the person who created it and the administrators get an email from the deployment's auth sender and a Web Push notification. The notice names the endpoint, the host it posts to and the last error, never the full URL or anything from the mail. If the failing notice reaches nobody because the email and push sends failed, the next failed delivery tries it again. A switch-off or pause notice is sent once; its audit entry says whether it reached anyone.

**When the owner loses access.** An endpoint runs on the account that created it. Before each delivery, and before a manual retry, that account must still hold what creating the endpoint needed today: **Manage mailbox settings** on every mailbox it covers, or the administrator role for an all-mailbox endpoint. Having been an administrator when it was created does not count. If the account lost that, the endpoint is **paused**: nothing is sent, queued and new events are each held for three days, and the administrators are told. An administrator resumes it with **Adopt** (`POST /:id/adopt`, `cloudmail webhook adopt`), which makes their account the one it runs on. Changing its mailboxes also lifts the pause, and the next delivery checks again.

**Audit.** Creating, changing, deleting, testing, rotating the secret of, re-sending a delivery of and adopting an endpoint are recorded in the audit log (Settings → Access log, under Settings), as are the system switching one off or pausing it. Entries name the host, never the full URL.

**Deleting a mailbox** deletes endpoints that covered only that mailbox, removes it from the others, and drops its deliveries and waiting events.

**API** (all under `/api/v1/webhooks`):

| Method and path | Does |
| --- | --- |
| `GET /` · `POST /` | List; create (returns `secret` once) |
| `GET /:id` · `PATCH /:id` · `DELETE /:id` | Read, update (`name`, `url`, `events`, `mailboxes`, `enabled`), delete |
| `POST /:id/rotate-secret` | New secret, returned once; the old one stops working at once |
| `POST /:id/test` | Send a test event now and return the result |
| `GET /:id/deliveries?limit=50` | Recent deliveries with their attempts |
| `POST /deliveries/:deliveryId/retry` | Re-send one delivery now. `outcome` is `sent`, or `paused` / `locked` when nothing was sent; 503 `owner_check_unavailable` when the owner's access could not be checked (nothing was sent) |
| `POST /:id/adopt` | Administrators: run the endpoint on your account; a paused one resumes |
| `GET /events` | The event list and retry policy |

Administrators can manage every webhook. A member can manage webhooks limited to mailboxes where they hold the **Manage mailbox settings** capability (the Owner role), and cannot create an all-mailbox webhook or see webhooks that cover mailboxes they do not manage. A scoped API token needs the `webhooks:manage` scope (or `admin`); a token limited to particular mailboxes can only manage webhooks within those mailboxes, never an all-mailbox one.

**CLI and MCP.** `cloudmail webhook list | create | get | update | delete | test | deliveries | retry | rotate-secret | adopt | events`. MCP clients get `list_webhooks` (with recent deliveries) and `test_webhook`; creating endpoints stays out of MCP so secrets do not land in a model transcript.

Webhooks need the `WEBHOOKS` Durable Object binding (`WebhookDO`, migration `v5` in `wrangler.jsonc`), which `wrangler deploy` creates. No secret or variable is required.

## Realtime events

`GET /api/v1/events/stream` is a WebSocket that pushes the webhook events (same payloads) as they happen; `GET /api/v1/events/sse` is the Server-Sent Events fallback. Authenticate with a `ttk_` token holding `mail:read`, or the session. Subscribe with `{"type":"subscribe","mailboxes":[...],"events":[...]}`; only mailboxes you can read are ever delivered. Events carry monotonic ids and are kept for 24 hours, so `?since=<id>` replays what a client missed. Authorization is re-checked while a stream is open. A revoked session or token is closed within about 5 seconds, on the auth epoch, and every 30 seconds regardless (close code `4401`). A mailbox removed from your grant stops at the next check (`subscription_revoked`). If the check can't run, the stream closes rather than keep going (`4503`). Each user may hold 5 connections; a client that falls behind is told where to resume and disconnected rather than buffered. From the terminal: `cloudmail events tail --mailbox support@example.com`.

Needs the `EVENTS` Durable Object binding (`EventsDO`, migration `v7`), created by `wrangler deploy`; without it the endpoints answer 503 and nothing else changes. Protocol, limits and examples: [docs/realtime.md](realtime.md).

## Agent inboxes

`POST /api/v1/agent-inboxes` creates a real mailbox for one automated agent and returns, in one response: the address (`agent-<6 characters>@<domain>` unless `local_part` is given), a `ttk_` token confined to that mailbox, its send policy and, with `webhook_url`, a webhook filtered to it. Both secrets are shown once.

```bash
curl -X POST https://mail.example.com/api/v1/agent-inboxes \
  -H "Authorization: Bearer $CLOUDMAIL_TOKEN" -H "Content-Type: application/json" \
  -H "Idempotency-Key: $(uuidgen)" \
  -d '{"domain":"example.com","purpose":"Invoice triage","send_mode":"auto","ttl_hours":24,
       "allowed_recipients":["@partner.com"],"webhook_url":"https://agent.example.com/mail"}'
```

| Field | |
|---|---|
| `domain` | A domain this deployment serves (required) |
| `local_part` | Part before the `@`; omit to generate one |
| `purpose` | What the agent is for, shown to admins (required) |
| `send_mode` | Also the mailbox's agent send mode (see [Agent sends and approval](#agent-sends-and-approval)). `draft_only`: token gets `mail:read`, `mail:draft`, `mail:organize`. `approve`: also `mail:send`; every send the agent makes waits in Pending approval (202 `pending_approval`). `auto`: also `mail:send` and `mail:send:auto`, so it sends directly (required) |
| `ttl_hours` | Up to 2160. When it passes, the five-minute cron revokes the token, removes the webhook, archives the mail to R2 as `archives/agent-inboxes/<address>-<time>.mbox`, deletes the mailbox and writes an `agent_inbox.expire` audit entry |
| `allowed_recipients` | Addresses or `@domain` patterns. Any send from the mailbox to anyone else is refused with `422 recipient_not_allowed`, in every send mode; it is never held for approval. The check is a rule in the shared pre-send gate (`PRE_SEND_RULES`), so it covers every path: REST, MCP, the agent, scheduled delivery, sequences, auto-reply and forwarding |
| `webhook_url`, `display_name` | Optional |

The send modes use the same names as agent-safety's `agent_send_mode`, so a policy stored here maps onto it unchanged. The send mode binds the agent's own token. A person sending a draft the agent wrote is the approval step, so that send is allowed. `allowed_recipients` binds everyone.

**Routing.** Cloudflare Email Routing is never changed from here. If the domain's catch-all already delivers to this Worker (read with `CF_API_TOKEN`, or from the domain's last provision), the new address works at once. Otherwise the response has a `warnings` entry saying which routing rule to add.

`GET /api/v1/agent-inboxes` lists them, with `expires_in_ms`. `GET /api/v1/agent-inboxes/:address` returns one. `DELETE /api/v1/agent-inboxes/:address` ends one now with the same cleanup as expiry. Deleting the mailbox through `DELETE /api/v1/mailboxes/:id` also revokes its token and webhook. Only administrators can use these routes, and an API token needs `mailboxes:manage` (or `admin`). A token caller can't give the agent scopes it doesn't hold itself. The agent's token is a child of the caller's token, so revoking the caller revokes the agent, and its expiry is capped at the caller's.

**CLI, MCP and UI.** The CLI has `cloudmail agent-inbox create | list | get | delete`. MCP has `create_agent_inbox`, `list_agent_inboxes` and `delete_agent_inbox`, for administrators with `mailboxes:manage`. **Settings → Agent inboxes** lists them with an expiry countdown and a revoke button.

## Migrating from Cloudflare Access

Existing deployments with `POLICY_AUD` and `TEAM_DOMAIN` set keep running in Access mode after upgrading. Nothing changes until you choose to switch.

To move to built-in sign-in:

1. Set `AUTH_MODE=password` and the `SETUP_TOKEN` secret (and `AUTH_SECRET`), then deploy.
2. Visit `/setup` and create the owner **with the same email you used under Access**. Grants are keyed by email, so your existing R2 grants and `ADMIN_EMAILS` keep applying.
3. Invite everyone else with their same email addresses; their grants apply as soon as they accept.
4. Replace Access service tokens with personal API tokens (see [Programmatic access](#programmatic-access)).
5. Remove the Access application (and any `/t` bypass app) from Zero Trust, and optionally delete the `POLICY_AUD` / `TEAM_DOMAIN` secrets.

## Legacy: Cloudflare Access mode

Access mode is used when `AUTH_MODE=access`, or when `AUTH_MODE` is unset and both `POLICY_AUD` and `TEAM_DOMAIN` are set. Access then authenticates every request at the edge and the app validates the Access JWT.

### Setup

1. Enable [one-click Cloudflare Access](https://developers.cloudflare.com/changelog/post/2025-10-03-one-click-access-for-workers/) on the Worker under **Settings → Domains & Routes**. The modal shows `POLICY_AUD` and `TEAM_DOMAIN`; set both as Worker secrets. `TEAM_DOMAIN` may be the team URL or the full `.../cdn-cgi/access/certs` URL.
2. **If you use open/click tracking**, add a second, path-scoped Access application for `<your-host>/t` with a single **Bypass — Everyone** policy. Access sits in front of the Worker, so without it the recipient's pixel and link requests get a login redirect. Nothing under `/t` is trusted without a valid HMAC token (see `shared/tracking-token.ts`); `curl -s -o /dev/null -w '%{http_code}' https://<your-host>/t/o/garbage` should reach the Worker rather than return a `302`.
3. Add the same **Bypass — Everyone** application for `<your-host>/img`, the remote-image proxy. Images load from the sandboxed message frame, which sends no cookies, so without the bypass every allowed image fails. Each `/img` URL carries an expiring HMAC signature the Worker issues only inside an authenticated read.
4. Add the same **Bypass — Everyone** application for `<your-host>/held`, the inline images of a message waiting for approval. They load from the same sandboxed frame, so without the bypass they fail too. Each `/held` URL carries an expiring HMAC signature the Worker issues only inside an authenticated read of that approval, and it stops working once the message is sent or rejected.
5. **If you forward mail**, add the same **Bypass — Everyone** application for `<your-host>/forward-confirm`. The person at a new forward address opens its confirmation link without signing in. The random token in the link is the only credential, and the page changes nothing until its Confirm button is pressed.

In Access mode, while `ADMIN_EMAILS` is unset every caller who passes the Access policy is an administrator of every mailbox, which is how this app originally shipped (`GET /api/v1/me` reports `enforced: false`). Setting `ADMIN_EMAILS` turns per-mailbox enforcement on as described in [Authorization](#authorization). If `ADMIN_EMAILS` is set but nothing parses out of it, enforcement stays **off** and the Worker logs an error on every request, so a malformed value cannot silently switch authorization on while matching nobody.

### Service tokens

In Access mode, machine callers use **Cloudflare Access service tokens** and are granted mailboxes exactly like people. Personal API tokens do not help here: Access is enforced at the edge, so a bearer token alone never reaches the Worker.

1. In Zero Trust, go to **Access → Service auth** and create a service token. You get a Client ID and Client Secret.
2. Add the token to the Access policy protecting this Worker (a *Service Auth* policy including that token).
3. In **Settings → Access**, add the token's **Client ID** as a service principal and grant it mailboxes. Give it a label — Client IDs are opaque, and you will want to know which one to revoke later.

```bash
curl https://your-worker.example.com/api/v1/mailboxes \
  -H "CF-Access-Client-Id: <client-id>" \
  -H "CF-Access-Client-Secret: <client-secret>"
```

The CLI reads these from `CLOUDMAIL_CLIENT_ID` / `CLOUDMAIL_CLIENT_SECRET`. Access mints a JWT whose `common_name` is the Client ID and which carries no `email`; the app resolves that to the grant you saved. A service token with no grant reaches nothing, and service tokens are never matched against `ADMIN_EMAILS` — a machine is only ever an administrator by an explicit grant.

### Troubleshooting Access

- `Invalid or expired Access token` usually means `POLICY_AUD` or `TEAM_DOMAIN` is wrong. [Turn Access off and on again](https://developers.cloudflare.com/changelog/post/2025-10-03-one-click-access-for-workers/) for the Worker to see the modal values, then reset both secrets.
- `Cloudflare Access must be configured in production` means the Worker is in Access mode without valid Access configuration. Either finish the Access setup above or switch to built-in sign-in (see [Migrating from Cloudflare Access](#migrating-from-cloudflare-access)).

# Changelog

Every cloudmail release, newest first. Your licence covers every 1.x release.

To update your deployment, see [docs/upgrade.md](docs/upgrade.md). In short, the
**cloudmail update** workflow in your copy of the repository opens a pull
request for each release, and merging it deploys the release.

A release heading can carry two flags:

- `[security]`: the release fixes a security problem. Update soon. The app
  tells admins about it, and the update workflow says so on its pull request.
- `[manual]`: the release has a step to do by hand, described under
  "Before you deploy" or "After you deploy". Automatic merging never takes
  these releases.

<!--
Format, read by scripts/release-notes.mjs and the licence server's release
feed. Each release is "## X.Y.Z - YYYY-MM-DD", then optional " [security]" and
" [manual]". Changes waiting for a release go under "## Unreleased", always
the first heading. A release pull request (branch release/X.Y.Z) bumps
"version" in package.json and renames them to the release's entry, after the
code ran on our own deployment; on merge, release.yml tags the repository and
publishes the GitHub Release. See docs/releasing.md. Patch: fixes only. Minor: new
features, nothing a customer must do. Major: something a customer must do, or
a change to what a licence covers.
-->

## Unreleased

## 1.37.1 - 2026-12-28

### Fixed

- **A domain's picture shows for everyone with a mailbox on it, not only admins.**
  The heading still drew a letter for anyone who wasn't an administrator. Saving a
  domain's icon, colour, picture or favicon now also shows without a reload.

## 1.37.0 - 2026-12-28

### Added

- **Give each site its own icon and colour.** The ⋯ menu on a domain's section of
  the Mailboxes page ("Site icon and colour") sets an icon and colour, an uploaded
  picture, or the site's favicon, fetched from its own pages with Google's favicon
  service as a fallback. The heading shows it instead of a bare letter. A logo or
  accent set in Settings → Products still wins.
- **GIF pictures for mailboxes and sites.** A small GIF is kept as it is, so an
  animated logo stays animated.

## 1.36.0 - 2026-12-27

### Added

- **Mailboxes are grouped by domain.** The Mailboxes page shows a section for each
  domain, with the logo and name from Settings → Products, its unread total, and a
  tile for each mailbox. A tile's icon shows what the address is for, such as
  support, billing or a person. Sections fold. With nine or more mailboxes there
  is also a search box, and buttons to show one domain.
- **Pin the mailboxes you use most.** The menu on a tile keeps a mailbox at the top
  of the page, the side pane and the mailbox switcher. Hiding a mailbox moved into
  the same menu. Pins and folded domains are kept in your browser.
- **Choose a picture for each mailbox.** "Picture and name" in a tile's menu, or
  Mailbox settings → Identity, sets an icon, one or two letters, an emoji or your
  own picture, with a colour and an internal name. Everyone with the mailbox sees
  them; the people you email never do. The picture also shows in All inboxes and
  its search, where it says which mailbox a message is in, and in ⌘K, Calendar,
  Contacts and the From field. It needs permission to manage the mailbox.
  The API has `PUT /api/v1/mailboxes/{mailboxId}/look`.
- The side pane and the mailbox switcher are grouped the same way, so a long
  address no longer hides which domain it is on. The switcher has a search box and
  shows unread mail.

### Changed

- The library that checks requests and settings (zod) is updated to version 4.
  Lists that are too long take much less memory to refuse. Nothing you send or
  store has to change.
- **Changing a message that waits for approval** no longer fails when the AI
  check of its text doesn't answer. It waits at most 10 seconds. The new text is
  then saved as written, and the Approvals page says that it was not checked. The
  API and MCP say so with `edit_unchecked`. A program, such as an API token with
  `approvals:manage`, can no longer approve such a message: a signed-in person
  has to. A message that would go out without approval is still refused when the
  check doesn't answer.
- The log no longer reports dropped `message.received` events as an error when
  nothing listens for them. It now warns when events wait longer than an hour
  although a webhook or the event stream is on.

### Fixed

- **Settings when your account can't be loaded** now says so and offers a
  **Try again** button instead of leaving the loading skeleton on screen.
- **All inboxes and the unread total left out mailboxes after the first 20.** The
  total now counts every mailbox. All inboxes shows up to 60 at once, and still
  says when some are left out.

## 1.35.0 - 2026-12-26

### Added

- **The app says when your AI gateway fails, and why.** Settings → System status
  checks the active gateway: whether it refuses the key, can't be reached, doesn't
  offer the model you chose, or is over its limit, with what to do about it.
  Settings → AI providers shows the same reason next to the gateway. Before, a
  refused key could go unnoticed for days, because most features kept working on
  Workers AI.

### Changed

- The tools that build and deploy the app are updated to versions without known
  security problems (wrangler, the Cloudflare plugin for Vite, the test tools).
  None of them runs in the deployed app. If you deploy from your own computer, you
  need Node.js 22.19 or newer; Cloudflare's builds and the update workflow have it.

### Fixed

- **Edit on a message that waits for approval** could replace the whole app with
  "Something went wrong". It happened mostly on the first edit after the page
  was opened.
- When the editor, the compose window or the agent can't be loaded, for example
  after an update while the tab was open, only that part says so and offers a
  reload. The rest of the page stays as it is, and a text can still be read and
  changed as HTML.
- The error page keeps the dark theme.
- The assistant tells you why it can't answer when the AI gateway refuses its key,
  can't be reached or is paused. Before, it stopped without a useful message.
- A new key for an AI gateway is used within half a minute. Before, a gateway
  that had refused the old key could stay paused for up to 5 more minutes.

## 1.34.1 - 2026-12-25

### Changed

- Requests to sign in, and others that work without signing in, are refused when
  they are too large, without being read to the end.

## 1.34.0 - 2026-12-25

This release is about sending. Messages no longer go out twice or fail without
you noticing.

### Added

- **A notice when it is not known whether a message was sent.** If the mail
  service gives no clear answer, a scheduled message, or one sent after the undo
  delay, is no longer sent again by itself: it could arrive twice. The mailbox
  says "We don't know if this message was sent" and offers "Send again" and "It
  was sent". Older messages that never got an answer show it too, and so do
  messages sent from a phone, over the API, by an agent, or by approving an
  agent's draft.
- **A notice when a message couldn't be sent.** When a message is refused after
  you have closed it, the mailbox shows the reason and a button that opens the
  draft. Before, only a small icon in Drafts told you.
- Webhooks: a new event, `message.delivery_unconfirmed`, for messages whose
  outcome is not known. Don't send again automatically when you get it. An
  endpoint hears it only after you add it. Webhook settings point out the
  endpoints that listen for failed sends but not for this one, with a button that
  adds it.

### Changed

- **Webhooks:** `message.delivery_failed` is no longer sent when it isn't known
  whether a message went out; `message.delivery_unconfirmed` is. If a program of
  yours acts on failed sends, add the new event to its endpoint.
- **API: the state of a scheduled send** (`status` in `GET …/scheduled-sends`):
  `failed` means refused for good, with the message in Drafts. `pending` with
  `attempts` above 0 means refused for now, and it will be tried again.
  `unconfirmed` means that it is not known. Until now only Resend and Amazon SES
  used it; now it can come with Cloudflare sending too.
- **API: "Send now"** (`POST …/scheduled-sends/{id}/send-now`) says which it is
  in `code`, with status 502: `send_failed`, `send_will_retry` (don't send it a
  second time) or `send_unconfirmed`. A message that was given up on before
  answers 409 `not_sent`.
- **API: a message sent with the send, reply or forward calls** whose outcome is
  not known has `delivery_status: queued` with the reason in `delivery_error`,
  and an `unconfirmed` entry in `GET …/scheduled-sends`. With Cloudflare sending
  it was `failed` before.
- **API: a repeat of a request to queue a message**, with the same
  `Idempotency-Key`, never sends a message that was undone or cancelled
  meanwhile. It gets the first answer again or, when that was lost, 409
  `send_cancelled`.
- **API: approving a held message** answers 502 with `code: send_unconfirmed`
  when it is not known whether it was sent. The approval ends as
  `sent_unconfirmed`, as before.
- A message that can't be sent as it is (for example an address that isn't set up
  for sending, a file that is too large, or a blocked recipient) goes back to
  Drafts at once and tells you why. Before, it was tried three times over
  several minutes first. Rate limits and other passing problems are still tried
  again, and the app says that the message is waiting.
- A scheduled message found more than a day after its time is moved to Drafts
  with a note instead of being sent late.
- CLI: webhooks can be set to `message.reply_received` and `followup.due`, and the
  list says "all" only for an endpoint that has every event.

### Fixed

- Drafts:
  - Pressing Send while the message was still being saved as a draft could leave
    a copy in Drafts, where it could be sent a second time. The same could bring
    back a message you had discarded.
  - When you clicked Compose, or opened another draft, while still writing, the
    words typed since the last automatic save were lost. They are now saved in
    the draft you were writing.
  - Going to another page, such as Calendar, while writing now closes the message
    and keeps it in Drafts. Before, it came back empty, or as it was before your
    last changes.
  - Editing a draft again right after closing it opens it with your last changes.
    Before, it could open an older version and save that over the newer one.
  - A draft that could not be saved offers "Try again" instead of losing the
    words.
- Sending and undo:
  - With the undo delay switched off, a reply left its conversation and the draft
    of a sent message stayed in Drafts. Both are fixed.
  - "Undo" and "Send now" say what happened. Both did their work, but the notice
    never came.
  - When the connection drops while you press Send, pressing it again sends the
    message once, not twice, and tells you what became of the first try.
  - A reply that failed and is opened again from Drafts keeps the address it was
    written from. Before, it changed to the mailbox's own address.
  - If sending fails after you have moved on to another message, a notice says so
    and that the message is in Drafts. Before, the error appeared in the window
    of the other message.
- Messages that could go out more than once:
  - A step of a sequence is no longer sent again when the mail service gave no
    clear answer. It could repeat every five minutes until one came. That
    person's sequence now stops, and the copy in Sent says that it is not known
    whether it went out. It stays stopped, also after "It was sent": to begin
    again, enroll the person again.
  - The same for a message that a rule forwards: it could go out up to four
    times.
- Scheduled mail, snoozed mail and reminders start again by themselves if a
  mailbox's timer got stuck.
- Approving an agent's message tells you when it is not known whether it was
  sent. Before, it could say "Try sending again", and with Cloudflare sending no
  copy was in Sent. The same for a message that an agent sends by itself: it is
  now in Sent before the mail service is asked.
- Resend and Amazon SES: a bounce reported before the send had finished is no
  longer shown as sent. When Resend doesn't answer and then refuses a second
  try, the message counts as unknown, not as not sent.
- Mail from the web app now always has a plain-text version beside the formatted
  one.

## 1.33.1 - 2026-12-23

### Security

- **The check for hidden instructions in mail finds much more.** cloudmail
  checks mail for text that tries to steer AI. That check now uses a model made
  for such decisions, and it was tested on long messages and in several
  languages. If you use your own AI gateway or chose a model for this check,
  nothing changes until you switch: Settings → AI providers has the choice, and
  System status tells you about it. If the new model can't be reached, the
  earlier one stands in, and mail that agents send over MCP after reading a
  message waits for your approval. No check finds everything, so keep approval
  on for mail that agents send.
- Automatic drafts and the assistant read at most 50,000 characters of a message
  or conversation.

### Changed

- **The assistant opens an email again before it talks about it.** Emails it
  answered by itself, and emails it read earlier in the chat, used to stay in
  its chat history as text. Now it keeps only their IDs and a few details such
  as the date, and reads the email when you ask about one. The same goes for
  drafts it wrote. This also keeps the emails themselves out of later turns.
  Your view of the chat stays the same.

### Fixed

- `cloudmail draft list` shows your drafts again. It asked for a folder that does
  not exist, so it always said there were none. `cloudmail schema` names the
  folder correctly too.
- "Quoted text" in a reply, or a message you opened, could sometimes show as an
  empty box in Chrome, Edge and other browsers built on Chromium. Mail you sent
  was not affected: it always had the quote.

## 1.33.0 - 2026-12-23

### Added

- **Open a GitHub issue from an email.** A new integration, GitHub Issues,
  and a new rule action, "Create ticket" (`create_ticket:<connection-id>`).
  A new conversation opens one issue in the repository you pick, and each
  reply to it is added to that issue as a comment. Copies of a group message
  make one issue, not one per member. If GitHub does not answer clearly
  whether it made an issue, CloudMail looks for it before trying again. If it
  has no way to tell, the ticket fails and asks you to look in the repository
  before you press Retry. An issue's replies stay in the repository it was
  opened in, even if you point the connection at another one later. After a
  year with no new mail in a conversation, a later reply opens a new issue.
  Install it under Settings →
  Integrations, then connect a repository with a fine-grained access token
  that can read and write its issues. "Test" only checks the token and the
  repository; it opens nothing, and it warns when the repository is public
  or the token cannot set labels.
- "Create ticket" never acts on automated mail, mailing lists or mail from
  GitHub, Linear, Jira and Zendesk, whatever the rule's own "Unless"
  conditions say, so a ticket system's email cannot open a ticket of its own.
  The action works on rules for received mail and replies, not on rules for
  sent, bounced or opened mail.
- `GET /api/v1/connections/{id}/tickets` lists a connection's recent tickets,
  and `POST /api/v1/connections/{id}/tickets/{ticketId}/retry` tries a failed
  one again. Also in the app (Recent tickets), the CLI
  (`cloudmail connection tickets` and `retry-ticket`, `--repo` on
  `connection create`), the SDKs and the MCP tools `list_connection_tickets`
  and `retry_ticket`.
- A Linear adapter is built but not yet enabled. It is turned on once it has been
  checked against the real service.
- If you go back to 1.32.1 after this release, your mail, your other rules and
  your chat connections keep working. No tickets are opened while you are on
  1.32.1, and mail that arrives in that time gets no ticket or comment later.
  Your GitHub connection is listed as Discord there; leave it as it is. After
  you update again it works as before, and new replies reach their issues.

### Fixed

- An image written with no space before its next attribute
  (`src="cid:logo"alt="Logo"`) keeps its description in the reader.
- The daily AI limit for labelling now counts an injection check that had to be
  asked a second time.

### Changed

- The library that finds a message's own images (parse5) and the build and test
  tools (Vite, Vitest, PostCSS, Babel and others) move to versions with
  published fixes, where a compatible one exists.

## 1.32.1 - 2026-12-23 [security]

### Security

- **Security fixes** for deployments with more than one user, and for the check
  that looks for instructions aimed at the AI in incoming mail. The second
  applies to every deployment. Update as soon as you can.
- If you chose your own model for the injection check, it must now give a clear
  answer. A message counts as suspicious when it doesn't. Models that think
  before they answer get more room for it, and Settings → System status shows
  when the check gets no clear answer.

### Fixed

- **A message can no longer grow without end in the reader.** A message
  sized to the window (`height: 100vh` and every other way of writing it)
  made the reader's frame grow, which made the message grow, on and on. The
  frame now notices when a message's height follows its own, stops growing,
  and lets the rest of the message scroll inside it. Ordinary mail, wide
  newsletters and mail whose pictures load one by one keep their full
  height as before. A frame is also never taller than 20,000px; a longer
  message scrolls for the rest.
- **Images in a held message show on the Approvals page.** When an agent's
  message draws an image it attached (a `cid:` image), the approval page now
  shows that image instead of a broken one. Images from other sites stay
  blocked. Pictures in the message no longer appear in the list of attached
  files.
- Approvals keep attachment names visible after a decision and when an inline
  image is unavailable. Inline images also resolve when the message uses
  unquoted image sources or spaces around `src` values, including when the
  approval was read from the list across mailboxes.
- **Pictures inside a message show in the reader.** A logo or screenshot that
  the sender placed in the message itself (a `cid:` image) was a broken
  picture. The reader draws messages in a sealed frame that carries no
  sign-in, so the image request was refused. Each such image now has its own
  signed address, which serves that one image, expires within two days, and is
  only given out with the message. Nothing to set up, also behind Cloudflare
  Access.
- **A stalled injection check no longer costs a message its labels.** Before AI
  reads a new message, it is checked for instructions aimed at the AI. Now
  and then Workers AI never answered that check, and after 15 seconds the
  message was filed as suspicious: no labels, no second look, and an
  automatic draft with fewer tools. When a check has not answered after 6
  seconds, a second one now starts beside it and the first answer counts. If
  both fail, labelling tries the message again.
- "Label recent mail" stops after three failures in a row instead of spending
  the day's AI limit on them, and one message that always fails no longer
  holds up the rest.

### Added

- The API returns each held attachment's `disposition` and `content_id`, and
  `GET /api/v1/mailboxes/:mailbox/approvals/:id/messages/:m/attachments/:a`
  downloads one while the approval is pending or failed.
  The CLI command is `cloudmail approval attachment`. The TypeScript and
  Python SDK source trees also include `approvals.attachment()`; SDK packages
  are published separately from the app.

## 1.31.2 - 2026-12-21 [security]

### Security

- **Updated the libraries that handle mail, requests and the editor** to
  versions with published security fixes. Update soon.
  - `hono` 4.13.27: the server's router and middleware.
  - `dompurify` 3.5.2: cleans message HTML before it is shown.
  - `markdown-it` 14.3.4 and `linkify-it` 5.0.4: render Markdown bodies.
    Some messages could take very long to render.
  - `react-router` 7.18.8: pages and server rendering. Some paths could take
    very long to match.
  - `drizzle-orm` 0.45.4: SQL identifier escaping.
  - The editor (Tiptap 3.35.3, `prosemirror-view` 1.44.4): an XSS issue on
    paste and slow Markdown parsing.
  - `@dicebear` 9.4.3: sender pictures, SVG injection.

  Nothing changes in how the app works, and there is nothing to do after the
  update.

## 1.31.1 - 2026-12-21

### Fixed

Three edge cases in 1.31.0's per-endpoint webhook queues, from review:

- **While the licence is locked**, an endpoint's own queue now still tells
  the deployment how many deliveries it holds, so `pending.shard` in
  `cloudmail webhook engine` is right. The roll back steps wait for that
  number to reach 0.
- **If an endpoint's queue could not report back** (an endpoint switched off
  after a 410, a failure streak, a pause), it reports again before it reads
  the endpoint's settings, instead of overwriting what it found.
- **A long backlog of retries** in the shared queue can no longer hold back
  moving endpoints to their own queues: due work takes turns.

## 1.31.0 - 2026-12-21

### Changed

- **Each webhook endpoint is sent from its own queue.** Until now every
  endpoint shared one queue, so one slow or failing receiver held up the
  others. Each endpoint now gets its own queue (a Durable Object of the
  kind integrations already use, so there is no new Cloudflare resource and
  nothing to set up). Endpoint ids, URLs, secrets, payloads, signatures, event
  ids and the retry schedule are unchanged. After the update, endpoints move
  one at a time, about every 15 seconds. Deliveries queued before an endpoint
  moved still go out from the shared queue, and its delivery log shows both.
  Deliveries from an endpoint's own queue have longer ids
  (`whd_<endpoint>_<uuid>`). If an endpoint's queue cannot be reached for 15
  minutes, its waiting events go out from the shared queue instead and it
  stays there for an hour. In that rare case an event can arrive twice under
  two delivery ids: receivers should drop repeats by the event `id`.
- New for administrators: `GET /api/v1/webhooks/engine` (also
  `cloudmail webhook engine` and the MCP tool `get_webhook_engine`) shows the
  move. `PUT /api/v1/webhooks/engine` with `{"target": "legacy"}`
  (`cloudmail webhook engine --set legacy`) moves every endpoint back at once.
  Each webhook in the API now has an `engine` field: `shard` or `legacy`.

### What to check after updating

- `cloudmail webhook engine` (or the API): `endpoints.shard` reaches the
  number of endpoints within a few minutes, and `handingOver` stays near 0.
- Each endpoint's delivery log (Settings → Webhooks) keeps showing new
  deliveries as before, and **Send test** still succeeds.

### Before rolling back

- 1.30.x cannot read the endpoints' own queues. Run
  `cloudmail webhook engine --set legacy` first, and wait until
  `pending.shard` is 0, before deploying an older version.

### Fixed

- Changing only a rule's trigger to `sent`, `bounced`, `opened` or
  `followup_due`, when the rule had actions other than Notify, answered 422
  without a code. It now carries `code: "event_rule_actions"`, like creating
  such a rule.

## 1.30.1 - 2026-12-21

### Fixed

- **The new rule triggers in the app and the CLI.** 1.30.0 added rules that
  run when you send a message, when it bounces, when it is opened and when a
  follow-up comes due, but only the API, the SDKs and MCP could make them.
  The rule editor's **When** menu now has them, offers only **Notify** for
  them, and keeps a rule's Notify actions when you switch to one. The CLI
  takes `--when sent`, `bounced`, `opened` and `followup_due`, and says
  before sending when such a rule asks for anything but `notify:`.
- Creating such a rule with an action other than Notify through the API
  answered 500. It now answers 422 with code `event_rule_actions`, and a rule
  limit reached in storage answers 422 as intended.
- **ntfy.sh and its daily limit.** The public ntfy.sh limits anonymous
  messages per sending IP, and Cloudflare Workers share their outgoing IPs,
  so it can refuse with "daily message quota reached". CloudMail waits and
  retries, but use an ntfy.sh access token (`?auth=`) or your own ntfy
  server for notifications you rely on. The Integrations docs say so.

## 1.30.0 - 2026-12-21

### Added

- **Slack, Telegram, Microsoft Teams and ntfy integrations**, beside
  Discord. An administrator installs each one in Workspace settings →
  Integrations; then a rule's **Notify** action can post to a Slack channel
  (incoming webhook), a Telegram chat (your own bot), a Teams channel (a
  Workflows URL) or a phone through ntfy (ntfy.sh or your own server). Each
  calls only its own service, and nothing in an email can ping a channel.
- **Telegram pairing.** Make a Telegram connection with your bot's token,
  send the bot a message, then pick the chat in the app,
  `cloudmail connection pair` or MCP `pair_connection`.
- **Rules on mail you sent.** A rule can now run when a message is sent,
  bounces, is first opened, or a follow-up reminder comes due with no reply.
  These rules notify (for example "Bounced: Invoice 42" in Slack). A
  mailbox does this work only while it has such a rule.
- **New webhook event `followup.due`** when a follow-up reminder comes due.
- **Update pull requests explain a Durable Object migration.** When a future
  release adds one, its update pull request says that the Workers Builds
  preview check fails for that reason (Cloudflare cannot upload a preview of a
  migration) and that merging is safe.

### Changed

- In Discord notifications the field that named the mailbox is now called
  "Mailbox" (it was "To").
- Replacing a Telegram connection's bot token clears its paired chat: pair
  the new bot again.

### Before rolling back

- 1.29.x does not know the new rule triggers and would run a "sent",
  "bounced", "opened" or "follow-up due" rule on every incoming message, and
  it cannot send to Slack, Telegram, Teams or ntfy connections. Turn off the
  rules that notify through those, and the event rules, before deploying an
  older version.
- Let the Slack, Telegram, Teams and ntfy connections send what they have
  queued before rolling back. 1.29.x does not send to them. With Discord
  installed, it fails queued Slack, Teams and ntfy notifications at once;
  Telegram ones, and all of them without Discord, are retried and fail after
  3 days. It keeps only a connection's 200 most recent finished
  notifications. After updating again, failed ones that were kept can be sent
  with Retry: the app lists the latest 50, and
  `GET /api/v1/connections/:id/deliveries?limit=200` lists the rest.

## 1.29.2 - 2026-12-20

### Changed

- **One email about forwarding that was already on.** For a mailbox that
  forwarded mail before forward addresses had to confirm, its people get one
  email naming the address, with a link to turn forwarding off. Forwarding
  itself keeps working as before. If the email could not be sent, it is tried
  again later, and it is not sent while forwarding points somewhere else.

## 1.29.1 - 2026-12-19

### Fixed

- **AI triage filed real mail as Spam.** Since 1.26.2 made the AI checks work
  again, a mailbox with the Spam or Cold outreach label switched on could
  have ordinary mail moved to Spam or Sales pitch: sign-in codes, invoice
  notices, login alerts, and its own product's notifications (new sign-ups,
  payments). The default triage model, Llama 4 Scout, labelled about 3 in 10
  ordinary messages spam and said it was sure. Three changes:
  - Mail that passed sender authentication and comes from the mailbox's own
    domain is never moved by an AI label. It still gets the label and stays
    where it was. A forged From on your domain fails authentication and is
    not covered.
  - The default triage model is now
    `@cf/meta/llama-3.3-70b-instruct-fp8-fast`. On the same 87 ordinary
    messages it moved none to Spam, where Llama 4 Scout moved 25. A model you
    picked for triage in Settings → AI providers is kept.
  - The triage prompt now says that mail from services you have an account
    with, and your own product's notifications, are neither spam nor cold
    outreach. It is sent only when a label moves mail.
- **Check your folders.** If AI triage was on with the Spam or Cold outreach
  label after you updated to 1.26.2 through 1.29.0, look through Spam and
  Sales pitch in those mailboxes and move back anything that is not junk.
  Moving a message back also teaches triage not to label mail like it.

## 1.29.0 - 2026-12-19

This release adds a Durable Object class (`ConnectorDO`, migration `v8`).
Updating applies it on its own, with nothing to do by hand. Once it is
deployed, Cloudflare will not roll the Worker back to a version from before
it (`wrangler rollback` to 1.28.x is refused); a fix comes as a newer release.

### Added

- **Integrations, starting with Discord.** Workspace settings has a new
  Integrations section. An administrator installs an integration once; then
  anyone who manages a mailbox's settings can make a **connection**, such as
  a Discord channel, by pasting its webhook URL. A rule action **Notify**
  posts a short card for each matching message: sender, subject, a snippet
  and a link back to the message. Nothing runs and nothing costs anything
  until a rule uses one.
- Delivery is queued per connection, retried when Discord is busy or rate
  limits, and paused with a reason when Discord refuses the URL (the webhook
  was deleted). Replacing the URL sends what waited, up to 3 days. Each
  connection lists its recent notifications, with Retry, and has a Test
  button. Notifications go only to Discord's own hosts and only for the
  mailboxes the connection covers, checked when each one is sent.
- The webhook URL is encrypted at rest, as AI provider keys are, and is
  never shown again; the app shows its last four characters.
- API: `GET /api/v1/adapters`, `POST /api/v1/adapters/:type/install`,
  `DELETE /api/v1/adapters/:type`, and `/api/v1/connections` with `test`,
  `deliveries`, `retry` and `adopt`. CLI: `cloudmail adapter` and
  `cloudmail connection`, and `--then notify:<id>` on rules. MCP:
  `list_adapters`, `install_adapter`, `list_connections`,
  `create_connection`, `test_connection` and `delete_connection`. The SDK
  sources in this repository have `adapters` and `connections`; they reach
  npm and PyPI with the next SDK release.

## 1.28.0 - 2026-12-19

### Added

- **Acknowledge new conversations with a template.** A rule can answer the
  sender with a saved template, such as "We got your message". It only answers
  new conversations, never automated mail, lists or senders that fail
  authentication, and at most once per sender per rule per day.
- **Choose who gets your out-of-office reply.** Everyone, only people you
  have written to, or only people at your own domain. You can also set a
  different message for people at your own domain.
- **A webhook event for replies.** `message.reply_received` fires when a
  reply to mail the mailbox sent arrives, as well as `message.received`.
- `cloudmail autoreply show|on|off` switches the out-of-office reply on for a
  period from the command line.

### Fixed

- **"Known senders only" now works.** The out-of-office setting was saved but
  not applied.
- **Out-of-office replies follow the email standards more closely.** They go
  to the sender's envelope address, and are never sent to mail systems, list
  managers, no-reply addresses, copies where you were only Bcc'd, or a bulk
  sender's bounce address.
- Webhooks for deployment-wide events (budget, deliverability) no longer make
  every mailbox read its delivery log.

## 1.27.0 - 2026-12-19

### Added

- **Rules can check much more.** Besides sender, recipients, subject, body
  and attachments, a rule can now look at the sender's domain and name, the
  address the mail was sent to (an alias or a group), any header, mailing
  list mail, automated mail, attachment names and types, size, whether the
  sender passed authentication, spam, and whether you have written to the
  sender before. Text can be matched with `*` and `?` wildcards.
- **"Unless" and reply rules.** A rule can have conditions that skip it
  ("unless it is a mailing list"), and can run only when someone replies to
  mail you sent.
- **Rules can forward and copy.** A rule can forward a message to a confirmed
  forward address, or put a copy in another mailbox you can read. A forward
  is recorded together with the message and is retried if sending fails. It is
  never sent for spam, binned mail, mail that failed authentication, or mail
  that was forwarded once already.
- **Try a rule before you save it.** Preview shows which of your 50 most
  recent messages a rule would match and what it would do, without changing
  anything. You can also see why a rule did or didn't match a message, and
  which messages it matched lately.
- All of this works from the API, `cloudmail rule preview|test|runs`,
  `cloudmail forward-address list|add|remove`, both SDKs and the MCP tools
  `preview_rule`, `test_rule`, `list_rule_runs` and `*_forward_address`.

### Changed

- **Forward addresses must confirm.** Mail is forwarded only to an address
  that confirmed with a link sent to it. The mailbox's people are told when
  an address is added and when it confirms. Forwarding that was set up before
  this release keeps working as it did, with no email about it. An API token
  needs the new `forwarding:manage` scope to add a forward address.

### After you deploy

- Only if you sign in with Cloudflare Access and add new forward addresses:
  add a Bypass application for `/forward-confirm`, as for `/u` and `/img`.
  See docs/reference.md.

## 1.26.2 - 2026-12-19

### Fixed

- **AI works again on Workers AI.** Cloudflare retired the models cloudmail
  used by default on 2026-11-20, so every call to them failed. Since then the
  assistant, auto-drafts, nudges, Ask, the daily brief and writing help
  stopped answering, thread summaries and reply reminders failed, and the
  prompt-injection check failed closed, which skipped every auto-draft. The
  defaults are now `@cf/openai/gpt-oss-120b` for the agent and
  `@cf/meta/llama-4-scout-17b-16e-instruct` (already used for triage) for
  summaries, reply detection and the injection check. Nothing to do: a
  deployment that picked no model in Settings → AI providers uses the new
  ones as soon as it updates. A model you set yourself is kept: the
  `SUMMARY_MODEL` variable in your environment and your picks in Settings →
  AI providers still win over the defaults. If what you set is a retired
  model, such as Kimi K2.5 or K2.6, change it; calls to it fail.
- The built-in model lists no longer offer models Cloudflare has retired.

## 1.26.1 - 2026-12-19

### Fixed

- **Automatic merging no longer stops over workflow files.** A copy with
  automatic merging on (`CLOUDMAIL_AUTO_MERGE`) stopped merging by itself the
  first time a release changed a file under `.github/workflows`, and never
  started again. **If yours stopped: merge the pull request "Update cloudmail
  to 1.26.1" (or a newer release) in your copy once by hand.** If the open
  pull request is for an older release, or there is none, get a fresh one
  first: Actions → cloudmail update → Run workflow. If your copy gets an issue
  with that title instead, its link opens the pull request. After that one
  merge, releases merge by themselves again.
- Updates leave your copy's workflow files as they are and say which ones in
  the pull request, without waiting for you. To bring the newer files in, run
  `npm run update` on your computer once. The three release workflows only run
  in the public repository, so updates never touch or mention them.
- 1.26.0 changed `.github/workflows/ci.yml`, which stopped automatic merging
  in every copy that had it on. This release puts the file back as it was, so
  a copy that waited on 1.26.0 merges this release by itself on its next daily
  check, unless it was already waiting on an older release (see above).
- The tests for the release workflows run only in the public repository. In a
  copy made before 1.14.0 they failed after an update, because that copy has
  no `release.yml`, and a failed check also stops automatic merging.
- The Updates page says what to do when a release is still waiting with
  automatic merging on.

## 1.26.0 - 2026-12-19

### Changed

- **Incoming mail costs less when nothing listens to it.** Every message used
  to be handed to the webhook and live event stream objects, even on a
  deployment with no webhook and no stream client: three extra Durable Object
  requests and a few storage writes per message, which count against the
  Workers Free plan's daily allowance. Now each mailbox knows whether anything
  is listening and skips that work when nothing is. Nothing is lost: the event
  is still recorded with the message, and sent if a webhook is added later.
- **The live event stream runs only while it is used.** Mailboxes feed it for
  24 hours after a client connects, so a client that drops can still catch up.
  A client connecting for the first time after a quiet day gets events from
  the moment it connects.

### Fixed

- **Rules no longer slow down on long messages.** Each rule condition used to
  lowercase the whole message body again. A field is now prepared once per
  message, and body conditions look at the first 32 KB of text.

## 1.25.1 - 2026-12-19

### Fixed

- **CLI help works for commands with a second name.** `cloudmail approval
  show --help`, `approval policy --help`, `agent-inbox delete --help`,
  `import file --help` and `attachment get --help` stopped with a template
  error instead of printing help.

## 1.25.0 - 2026-12-19

### Fixed

- **`cloudmail draft update` no longer wipes the draft.** Changing one field,
  such as `--body` or `--attach`, used to clear the recipients, the subject and
  the conversation the draft belonged to. The CLI now keeps every field you
  don't pass.
- **`--attach` on a draft stores the file.** `draft create --attach` and
  `draft update --attach` on a draft without attachments used to drop the
  file. For a draft that already has attachments, the CLI now says to pass
  `--replace-attachments` with the full set instead of dropping the new one.

### Changed

- **The CLI answers the commands agents guess.** `approval get` and
  `attachment download` now work (as `approval show` and `attachment get`).
  A wrong guess such as `cloudmail whoami`, `mail folders`, `config list` or
  `sending status` names the right command, and `cloudmail update` explains how
  to install the latest CLI. An unknown flag names the one you probably meant,
  for example `--text` when `mail reply` gets `--body`.
- **`--select` warns about a field name no result has**, and lists the fields
  that are there. Before, `--select id,to` quietly returned ids only.
- `cloudmail guide` says to keep stderr apart from stdout when parsing JSON.

## 1.24.0 - 2026-12-15

### Changed

- **Approvals show the whole conversation.** Opening a message an agent
  wants to send now shows it in its thread, the way the mailbox shows a
  conversation: what the other side wrote, what you replied, and the held
  message last. The held message has a blue border and a label that says it
  is not sent yet and which agent wrote it. Approve and send, Reject and Edit
  sit on it. The page now has a list on the left and the conversation on the
  right, like the mailbox.
- A held message is shown whole: "Hide signatures" and quote folding don't
  apply to it, and it never loads images from other sites, even from a sender
  whose images you always show. A batch shows each recipient's own subject.

## 1.23.0 - 2026-12-15

### Changed

- **Settings are shorter and easier to read.** Every settings page has a
  short title and one plain line of description, and the long explanations
  are gone. The pages sit in a wider column centred on the screen. On a phone,
  settings groups are no longer boxes inside boxes.
- **Mailbox settings has tabs.** The one long page is now General, Filtering,
  AI, Privacy, Sharing and Limits, each with its own link. Save still covers
  every tab. Old links such as `settings#triage` open the right tab.
- **Long lists have their own pages.** The mailbox access log, a webhook's
  delivery history, and the full lists of API tokens and signed-in browsers
  each open on a page of their own instead of filling the settings page.
- **The access logs are easier to scan.** Each entry reads "who did what",
  with the details on a second line and a short time on the right.
- **One switch everywhere.** The mailbox settings pages had their own on/off
  switches in a lighter blue. They now use the app's switch.
- **Clearer section names.** "Sending & notifications" is now "Undo send &
  alerts" and "Notifications" is "Push notifications", so the two pages no
  longer look like the same thing. Other names are shorter: "Appearance",
  "Auto drafts", "Users", "Cloudflare", "Privacy".

## 1.22.2 - 2026-12-15

### Fixed

- **The Summary card has no extra space above its title.** The gap above the
  "Summary" line now matches the gap under the last bullet.

## 1.22.1 - 2026-12-14

### Fixed

- **The approval link from an agent opens the message.** When an agent's send
  waits for approval, the link it gets back from MCP, the API or the CLI is now
  always a full link. Before, a new deployment could hand back a bare path that
  nobody could click; it now uses the address the agent connected to until the
  app's own address is known. The link opens the held message inside its
  conversation, with Approve and Reject on it, and Edit for a single message.
- The CLI prints the link on a line of its own, so the terminal makes it
  clickable, and `cloudmail approval wait` shows it again while the message is
  still waiting.
- `list_pending_sends` and `get_pending_send` in MCP return the same link, so an
  agent checking back later can hand it to you again.

## 1.20.1 - 2026-12-14

### Fixed

- **Letters with a table in them keep their margins.** A reply with a small
  table pasted into it, or with a hidden tracking image above the quote, was
  taken for a designed newsletter and shown edge to edge, with the text against
  the frame. Such messages now keep the reading gutter. Newsletters are shown
  full width as before.

## 1.20.0 - 2026-12-14

### Added

- **A notice for every new release.** Admins see a strip under the top bar
  when a release is out, not only for security fixes. It says when the
  release fixes a security problem or has a manual step, and links to the
  **Updates** page. Dismissing it hides that release only; a later
  release, or one that turns out to be a security fix, shows again.
- **An Updates page.** **Updates** in the profile menu (admins only) lists
  every release between yours and the newest, with their notes, and walks
  through backup, the update pull request and the deploy. It replaces
  Settings → Updates; old links go to the new page. With `CLOUDMAIL_UPDATE_REPOSITORY` and a
  `CLOUDMAIL_UPDATE_TOKEN` secret on the Worker, **Prepare update on GitHub**
  runs your copy's update workflow for that exact release. See
  [the upgrade guide](https://github.com/cloudmail-hq/cloudmail/blob/main/docs/upgrade.md).
- **Migration check after an update.** Once the new version answers, the page
  checks that the accounts database and every mailbox ran their migrations and
  names any mailbox that didn't. **Verify migrations** runs it again on demand.
- **Open tabs notice the new version.** A tab left open during an update shows
  a **Reload** notice instead of running old code against the new Worker. It
  never reloads by itself, so a draft that hasn't saved yet stays.

### Changed

- The updater stops, and changes nothing, when it can't find the public
  commit your copy was made from, when a release tag doesn't match its
  version, or when a release would delete, rename or transfer a Durable Object
  class, reuse a migration tag, or point a storage binding elsewhere.
  Automatic merging also waits for you when `wrangler.jsonc` values conflict.
  Update pull requests no longer print `wrangler.jsonc` values, only their
  names.
- The update workflow file changed. Its own token can't update it, so the
  pull request for this release says so: copy the file from the release into
  the branch, or run `npm run update` on your computer after merging.

## 1.19.4 - 2026-12-14

### Fixed

- **People and Contacts have room at the edges.** On a computer the list and
  the open person or contact are now two rounded panels 8px in from the window
  and 8px apart, like Mail's list and reader, instead of one surface running
  edge to edge. Rows are inset rounded tiles as in the mail list, so an avatar
  sits 26px from the window (it was 12px) and the highlight no longer touches
  the panel edge. A contact's address, phone and note line up under the name.
- **People and Contacts on a phone.** Rows sit 6px in from the screen edge, as
  in the mail list. An opened person's Back is an arrow, not the word, so at
  320px the name starts 104px in instead of 120px. Their messages are flush
  rows split by a rule rather than cards 16px in, so an opened message's text
  gets the full width. "All contacts" is a 44px row whose arrow lines up with
  the contact below it.

## 1.19.3 - 2026-12-14

### Fixed

- **Mail's side panel lines up.** The mailbox list on All inboxes and the
  folder list in a mailbox now start 10px in, the same as the mailbox card
  and Compose above them. The mailbox list had sat 4px further out, so its
  highlighted row was wider than the button above it.

## 1.19.2 - 2026-12-14

### Changed

- **Sequence sends no longer slow down as history grows.** The five-minute
  sequence check used to read every sequence step ever scheduled to find the
  few that were due, so it got slower with every send and could hit
  Cloudflare's per-run request limit at about 1,000 steps. It now keeps a small
  index of pending steps and reads only the due ones (3 storage calls on a quiet
  run instead of one per step ever written). Existing steps are indexed
  automatically in small batches over the first runs after updating; nothing
  to do.
  If you ever roll back to a version before 1.19.2 and then update again,
  delete the `sequence-index/backfill.json` object from your R2 bucket
  before you update, so the update indexes the steps enrolled during the
  rollback. Deleting it after the update can leave those steps unsent until
  the Worker restarts.

## 1.19.1 - 2026-12-14

### Fixed

- **Write with AI leaves code blocks alone.** Write and Rewrite now refuse a
  message with a code block, as they do for images, links and tables, because
  a plain-text suggestion would lose its indentation.
- **Cleaner subject and body suggestions.** A reply that starts with "Sure!"
  or "Of course." no longer becomes the subject, and a short "Subject:" label
  the model leaves at the end of a written message is removed.

## 1.19.0 - 2026-12-14

### Added

- **Select people and contacts from their picture.** On People and Contacts,
  the checkbox now sits where the avatar is, as in the mail list: hover a row
  (or tap its picture on a phone) to tick it, and once anything is ticked
  every row shows its checkbox. A bar above the list shows how many are
  selected, with select all, **Email selected** (one new message to all of
  them) and clear. People adds **Mark selected as read**; Contacts adds
  **Delete selected**, which asks first and removes up to 100 contacts at a
  time.

### Changed

- **No empty strip before the avatars.** People kept a hidden checkbox column
  in front of every avatar, which left a blank gap on the left of each row.
  The mail list's rows also start closer to the edge, and the select-all box
  now lines up with the row checkboxes below it.

## 1.18.0 - 2026-12-14

### Added

- **Write with AI in the composer.** A "Write with AI" button in the
  composer's footer opens a box where you say what you want to send, and AI
  writes the message for you to read and change. **Rewrite** rewords what you
  have already written in the tone (neutral, friendly, formal) and length
  (short, medium, long) you pick, and **Suggest subject** fills the subject
  line from the message. When you reply, AI reads the message you are
  answering. Your signature and the quoted message stay as they are, and
  Cmd+Z (Ctrl+Z) takes the suggestion back. Nothing is sent for you; the
  draft saves itself as usual.
  It uses the new `compose_assist` AI role, so you can route it to any model
  under Settings → AI providers. API: `POST /api/v1/mailboxes/{mailbox}/compose/assist`.

## 1.17.3 - 2026-12-14

### Changed

- **Delivery checks read only new events.** The five-minute delivery check
  used to re-read a whole week of sending events and wake every mailbox that
  sent mail that week. It now reads from where the last check stopped (with a
  15-minute overlap) and wakes only mailboxes with new events. A full one-week
  pass still runs once a day, and on the first run after updating.

## 1.17.2 - 2026-12-14

### Changed

- **The mail list redraws only the rows that change.** Opening a thread used to
  redraw every row many times (171 row renders for 19 rows); it now redraws 4.
  Moving with `j` redraws 2 rows instead of 57. Rows look and behave exactly as
  before.
- **Phones no longer download the editor in the background.** On touch
  devices the composer loads when you start writing instead of two seconds
  after every mail page loads (about 590 KB less script on a phone). With Data
  Saver on, nothing is preloaded.

## 1.17.1 - 2026-12-14

### Changed

- **Conversations open faster.** The conversation is requested together with
  the message instead of after it, using the thread id already in the list.
  With 150 ms of network latency, opening a thread went from about 375 ms to
  225 ms. Marking a thread read no longer fetches the open message again.
- **Downloads support resuming and seeking.** Attachments and original
  messages answer `Range` (206), `If-None-Match` (304) and out-of-range
  requests (416), and always send `ETag`, `Content-Length` and
  `Accept-Ranges`. Video and audio seeking, PDF viewers and resumed downloads
  no longer read the whole file each time.

## 1.17.0 - 2026-12-13

### Added

- **Conversations open faster.** Resting the pointer on a row for a moment,
  or pressing it on a phone, loads that conversation in the background, so
  it shows at once when you open it. Loading marks nothing read.
- **Previous and next conversation in the reader.** Up and down arrows beside
  Back step to the conversation above or below in the list, like `k` and `j`.
- **Attachments from the whole conversation in one place.** When files came in
  over several messages, an "Attachments" strip above the thread lists them
  all, so you don't have to scroll to find the one sent three replies ago.
- **Number keys switch inbox tabs.** In the Inbox, `1` opens the first split
  tab, `2` the second, and so on.

### Changed

- **Print covers the whole conversation.** Print now prints every message,
  oldest first, each with its own sender, recipients, date and attachment
  names. Drafts are left out.
## 1.16.3 - 2026-12-13

### Fixed

- **A send interrupted mid-delivery no longer sits in Scheduled forever.** If
  the Worker stopped while handing a scheduled or undo-window message to the
  provider, the message stayed in Scheduled with no error. After 10 minutes it
  now moves to Sent marked "delivery was interrupted". It is not sent again,
  because the provider may already have accepted it.
- **Mail moved back into Trash gets a fresh 30-day clock.** A message taken out
  of Trash with a normal move and later moved back in kept its old trash date,
  so the retention sweep could delete it right away. Moves now clear the date
  when a message leaves Trash and set it when one enters.
- **Subject threading matches whole addresses.** Mail without reply headers
  could join another person's conversation with the same subject when one
  address contained the other (`bob@` and `jimbob@`).
- **Deleted mailboxes leave no alarm behind.** Deleting a mailbox now also
  cancels its pending alarm, so a mailbox re-created at the same address does
  not inherit it.
- **`page` and `limit` with decimals no longer fail.** `?limit=10.5` on the
  list and search API returned a server error; it is now rounded down.

## 1.16.2 - 2026-12-13

### Changed

- **Faster mail lists on big mailboxes.** The conversation list no longer scans
  and copies every message in the mailbox on each page; it reads only the
  folder's conversations. On a 50,000-message test mailbox a page went from
  about 530 ms to 300 ms, with the same results.
- **Faster folder counts.** The sidebar's unread and total counts come from an
  index instead of a pass over every message (about 40 ms to 1 ms at 50,000
  messages).
- **One round trip less per list, search and label view.** The page and its
  count are requested at the same time.
- **Quicker mailbox start-up.** Applied migrations are read in one query
  instead of one query per migration each time a mailbox wakes.
- **Smaller pages.** The two-factor set-up screen and the validation library no
  longer load on every signed-in page (about 28 KB gzip less on the inbox).

## 1.16.1 - 2026-12-13

### Changed

- **One bold line per list row.** As in Zero, the sender is bold on an unread
  row and medium on a read one, and the subject stays regular weight. Unread
  subjects are full ink and read ones grey, so the list is calmer and still
  shows what is new.

## 1.16.0 - 2026-12-13

### Changed

- **Filters are filled tiles.** Unread, Starred, Attachments and the sort
  control under the list are filled with 8px corners and no outline, after
  Zero's category bar, and a filter that is on turns solid blue.
- **Compose is calmer.** Send is a smaller button that shows its shortcut on
  it, Attach is a labelled button, recipient chips show a larger avatar at
  body text size, and the window has rounder corners.
## 1.15.1 - 2026-12-13

### Changed

- **Contacts show faces.** The Contacts page shows the same drawn face for
  each address as the mail list does, instead of coloured initials. The
  initials still show while a face loads, or when sender pictures are turned
  off in Settings → Privacy. A contact card never gets a company logo or a
  photo, because it is not a checked message.

## 1.15.0 - 2026-12-13

### Changed

- **Mail uses Zero's icons.** The sidebar, list, toolbar, selection bar and
  reader draw 32 filled icons taken from Zero (Mail-0/Zero, MIT, see
  `LICENSES/MIT-Zero.txt`) in place of the outline set. They follow the text
  colour, so they suit light and dark themes.
- **Empty lists show one picture and one line.** An empty folder, label,
  search, filter, Screener, Awaiting reply or All inboxes now shows Zero's
  letter drawing, a title, a short line and at most one button.
- **List rows are rounded and have no dividers.** The open row is tinted, the
  thread size shows as `[4]` after the sender, and the date stays quiet.
- **The reader header is calmer.** The subject is set in medium weight with
  the thread size after it, and Reply, Reply all and Forward are filled
  buttons with no outline.

## 1.14.2 - 2026-12-13

### Fixed

- **The update pull request's tests pass again in your copy.** Four tests of
  the updater added a setting to `wrangler.jsonc` by finding one line of the
  shipped file, which an earlier update may have rewritten in your copy. They
  failed there, so CI on the update pull request failed and automatic merging
  waited. Nothing in the app changes.

## 1.14.1 - 2026-12-13

### Fixed

- Remote image URLs with an escaped ampersand such as `&amp;#38;` are decoded
  once, so the image proxy fetches the address the message gave.
- The demo's settings merge ignores `__proto__`, `constructor` and
  `prototype` keys.
- The demo's HTML-to-text helper decodes `&amp;lt;` to the text `&lt;`
  instead of `<`.
- The TypeScript SDK trims trailing slashes from `baseUrl` without a regular
  expression, which could run slowly on a long run of slashes.

## 1.14.0 - 2026-12-13

### Changed

- **A new look.** Neutral greys in place of the blue-tinted ones, a deeper dark
  theme, a blue accent in place of indigo and the Geist typeface in place of
  Inter. On a computer, the folder pane, the message list and the open message
  are now separate rounded panels on the page colour, and the top bar is part
  of the page. The colours and layout follow Zero (MIT). Geist is bundled with
  the app, so the app's own pages no longer load anything from Google Fonts.
  The /docs pages still load Inter from Google Fonts.

## 1.13.0 - 2026-12-13

### Added

- **A daily check-in with the licence server.** Every deployment now sends its
  deployment id, its address, the app version and its licence status to
  `licence.trycloudmail.com` once a day, from the 5-minute cron, starting with
  the first cron run after a deploy. It does this whether or not anyone has
  signed in. The answer changes nothing in the app: a failed check-in waits for
  the next day and never locks anything. Nothing about your mail or your users
  is sent.

## 1.12.1 - 2026-12-09

### Changed

- **IMAP costs nothing until it is used.** 1.12.0 kept IMAP's bookkeeping
  (message numbers and change records) for every mailbox, even with IMAP off,
  which added a few database writes to every change to mail. Now a mailbox
  starts keeping it on its first IMAP sign-in. The daily cleanup stops it
  again, and removes those rows, when IMAP is turned off or nothing has used
  IMAP in that mailbox for 30 days. A mail app that comes back after that
  downloads its folders again, with its answered marks and labels kept. With
  IMAP off, nothing runs for it and mail changes do no IMAP work.
- **If you run the IMAP bridge, rebuild it with this release** (`docker build`
  as in [docs/imap.md](docs/imap.md), then restart the container). The bridge
  from 1.12.0 can still list folders, but it can't read messages or change
  them through a 1.12.1 deployment: requests that name messages now carry the
  folder's numbering, so a renumbered folder can never change the wrong
  message.

## 1.12.0 - 2026-12-08

### Added

- **Apple Mail on a Mac, Outlook and Thunderbird over IMAP (optional).** An
  administrator can turn on IMAP in Settings → Users & invites → Mail apps on
  a computer. It runs through the IMAP bridge, a small program in `bridge/`
  that you start on a server or as a Cloudflare Container; see
  [docs/imap.md](docs/imap.md). Mail apps sign in with an app password and
  get every folder, read and flagged state, moves, deletes, search, saved
  drafts, and new mail within seconds. Sending from these apps comes later.
  IMAP is off until you turn it on, and nothing changes for deployments that
  leave it off.

### Fixed

- Bulk actions, Mark all as read, Empty Trash and folder deletion report how
  many messages they changed. They counted rows that the database wrote for
  its own bookkeeping too, so the numbers were too high.

## 1.11.1 - 2026-12-08

### Fixed

- **Attachments sent through Cloudflare Email Service arrive intact.** Until
  now a text attachment (such as a calendar invitation's .ics file) arrived as
  base64 text, and a binary one (a PDF, an image) arrived empty. Gmail showed
  invitations from cloudmail as "Unable to load event", and Google Calendar
  did not record answers sent from cloudmail. The copy in Sent was always
  right. Amazon SES and Resend were not affected.

## 1.11.0 - 2026-12-08

### Added

- **Calendar and contacts in phone apps over Exchange ActiveSync.** The
  Exchange account a phone already uses for mail now brings the mailbox's
  calendars and address books too, so the iPhone, iPad and Android Calendar
  and Contacts apps show them and can change them. They are the same events
  and contacts as in the web app and in CalDAV and CardDAV apps. Time zones,
  repeating events with their deleted and moved dates, reminders, attendees,
  and contact names, numbers, addresses and birthdays sync both ways, and
  what a phone has no field for is kept.
- **Answering invitations from a phone.** Accept, Maybe and Decline in a
  phone's mail or calendar app put the answer on the event. The phone mails the
  reply to the organiser itself.

### Changed

- Mail apps that use ActiveSync see more folders after their next folder
  sync: one for each calendar and address book. Nothing needs to be set up
  again.

## 1.10.0 - 2026-12-07

### Added

- **A calendar in the web app.** Calendar in the top bar shows month, week
  and day views of a mailbox's calendars, with the events from calendar apps
  and recurring events expanded. New event and a click on the grid open a
  dialog with title, time, all day, place, attendees, description and repeat
  (daily, weekdays, weekly, monthly, yearly).
- **Invitations.** An event with attendees can be saved and sent: each
  attendee gets a standard invitation that Gmail, Outlook and Apple Mail show
  with their own Accept and Decline buttons. Their answers come back by email
  and update the guest list. Deleting the event can tell them it is cancelled.
- **Answering invitations.** An invitation in your inbox now has Accept,
  Maybe and Decline. Your answer goes to the organiser through the normal send
  checks, is filed in Sent, and the event goes into your calendar with that
  answer.
- **Contacts in the web app.** Contacts in the top bar lists, searches and
  edits a mailbox's address book. "Add sender to contacts" is in a message's
  menu, and "Add to contacts" is on the People page.
- **Address suggestions from your contacts.** The To, Cc and Bcc fields and an
  event's attendees suggest your contacts and the deployment's directory as
  well as the people you have mailed.

### Changed

- **Section links in the top bar are icons below very wide screens.** With
  Calendar and Contacts added there are seven, so their names show from 1536
  pixels wide; narrower windows show the icons, with the name on hover. On a
  phone, Calendar is in the tab bar (in More when the sending tools are on),
  and Contacts is under More.

## 1.9.0 - 2026-12-07

### Added

- **Calendars and contacts that sync to your apps.** Each mailbox now has
  calendars and address books, served over CalDAV and CardDAV at `/dav/`.
  Apple Calendar and Contacts (Mac, iPhone, iPad), Thunderbird, and Android
  apps such as DAVx⁵ connect with the mailbox address and an app password,
  the same one a mail app uses. Events and contacts keep everything the app
  wrote, alarms and photos included. Recurring events, time zones,
  invitations' attendees and incremental sync work.
- **A directory of the deployment.** A read-only "Directory" address book
  lists every mailbox and group address with its display name. Mail apps
  over Exchange ActiveSync use it to complete recipients (ResolveRecipients)
  and search it as the global address list.
- **Calendar and contacts in the API, SDKs and CLI.** `/api/v1` routes for
  calendars, events (recurring events expanded in a time window), address
  books, contacts and the directory, with matching SDK methods and the
  `cloudmail calendar` and `cloudmail contact` commands.

## 1.8.0 - 2026-12-07

### Added

- **Original messages are kept.** Every message that arrives or is imported
  now keeps its original bytes in R2. **Download original** on a message
  gives you exactly what was received, and so do the API
  (`GET /api/v1/mailboxes/:id/emails/:emailId/original`), the SDKs and
  `cloudmail mail original`. Mail you sent, and mail received before this
  release, has no stored original, and the button still builds a `.eml`
  from the stored parts as before. Deleting a message for good deletes its
  original too.
- **Mailbox storage.** Settings → mailbox → Storage shows how much of the
  mailbox's 10 GB database is used, with a warning from 80%, plus the R2
  space taken by attachments and originals. The numbers are also at
  `GET /api/v1/mailboxes/:id/storage` and `cloudmail mailbox storage`.

## 1.7.0 - 2026-12-07

### Changed

- **Messages can be up to 25 MiB.** Cloudflare Email Service raised its
  limit from 5 MiB to 25 MiB per message, attachments included, and
  cloudmail now allows the same. Because attachments grow by about a third
  when encoded, the files on one message can total about 18 MiB. The
  composer, the API, the MCP tools, forwarding and mail apps over Exchange
  ActiveSync all use the new limit. Domains that send through Amazon SES or
  Resend keep their 40 MB limit.

## 1.6.4 - 2026-12-07

### Fixed

- **The app and the docs name the mail apps that connect.** Settings → App
  passwords, the README and the reference said Outlook and Thunderbird could
  connect over Exchange ActiveSync. They can't. The iPhone, iPad and Android
  mail apps connect, for mail only. Apple Mail on a Mac, the new Outlook and
  Thunderbird can't connect, because there is no IMAP or SMTP server. Nothing
  in the app's behaviour changed.

## 1.6.3 - 2026-12-04

### Fixed

- **The CLI tells you when it is out of date.** Each API response names the
  CLI release the deployment was built with, but that name was stuck at
  0.0.1, so no CLI ever counted as older. It is now the deployment's own
  release rounded down to its minor (1.6.3 is sent as 1.6.0), so CLIs
  already installed are not told to update after every patch. A CLI a
  minor or major release behind ends each command with one line on stderr
  giving the one-line update command (on Windows, a link to the latest
  release).
- **An empty CLI result says where it looked, in JSON too.** `mail search`
  and `approval list` with nothing found name the mailbox checked and point
  at `--all` or `--mailbox`. That line used to show only in the table
  format; in JSON, NDJSON and CSV it now goes to stderr, so an agent no
  longer reads `[]` as "nothing anywhere".
- **Docs.** The CLI page and `cli/README.md` give the update command for
  installing or updating a release build, and the Windows download.

## 1.6.2 - 2026-12-04

### Fixed

- **Retry on a paused webhook says why nothing was sent.** Settings →
  Webhooks used to answer "Still failing" with the receiver's last error,
  although nothing had been sent. It now says the endpoint is paused and
  nothing went out, and that an administrator can adopt it.
- **A retry that couldn't check the owner's access says so.** When the check
  can't run, `POST /webhooks/deliveries/:id/retry` answers 503
  `owner_check_unavailable` instead of returning the delivery unchanged, as if
  it had been retried. Nothing is sent; try again in a few minutes. A
  successful answer now carries `outcome`: `sent`, `paused` or `locked`. The
  SDKs and `cloudmail webhook retry` report it.
- **A webhook failing notice that reached nobody is sent again.** When both
  the email and the push failed, the next failed delivery tries the notice
  again instead of never. A switch-off or pause notice is still sent once,
  and its audit entry now says whether it reached anyone.
- **The "switched off" push no longer gives a cause.** It said the endpoint
  "kept failing" even when a single 410 Gone answer switched it off. The
  email and the settings page show the actual reason.

## 1.6.1 - 2026-12-04

### Fixed

- **A forward you take back with Undo keeps its images.** Undo Send puts the
  forward in Drafts with the original's inline images stored on the draft.
  Adding or removing a file there used to delete those images, so the
  forward went out with broken pictures. They now stay for as long as the
  forwarded message is in the draft.
- **A reopened forward or reply draft shows the original's images.** The
  preview under the editor now loads the message the draft answers, also
  when it is outside the open conversation, so its inline images show. The
  "show images" choice you made for the original's sender applies, not one
  for your own address.
- **API.** `GET /emails/:id` also takes a message's RFC Message-ID, such as
  a draft's `in_reply_to`. A draft save with `replace_attachments` keeps the
  inline images its `body` still shows by `cid:`.

## 1.6.0 - 2026-12-04

### New

- **Inbound webhooks are no longer lost.** `message.received` is recorded in
  the same database write as the message itself and handed to the webhook
  service from there, with retries if that hand-off fails. Before, a restart
  at the wrong moment could drop the event for good.
- **Groups and aliases.** A message sent to a group reaches each endpoint once,
  not once per member. An endpoint can name the group or alias address itself.
  Payloads have two new fields: `delivered_to` (the address the mail was sent
  to) and `via` (`direct`, `alias`, `group` or `catch_all`).
- **Smarter retries.** A failed delivery is retried 9 times over about three
  days, each wait moved up to 20% either way. A `410 Gone` answer switches the
  endpoint off at once. A `webhook-delivery: abort-message` header refuses that
  one event without retries. `Retry-After` on a 429 or 503 is honoured, up to
  a day.
- **You hear when a webhook breaks.** The endpoint's owner and the
  administrators get an email and a push notification when every delivery
  has failed for an hour, and again if it is switched off.
- **Webhooks stop when their owner loses access.** Before each delivery, the
  account that created the endpoint must still manage settings on every
  mailbox it covers (or be an administrator, for an all-mailbox endpoint). If
  not, the endpoint pauses and the administrators are told. An administrator
  resumes it with **Adopt** in Settings → Webhooks, `POST
  /api/v1/webhooks/:id/adopt` or `cloudmail webhook adopt`.
- Creating, editing, testing, replaying, rotating, adopting and deleting a
  webhook is recorded in the access log. Deleting a mailbox removes it from
  its webhooks.

## 1.5.0 - 2026-12-04

### New

- **The approval page shows the conversation a held reply answers.** When an
  API token, a connected app or the assistant asks to send a reply or a
  forward, **Pending approval** now shows the whole conversation above the
  held message, oldest first, with the message it answers opened. You can
  read what the reply is about and check the draft against it without
  leaving the page. Long conversations fold their older messages behind one
  button, and **Open in mail** jumps to the answered message. A new email
  and a template send look as they did.
- **API.** A held send carries `thread_id` and `in_reply_to`: the
  conversation a single held reply or forward joins, and the email it
  answers. Read the conversation with
  `GET /api/v1/mailboxes/:mailbox/threads/:thread_id`. `thread_id` is null
  for a new conversation, a template send to several recipients, and a
  conversation the mailbox does not hold.

## 1.4.0 - 2026-12-04 [manual]

### New

- **A forward keeps the original as it was.** A forwarded message used to
  arrive as plain lines of text: its layout, buttons, colours, images and
  links were gone. It now arrives the way Gmail and Outlook forward it, with
  the original's own HTML under a `---------- Forwarded message ---------`
  header that names the sender, date, subject and recipients. This applies to
  Forward in the app, the API, the CLI, the assistant, mail apps over
  ActiveSync, and a mailbox's automatic forwarding.
- **A reply quotes the original as it was.** The quoted message under a reply
  keeps its formatting and links instead of being turned into plain text.
- **The original sits below what you write.** In the composer, the forwarded
  or quoted message is shown under the editor. You can fold it away or remove
  it, and it is sent as shown.
- **Inline images travel with a forward.** A logo or picture embedded in the
  original is sent as an inline image, so it shows in place for the recipient
  instead of as a broken image or a loose attachment.
- **Tracking images are left out of a forward.** The original's tracking
  pixels are removed, so a recipient opening your forward is not reported to
  the original sender. With click tracking on, only the links you wrote are
  tracked, not the links in the original.
- **SDKs.** `mail.forward` in the TypeScript SDK (`@cloudmail/sdk` 1.1.0) and
  the Python SDK (`cloudmail` 1.1.0) takes no note when you have none, and
  takes `include_original`.

### Changed

- **`POST /api/v1/mailboxes/{mailbox}/emails/{id}/forward` now sends the
  original under your body.** Before, it sent only the body you posted. The
  body (`html`, `text` or `markdown`) is now optional. If your code builds the
  whole forward itself, pass `"include_original": false` to keep sending only
  what you post. `cloudmail mail forward` has `--no-original` for the same.
- Sending the original needs read access. An API token with `mail:send` and
  without `mail:read` still forwards a body of its own, and gets 403 when it
  asks for the original or posts no body.

### Fixed

- The CLI's `mail get` and `mail forward` failed on a message that has an
  attachment, with "the server returned JSON this version cannot read". They
  now read it. Update the CLI to get the fix.

### Before you deploy

Check whether a script or integration of yours calls
`POST /api/v1/mailboxes/{mailbox}/emails/{id}/forward` and builds the whole
forwarded message itself. If one does, add `"include_original": false` to
that call before you deploy. Without it the recipient gets the original a
second time under your body, with its attachments. If nothing of yours calls
that endpoint, there is nothing to do.

## 1.3.3 - 2026-12-04

### Fixed

- **Updating a copy whose name you changed in the deploy form.** The deploy
  writes that name into `package.json`, on the line beside the version that
  every release changes. So every update stopped and listed `package.json` as
  a file you had changed. The updater now keeps your name and takes the
  release's version.
- **The first update of a copy made before 1.0.0.** The updater could take the
  wrong public commit as the copy's starting point, and then stopped on
  `README.md`, a file you never edited. It now finds the right one.

A copy on 1.0.0 to 1.3.2 that stops on `package.json` runs the updater it
already has, so it can't take this release by itself. Run the current updater
once, as in "Your first update" in [docs/upgrade.md](docs/upgrade.md#your-first-update).
Later updates then arrive as pull requests again.

Nothing in the app itself changes in this release.

## 1.3.2 - 2026-12-04

### Fixed

- **The message list works with a keyboard and a screen reader.** Each row
  was one control with a checkbox and buttons inside it, so a screen reader
  could not reach them, and "Mark read" could not be pressed with Enter. Each
  row now has a checkbox, a button that opens the message, and its actions
  side by side. Arrow keys, Home, End, `j` and `k` move between rows, Tab
  reaches the current row's controls, and focus stays in the list after you
  archive or delete a message. Mouse and touch work as before. There is
  nothing to do.

## 1.3.1 - 2026-12-03

### Fixed

- **No more 5-second wait while the licence server is unreachable.** On a
  deployment whose free trial had not started yet, a failed call to the
  licence server made the next signed-in requests wait about 5 seconds before
  showing the lock screen, for 12 seconds after each attempt. They now get
  their answer at once. A request that comes in while another request's call
  is still running still waits for its answer, so a fresh deployment's first
  page still opens unlocked. There is nothing to do: the deployment adds one
  table to its own storage when it starts.

## 1.3.0 - 2026-12-03

### New

- **Webhook headers are named `X-Cloudmail-*`.** Each delivery carries
  `X-Cloudmail-Event`, `X-Cloudmail-Delivery`, `X-Cloudmail-Timestamp`,
  `X-Cloudmail-Attempt` and `X-Cloudmail-Signature`. It also still carries the
  same five values under the header names earlier versions used, so a receiver
  you already run keeps working without a change. Read the new names in new
  code. The signature itself is unchanged.
- **SDKs.** The TypeScript SDK (`@cloudmail/sdk` 1.0.1, which also knows
  the free-trial licence statuses from 1.2.0) and the Python SDK
  (`cloudmail` 1.0.0) read the new header names when they verify a webhook,
  so webhook verification with them needs this release or later. The client
  class is `Cloudmail` and the base error is `CloudmailError`.

### Changed

- Webhook requests identify themselves as `User-Agent: cloudmail-webhooks/1.0`.
  If your receiver or firewall allows webhooks by User-Agent, allow the new
  value.

### Before you deploy

This update needs one manual step. It adds a workflow file,
`.github/workflows/release-sdks.yml`, and the **cloudmail update** workflow
can't write workflow files. So its pull request for 1.3.0 lists the file as
left behind and doesn't merge on its own, even with automatic merging on.
Bring the file in once: copy it from the release into the pull request's
branch and merge, or run `npm run update` on your computer. Until the file is
in your copy, later update pull requests stop the same way. The file
publishes the SDKs from cloudmail-hq/cloudmail and does nothing in your
copy.

## 1.2.0 - 2026-12-03

### New

- **A 7-day free trial for every new deployment.** A deployment with no
  licence now runs unlocked for 7 days, with everything switched on, instead
  of asking for a key straight away. Admins see a banner with the days left
  and a Buy button. The 7 days start the first time someone signs in, not
  at deploy. When the trial ends, the deployment locks as it did
  before without a key: mail is still received and stored, and sending,
  forwarding and the API wait for a licence. A trial belongs to the address
  and the Cloudflare account, so deploying again does not start another.
  Details: [README, "How the licence check works"](README.md#how-the-licence-check-works).
- `GET /api/v1/licence` has two new `status` values, `trial` and
  `trial_ended`, and a `trial` object with `startedAt`, `endsAt` and
  `daysLeft`.

### Changed

- A deployment without a licence now contacts the licence server (to start
  the trial, then once a day). Before, it made no call until a key was
  entered.

### Before you deploy

Nothing. A deployment with an active licence is not affected.

## 1.1.1 - 2026-12-03

### Changed

- **Names the app writes now say cloudmail.** A few still carried the name the
  product had before it was called cloudmail. Nothing you have stored is
  affected, and there is nothing to do. What changed:
  - A `.mbox` export names each message's folder in `X-Cloudmail-Folder` and
    each attachment in `X-Cloudmail-Attachment`.
  - Mail that a mailbox forwards carries `X-Cloudmail-Forwarded-For`, the
    marker that stops two mailboxes forwarding to each other in a loop. A
    loop with a deployment on an earlier version still stops: both markers
    are recognised.
  - `account.json` in a data export says `"format": "cloudmail-account-export/1"`.
  - Fetching a product's knowledge URL sends `User-Agent: cloudmail-knowledge/1.0`.
- Everything saved by an earlier version keeps working: authenticator apps,
  the Cloudflare token, Amazon SES and Resend credentials, AI provider keys,
  a running mail import, and a setup banner you dismissed.
- If you roll back to the release before this one, nothing has to be entered
  again: it can read every secret this release saves.
- Webhook request headers are unchanged in this release.

## 1.1.0 - 2026-12-03

### New

- **Your deployment no longer depends on our licence server staying up.** An
  activated deployment keeps working for as long as the licence server can't
  be reached, with no deadline. Before, it locked 37 days after its last
  check-in. Admins see a banner while check-ins fail, and the app keeps
  trying. A licence that the server reports as revoked still
  locks, and activating a key or moving it to another deployment still needs
  the server. Details: [README, "How the licence check works"](README.md#how-the-licence-check-works).
- **Install app** in the account menu. On Android and on a computer, in
  Chrome, Edge and Samsung Internet, it opens the browser's install prompt.
  On iPhone and iPad it shows the Add to Home Screen steps.
- `GET /api/v1/licence` reports `lockAt`: when the app would lock if every
  check-in from now on failed, or `null` when it never would.

### Before you deploy

Nothing.

## 1.0.0 - 2026-12-02

The first numbered release. Deployments made earlier run the same code as
this release, minus the update tools below.

### New

- **Updates without git commands.** Your copy of the repository gets a
  `cloudmail update` workflow. It checks for a new release once a day and
  opens a pull request for it. Merging the pull request deploys the release.
  Your Worker name, resource ids and routes in `wrangler.jsonc` are kept, and
  your own code changes carry over when they don't overlap the release's.
  Run it by hand with `npm run update`.
- **Settings → Updates** shows the version you run, the newest release and
  its notes. Admins see a banner when a security release is out.
- Releases now have version numbers, a changelog (this file) and GitHub
  Releases on [cloudmail-hq/cloudmail](https://github.com/cloudmail-hq/cloudmail/releases).

### Included so far

The app as it stands on this date. Recent highlights:

- API docs inside the app at `/docs`, with Markdown for every page.
- Markdown message bodies for agents through MCP, REST, the CLI and the SDKs.
- Passkeys, two-factor sign-in (which admins can require for everyone), trusting
  a browser for 30 days, and security emails when the ways into an account change.
- Group addresses (`team@` delivers into each member's mailbox).
- Sender pictures from brand logos, website icons, Gravatar and drawn faces.
- The licence follows your deployment to a custom domain.

### Before you deploy

Nothing. Deployments made before this release update to it like any other
release. See [docs/upgrade.md](docs/upgrade.md#your-first-update), "Your first update".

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
" [manual]". A release is made by bumping "version" in package.json and adding
its entry here in the same pull request; the template sync then tags the public
repository and publishes the GitHub Release. Patch: fixes only. Minor: new
features, nothing a customer must do. Major: something a customer must do, or
a change to what a licence covers.
-->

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

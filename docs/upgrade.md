# Upgrade, back up and uninstall

## Back up

Mailbox data lives in Durable Objects (one SQLite database per mailbox), not in
a database you can download directly. The export is the backup.

1. Sign in as an admin.
2. **Settings → Account & security → Your data → Export my data.**
3. The export runs in the background. When it is ready, download the zip:
   `account.json` (profile, sessions, token metadata, mailbox access and
   settings, never secrets) plus one `.mbox` file per mailbox. An admin's
   export contains every mailbox. The link works for 24 hours.

An `.mbox` opens in Thunderbird or Apple Mail and imports back into cloudmail
(Settings → Import), into Gmail, or into most other providers.

Export before every upgrade and on a regular schedule. Also keep, in a password
manager: `SETUP_TOKEN`, `AUTH_SECRET` (without it, 2FA secrets and the stored
Cloudflare token can't be decrypted) and your licence key.

## Upgrade

cloudmail releases have version numbers (`1.2.0`). Each one has notes in
[CHANGELOG.md](../CHANGELOG.md) and a GitHub Release on
[cloudmail-hq/cloudmail](https://github.com/cloudmail-hq/cloudmail/releases).
Your licence covers every 1.x release. **Updates** in the profile menu (your initials, top right) shows the version
you run and anything newer. Admins also see a banner for each new release,
marked when it fixes a security problem or has a manual step.

A release can carry two flags:

- **Security**: update soon.
- **Manual step**: the notes describe something to do by hand, before or after
  deploying. Read them first.

### If you deployed with the button (GitHub)

The button made a copy of the repository in your GitHub account and
connected it to Workers Builds, so a push to its main branch redeploys. That
copy has a workflow, **cloudmail update** (`.github/workflows/cloudmail-update.yml`),
which checks for a new release once a day and opens a pull request,
"Update cloudmail to X.Y.Z", with the release notes in it.

1. **Export a backup** (see [Back up](#back-up)).
2. **Read the pull request.** It lists the releases it brings, any security or
   manual-step flag, and anything of yours it kept.
3. **Merge it.** Workers Builds builds and deploys it (your Worker →
   **Deployments**). Mailbox data migrates on first use, as below.

To get the pull request now instead of waiting a day: repository → **Actions →
cloudmail update → Run workflow**. It always builds on your default branch,
whichever branch you pick there.

#### Update from the app (optional)

Admins see a notice in the app when a release is out. The **Updates** page
(profile menu → **Updates**) lists every release between yours and the newest, with their notes. With two
settings on your Worker it can also start the update workflow for you:

1. Create a fine-grained GitHub token for **your copy only**, with
   **Actions: Read and write** and **Metadata: Read**. Nothing else.
2. In the Cloudflare dashboard, open your Worker → **Settings → Variables and
   Secrets** and add:
   - `CLOUDMAIL_UPDATE_REPOSITORY`: your copy, as `owner/repository` (text).
   - `CLOUDMAIL_UPDATE_TOKEN`: the token (secret).

Then **Prepare update on GitHub** asks for a confirmed backup and runs the
workflow for that exact release. Only a signed-in admin can start it, at most
once every two minutes, and the browser never chooses the repository or the
branch. The pull request still waits for you unless you turned on automatic
merging.

While the page stays open it watches for the new version. Once the new
Worker answers, it checks that the accounts database and every mailbox ran
their migrations, a few mailboxes at a time, and lists any mailbox that
didn't. **Verify migrations** runs the same check again later, for example
after a manual deploy.

Tabs left open during an update see a notice with a **Reload** button, so
nobody keeps running old code against the new Worker. Unsaved drafts are not
lost: the reload waits for you.

What the update keeps:

- **`package.json`**: the name the deploy gave your project, if you changed it
  in the deploy form.
- **`wrangler.jsonc`**: your Worker name, resource ids (the KV namespace id
  the deploy wrote), bucket and index names, routes, and any vars you set.
  The release's new bindings, Durable Objects and migrations are added beside
  them, and its comments come along. A value that you and the release both
  changed keeps yours, and the pull request lists it. The Worker name is
  always yours. Merge the pull request with a merge commit or a squash. If
  you squash and edit the commit message, keep its `Kept-workflow:` lines:
  they are how a later `npm run update` knows which workflow files to bring
  in.
- **Your own code changes** carry over when they don't touch the same lines
  as the release. When they do, no pull request is made: an issue lists the
  files instead.
- **Durable Object migrations.** An update that would remove or change a
  migration your deployment already ran is refused, because deploying it would
  delete mailbox data. So is one that deletes, renames or transfers a class,
  reuses a migration tag, or points a storage binding (bucket, KV namespace,
  index, Durable Object) somewhere else. The workflow opens an issue saying so.
- **No guessing.** If the updater can't find the public commit your copy was
  made from, or the release tag doesn't match its version, it stops and
  changes nothing.

GitHub settings that change how it reports:

- If **Settings → Actions → General → "Allow GitHub Actions to create and approve
  pull requests"** is off (the default for new repositories in some
  organisations), the workflow pushes the branch and opens an issue with a link
  that opens the pull request in one click. Turn the setting on to get the pull
  request directly.
- The workflow's token can't change files under `.github/workflows/`, so an
  update leaves yours as they are and the pull request says which ones. Nothing
  stops working, and nothing waits for you: older workflow files run every
  newer release. To bring the newer files in, run `npm run update` on your
  computer once after merging; it prepares them on a branch of their own. The
  three release workflows (`release.yml`, `release-sdks.yml`,
  `release-cli.yml`) only do something in the public repository, so updates
  never touch or mention them.
- **CI on the pull request.** Pull requests the workflow opens don't start
  your other workflows on their own (GitHub's rule for its built-in token),
  so the workflow starts `ci.yml` on the update branch itself and its checks
  show on the pull request. If you replaced `ci.yml`, give yours a
  `workflow_dispatch:` trigger.
- **Automatic merging** is off by default. To merge patch and minor releases
  once CI passes on them, set the repository variable `CLOUDMAIL_AUTO_MERGE` to
  `true` (Settings → Secrets and variables → Actions → Variables). The
  workflow waits for that CI run and merges only if it passed; when CI can't
  start, it leaves a comment and doesn't merge. Security, manual-step and
  major releases always wait for you.
- **Adding to the update branch.** If you push a commit to an open update
  branch (a workflow file the release changed, a fix, a local
  `npm run update`), later runs leave that branch alone and say so on the pull
  request, and a newer release's pull request closes it without deleting it.
  Delete the branch to have the next run prepare it fresh.
- **Automatic merging stopped?** Copies on a release before 1.26.1 stop
  merging by themselves when a release changes a workflow file, and stay
  stopped. Merge the pull request "Update cloudmail to X.Y.Z" once by hand,
  where X.Y.Z is 1.26.1 or newer. If the open one is for an older release, or
  there is none, run **Actions → cloudmail update → Run workflow** first (leave
  the version empty). If you got an issue instead, its link opens the pull
  request. From then on releases merge by themselves again, even when they
  change workflow files.

### On your computer (GitLab, the command line, or by hand)

```bash
npm run update           # prepares the newest release on a branch
git merge cloudmail-update/v1.2.0
git push                 # Workers Builds deploys it; or run: npm ci && npm run deploy
```

`npm run update` does the same as the workflow: it needs git 2.40 or newer and
nothing else, and it never touches your current branch. Other forms:

```bash
npm run update -- --check        # is anything newer? (exit code 10 if so)
npm run update -- --to 1.2.0     # a given release rather than the newest
```

If it reports a conflict, undo your change to the listed files (or re-apply it
after updating) and run it again.

If the only file it lists is `package.json` and you never edited it, your copy
runs 1.0.0 to 1.3.2 and you changed the project's name in the deploy form.
Those releases' updater stops on that name. Run the current updater once, with
the commands under [Your first update](#your-first-update).

### Your first update

Copies made before numbered releases (before 1.0.0, December 2026) don't have
the workflow or `npm run update` yet. Do this once. It runs the current
updater from the public repository instead of the one in your copy:

```bash
git clone <your copy's URL> cloudmail && cd cloudmail
curl -fsSLo /tmp/cloudmail-update.mjs https://raw.githubusercontent.com/cloudmail-hq/cloudmail/main/scripts/update.mjs
node /tmp/cloudmail-update.mjs
git merge cloudmail-update/vX.Y.Z   # the branch the updater printed
git push
```

The updater finds the public commit your copy was made from and carries your
own edits over. After this, the workflow is in your copy and every later
release arrives as a pull request.

### What happens on the first request

Each mailbox's SQLite schema migrates itself the first time the new version
opens it, and the accounts database migrates on the first request. You don't
run anything. Migrations run forward only, in order.

### Check it

- The **Updates** page (profile menu) shows the new version.
- Open a mailbox and send yourself a message.
- **Settings → Licence** still shows the licence as active.
- Worker → **Logs** shows no errors.

### Roll back

Dashboard → your Worker → **Deployments** → pick the previous version →
**Rollback**, or `npx wrangler rollback <version-id>`. Rolling back code is safe
for configuration and UI changes. If the release migrated data (the notes say
so), an older version may not understand the newer tables. Restore from your
export instead of rolling back across such a release, or ask on GitHub first.
To also put the repository back, reset your deploy branch to the commit
before the update and force-push it (`git reset --hard <commit>`, then
`git push --force-with-lease`). Don't revert the update's merge commit: the
updater would read the revert as your own edits and keep that release's
changes out of every later update.

After rolling back, stop the update workflow from offering the same release
again: set the repository variable `CLOUDMAIL_SKIP_VERSIONS` to its version
(Settings → Secrets and variables → Actions → Variables; comma-separated for
several), and close its pull request. Later releases still arrive. On the
command line, `npm run update -- --skip 1.1.0` does the same.

## Uninstall

Do these in order. Deleting the Worker deletes every mailbox in it, and there
is no undo.

1. **Export** everything (see [Back up](#back-up)).
2. **Move your mail.** If the domain should keep receiving mail, set up the new
   provider and change the MX records to it, or point the Email Routing
   catch-all elsewhere: dashboard → your domain → **Email** → **Email Routing**
   → **Routing rules**. While the catch-all still points at a deleted Worker,
   mail to the domain is lost.
3. **Free the licence:** Settings → Licence → **Deactivate** (with the key), so
   you can use it on another deployment.
4. **Delete the Cloudflare resources** (dashboard, or with Wrangler):

   ```bash
   npx wrangler delete cloudmail                          # the Worker and its Durable Objects
   # R2 only deletes an empty bucket: first add a lifecycle rule that deletes
   # objects after 1 day (dashboard → R2 → cloudmail → Settings), or delete them
   # in the dashboard, then:
   npx wrangler r2 bucket delete cloudmail
   npx wrangler kv namespace list                                   # find the id of cloudmail-oauth-kv
   npx wrangler kv namespace delete --namespace-id <id>
   npx wrangler vectorize delete cloudmail-semantic --force
   ```

5. **Clean up DNS and sending** if you no longer use them: the DMARC record the
   setup added (`_dmarc`), the sending domain under **Email → Email Sending**
   (it removes its `cf-bounce` records), and Email Routing itself.
6. **Revoke the API token** you connected (My Profile → API Tokens), and delete
   your copy of the repository.

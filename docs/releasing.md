# Releasing cloudmail

This page is for maintainers of cloudmail-hq/cloudmail. If you run your own
copy, read [upgrade.md](upgrade.md) instead.

## How a release reaches deployments

A release is a tag `vX.Y.Z` on `main`. `release.yml` makes that tag, and the
GitHub Release, on the first push to `main` that changes the `version` in
`package.json` (with its `## X.Y.Z - YYYY-MM-DD` entry in CHANGELOG.md).
Every deployment's **cloudmail update** workflow is set for 06:41 UTC daily,
though GitHub often starts it hours later. It takes the newest tag that
matches `vX.Y.Z` exactly, and copies that opted into automatic merging deploy
it the same day.

So merging a version bump to `main` is the same as shipping to every customer
within a day. That is why `main` only takes a version bump from a release
pull request, and only after our own deployment (mailer) has run that exact
code and passed a live check.

## Feature pull requests

- Don't change `version` in `package.json` or `package-lock.json`.
- Add your changelog lines under `## Unreleased`, the first heading in
  CHANGELOG.md. Write them for customers, in the same style as the released
  entries (`### Added`, `### Changed`, `### Fixed`, `### Security`).
- Merge as usual (squash, checks green, reviews handled). Nothing is tagged,
  and no deployment changes.

A test (`test/release-flow.test.ts`) fails a pull request in this repository
whose CHANGELOG.md does not start with `## Unreleased`, unless its branch is
a release branch (`release/X.Y.Z`) or a Dependabot branch. The test cannot see
the base branch, so it can't catch a version bump hidden below `Unreleased`.
Don't do that.

**After merging or rebasing onto a release**, check that your lines are still
under `## Unreleased`. The release renamed that heading, and git moves your
lines into the released entry without a conflict. The same test catches it: the
released entries must match the fingerprint in `scripts/released-changelog.json`,
which only a release pull request updates (or one that corrects an old entry on
purpose, with `node scripts/release-check.mjs --seal`).

## Cutting a release

1. **Choose the version.** Patch: fixes only. Minor: new features, nothing a
   deployment must do. Major: something a deployment must do, or a change to
   what a licence covers. Add `[security]` to the heading when it fixes a
   security problem, and `[manual]` when it has a step to do by hand.

2. **Open the release pull request** from a branch named `release/X.Y.Z`,
   one commit on top of the current `main`:
   - set `version` in `package.json` and the two root lines of
     `package-lock.json` to `X.Y.Z`;
   - in CHANGELOG.md, rename `## Unreleased` to `## X.Y.Z - YYYY-MM-DD`
     (plus any flags), and put a new, empty `## Unreleased` above it;
   - run `node scripts/release-check.mjs --seal`, which records the released
     entries in `scripts/released-changelog.json`;
   - change nothing else.

   Run `node scripts/release-check.mjs` on the branch. It checks the version
   matches the branch name and the changelog, that the branch is one commit
   on `origin/main`, and that nothing under `.github/workflows` changed since
   the last release tag. A workflow change makes every updater older than
   1.26.1 stop merging automatically, so a release must not carry one.

3. **Run it on mailer first.** Update mailer to the release branch's head,
   not to a public tag. The tag must stay local: a public `vX.Y.Z` is a
   release, and it can't be taken back.

   ```bash
   # A clone of the public repository, with the release branch and a
   # local-only tag on its head. The updater accepts any git URL or path.
   git clone --reference ~/path/to/cloudmail https://github.com/cloudmail-hq/cloudmail /tmp/cm-candidate
   cd /tmp/cm-candidate
   git checkout -B main origin/main
   git fetch origin release/X.Y.Z && git tag -a vX.Y.Z -m "candidate X.Y.Z" FETCH_HEAD

   # In a checkout of mailer's repository:
   node scripts/update.mjs --upstream /tmp/cm-candidate --to X.Y.Z --json
   git push origin cloudmail-update/vX.Y.Z
   ```

   Open the pull request on mailer's repository, check it the way mailer's
   update recipe says (every existing wrangler.jsonc value and Durable Object
   migration unchanged; the only new migrations are the ones this release
   adds), and merge it with a **merge commit**. Workers Builds deploys it.

   **If the candidate changes after mailer ran it** (a review fix, a rebase
   that pulled in other code), don't reuse the version: mailer already runs
   `X.Y.Z` and its updater would report it up to date. Nothing was published,
   so move the release branch to the next patch version (`release/X.Y.Z+1`,
   same steps) and run that on mailer.

4. **Live check on mailer.** `GET /api/v1/health` on mailer
   shows version `X.Y.Z`, the Worker's error count stays flat, and the
   features the release touches work against real mail. Note what you checked
   in the release pull request.

5. **Promote.** Whoever owns the release (the session or person that cut it)
   promotes it, right after its own mailer live check passes. Nobody else has
   to approve or click anything. If `main` moved since step 2, rebase the
   release branch first, and go back to step 3 when the code (not just the
   changelog) changed, under the next patch version. Promotion is one command: squash-merge the release pull
   request at the exact commit mailer ran.

   ```bash
   gh api -X PUT repos/cloudmail-hq/cloudmail/pulls/<number>/merge \
     -f merge_method=squash -f sha=<the release branch head mailer runs>
   ```

   GitHub refuses the merge if the head moved, so a change that mailer has
   not run can't slip in. `release.yml` then tags `vX.Y.Z`, publishes the
   GitHub Release and builds the CLI, and customers take it at the next
   daily run.

   **Timing:** the customer run is set for 06:41 UTC, but GitHub starts
   scheduled workflows late, by hours: from 17 to 22 December 2026 mailer's
   run started between 12:44 and 16:09 UTC. Each deployment has a run of its
   own, and any of them can start at any time from 06:41 UTC on, so no lead
   time is guaranteed. Promote as early in the day as you can, ideally before
   06:41 UTC and not after about 08:30 UTC. Otherwise wait until mailer's own
   run of that day has finished, the best sign we have that most others have
   too. A customer's run can still start after that and take the new tag. If a
   serious problem shows up before the runs start, tag a fixed
   version first.

6. **Confirm.** The published tag's tree matches what mailer runs. In a
   fresh clone (the candidate clone has a local tag of the same name):

   ```bash
   git fetch origin refs/tags/vX.Y.Z:refs/published/vX.Y.Z
   git diff --stat refs/published/vX.Y.Z <the release branch head mailer runs>   # nothing
   ```

   Also check that the GitHub Release has its CLI archives, and that mailer's
   next scheduled update finds nothing new.

7. **Refresh the website.** trycloudmail.com states the latest release and
   counts the API, the CLI and the MCP tools from it. Its daily `Refresh app
   data` workflow pushes the new numbers to the branch `appdata-refresh`, but
   nothing goes live until that branch is merged, so merge it (or run the
   workflow by hand first) as part of the release.

If the live check fails, fix forward on `main` with a feature pull request
and cut the release again; the version was never published. A release whose
Durable Object migrations already ran on mailer can't be rolled back there,
so fix forward on mailer too.

## Known gaps

- The **Deploy to Cloudflare** button deploys `main`, so a fresh install gets
  unreleased changes while reporting the previous version.
- Promotion is a manual step. Nothing in GitHub enforces that mailer ran the
  code before the release pull request merges; the person or session cutting
  the release is responsible for steps 3 and 4.

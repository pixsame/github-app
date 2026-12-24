# pixsame for GitHub

Pixsame is the umbrella name for the visual regression tooling, and this is its GitHub App. A small [Probot](https://probot.github.io/) app that turns the [run manifest](https://visual-regression.dev/manifest) (format `1.0.0-beta.3`) written by [`@pixsame/cypress-plugin-visual-regression-diff`](https://www.npmjs.com/package/@pixsame/cypress-plugin-visual-regression-diff) or [`@pixsame/playwright-visual-regression-diff`](https://www.npmjs.com/package/@pixsame/playwright-visual-regression-diff) into a pull request review flow. Both packages write the manifest through [`visual-regression-manifest`](https://www.npmjs.com/package/visual-regression-manifest). Releases that write it are not out yet: the `latest` tags of both packages predate it, and only their `canary` builds (which depend on `visual-regression-manifest` 1.0.0-beta.5) do.

- when a workflow run finishes, it downloads the artifact with the manifest and the PNGs, and posts a **check run** (failure when any screenshot needs a look) plus **one comment** on the PR with old / diff / new thumbnails;
- a reviewer approves a screenshot with the **Approve** button on its check run, all of them with **Approve all**, or by commenting `/pixsame approve` (optionally followed by names; `/approve-visuals` works too). A new baseline in a directory that holds no `.png` yet (and is not below `snapshotDirs`) is left out of "approve all" and a bare `/pixsame approve`; approve it by name or with its own button;
- approving copies the run's `.actual.png` bytes over the baseline file and pushes **one commit** to the PR branch. Nothing is re-rendered; the image the reviewer saw is the image that lands in git.

The app is runner-agnostic: it reads the manifest through [`visual-regression-manifest`](https://github.com/visual-regression/visual-regression/tree/main/packages/visual-regression-manifest) (pinned to `1.0.0-beta.5`, whose format version is `1.0.0-beta.3`) and knows nothing about Cypress or Playwright, so anything that writes that format works with it unchanged. Tools without a manifest of their own can get one from the package's converters (`fromPlaywrightReport` for Playwright's own `toHaveScreenshot` output, `fromImageTriples` for any tool that leaves baseline / actual / diff images behind): a small script in the workflow writes the manifest and uploads it with the artifact.

The format is a pre-release and its version has to match exactly: a manifest of another format version (including the `version: 1` shape of the earlier, never published `visual-regression-manifest`) is reported as unreadable in the run's notes, not approved. The app is bumped together with the packages that write the manifest.

How the manifest maps onto what the app does:

- Image and test paths are relative to the manifest file (and may start with `../`). The manifest's `projectDir` says where its directory sits in the repository; the app joins the two to find the file that approving overwrites. Paths that leave the repository are not approvable.
- Screenshots of one name taken in different places are told apart by the entry's `target` (its own over the run's), its `variant` and its `renderer`, and labelled `linux / chrome` in reports and in the names that `/pixsame approve` accepts.

## Using it in your repository

1. Install the app on the repository (the maintainer's instance, or [your own](#running-your-own-instance)).
2. Make your workflow upload the manifest and the snapshot directories, also when Cypress fails:

   ```yaml
   - run: npx cypress run
   - uses: actions/upload-artifact@v4
     if: always()
     with:
       name: visual-regression
       path: |
         cypress/screenshots/visual-regression-manifest.*.json
         cypress/**/__image_snapshots__/**
   ```

   Keep `pluginVisualRegressionUpdateImages` off in that job; the app needs the `.actual.png` and `.diff.png` files the plugin leaves behind for failed comparisons.

   With `@pixsame/playwright-visual-regression-diff` every worker writes its own manifest next to the test results (by default `test-results/visual-regression-manifest.playwright.w<n>.json`); the app merges them:

   ```yaml
   - run: npx playwright test
   - uses: actions/upload-artifact@v4
     if: always()
     with:
       name: visual-regression
       path: |
         test-results/visual-regression-manifest.*.json
         tests/**/__image_snapshots__/**
   ```

   The writer leaves `<name>.actual.png` and `<name>.diff.png` of a failed comparison next to the baseline (default `imagesPath`: `{spec_path}/__image_snapshots__`); upload whatever your `imagesPath` resolves to. For Playwright's own `toHaveScreenshot()` output (converted with `fromPlaywrightReport`) add `test-results/**/*.png` and `tests/**/*-snapshots/**`.

   Upload the images so that their position relative to the manifest is kept (one `upload-artifact` step with all the paths, as above). When the images come in other artifacts or from another root, the app falls back to matching their repository path against the files of every artifact.

3. Optionally add `.github/pixsame.yml` (read from the default branch):

   ```yaml
   version: 1 # optional; the only schema version so far
   artifacts: ['visual-regression'] # artifact name globs, default ['**']
   manifestGlob: '**/*visual-regression-manifest*.json' # picomatch, matched against paths inside the artifact zip
   projectRoot: '' # directory of the manifest file inside the repo, for manifests without projectDir (monorepos)
   commentCommand: approve-visuals # /approve-visuals [names…]; /pixsame approve [names…] and /regenerate-visuals are always accepted too
   snapshotDirs: [] # optional allow-list of directories baselines may be written to, e.g. ['cypress/e2e']; empty = no restriction
   perImageChecks: 10 # check runs with an "Approve" button per failed screenshot, 0 disables
   images: true # false: text-only report, no screenshots are served by the app
   imageTtlDays: 14 # lifetime of image links (the server caps it)
   maxCommentEntries: 20 # thumbnails before the rest is collapsed
   checkName: pixsame
   commitMessage: 'test: approve visual baselines ({count} images)' # {count} {names} {user} {run}
   ```

### Approving

- Buttons: the summary check run `pixsame` has **Approve all** and **Refresh report**; each failed screenshot (up to `perImageChecks`) has its own `pixsame: <name>` check run with **Approve**.
- Comments: `/pixsame approve` (or `/approve-visuals`) approves everything that needs a look, `` /pixsame approve `home page renders_#0` `` approves the named ones (backticks or quotes keep spaces together; when several targets share a name, use `` `name (linux / chrome)` ``; a screenshot rendered by something other than the test browser carries that renderer too, e.g. `` `name (linux / electron (docker chromium))` ``).
- The manifest's `renderer` block is honoured: entries of the same screenshot rendered by different renderers are reported and approved separately, and a run in which the plugin fell back to the local browser (`renderer.fallback: true`) gets a note in the report, because those pixels will drift against baselines made with the pinned renderer.
- Only users with write access can approve. The app reacts with 👀 when it starts, 🚀 when it committed, 😕 when it could not, and replies with the reason.
- The report belongs to a commit. Once the branch moves on, the app refuses to approve from the old report and waits for the new run.
- Pull requests from forks get the report, but the app cannot push to a fork; the comment says so.

### Privacy

What the app keeps, and where:

- **Artifact images and manifests are cached on the server's disk** (`CACHE_DIR`, a volume in the container), so that the image links in a report keep working. The cache keeps an artifact for at most `CACHE_TTL_HOURS` (default 24 hours, counted from the download) and holds at most `CACHE_MAX_BYTES` in total (default 1 GiB; the oldest artifacts are deleted first), then deletes it. Only the PNG and JSON files of an artifact are kept; the zip is deleted as soon as they are extracted. **Nothing else is stored**: no database, no logs of who viewed an image.
- When an artifact has been deleted from the cache (expired, evicted, or the cache was wiped), an image link posted earlier still works: the link says which artifact it belongs to and the app downloads it from GitHub again on demand, as long as GitHub still holds it (its retention is set in your repository, 90 days by default); after that the link answers `410` with a placeholder image.
- **To wipe the cache** delete the volume or the directory: for the maintainer's deployment `docker compose down && docker volume rm pixsame-github-app-prod-cache`, anywhere else the `CACHE_DIR` directory. Nothing is lost that matters; the app rebuilds what it needs from GitHub.
- Thumbnails are served by the app through expiring links (`/img/<signed token>`, valid for `IMAGE_URL_TTL_HOURS`, default 14 days). The links are **signed, not encrypted**: the token carries the installation id, owner, repository, run id, artifact id and the file path in the artifact, readable by anyone who has the link (base64, not secret). The signature only stops anyone from changing them. Anyone holding a link can open that image until it expires.
- GitHub fetches the images through its own image proxy (camo) when it renders a comment, and that proxy may cache an image separately for its own purposes. The app cannot delete that copy, and a link expiring does not remove it. The app never sees who views the pull request.

If your screenshots contain sensitive data, set `images: false` for a text-only report, or run your own instance.

## Running your own instance

### Environment

| variable                                   | meaning                                                                                                                                                                                      |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `APP_ID`, `PRIVATE_KEY`                    | GitHub App credentials (`PRIVATE_KEY` as PEM or base64 of the PEM)                                                                                                                           |
| `WEBHOOK_SECRET`                           | webhook secret configured on the app                                                                                                                                                         |
| `IMAGE_URL_SECRET`                         | signs image links, e.g. `openssl rand -hex 32`                                                                                                                                               |
| `PUBLIC_URL`                               | public origin of this server, used in image links                                                                                                                                            |
| `PORT`, `HOST`                             | listen address, default `3100` / `0.0.0.0`                                                                                                                                                   |
| `CACHE_DIR`                                | where extracted artifacts live; put it on a volume (the image uses `/data/cache`)                                                                                                            |
| `CACHE_TTL_HOURS`                          | how long an artifact stays on disk, default 24; it may be shorter than `IMAGE_URL_TTL_HOURS` (a link outliving the cached copy re-downloads the artifact)                                    |
| `CACHE_MAX_BYTES`                          | cap for everything in the cache directory, default 1 GiB (1073741824; oldest artifacts are deleted first)                                                                                    |
| `IMAGE_URL_TTL_HOURS`                      | upper bound for image link lifetime, default 336                                                                                                                                             |
| `MAX_ARTIFACT_BYTES`                       | largest artifact zip, and the most kept from it and from all artifacts of one run, default 256 MiB; never above half of `CACHE_MAX_BYTES`; a bigger one is skipped with a note in the report |
| `MAX_FILE_BYTES`                           | largest file extracted from an artifact, default 16 MiB; a bigger one is dropped                                                                                                             |
| `IMAGE_RATE_LIMIT_PER_MINUTE`              | image requests per client and minute, default 120, `0` disables; over it: `429` with `Retry-After`                                                                                           |
| `IMAGE_RATE_LIMIT_BURST`                   | image requests a client may make at once, default 30                                                                                                                                         |
| `TRUST_PROXY_HEADER`                       | header holding the client address behind a proxy, e.g. `x-forwarded-for` or `cf-connecting-ip` (last hop is used); empty (default): the socket address, forwarded headers are never trusted  |
| `MAX_CONCURRENT_DOWNLOADS`                 | artifact downloads and extractions at the same time, default 1; others wait (cache hits are not affected)                                                                                    |
| `MAX_DOWNLOAD_QUEUE`                       | image requests allowed to wait for a download slot, default 50; beyond it: `503` with `Retry-After`                                                                                          |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | optional; the app's OAuth client id and a generated client secret. Both set turns on `GET /setup`, otherwise it answers 404. The secret is never logged                                      |
| `SETUP_DOCS_URL`                           | page the `/setup` result links to, default `https://pixsame.com/docs/integrations/github-app/`                                                                                               |
| `WEBHOOK_PROXY_URL`                        | a [smee.io](https://smee.io) channel for local development                                                                                                                                   |
| `LOG_LEVEL`, `LOG_FORMAT`                  | Probot logging, `info` / `json` in production                                                                                                                                                |

#### Running on a small host

The server never holds an artifact in memory: a zip is streamed to a temporary file in the cache directory (`.tmp/`, renamed away or deleted when done) and its entries are read from that file one at a time, so memory use does not grow with `MAX_ARTIFACT_BYTES`. The cache lives on disk and is capped by `CACHE_MAX_BYTES` (1 GiB by default, downloads in progress included; while an artifact is being extracted the directory can briefly hold up to one artifact more than the cap). A leftover of a crash (partial downloads and extractions) is deleted on startup, and the cache is swept on startup and every hour.

Measured in the container (Node 24 alpine, one 212 MiB download and one 196 MiB download, then 60 artifacts of 32 MiB): the process stayed at about 110 to 125 MiB RSS and about 50 to 65 MiB of anonymous memory, and an idle server takes about 40 MiB. The kernel's page cache does fill a container memory limit when files are written (it is reclaimable and is not an out-of-memory condition), so judge by RSS, not by the container's `memory.current`. The production overlay `docker-compose.prod.yml` sets these limits for the 1 GB host, and the deploy workflow checks after `up -d` that they are applied:

```yaml
services:
  app:
    mem_limit: 384m
    memswap_limit: 384m # no swap: the container is restarted instead of thrashing the host
    environment:
      NODE_OPTIONS: --max-old-space-size=192
```

`--max-old-space-size` bounds Node's JavaScript heap only (a run with a 128 MiB heap in a 256 MiB container also completed); the cap on memory is `mem_limit`. The 384 MiB is my choice for a shared host, not a measured minimum: change it in `docker-compose.prod.yml` and in the deploy check together. Keep `MAX_CONCURRENT_DOWNLOADS` at 1 or 2 and `MAX_DOWNLOAD_QUEUE` low, and keep the volume on the disk with room for `CACHE_MAX_BYTES` plus one artifact.

### Register the app

Create the app by hand (GitHub → Settings → Developer settings → GitHub Apps → New GitHub App) with the permissions and events from [`app.yml`](./app.yml) and the webhook URL `https://<APP_HOST>/api/github/webhooks`, generate a private key and a webhook secret, and put `APP_ID`, `PRIVATE_KEY` and `WEBHOOK_SECRET` into the environment. The server does not offer Probot's `/probot` registration page: it builds its own `Server` and refuses to start without those three (`appId option is required`).

### GitHub Marketplace and the Setup URL

Optional. Needed only to list your own instance of the app on GitHub Marketplace (a free listing included).

**Plan change events.** Every Marketplace app must receive the `marketplace_purchase` event (`purchased`, `changed`, `cancelled`, `pending_change`, `pending_change_cancelled`); a customer who takes the free plan triggers `purchased`. It is not a subscribable app event, so it is not in `app.yml`: GitHub sends it from the webhook configured on the Marketplace listing page ("Webhook" in the listing's settings), not from the app's own webhook settings. Give that webhook the payload URL `https://<APP_HOST>/api/github/webhooks`, content type `application/json` and the same secret as `WEBHOOK_SECRET`. The app logs one structured line per event (action, account, plan, effective date, sender) and stores nothing.

**Setup URL.** GitHub's "Handling new purchases and free trials" says an app must identify the customer with the OAuth authorization flow. `GET /setup` does that:

1. In the app's settings set **Setup URL** to `https://<APP_HOST>/setup` and tick **Redirect on update**.
2. Set **Callback URL** to `https://<APP_HOST>/setup` as well. If you tick **Request user authorization (OAuth) during installation**, GitHub uses the Callback URL instead of the Setup URL (the settings page then does not accept a Setup URL); `/setup` handles both.
3. On the same settings page copy the **Client ID**, click **Generate a new client secret**, and set `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` (and `PUBLIC_URL`, which builds the redirect URI) on the server.

The route sends the visitor to GitHub to authorize with a random `state` kept in a short-lived `HttpOnly` cookie, checks the `state` on the way back, and exchanges the `code` for a user token. The `installation_id` in the redirect is not trusted (anyone can forge it): the app accepts it only if it appears in the user's own `GET /user/installations`, otherwise it answers 403. It then reads `GET /user/marketplace_purchases` (an empty list is fine), shows the installing account and what to do next, and revokes the token (`DELETE /applications/{client_id}/token`). Nothing is stored. The page is served with `Content-Security-Policy`, `Referrer-Policy: no-referrer` and `Cache-Control: no-store`, and shares the image link rate limit settings.

### Local development

```bash
pnpm install
cp .env.example .env           # fill in APP_ID, PRIVATE_KEY, WEBHOOK_SECRET, WEBHOOK_PROXY_URL
pnpm dev
```

Webhooks arrive through the smee channel; image links only work when `PUBLIC_URL` is reachable from GitHub (a tunnel), otherwise set `images: false` in the test repository's config.

```bash
pnpm test
```

### Deploying

The image is a plain Node server, so any container host works. This repository deploys to the maintainer's VPS with `.github/workflows/deploy.yml`: the image is built on the runner and pushed to `ghcr.io/pixsame/github-app`, then `docker compose … up -d` runs on the server over an SSH docker context. The container joins the external `nginx-proxy` network, which terminates TLS. Required repository secrets: `APP_ID`, `PRIVATE_KEY`, `WEBHOOK_SECRET`, `IMAGE_URL_SECRET`, `FRSCHOOL_SSH_HOST`, `FRSCHOOL_SSH_PRIVATE_KEY`; variables: `APP_HOST` (and optionally `PORT`). Point the `APP_HOST` DNS record at the server before the first deploy so the certificate can be issued.

```bash
# local build
docker compose build && docker compose up
```

`GET /healthz` answers `ok` and, when the image was built with the `GIT_SHA` build argument (the deploy workflow passes `github.sha`), a second line `commit: <sha>`. The same commit is printed in the footer of every check run and comment, so a bug report can name the deployed build.

### Why a server at all?

GitHub has no API for apps to upload images, `data:` URIs are stripped from markdown, and check-run images need a URL. Committing images somewhere would pollute repositories and still need auth for private ones. The app serves them behind signed, expiring links from a cache of the run's artifact on its own disk, which holds the images and manifests for at most `CACHE_TTL_HOURS` (default 24 hours) and at most `CACHE_MAX_BYTES` (default 1 GiB), then deletes them; nothing else is stored, and when an artifact has left the cache the app fetches it from GitHub again. GitHub's image proxy may cache an image separately. Swapping the disk cache for S3/R2 pre-signed URLs later is a one-module change (`src/disk-cache.ts` and the download step in `src/run.ts`).

## How it works

1. `workflow_run.completed` (for `pull_request`, `pull_request_target` and `push` runs): resolve the PR, read the config, list artifacts matching `artifacts`, stream each zip to disk (size-capped, zip-slip guarded), keep the PNGs and JSON files, parse every file matching `manifestGlob` (`parseManifestJson` from the manifest package validates it against the schema), merge the entries with the package's `mergeManifests` (several machines, e2e + component; a later run attempt wins), then upsert the summary check, the per-image checks and the comment. Check runs are found by `external_id` (`<runId>.<attempt>[.<key>]`), so a redelivered webhook updates rather than duplicates.
2. `check_run.requested_action`: permission check, then `approve()`: read the branch head (it must still be the report's commit), create one blob per approved image, one tree, one commit, and update the ref without force. Files whose baseline already has the same bytes are skipped, so a second click is a no-op. A non-fast-forward is retried once.
3. `issue_comment.created`: parse the command, find the report comment by its hidden marker to learn the run id and commit, then the same approval path.

## License

[MIT](./LICENSE). The code in this repository is free to use, modify and self-host.

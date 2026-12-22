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

- **Artifact content (screenshots, manifests, the zip) is held in memory only.** The app never writes it to disk: the zip is downloaded into a size-capped buffer, the PNG and JSON entries are copied out of it, and the zip is dropped. Entry names are only used as lookup keys, never as file paths.
- The in-memory cache keeps an artifact for `CACHE_TTL_HOURS` (default 24 hours, counted from the download) and at most `CACHE_MAX_BYTES` in total (default 256 MiB; the least recently used artifact goes first). There is no disk cache and no database.
- **A restart empties it.** Nothing is lost that matters: the app does not need the cache for correctness. An image link posted earlier still works, because the link says which artifact it belongs to and the app downloads that artifact from GitHub again on demand (the same happens after an eviction or once the 24 hours are over, and for an approval, which reads the `.actual.png` bytes from the artifact). That depends on GitHub still holding the artifact (its retention is set in your repository, 90 days by default); after that the link answers `410` with a placeholder image. A re-download goes through the same limits as any download (`MAX_CONCURRENT_DOWNLOADS`, `MAX_DOWNLOAD_QUEUE`, `IMAGE_RATE_LIMIT_*`), so a burst of requests cannot turn into a burst of downloads: requests for one artifact share a single download.
- Thumbnails are served by the app through expiring links (`/img/<signed token>`, valid for `IMAGE_URL_TTL_HOURS`, default 14 days). The links are **signed, not encrypted**: the token carries the installation id, owner, repository, run id, artifact id and the file path in the artifact, readable by anyone who has the link (base64, not secret). The signature only stops anyone from changing them. Anyone holding a link can open that image until it expires.
- GitHub fetches the images through its own image proxy (camo) when it renders a comment, and that proxy may cache an image for its own purposes. The app cannot delete that copy, and a link expiring does not remove it. The app never sees who views the pull request.

If your screenshots contain sensitive data, set `images: false` for a text-only report, or run your own instance.

## Running your own instance

### Environment

| variable                      | meaning                                                                                                                                                                                     |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `APP_ID`, `PRIVATE_KEY`       | GitHub App credentials (`PRIVATE_KEY` as PEM or base64 of the PEM)                                                                                                                          |
| `WEBHOOK_SECRET`              | webhook secret configured on the app                                                                                                                                                        |
| `IMAGE_URL_SECRET`            | signs image links, e.g. `openssl rand -hex 32`                                                                                                                                              |
| `PUBLIC_URL`                  | public origin of this server, used in image links                                                                                                                                           |
| `PORT`, `HOST`                | listen address, default `3100` / `0.0.0.0`                                                                                                                                                  |
| `CACHE_TTL_HOURS`             | how long an artifact stays in the in-memory cache, default 24; it may be shorter than `IMAGE_URL_TTL_HOURS` (a link outliving the entry re-downloads the artifact), `0` keeps nothing       |
| `CACHE_MAX_BYTES`             | memory the cache may hold, default 256 MiB (268435456; least recently used artifacts go first), `0` keeps nothing                                                                           |
| `IMAGE_URL_TTL_HOURS`         | upper bound for image link lifetime, default 336                                                                                                                                            |
| `MAX_ARTIFACT_BYTES`          | largest artifact downloaded into memory, and the budget for all artifacts of one run, default 64 MiB; a bigger one is skipped with a note in the report                                     |
| `MAX_FILE_BYTES`              | largest file kept from an artifact, default 16 MiB; a bigger one is dropped                                                                                                                 |
| `IMAGE_RATE_LIMIT_PER_MINUTE` | image requests per client and minute, default 120, `0` disables; over it: `429` with `Retry-After`                                                                                          |
| `IMAGE_RATE_LIMIT_BURST`      | image requests a client may make at once, default 30                                                                                                                                        |
| `TRUST_PROXY_HEADER`          | header holding the client address behind a proxy, e.g. `x-forwarded-for` or `cf-connecting-ip` (last hop is used); empty (default): the socket address, forwarded headers are never trusted |
| `MAX_CONCURRENT_DOWNLOADS`    | artifact downloads and extractions at the same time, default 2; others wait (cache hits are not affected). Each one holds up to twice `MAX_ARTIFACT_BYTES` in memory while it runs          |
| `MAX_DOWNLOAD_QUEUE`          | image requests allowed to wait for a download slot, default 50; beyond it: `503` with `Retry-After`                                                                                         |
| `WEBHOOK_PROXY_URL`           | a [smee.io](https://smee.io) channel for local development                                                                                                                                  |
| `LOG_LEVEL`, `LOG_FORMAT`     | Probot logging, `info` / `json` in production                                                                                                                                               |

#### Memory

All artifact content lives in the process memory, so size the container for it. The cache holds at most `CACHE_MAX_BYTES` (256 MiB). On top of that each running download holds the zip plus the extracted files, up to 2 x `MAX_ARTIFACT_BYTES` (128 MiB) per download, times `MAX_CONCURRENT_DOWNLOADS` (2), and an artifact being used by a report or an approval stays referenced until that request ends. With the defaults, plan for roughly 768 MiB for the container at most (Node itself takes about 100 MiB); smaller instances should lower `CACHE_MAX_BYTES` and `MAX_ARTIFACT_BYTES`. To enforce it, set a limit in your compose file (`mem_limit: 768m` under the `app` service, or `docker run --memory 768m`). An artifact over `MAX_ARTIFACT_BYTES` is refused as soon as its announced size or the received bytes pass the cap, the report says it was skipped, and nothing of it is kept.

Upgrading from a version that kept a disk cache: `CACHE_DIR` is gone and the `/data` volume is no longer mounted. Delete the old named volume (for the maintainer's deployment `pixsame-github-app-prod-cache`) once the new container runs: `docker volume rm pixsame-github-app-prod-cache`.

### Register the app

Create the app by hand (GitHub → Settings → Developer settings → GitHub Apps → New GitHub App) with the permissions and events from [`app.yml`](./app.yml) and the webhook URL `https://<APP_HOST>/api/github/webhooks`, generate a private key and a webhook secret, and put `APP_ID`, `PRIVATE_KEY` and `WEBHOOK_SECRET` into the environment. The server does not offer Probot's `/probot` registration page: it builds its own `Server` and refuses to start without those three (`appId option is required`).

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

GitHub has no API for apps to upload images, `data:` URIs are stripped from markdown, and check-run images need a URL. Committing images somewhere would pollute repositories and still need auth for private ones. The app serves them behind signed, expiring links from a small in-memory cache of the run's artifact, so nothing is stored at rest; when the cache has dropped an artifact (it is short-lived and a restart clears it), the app fetches it from GitHub again. Swapping the memory cache for S3/R2 pre-signed URLs later would be a one-module change.

## How it works

1. `workflow_run.completed` (for `pull_request`, `pull_request_target` and `push` runs): resolve the PR, read the config, list artifacts matching `artifacts`, download each zip into a size-capped memory buffer (nothing is written to disk), keep the PNGs and JSON files in the in-memory cache, parse every file matching `manifestGlob` (`parseManifestJson` from the manifest package validates it against the schema), merge the entries with the package's `mergeManifests` (several machines, e2e + component; a later run attempt wins), then upsert the summary check, the per-image checks and the comment. Check runs are found by `external_id` (`<runId>.<attempt>[.<key>]`), so a redelivered webhook updates rather than duplicates.
2. `GET /img/<token>`: verify the signature and expiry, rate limit per client, then answer from the memory cache or, on a miss, download that artifact again (one shared download per artifact, capped concurrency and queue).
3. `check_run.requested_action`: permission check, then `approve()`: read the branch head (it must still be the report's commit), create one blob per approved image, one tree, one commit, and update the ref without force. Files whose baseline already has the same bytes are skipped, so a second click is a no-op. A non-fast-forward is retried once.
4. `issue_comment.created`: parse the command, find the report comment by its hidden marker to learn the run id and commit, then the same approval path.

## License

[MIT](./LICENSE). The code in this repository is free to use, modify and self-host.

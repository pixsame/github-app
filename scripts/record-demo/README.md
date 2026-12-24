# record-demo

Records the Pixsame GitHub App review flow on a throwaway repo and produces a short GIF, an `.mp4` and four screenshots for the README and the GitHub Marketplace listing. Dev tooling only: it is not part of the app, and `scripts/` is excluded from the Docker build context.

## What was tested

Run for real, against `pixsame/github-app-e2e-test` (read-only calls, plus one throwaway PR that was closed and its branch deleted afterwards):

- the `create-pr`, `wait-report` and `cleanup` steps through the CLI. `wait-report` now also looks up the App's check run through the API: it found `pixsame: hero_#0` (app slug `pixsame`) with the page URL `https://github.com/<repo>/runs/<id>`, and the bot comment with its REST id. A missing name, a wrong app slug and the "4 passed" text that was not there yet all failed with a clear message;
- the polling helpers (bot comment, reactions, commit, workflow runs, "4 passed"), earlier, through a helper script that posted `/pixsame approve` with `gh`. That comment approved both images in one commit, and the App answered with 👀 then 🚀 and a "4 passed" report;
- recording a video of a local page, joining it, cropping it, and writing the GIF and `.mp4` (`--media-selftest`);
- the recording flow on local test pages: a take that fails twice and is recorded a third time leaves no failed frame in the clip (checked frame by frame with ffmpeg) and no video file behind; a take that already clicked is not retried; the Approve button lookup accepts one button in `main`, ignores a button in the header and "Approve all", and fails on none or two;
- the locators on public github.com pages, without signing in: the bot comment lookup (`#issuecomment-<id>` plus the `/apps/<slug>` author link) on a pull request with a `github-actions` bot comment, and the check run page checks (URL, `main` landmark, title) on a public check run page;
- the `--crop` and other option checks, `--dry-run` and `--help`.

Not run against real GitHub:

- every step of kind `browser` (`record-review`, `record-comment`, `record-reactions`, `record-passed`) and `--login`, because they need a signed-in session. So nobody has seen the Approve button on the check run page of the test repo, the title and the reaction buttons on those pages, the comment box, or the crop box and `anchorOffsetY` (guesses);
- the `prepare` step's session check and permission lookup;
- the script's own sequence of two approvals (button first, then the comment, with a commit and a CI run after each), and the clean-up after a failed step or Ctrl-C. The Ctrl-C path changed in this version (Playwright's own signal handlers are switched off so the script can close the PR first) and has not been tried;

What is a guess in the new locators: that the check run page `https://github.com/<repo>/runs/<id>` of the App's check runs shows the Approve action as a button inside `main` and shows the title as "<app name> / <check name>" (the second one was seen on a public check run of another App, not on ours); that reaction buttons have "rocket" in their accessible name; that the comment markup of the repo's page is the same as on the public pull request that was checked. All selector pieces are in `config.mjs` under `selectors`.

## Prerequisites

- Node 24 and pnpm.
- `ffmpeg` with `libx264` on your `PATH` (macOS: `brew install ffmpeg`). `gifski` and `gifsicle` are not needed.
- The GitHub CLI `gh`, signed in. It creates the branch and PR and polls the API. Its token is never read or printed by the script.
- Playwright and a Chromium build:

  ```sh
  cd scripts/record-demo
  pnpm install --ignore-workspace
  pnpm exec playwright install chromium
  ```

- A throwaway repo with the Pixsame GitHub App installed and the visual workflow in place. The default is `pixsame/github-app-e2e-test`. It needs a branch named by `sourceBranch` (default `visual-change`) whose `site/index.html` and `site/style.css` differ from the default branch.

## Choose the account first

The Approve click and the `/pixsame approve` comment are made by the account the saved session belongs to. The approve commit and the comment show that account's name and avatar. The branch and PR are made by the `gh` account, whose name and avatar also appear on the PR. Use a dedicated demo account with write access to the test repo, and sign `gh` in with the same account (`gh auth login`), instead of a personal one. The script prints both login names before it acts. In GitHub's settings for that account, set the theme to Light: the script forces light with an attribute and a color-scheme setting, which was not tried on a dark account.

## One-time login

```sh
node scripts/record-demo/record-demo.mjs --login
```

A browser window opens on github.com. Sign in yourself (including two-factor). When a signed-in page appears, the session is saved to `~/.config/pixsame-demo/github-state.json` (override with `--state FILE` or `PIXSAME_DEMO_STATE`). The script never types, reads or stores a password, and never prints cookies or tokens. The file is a login: keep it private, and delete it when you are done.

The script refuses to run when the session file is inside the repository, and `.gitignore` also covers the likely file names. Sessions expire; if `prepare` says the session is signed out, run `--login` again.

## Run

```sh
node scripts/record-demo/record-demo.mjs --dry-run     # print the plan, touch nothing
node scripts/record-demo/record-demo.mjs               # the whole flow
pnpm demo:record                                       # same, from the repo root
```

Steps, in order: `prepare`, `create-pr`, `wait-report`, `record-review`, `wait-approve-commit`, `record-comment`, `record-reactions`, `wait-ci`, `record-passed`, `build-media`, `cleanup`.

| Option                 | Effect                                                                                        |
| ---------------------- | --------------------------------------------------------------------------------------------- |
| `--step NAME`          | run one step. It reads the PR from `tmp/record-demo/run.json`, and does not clean up          |
| `--from-step NAME`     | run from that step to the end                                                                 |
| `--keep`               | on failure, leave the PR open so you can resume with `--from-step`                            |
| `--cleanup`            | close the PR and delete the branch of the last run                                            |
| `--debug`              | when a step fails, save a screenshot and the accessible tree to `tmp/record-demo/debug/`      |
| `--repo OWNER/NAME`    | another throwaway repo. The name must contain `e2e`, `test`, `demo`, `sandbox` or `throwaway` |
| `--state FILE`         | session file (outside the repo)                                                               |
| `--crop x,y,w,h`       | crop box in CSS pixels, for the GIF and every screenshot (four numbers, inside 1280 x 800)    |
| `--out DIR`            | output folder (default `docs/demo`)                                                           |
| `--media-selftest URL` | record a scroll of any page and write a GIF, `.mp4` and PNG to `tmp/record-demo/`, no GitHub  |

Settings (viewport 1280 x 800, device scale factor 2, light theme, crop box, GIF width, fps and colours, timeouts, texts to wait for) are in `config.mjs`.

Every mode except `--dry-run`, `--login` and `--media-selftest` first checks the repo name, the session file location and prints the accounts. `run.json` is checked against the repo and the branch name format before it is used. On a failure or Ctrl-C the script closes the PR and deletes the branch, unless you pass `--keep` or `--step` (the Ctrl-C part is untested). Re-running `record-review` or `record-comment` on a PR that already has the approve commit or the comment is refused. It only writes to branches named `demo-recording/...` and refuses to close a merged PR or one from another branch. It never touches the default branch, never merges, and never changes settings, secrets or workflows.

Options are checked before anything is contacted or written. A mistake (a bad `--crop`, an unknown step or option, `--step` with `--from-step`, an empty value, a `--repo` that is not OWNER/NAME) prints one line and exits with code 2, with no stack trace. Other failures print their message and exit with code 1 (Ctrl-C: 130); an ffmpeg failure prints several lines.

## How the recording is made

The video should show a clean take of each part, without the API-side waiting. A page that loads slowly is still on screen if it loads within the limit (`takeWaitMs`, 8 s per element or image); a slower one fails the take, and the take is recorded again. The script separates waiting from showing:

- **Waiting and looking things up use the API.** The bot comment, the check run, the approve commits, the CI runs, the new comment and its reactions are all read with `gh api`. The check run is found by name (`pixsame: hero_#0`) and app slug (`pixsame`) among the check runs of the PR's head commit, and the script waits until it is completed. The API lists the latest run of each name, so when a name has been re-run, that latest one is used; the script fails when two with that name still come back. Its page URL comes from `html_url` and must be `https://github.com/<repo>/runs/<id>`. The bot comment is found by its login and text; its REST id is the id of its container on the page.
- **A take is one recording context.** Each part the viewer should see is a "take" in a fresh browser context with video on. If a take fails before it changed anything on the repo (a page that loads slowly, a missing element), its video is deleted and the take is recorded again in a new context, up to three times (`takeAttempts` in `config.mjs`). So a retry never appears in the clip. The take that clicks Approve or submits the comment marks that point, and the run saves it in `run.json` first. After it, a failure is not retried (it would repeat the action), the script stops and cleans up, and a later `record-review` or `record-comment` on that run refuses to repeat the action. Screenshots are written to `tmp/record-demo/shots/` inside a take and copied to `docs/demo/` only when the take succeeded.
- **The reaction wait is cut out.** The `/pixsame approve` comment gets 👀 after about 5 s and 🚀 after about 20 s. Take 2 ends when the page shows one more comment than before it submitted. The next step, `record-reactions`, waits for the 🚀 through the API, with no browser recording. Take 3 loads the page again, with the reaction already there. In the GIF the viewer sees the comment typed and posted, then a cut to the same comment with the rocket on it.

Takes, in order:

1. `review`: the bot comment with the failed screenshots (screenshot 1), the check run page (screenshot 2), a click on Approve.
2. `comment-typed`: the Commits tab with the approve commit, the PR page, `/pixsame approve` typed and posted.
3. `reactions` (its own step, so a locator problem there can be fixed and the step run again with `--step record-reactions`): the PR page loaded again, the comment with its reactions (screenshot 3).
4. `passed`: the PR page loaded again, the bot comment that says "4 passed" (screenshot 4).

Page checks scope to what the API found:

- **Approve button.** The script opens the check run page directly, checks the URL (`/runs/<id>`) and the title "<app> / <check name>" in the `main` landmark, and clicks Approve only inside `main`, after checking the URL again right before the click. It fails, with the debug files when `--debug` is set, when there is no such button or more than one.
- **Bot comment text.** "need a look" and "4 passed" are looked up inside the comment container `#issuecomment-<id>` and only when that container has an author link (`a.author`) to `/apps/pixsame`. On the API side the comment must come from the login `pixsame[bot]` with user type `Bot`. On the public pull requests that were checked, a bot comment is `a.author` with `href="/apps/<slug>"` inside a `div` with `id="issuecomment-<REST id>"`; the same id is in the comment's `html_url` fragment.

The check run page replaces the PR's Checks tab that earlier versions used. It is a different page: it shows the check run alone, with the Approve button if GitHub renders the App's action there. Nobody has seen that on the test repo yet.

## What it produces

In `docs/demo/` (commit these after you have checked them):

- `demo.gif` and `demo.mp4`: the four takes joined. Nothing is waited for on screen. The GIF is 960 px wide at 10 fps with 128 colours and is lowered step by step (fps, colours, width) until it is under 3 MB. The `.mp4` is H.264 without audio.
- `screenshot-1-report.png`, `screenshot-2-checks.png`, `screenshot-3-comment.png`, `screenshot-4-passed.png`: the same crop box, 2304 x 1400 pixels with the defaults. The build fails if their sizes differ or the width is under 1200.
- `captions.md`: the captions for the listing.

Raw video and the run state go to `tmp/record-demo/` (git-ignored).

Test numbers from a worst-case page (25 s of non-stop scrolling, full-frame change): 4.1 MB at the starting settings; the script stepped down to 816 px, 8 fps, 64 colours and wrote 2.05 MB, with a 1.0 MB `.mp4`. A real run with pauses should be smaller.

## Re-record

Run the whole flow again. It starts from a fresh branch each time and cleans up at the end. Clicking Approve and posting the comment change the PR, so take 1 and take 2 cannot be re-recorded on the same PR; take 3 and take 4 can (`--step record-reactions`, `--step record-passed`). To rebuild the GIF from the clips already in `tmp/record-demo/clips/` with a new crop or settings, run `--step build-media`.

## Safety checklist

Do this before committing anything from `docs/demo/`:

1. Open `demo.gif` or the `.mp4` and step through it frame by frame (QuickTime: arrow keys; or `ffmpeg -i demo.mp4 -vf fps=2 frames/%03d.png` and look at each file). Look for names, avatars, emails, notification badges and anything outside the repo content.
2. Open the four PNGs at full size and check the same things.
3. The script already hides the global header (where the avatar and notification badge live), fails a screenshot when the page text contains an email address (screenshots only; video frames are not checked), and prints the avatars inside the crop box. These checks are not a substitute for steps 1 and 2.
4. Look for the PR sidebar (participants, notification text) and the comment box avatar of the browser account, which sit inside the usual crop box.
5. Confirm that the account shown on the approve commit and the comment is the one you want public.
6. Debug files from `--debug` and anything in `tmp/` can show names. Do not share or commit them.
7. After a run, check the test repo has no open demo PR: `gh pr list -R pixsame/github-app-e2e-test`. Closed PRs stay in the history; GitHub does not allow deleting them.

## Troubleshooting

- **`ffmpeg was not found`**: install it and make sure it is on `PATH`.
- **`session ... is signed out`**: run `--login` again.
- **The crop box misses the content, or a screenshot shows the sticky header**: GitHub's layout was not measured. Run with `--keep --debug`, look at `tmp/record-demo/video/` or a screenshot, then change `crop`, `anchorOffsetY` and `hideSelectors` in `config.mjs` (or pass `--crop`) and rerun the step.
- **"No check run named ..." or "check runs named ..." in `wait-report`**: the error lists the names of the App's check runs on the commit. Change `checkName` in `config.mjs` to one of them. The name depends on which screenshots fail.
- **"Approve" button not found, or found twice**: the error names the page. Run with `--debug`; the accessible tree shows the real names. Adjust `approveButtonName` or `selectors` in `config.mjs`.
- **The comment is not on the page, or has no author link**: the markup differs from the pull requests it was checked on. Adjust `selectors.commentContainer` and `selectors.commentAuthorLink` in `config.mjs`.
- **A step cannot find another button or text** (comment box, reaction button): use `--debug` and adjust the locator in `record-demo.mjs`, then rerun with `--from-step`.
- **Timed out waiting for the bot comment**: the error lists the workflow runs of the branch. Check that the App is installed on the repo and the workflow ran.
- **Approve did nothing**: the browser account needs write access. `prepare` prints its permission on the repo.
- **GIF over 3 MB**: shorten the holds, lower `gif.width` or `gif.fps` in `config.mjs`, or lower `gif.colors`.

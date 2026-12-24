# record-demo

Records the Pixsame GitHub App review flow on a throwaway repo and produces a short GIF, an `.mp4` and four screenshots for the README and the GitHub Marketplace listing. Dev tooling only: it is not part of the app, and `scripts/` is excluded from the Docker build context.

## What was tested

Run for real, against `pixsame/github-app-e2e-test`:

- the `create-pr`, `wait-report` and `cleanup` steps through the CLI, and the polling helpers (bot comment, reactions, commit, workflow runs, "4 passed") through a helper script that posted `/pixsame approve` with `gh`. That one comment approved both images in one commit, and the App answered with 👀 then 🚀 and a "4 passed" report. PR #3 was then closed and its branch deleted;
- recording a video of a local page, joining it, cropping it, and writing the GIF and `.mp4`;
- on a local page only: the screenshot crop, the light-theme attribute, the header hiding, the email check, the debug dump of a failed step, and the clean-up guards.

Not run:

- every step of kind `browser` (`record-review`, `record-comment`, `record-passed`) and `--login`, because they need a signed-in GitHub session. The locators use roles and visible text, but GitHub's markup was not checked. The crop box and `anchorOffsetY` are guesses. Expect to adjust them on the first real run (see Troubleshooting);
- the `prepare` step's session check and permission lookup;
- the script's own sequence of two approvals (button first, then the comment, with a commit and a CI run after each), and the clean-up after a failed step or Ctrl-C.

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

Steps, in order: `prepare`, `create-pr`, `wait-report`, `record-review`, `wait-approve-commit`, `record-comment`, `wait-ci`, `record-passed`, `build-media`, `cleanup`.

| Option                 | Effect                                                                                        |
| ---------------------- | --------------------------------------------------------------------------------------------- |
| `--step NAME`          | run one step. It reads the PR from `tmp/record-demo/run.json`, and does not clean up          |
| `--from-step NAME`     | run from that step to the end                                                                 |
| `--keep`               | on failure, leave the PR open so you can resume with `--from-step`                            |
| `--cleanup`            | close the PR and delete the branch of the last run                                            |
| `--debug`              | when a step fails, save a screenshot and the accessible tree to `tmp/record-demo/debug/`      |
| `--repo OWNER/NAME`    | another throwaway repo. The name must contain `e2e`, `test`, `demo`, `sandbox` or `throwaway` |
| `--state FILE`         | session file (outside the repo)                                                               |
| `--crop x,y,w,h`       | crop box in CSS pixels, for the GIF and every screenshot                                      |
| `--out DIR`            | output folder (default `docs/demo`)                                                           |
| `--media-selftest URL` | record a scroll of any page and write a GIF, `.mp4` and PNG to `tmp/record-demo/`, no GitHub  |

Settings (viewport 1280 x 800, device scale factor 2, light theme, crop box, GIF width, fps and colours, timeouts, texts to wait for) are in `config.mjs`.

Every mode except `--dry-run`, `--login` and `--media-selftest` first checks the repo name, the session file location and prints the accounts. `run.json` is checked against the repo and the branch name format before it is used. On a failure or Ctrl-C the script closes the PR and deletes the branch, unless you pass `--keep` or `--step`. Re-running `record-review` or `record-comment` on a PR that already has the approve commit or the comment is refused. It only writes to branches named `demo-recording/...` and refuses to close a merged PR or one from another branch. It never touches the default branch, never merges, and never changes settings, secrets or workflows. Steps that click or submit (`click-approve`, `type-comment`) are tried once; the others retry three times.

## What it produces

In `docs/demo/` (commit these after you have checked them):

- `demo.gif` and `demo.mp4`: three clips joined (report and approve button, commit and comment with reactions, "4 passed"). The waits for CI and for the approve commit are not recorded. The wait for the 🚀 reaction (about 20 s in the API test) is part of clip 2, and a retried sub-step is recorded each time it runs, so trim the GIF if that shows. The GIF is 960 px wide at 10 fps with 128 colours and is lowered step by step (fps, colours, width) until it is under 3 MB. The `.mp4` is H.264 without audio.
- `screenshot-1-report.png`, `screenshot-2-checks.png`, `screenshot-3-comment.png`, `screenshot-4-passed.png`: the same crop box, 2304 x 1400 pixels with the defaults. The build fails if their sizes differ or the width is under 1200.
- `captions.md`: the captions for the listing.

Raw video and the run state go to `tmp/record-demo/` (git-ignored).

Test numbers from a worst-case page (25 s of non-stop scrolling, full-frame change): 4.1 MB at the starting settings; the script stepped down to 816 px, 8 fps, 64 colours and wrote 2.05 MB, with a 1.0 MB `.mp4`. A real run with pauses should be smaller.

## Re-record

Run the whole flow again. It starts from a fresh branch each time and cleans up at the end. Clicking Approve changes the PR, so a clip cannot be re-recorded on the same PR. To rebuild the GIF from the clips already in `tmp/record-demo/clips/` with a new crop or settings, run `--step build-media`.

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
- **The wrong check or button was picked**: the check is found by visible text and the first match is used; the Approve button is not scoped to the check's pane. Run with `--debug` and tighten the locator.
- **A step cannot find a button or text**: use `--debug`; the accessible tree shows the real names. Adjust the locator in `record-demo.mjs` and rerun with `--from-step`.
- **Timed out waiting for the bot comment**: the error lists the workflow runs of the branch. Check that the App is installed on the repo and the workflow ran.
- **Approve did nothing**: the browser account needs write access. `prepare` prints its permission on the repo.
- **GIF over 3 MB**: shorten the holds, lower `gif.width` or `gif.fps` in `config.mjs`, or lower `gif.colors`.

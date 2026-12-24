import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../..',
);

/** Defaults. Command line flags override `repo`, `statePath`, `outDir` and `crop` (see README). */
export const config = {
  /** Throwaway repo that has the App installed and the visual workflow. */
  repo: 'pixsame/github-app-e2e-test',
  /** Branch whose `changePaths` files get copied onto a new branch cut from the default branch. */
  sourceBranch: 'visual-change',
  changePaths: ['site/index.html', 'site/style.css'],
  /** Everything the script creates lives under this prefix; cleanup refuses other branches. */
  branchPrefix: 'demo-recording/',
  prTitle: 'test: change the home hero (demo recording)',
  prBody: 'Created by scripts/record-demo. Safe to close.',
  /** The App's login in the REST API, and its slug (the `/apps/<slug>` link on GitHub pages). */
  botLogin: 'pixsame[bot]',
  botAppSlug: 'pixsame',
  /** Text in the bot comment while screenshots fail, and after approval. */
  reportText: 'need a look',
  passedText: '4 passed',
  approveCommand: '/pixsame approve',
  /** The per-image check run (created by the App, named `<check name>: <image>`) whose Approve button is clicked. */
  checkName: 'pixsame: hero_#0',
  /** Accessible name of the check run's action button (exact match). */
  approveButtonName: 'Approve',
  approveCommitText: 'approve visual baselines',
  /** A recorded take that fails before anything on the repo changed is thrown away and recorded again, this many times. */
  takeAttempts: 3,
  /** Longest a recorded take waits for one element or image. A slower page fails the take, which is recorded again. */
  takeWaitMs: 8000,
  timeoutsMs: {
    report: 6 * 60_000,
    ci: 8 * 60_000,
    commit: 3 * 60_000,
    reaction: 2 * 60_000,
  },

  /** Browser session. Outside the repo; the script refuses a path inside it. */
  statePath:
    process.env.PIXSAME_DEMO_STATE ??
    path.join(os.homedir(), '.config/pixsame-demo/github-state.json'),

  /** One viewport, one scale factor, one crop box for every clip and screenshot. CSS pixels. */
  viewport: { width: 1280, height: 800 },
  deviceScaleFactor: 2,
  /** 1152 x 700 CSS px at scale 2 gives 2304 x 1400 PNG files, above the 1200 px minimum. */
  crop: { x: 64, y: 80, width: 1152, height: 700 },
  /** Where the anchor text sits inside the crop box, from its top edge, when a shot is taken. */
  anchorOffsetY: 90,
  /**
   * How the script finds things on GitHub pages. Checked on the markup of public pull requests and check run
   * pages (a bot comment: `a.author[href="/apps/<slug>"]` inside `#issuecomment-<REST id>`; the check run page is
   * `/runs/<id>` and has a `main` landmark), not on the private test repo. Tune here when GitHub changes.
   */
  selectors: {
    /** Container of one issue comment, from its REST API id. */
    commentContainer: (commentId) => `#issuecomment-${commentId}`,
    /** The author link of a comment made by an App, inside the container. */
    commentAuthorLink: (slug) => `a.author[href="/apps/${slug}"]`,
    /** Any issue comment container; counted before and after a comment is posted. */
    anyComment: '[id^="issuecomment-"]',
    /** Landmark that holds a check run page's content; the Approve button is looked up only inside it. */
    checkRunMain: 'main',
    /** The check run's title on its page, "<app name> / <check name>" (a span in the header; the sidebar also lists other checks by name, so the bare name is not enough). */
    checkRunTitle: (name) =>
      new RegExp(`/\\s*${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`),
    /** Where a check run page may live: its own page, or the PR's Checks tab with a query. */
    checkRunUrl: (id) =>
      new RegExp(`(/runs/${id}(?:[/?#]|$))|([?&]check_run_id=${id}(?:&|#|$))`),
  },
  /** Hidden before every frame: global header (avatar, notification badge) and similar. */
  hideSelectors: [
    'header[role="banner"]',
    '.AppHeader',
    '.Header',
    '[data-testid="header-search"]',
  ],

  gif: {
    width: 960,
    fps: 10,
    colors: 128,
    dither: 'none',
    maxBytes: 3_000_000,
  },
  mp4: { width: 960, crf: 28 },
  /** Seconds cut from the start of each clip (blank page before the first paint). */
  trimStartSec: 0.4,

  outDir: path.join(repoRoot, 'docs/demo'),
  tmpDir: path.join(repoRoot, 'tmp/record-demo'),

  screenshots: [
    {
      file: 'screenshot-1-report.png',
      caption: 'Failed screenshots with old, diff, and new images',
    },
    { file: 'screenshot-2-checks.png', caption: 'Approve from the check' },
    { file: 'screenshot-3-comment.png', caption: 'Approve with a comment' },
    { file: 'screenshot-4-passed.png', caption: 'The next run passes' },
  ],
};

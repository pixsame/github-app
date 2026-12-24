#!/usr/bin/env node
// Records the Pixsame GitHub App review flow on a throwaway repo. See README.md in this folder.
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import {
  assertStateOutsideRepo,
  login,
  recordClip,
  runStep,
  scrollAnchorTo,
  sessionLogin,
  shoot,
} from './browser.mjs';
import { config as defaults } from './config.mjs';
import * as github from './github.mjs';
import {
  buildGif,
  buildMp4,
  checkFfmpeg,
  formatBytes,
  pngSize,
} from './media.mjs';

const { values: flags } = parseArgs({
  options: {
    login: { type: 'boolean' },
    'dry-run': { type: 'boolean' },
    step: { type: 'string' },
    'from-step': { type: 'string' },
    keep: { type: 'boolean' },
    cleanup: { type: 'boolean' },
    debug: { type: 'boolean' },
    'media-selftest': { type: 'string' },
    repo: { type: 'string' },
    state: { type: 'string' },
    out: { type: 'string' },
    crop: { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  },
});

const cfg = { ...defaults };
if (flags.repo) cfg.repo = flags.repo;
if (flags.state) cfg.statePath = path.resolve(flags.state);
if (flags.out) cfg.outDir = path.resolve(flags.out);
if (flags.crop) {
  const [x, y, width, height] = flags.crop.split(',').map(Number);
  const box = { x, y, width, height };
  if (
    Object.values(box).some((n) => !Number.isFinite(n) || n < 0) ||
    x + width > cfg.viewport.width ||
    y + height > cfg.viewport.height
  )
    throw new Error(
      `--crop needs x,y,width,height inside the ${cfg.viewport.width}x${cfg.viewport.height} viewport`,
    );
  cfg.crop = box;
}
const debugDir = flags.debug ? path.join(cfg.tmpDir, 'debug') : undefined;
const runFile = path.join(cfg.tmpDir, 'run.json');
const clipPath = (n) => path.join(cfg.tmpDir, 'clips', `clip-${n}.webm`);
const shotPath = (i) => path.join(cfg.outDir, cfg.screenshots[i].file);
const hold = (page, seconds) => page.waitForTimeout(seconds * 1000);

/** What the run created; saved after every step so --from-step and --cleanup can continue. */
let run = {};
const saveRun = async () => {
  await fs.mkdir(cfg.tmpDir, { recursive: true });
  await fs.writeFile(runFile, JSON.stringify(run, null, 2));
};
const BRANCH_RE = /^demo-recording\/\d{8}-\d{6}$/;
/** Reads run.json and refuses anything that does not match this run's repo and branch format. */
const loadRun = async () => {
  run = JSON.parse(
    await fs.readFile(runFile, 'utf8').catch(() => {
      throw new Error(
        `No run state at ${runFile}. Start with a run that includes the create-pr step.`,
      );
    }),
  );
  if (
    run.repo !== cfg.repo ||
    !Number.isInteger(run.prNumber) ||
    !BRANCH_RE.test(run.branch ?? '')
  ) {
    throw new Error(
      `${runFile} does not belong to ${cfg.repo} or is malformed. Delete it, or pass the --repo of that run.`,
    );
  }
};
const prUrl = () => `https://github.com/${cfg.repo}/pull/${run.prNumber}`;

/** Before a browser step: the PR must still be the open demo PR of this run. */
async function assertRunPr() {
  const pr = await github.getPr(cfg, run.prNumber);
  if (
    pr.state !== 'open' ||
    pr.head.ref !== run.branch ||
    pr.head.repo?.full_name !== cfg.repo
  ) {
    throw new Error(
      `PR #${run.prNumber} is not the open demo PR of ${run.branch}.`,
    );
  }
}
/** Before a click or submit: the page must be on this PR. */
function assertOnPr(page) {
  if (!page.url().startsWith(prUrl())) {
    throw new Error(`Expected to be on ${prUrl()} but the page is elsewhere.`);
  }
}

let preflightDone = false;
/**
 * Safety checks for every mode that acts: repo name and format, session file location,
 * and (when a browser step runs) that the session is signed in. Prints the accounts that act.
 */
async function preflight(needsBrowser) {
  if (preflightDone) return;
  preflightDone = true;
  if (!/^[\w.-]+\/[\w.-]+$/.test(cfg.repo) || cfg.repo.includes('..')) {
    throw new Error(`"${cfg.repo}" is not a valid OWNER/NAME.`);
  }
  if (!/e2e|test|demo|sandbox|throwaway/i.test(cfg.repo.split('/')[1])) {
    throw new Error(
      `${cfg.repo} does not look like a throwaway repo (the name needs e2e, test, demo, sandbox or throwaway).`,
    );
  }
  await assertStateOutsideRepo(cfg.statePath);
  const ghLogin = await github.currentLogin();
  const info = await github.api('GET', `repos/${cfg.repo}`);
  console.log(`  repo: ${cfg.repo} (default branch ${info.default_branch})`);
  console.log(`  gh account (creates the branch and PR): ${ghLogin}`);
  if (needsBrowser) {
    await checkFfmpeg();
    if (!(await fs.stat(cfg.statePath).catch(() => null))) {
      throw new Error(
        `No session file at ${cfg.statePath}. Run the one-time login first: node record-demo.mjs --login`,
      );
    }
    const browserLogin = await sessionLogin(await launch(), cfg);
    if (!browserLogin) {
      throw new Error(
        'The saved session is signed out. Run: node record-demo.mjs --login',
      );
    }
    const perm = await github
      .api('GET', `repos/${cfg.repo}/collaborators/${browserLogin}/permission`)
      .then(
        (p) => p.permission,
        () => 'unknown',
      );
    console.log(
      `  browser account (clicks Approve, writes the comment): ${browserLogin}, permission: ${perm}`,
    );
    if (!['admin', 'maintain', 'write'].includes(perm)) {
      console.log(
        '  WARNING: the browser account may not be able to approve (needs write access).',
      );
    }
  }
  console.log(
    '  Their names and avatars can appear in the recording. Check the GIF frame by frame.',
  );
}

let browser;
const launch = async () => (browser ??= await chromium.launch());

// Each step is a named function. Steps marked "browser" were not run against real GitHub (see README).
const steps = [
  {
    name: 'prepare',
    kind: 'api',
    about:
      'check ffmpeg, the saved session and the repo; print the accounts that will act',
    async run() {
      await preflight(true);
    },
  },
  {
    name: 'create-pr',
    kind: 'api',
    about: `branch from the default branch with the hero change (${cfg.changePaths.join(', ')}), open the PR`,
    async run() {
      const branch = await github.createDemoBranch(cfg);
      run = {
        repo: cfg.repo,
        branch: branch.branch,
        base: branch.base,
        knownShas: [branch.headSha],
      };
      await saveRun();
      const pr = await github.openPr(cfg, branch);
      run.prNumber = pr.number;
      await saveRun();
      for (const i of cfg.screenshots.keys())
        await fs.rm(shotPath(i), { force: true });
      console.log(`  opened ${pr.url} from ${run.branch}`);
    },
  },
  {
    name: 'wait-report',
    kind: 'api',
    about: `wait for the ${cfg.botLogin} comment saying "${cfg.reportText}"`,
    async run() {
      await github
        .waitForBotComment(
          cfg,
          run.prNumber,
          cfg.reportText,
          cfg.timeoutsMs.report,
        )
        .catch(async (e) => {
          const runs = await github
            .api(
              'GET',
              `repos/${cfg.repo}/actions/runs?branch=${encodeURIComponent(run.branch)}`,
            )
            .catch(() => ({ workflow_runs: [] }));
          throw new Error(
            `${e.message} Workflow runs: ${runs.workflow_runs.map((r) => `${r.html_url} (${r.status}/${r.conclusion})`).join(', ') || 'none'}`,
            { cause: e },
          );
        });
    },
  },
  {
    name: 'record-review',
    kind: 'browser',
    about:
      'clip 1: the report (screenshot 1), the Checks tab (screenshot 2), click Approve',
    async run() {
      await assertRunPr();
      const done = (
        await github.api(
          'GET',
          `repos/${cfg.repo}/pulls/${run.prNumber}/commits?per_page=100`,
        )
      ).some((c) => c.commit.message.includes(cfg.approveCommitText));
      if (done) {
        throw new Error(
          'This PR already has an approve commit; clicking Approve again would repeat it. Start a new run.',
        );
      }
      await recordClip(await launch(), cfg, clipPath(1), async (page) => {
        const go = (name, fn, attempts) =>
          runStep(name, () => fn(page), {
            attempts,
            getPage: () => page,
            debugDir,
          });
        await go('show-report', async (p) => {
          await p.goto(prUrl(), { waitUntil: 'domcontentloaded' });
          const report = p.getByText(cfg.reportText).first();
          await scrollAnchorTo(p, report, cfg.crop.y + cfg.anchorOffsetY);
          await hold(p, 2);
          await shoot(p, cfg, shotPath(0), report);
          await hold(p, 2);
        });
        await go('open-checks', async (p) => {
          await p.goto(`${prUrl()}/checks`, { waitUntil: 'domcontentloaded' });
          await p
            .getByRole('link', { name: cfg.checkName })
            .or(p.getByRole('button', { name: cfg.checkName }))
            .or(p.getByText(cfg.checkName, { exact: true }))
            .first()
            .click();
          const approve = p
            .getByRole('button', { name: 'Approve', exact: true })
            .first();
          await approve.waitFor({ state: 'visible' });
          await shoot(p, cfg, shotPath(1), approve);
          await hold(p, 1.5);
        });
        // Clicking changes the repo, so it is tried once only.
        await runStep(
          'click-approve',
          async () => {
            assertOnPr(page);
            await page
              .getByRole('button', { name: 'Approve', exact: true })
              .first()
              .click();
            await hold(page, 3);
          },
          { attempts: 1, getPage: () => page, debugDir },
        );
      });
    },
  },
  {
    name: 'wait-approve-commit',
    kind: 'api',
    about:
      'wait for the approve commit on the PR branch and for its CI run to finish',
    async run() {
      const commit = await github.waitForCommit(
        cfg,
        run.prNumber,
        cfg.approveCommitText,
        run.knownShas,
        cfg.timeoutsMs.commit,
      );
      run.knownShas.push(commit.sha);
      await saveRun();
      console.log(
        `  commit ${commit.sha.slice(0, 7)}: ${commit.commit.message.split('\n')[0]}`,
      );
      await github.waitForRuns(cfg, commit.sha, cfg.timeoutsMs.ci);
    },
  },
  {
    name: 'record-comment',
    kind: 'browser',
    about: `clip 2: Commits tab, comment "${cfg.approveCommand}", reactions (screenshot 3)`,
    async run() {
      await assertRunPr();
      if (
        await github.findCommentByBody(cfg, run.prNumber, cfg.approveCommand)
      ) {
        throw new Error(
          'The approve comment is already on this PR; posting it again would repeat it. Start a new run.',
        );
      }
      await recordClip(await launch(), cfg, clipPath(2), async (page) => {
        const go = (name, fn, attempts) =>
          runStep(name, () => fn(page), {
            attempts,
            getPage: () => page,
            debugDir,
          });
        await go('show-commits', async (p) => {
          await p.goto(`${prUrl()}/commits`, { waitUntil: 'domcontentloaded' });
          await p.getByText(cfg.approveCommitText).first().waitFor();
          await hold(p, 2.5);
        });
        await go('open-conversation', async (p) => {
          await p.goto(prUrl(), { waitUntil: 'domcontentloaded' });
          await p
            .getByRole('textbox', { name: /comment/i })
            .last()
            .waitFor();
        });
        await runStep(
          'type-comment',
          async () => {
            const box = page.getByRole('textbox', { name: /comment/i }).last();
            await box.scrollIntoViewIfNeeded();
            await box.click();
            await box.pressSequentially(cfg.approveCommand, { delay: 70 });
            if ((await box.inputValue()) !== cfg.approveCommand) {
              throw new Error(
                'The comment box does not hold the command text.',
              );
            }
            await hold(page, 0.8);
            assertOnPr(page);
            // Submits the focused box, so no other "Comment" button can be hit.
            await box.press('ControlOrMeta+Enter');
          },
          { attempts: 1, getPage: () => page, debugDir },
        );
        const mine = await github.poll(
          'your comment to appear',
          () => github.findCommentByBody(cfg, run.prNumber, cfg.approveCommand),
          { timeoutMs: 30_000, everyMs: 2000 },
        );
        await github.waitForReaction(
          cfg,
          mine.id,
          'rocket',
          cfg.timeoutsMs.reaction,
        );
        await go('show-reactions', async (p) => {
          await p.reload({ waitUntil: 'domcontentloaded' });
          await p
            .getByRole('button', { name: /rocket/i })
            .first()
            .waitFor();
          await shoot(
            p,
            cfg,
            shotPath(2),
            p.getByText(cfg.approveCommand, { exact: true }).last(),
          );
          await hold(p, 2.5);
        });
      });
    },
  },
  {
    name: 'wait-ci',
    kind: 'api',
    about: `wait for the second approve commit, its CI run and the bot comment to say "${cfg.passedText}"`,
    async run() {
      const commit = await github.waitForCommit(
        cfg,
        run.prNumber,
        cfg.approveCommitText,
        run.knownShas,
        cfg.timeoutsMs.commit,
      );
      run.knownShas.push(commit.sha);
      await saveRun();
      await github.waitForRuns(cfg, commit.sha, cfg.timeoutsMs.ci);
      await github.waitForBotComment(
        cfg,
        run.prNumber,
        cfg.passedText,
        cfg.timeoutsMs.report,
      );
    },
  },
  {
    name: 'record-passed',
    kind: 'browser',
    about: `clip 3: reload, the comment says "${cfg.passedText}" (screenshot 4)`,
    async run() {
      await assertRunPr();
      await recordClip(await launch(), cfg, clipPath(3), async (page) => {
        await runStep(
          'show-passed',
          async () => {
            await page.goto(prUrl(), { waitUntil: 'domcontentloaded' });
            const passed = page.getByText(cfg.passedText).first();
            await scrollAnchorTo(page, passed, cfg.crop.y + cfg.anchorOffsetY);
            await hold(page, 1);
            await shoot(page, cfg, shotPath(3), passed);
            await hold(page, 2.5);
          },
          { getPage: () => page, debugDir },
        );
      });
    },
  },
  {
    name: 'build-media',
    kind: 'ffmpeg',
    about:
      'join the clips, crop to the box, write demo.gif and demo.mp4, check the screenshot sizes, write captions.md',
    async run() {
      await checkFfmpeg();
      const clips = [1, 2, 3].map(clipPath);
      for (const c of clips) {
        if (!(await fs.stat(c).catch(() => null))) {
          throw new Error(`Missing clip ${c}. Run the record steps first.`);
        }
      }
      await buildOutputs(clips);
    },
  },
  {
    name: 'cleanup',
    kind: 'api',
    about: 'close the PR and delete its branch',
    async run() {
      for (const line of await github.cleanup(cfg, run))
        console.log(`  ${line}`);
    },
  },
];

/** GIF, mp4, caption file; checks that all screenshots have the same size and are at least 1200 px wide. */
async function buildOutputs(clips) {
  await fs.mkdir(cfg.outDir, { recursive: true });
  if (clips.length) {
    const gif = await buildGif(clips, path.join(cfg.outDir, 'demo.gif'), cfg);
    console.log(
      `  demo.gif ${formatBytes(gif.bytes)} (${JSON.stringify(gif.settings)})${gif.withinLimit ? '' : ' WARNING: over the size limit at the lowest settings'}`,
    );
    console.log(
      `  demo.mp4 ${formatBytes(await buildMp4(clips, path.join(cfg.outDir, 'demo.mp4'), cfg))}`,
    );
  }
  const sizes = [];
  for (let i = 0; i < cfg.screenshots.length; i++) {
    sizes.push(await pngSize(shotPath(i)).catch(() => null));
  }
  const present = sizes.filter(Boolean);
  if (
    flags['from-step'] !== 'build-media' &&
    !flags.step &&
    present.length < cfg.screenshots.length
  ) {
    throw new Error(
      `Only ${present.length} of ${cfg.screenshots.length} screenshots exist.`,
    );
  }
  if (present.length) {
    const [first] = present;
    if (
      present.some(
        (s) => s.width !== first.width || s.height !== first.height,
      ) ||
      first.width < 1200
    ) {
      throw new Error(
        `Screenshots differ in size or are under 1200 px wide: ${JSON.stringify(sizes)}`,
      );
    }
    console.log(
      `  screenshots: ${present.length} of ${cfg.screenshots.length}, all ${first.width} x ${first.height}`,
    );
  }
  const captions = cfg.screenshots
    .map((s, i) => `${i + 1}. \`${s.file}\`: ${s.caption}`)
    .join('\n');
  await fs.writeFile(
    path.join(cfg.outDir, 'captions.md'),
    `# Screenshot captions\n\n${captions}\n`,
  );
}

/** Pipeline check without GitHub: records a scroll of `url` and builds the GIF, mp4 and one screenshot. */
async function mediaSelftest(url) {
  await checkFfmpeg();
  await fs.mkdir(cfg.tmpDir, { recursive: true });
  const dest = path.join(cfg.tmpDir, 'clips', 'selftest.webm');
  const b = await launch();
  const context = await b.newContext({
    viewport: cfg.viewport,
    deviceScaleFactor: cfg.deviceScaleFactor,
    colorScheme: 'light',
    recordVideo: { dir: path.join(cfg.tmpDir, 'video'), size: cfg.viewport },
  });
  const page = await context.newPage();
  const video = page.video();
  await page.goto(url);
  await page.waitForTimeout(1500);
  for (let i = 0; i < 80; i++) {
    await page.mouse.wheel(0, 40);
    await page.waitForTimeout(300);
  }
  await page.screenshot({
    path: path.join(cfg.tmpDir, 'selftest.png'),
    clip: cfg.crop,
  });
  await context.close();
  await video.saveAs(dest);
  console.log('  recorded', formatBytes((await fs.stat(dest)).size), 'webm');
  const gif = await buildGif(
    [dest],
    path.join(cfg.tmpDir, 'selftest.gif'),
    cfg,
  );
  console.log(
    `  selftest.gif ${formatBytes(gif.bytes)} ${JSON.stringify(gif.settings)}`,
  );
  console.log(
    `  selftest.mp4 ${formatBytes(await buildMp4([dest], path.join(cfg.tmpDir, 'selftest.mp4'), cfg))}`,
  );
  console.log(
    '  selftest.png',
    JSON.stringify(await pngSize(path.join(cfg.tmpDir, 'selftest.png'))),
  );
}

function printPlan(selected) {
  console.log(
    `Plan (dry run, nothing is contacted or written)\n  repo: ${cfg.repo}\n  session file: ${cfg.statePath}`,
  );
  console.log(
    `  viewport ${cfg.viewport.width}x${cfg.viewport.height}, scale ${cfg.deviceScaleFactor}, light theme, crop ${JSON.stringify(cfg.crop)}`,
  );
  console.log(
    `  output: ${cfg.outDir} (GIF, mp4, ${cfg.screenshots.map((s) => s.file).join(', ')}, captions.md); raw video: ${cfg.tmpDir}`,
  );
  selected.forEach((s, i) =>
    console.log(`  ${i + 1}. ${s.name} [${s.kind}] ${s.about}`),
  );
  console.log(
    'Steps of kind "browser" have not been run against real GitHub yet.',
  );
}

async function main() {
  if (flags.help) {
    console.log(
      'node record-demo.mjs [--login] [--dry-run] [--step NAME] [--from-step NAME] [--keep] [--cleanup] [--debug] [--repo O/R] [--state FILE] [--out DIR] [--crop x,y,w,h] [--media-selftest URL]\nSteps: ' +
        steps.map((s) => s.name).join(', '),
    );
    return;
  }
  if (flags.login) return login(cfg);
  if (flags['media-selftest']) return mediaSelftest(flags['media-selftest']);
  const names = steps.map((s) => s.name);
  for (const n of [flags.step, flags['from-step']].filter(Boolean)) {
    if (!names.includes(n))
      throw new Error(`Unknown step "${n}". Steps: ${names.join(', ')}`);
  }
  let selected = steps;
  if (flags.step) selected = steps.filter((s) => s.name === flags.step);
  else if (flags['from-step'])
    selected = steps.slice(names.indexOf(flags['from-step']));
  if (flags.cleanup) selected = steps.filter((s) => s.name === 'cleanup');
  if (flags['dry-run']) return printPlan(selected);
  await preflight(
    selected.some((s) => s.kind === 'browser' || s.name === 'prepare'),
  );

  if (
    selected.some((s) => !['prepare', 'create-pr'].includes(s.name)) &&
    !selected.some((s) => s.name === 'create-pr')
  )
    await loadRun();
  let failure;
  const cleanOnFailure = !flags.keep && !flags.cleanup && !flags.step;
  const onSignal = (signal) => async () => {
    console.log(
      `\n${signal}: ${run.branch && cleanOnFailure ? 'cleaning up' : 'stopping'}.`,
    );
    if (run.branch && cleanOnFailure) {
      await github.cleanup(cfg, run).then(
        (log) => log.forEach((l) => console.log(`  ${l}`)),
        (e) =>
          console.log(`  cleanup failed: ${e.message}. Run with --cleanup.`),
      );
    }
    process.exit(130);
  };
  process.once('SIGINT', onSignal('SIGINT'));
  process.once('SIGTERM', onSignal('SIGTERM'));
  try {
    for (const step of selected) {
      console.log(`[${step.name}] ${step.about}`);
      await step.run();
      if (run.prNumber) await saveRun();
    }
  } catch (error) {
    failure = error;
  }
  if (failure && run.branch && !flags.keep && !flags.cleanup && !flags.step) {
    console.log(
      'A step failed; cleaning up (use --keep to leave the PR open and resume with --from-step).',
    );
    await github.cleanup(cfg, run).then(
      (log) => log.forEach((l) => console.log(`  ${l}`)),
      (e) => console.log(`  cleanup failed: ${e.message}. Run with --cleanup.`),
    );
  }
  if (failure && flags.keep && run.branch)
    console.log(
      `PR #${run.prNumber} on ${run.repo} is still open. Finish with --from-step, or remove it with --cleanup.`,
    );
  if (failure) throw failure;
  console.log(
    'Done. Review the output frame by frame before committing (README, "Safety checklist").',
  );
}

main()
  .catch((error) => {
    console.error(`\n${error.message}`);
    process.exitCode = 1;
  })
  .finally(() => browser?.close());

import fs from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright';
import { repoRoot } from './config.mjs';
import { sleep } from './github.mjs';

const GITHUB = 'https://github.com';
const readLogin = (page) =>
  page.evaluate(
    () => document.querySelector('meta[name="user-login"]')?.content || '',
  );

/** Refuses a session file that is inside the repository, so it can never be committed by mistake. */
export async function assertStateOutsideRepo(statePath) {
  if ((await fs.lstat(statePath).catch(() => null))?.isSymbolicLink()) {
    throw new Error(
      `The session file ${statePath} is a symlink; use a regular file.`,
    );
  }
  const dir = path.dirname(path.resolve(statePath));
  const real = await fs.realpath(dir).catch(() => dir);
  const rel = path.relative(
    await fs.realpath(repoRoot),
    path.join(real, path.basename(statePath)),
  );
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
    throw new Error(
      `The session file ${statePath} is inside the repository. Use a path outside it (see README, "One-time login").`,
    );
  }
}

/**
 * One-time login. Opens a visible browser on github.com; the human signs in (the script never types or reads
 * a password), then the session is saved to `statePath`. Prints the login name only.
 */
export async function login(cfg) {
  await assertStateOutsideRepo(cfg.statePath);
  const browser = await chromium.launch({ headless: false });
  try {
    const context = await browser.newContext({
      viewport: null,
      locale: 'en-US',
    });
    const page = await context.newPage();
    await page.goto(`${GITHUB}/login`);
    console.log(
      'Sign in in the browser window (use the account that should record the demo). Waiting up to 10 minutes...',
    );
    let name = '';
    for (let i = 0; i < 600 && !name; i++) {
      await sleep(1000);
      name = await readLogin(page).catch(() => '');
    }
    if (!name) {
      throw new Error(
        'No signed-in GitHub page appeared within 10 minutes. Run --login again.',
      );
    }
    await fs.mkdir(path.dirname(cfg.statePath), {
      recursive: true,
      mode: 0o700,
    });
    await fs.chmod(path.dirname(cfg.statePath), 0o700);
    await fs.writeFile(
      cfg.statePath,
      JSON.stringify(await context.storageState()),
      { mode: 0o600 },
    );
    console.log(`Signed in as ${name}. Session saved to ${cfg.statePath}`);
  } finally {
    await browser.close();
  }
}

/** Context with the fixed viewport, scale factor and light theme; optional video in `videoDir`. */
export async function newContext(browser, cfg, { videoDir } = {}) {
  const context = await browser.newContext({
    storageState: cfg.statePath,
    viewport: cfg.viewport,
    deviceScaleFactor: cfg.deviceScaleFactor,
    colorScheme: 'light',
    reducedMotion: 'reduce',
    locale: 'en-US',
    recordVideo: videoDir ? { dir: videoDir, size: cfg.viewport } : undefined,
  });
  context.setDefaultTimeout(20_000);
  await context.addInitScript(forceLightAndHide, {
    selectors: cfg.hideSelectors,
  });
  return context;
}

/** Runs in every page: forces GitHub's light theme and hides the global header (avatar, notification badge). */
function forceLightAndHide({ selectors }) {
  const apply = () => {
    const root = document.documentElement;
    if (!root) {
      return;
    }
    for (const [name, value] of [
      ['data-color-mode', 'light'],
      ['data-light-theme', 'light'],
    ]) {
      if (root.getAttribute(name) !== value) {
        root.setAttribute(name, value);
      }
    }
    if (!document.getElementById('demo-hide')) {
      const style = document.createElement('style');
      style.id = 'demo-hide';
      style.textContent = `${selectors.join(',')}{display:none!important}`;
      root.appendChild(style);
    }
  };
  apply();
  document.addEventListener('readystatechange', apply);
  new MutationObserver(apply).observe(document, {
    subtree: true,
    attributes: true,
    attributeFilter: ['data-color-mode', 'data-light-theme'],
    childList: true,
  });
}

/** Login name the session belongs to, or null when it has expired. */
export async function sessionLogin(browser, cfg) {
  const context = await newContext(browser, cfg);
  try {
    const page = await context.newPage();
    await page.goto(GITHUB, { waitUntil: 'domcontentloaded' });
    return (await readLogin(page)) || null;
  } finally {
    await context.close();
  }
}

const firstLine = (e) =>
  String(e.message ?? e)
    .split('\n')[0]
    .replace(/\.+$/, '');

/** Saves a screenshot and the accessible tree of `page` for a failed take; returns a sentence naming the files. */
async function saveDebug(page, name, debugDir) {
  if (!debugDir) {
    return ' Run again with --debug to save a screenshot and the accessible tree.';
  }
  const base = path.join(debugDir, `${name}-${Date.now()}`);
  await fs.mkdir(debugDir, { recursive: true });
  await page.screenshot({ path: `${base}.png` }).catch(() => {});
  await page
    .locator('body')
    .ariaSnapshot()
    .then((tree) => fs.writeFile(`${base}.aria.yml`, tree))
    .catch(() => {});
  return ` Debug files: ${base}.png and ${base}.aria.yml (they may show names; do not share them).`;
}

/**
 * Records one take, the part of the flow the viewer should see: `fn(page, take)` runs in a fresh context that
 * records video, and the webm goes to `dest`. Nothing is waited for inside a take except what the viewer would
 * wait for (a page load); polling is done with the API before or after it.
 *
 * When `fn` throws, the take is discarded (the video is deleted) and recorded again in a new context, up to
 * `attempts` times, so a retry never shows up in the clip. A take that changes the repository must call
 * `take.irreversible()` right before the click or submit: after that a failure is not retried, because the
 * change may have happened. The last failure throws a message naming the take, with debug files when `debugDir`
 * is set (they can show names: keep them private).
 */
export async function recordTake(
  browser,
  cfg,
  dest,
  name,
  fn,
  { attempts = 1, debugDir, onIrreversible } = {},
) {
  const videoDir = path.join(cfg.tmpDir, 'video');
  let tries = 0;
  for (;;) {
    tries++;
    const take = {
      changed: false,
      /** Call (and await) right before a click or submit that changes the repo; a failure after it is not retried. */
      async irreversible() {
        this.changed = true;
        await onIrreversible?.();
      },
    };
    const context = await newContext(browser, cfg, { videoDir });
    context.setDefaultTimeout(cfg.takeWaitMs);
    let video;
    try {
      const page = await context.newPage();
      video = page.video();
      try {
        await fn(page, take);
      } catch (error) {
        const final = take.changed || tries >= attempts;
        const saved = final ? await saveDebug(page, name, debugDir) : '';
        if (final) {
          const why = take.changed
            ? 'it had already clicked or submitted, so it is not retried'
            : `after ${tries} attempt(s)`;
          throw new Error(
            `Take "${name}" failed (${why}): ${firstLine(error)}.${saved}`,
            { cause: error },
          );
        }
        console.log(
          `  ${name}: attempt ${tries} failed (${firstLine(error)}); that take is discarded, recording it again`,
        );
        throw new RetryTake();
      }
      await context.close();
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await video.saveAs(dest);
      return dest;
    } catch (error) {
      if (!(error instanceof RetryTake)) {
        throw error;
      }
    } finally {
      await context.close().catch(() => {});
      await video?.delete().catch(() => {});
    }
    await sleep(2000 * tries);
  }
}

class RetryTake extends Error {}

/**
 * The container of the bot comment with REST id `commentId`, once it shows on the page. Fails with a clear
 * message when it does not, or when it was not written by the App (author link `/apps/<slug>` missing).
 */
export async function botCommentOnPage(page, cfg, commentId) {
  const container = page.locator(cfg.selectors.commentContainer(commentId));
  await container.waitFor({ state: 'visible' }).catch(() => {
    throw new Error(
      `Comment ${commentId} (found through the API) is not on the page ${page.url()}.`,
    );
  });
  const author = container.locator(
    cfg.selectors.commentAuthorLink(cfg.botAppSlug),
  );
  if ((await author.count()) < 1) {
    throw new Error(
      `Comment ${commentId} on the page has no author link to the ${cfg.botAppSlug} app; not using it.`,
    );
  }
  return container;
}

/** Throws unless the browser is on github.com, in this repo, on the page of this check run. */
export function assertOnCheckRun(page, cfg, checkRun) {
  const url = page.url();
  if (
    !url.startsWith(`https://github.com/${cfg.repo}/`) ||
    !cfg.selectors.checkRunUrl(checkRun.id).test(url)
  ) {
    throw new Error(
      `Expected the page of check run ${checkRun.id} in ${cfg.repo} but the browser is at ${url}.`,
    );
  }
}

/** Opens the check run page and checks that the browser ended on that check run. */
export async function openCheckRunPage(page, cfg, checkRun) {
  await page.goto(checkRun.pageUrl, { waitUntil: 'domcontentloaded' });
  assertOnCheckRun(page, cfg, checkRun);
  const heading = page
    .locator(cfg.selectors.checkRunMain)
    .getByText(cfg.selectors.checkRunTitle(cfg.checkName))
    .first();
  await heading.waitFor({ state: 'visible' }).catch(() => {
    throw new Error(
      `The page ${page.url()} does not show the check name "${cfg.checkName}".`,
    );
  });
}

/**
 * The one Approve button inside the check run page's main content. Fails when there is none or more than one.
 * Elements outside that landmark (the global header, for one) cannot match; GitHub may put a sidebar inside it, so the count must be exactly one.
 */
export async function approveButtonOnPage(page, cfg) {
  const main = page.locator(cfg.selectors.checkRunMain);
  const mains = await main.count();
  if (mains !== 1) {
    throw new Error(
      `Expected one "${cfg.selectors.checkRunMain}" landmark on ${page.url()}, found ${mains}.`,
    );
  }
  const buttons = main.getByRole('button', {
    name: cfg.approveButtonName,
    exact: true,
  });
  await buttons
    .first()
    .waitFor({ state: 'visible' })
    .catch(() => {
      throw new Error(
        `No "${cfg.approveButtonName}" button in the main content of ${page.url()}.`,
      );
    });
  const count = await buttons.count();
  if (count !== 1) {
    throw new Error(
      `${count} "${cfg.approveButtonName}" buttons in the main content of ${page.url()}; not guessing which to click.`,
    );
  }
  return buttons;
}

/** Scrolls in small steps (visible in the video) until `anchor` sits `y` pixels from the top of the viewport. */
export async function scrollAnchorTo(page, anchor, y) {
  await anchor.waitFor({ state: 'visible' });
  const delta = await anchor.evaluate(
    (el, top) => el.getBoundingClientRect().top - top,
    y,
  );
  const steps = Math.max(1, Math.min(20, Math.round(Math.abs(delta) / 60)));
  for (let i = 0; i < steps; i++) {
    await page.mouse.wheel(0, delta / steps);
    await page.waitForTimeout(40);
  }
  await page.waitForTimeout(400);
  const off = await anchor.evaluate(
    (el, top) => Math.abs(el.getBoundingClientRect().top - top),
    y,
  );
  if (off > 8) {
    throw new Error(
      `Could not place the anchor ${y}px from the top (off by ${Math.round(off)}px): the content may scroll in an inner pane.`,
    );
  }
}

/** Waits until every visible image has loaded (thumbnails of the report). */
export const imagesLoaded = (page, box, timeout) =>
  page.waitForFunction(
    (b) =>
      [...document.images]
        .filter((i) => {
          const r = i.getBoundingClientRect();
          return (
            r.width > 0 &&
            r.right > b.x &&
            r.left < b.x + b.width &&
            r.bottom > b.y &&
            r.top < b.y + b.height
          );
        })
        .every((i) => i.complete && i.naturalWidth > 0),
    box,
    { timeout },
  );

/**
 * Takes one screenshot of the shared crop box with `anchor` placed `anchorOffsetY` below its top edge.
 * Fails when an email address is anywhere in the page text; logs the avatars inside the box (names only).
 */
export async function shoot(page, cfg, file, anchor) {
  await scrollAnchorTo(page, anchor, cfg.crop.y + cfg.anchorOffsetY);
  await imagesLoaded(page, cfg.crop, cfg.takeWaitMs);
  const emails = await page.evaluate(
    () =>
      (
        document.body.innerText.match(/[\w.+-]+@[\w-]+(\.[A-Za-z][\w-]*)+/g) ??
        []
      ).length,
  );
  if (emails > 0) {
    throw new Error(
      `The page shows ${emails} email address(es); not taking ${file}. Hide them or use another account.`,
    );
  }
  const avatars = await page.evaluate((box) => {
    const names = [
      ...document.querySelectorAll(
        'img.avatar, img[data-testid="github-avatar"]',
      ),
    ]
      .filter((img) => {
        const r = img.getBoundingClientRect();
        return (
          r.width > 0 &&
          r.right > box.x &&
          r.left < box.x + box.width &&
          r.bottom > box.y &&
          r.top < box.y + box.height
        );
      })
      .map((img) => img.alt || '(no alt)');
    return [...new Set(names)];
  }, cfg.crop);
  await page.screenshot({ path: file, clip: cfg.crop });
  console.log(
    `  saved ${path.relative(repoRoot, file)}; avatars in the box: ${avatars.length ? avatars.join(', ') : 'none found'}`,
  );
}

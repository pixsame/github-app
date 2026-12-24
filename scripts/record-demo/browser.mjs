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

/**
 * Runs `fn` up to `attempts` times. On the last failure throws a message naming the step; with `debugDir`
 * it also saves a screenshot and the accessible tree of `getPage()` (these can show names: keep them private).
 */
export async function runStep(name, fn, { attempts = 3, getPage, debugDir }) {
  let error;
  for (let i = 1; i <= attempts; i++) {
    try {
      return await fn();
    } catch (e) {
      error = e;
      if (i < attempts) {
        console.log(
          `  ${name}: attempt ${i} failed (${firstLine(e)}), retrying`,
        );
        await sleep(2000 * i);
      }
    }
  }
  let saved = '';
  if (debugDir && getPage?.()) {
    const base = path.join(debugDir, `${name}-${Date.now()}`);
    await fs.mkdir(debugDir, { recursive: true });
    await getPage()
      .screenshot({ path: `${base}.png` })
      .catch(() => {});
    await getPage()
      .locator('body')
      .ariaSnapshot()
      .then((tree) => fs.writeFile(`${base}.aria.yml`, tree))
      .catch(() => {});
    saved = ` Debug files: ${base}.png and ${base}.aria.yml (they may show names; do not share them).`;
  } else if (!debugDir) {
    saved =
      ' Run again with --debug to save a screenshot and the accessible tree.';
  }
  throw new Error(
    `Step "${name}" failed after ${attempts} attempt(s): ${firstLine(error)}.${saved}`,
    { cause: error },
  );
}

const firstLine = (e) =>
  String(e.message ?? e)
    .split('\n')[0]
    .replace(/\.+$/, '');

/** Records one clip: `fn(page)` runs in a context with video; the webm is saved to `dest`. */
export async function recordClip(browser, cfg, dest, fn) {
  const videoDir = path.join(cfg.tmpDir, 'video');
  const context = await newContext(browser, cfg, { videoDir });
  const page = await context.newPage();
  const video = page.video();
  try {
    await fn(page);
  } catch (error) {
    await context.close();
    throw error;
  }
  await context.close();
  await fs.mkdir(path.dirname(dest), { recursive: true });
  await video.saveAs(dest);
  await video.delete().catch(() => {});
  return dest;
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
export const imagesLoaded = (page, box) =>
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
    { timeout: 30_000 },
  );

/**
 * Takes one screenshot of the shared crop box with `anchor` placed `anchorOffsetY` below its top edge.
 * Fails when an email address is anywhere in the page text; logs the avatars inside the box (names only).
 */
export async function shoot(page, cfg, file, anchor) {
  await scrollAnchorTo(page, anchor, cfg.crop.y + cfg.anchorOffsetY);
  await imagesLoaded(page, cfg.crop);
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

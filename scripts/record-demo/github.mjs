import { spawn } from 'node:child_process';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export { sleep };

/** Runs `gh` without a shell. Returns stdout. The token stays inside `gh`; nothing is logged. */
export function gh(args, input) {
  return new Promise((resolve, reject) => {
    // The browser always uses github.com, so gh must too: ignore a GH_HOST / GH_REPO from the shell.
    const env = { ...process.env, GH_HOST: 'github.com' };
    delete env.GH_REPO;
    const child = spawn('gh', args, { stdio: ['pipe', 'pipe', 'pipe'], env });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) =>
      reject(
        new Error(
          e.code === 'ENOENT'
            ? 'The GitHub CLI (gh) is not installed or not on PATH.'
            : e.message,
        ),
      ),
    );
    child.on('close', (code) =>
      code === 0
        ? resolve(out)
        : reject(
            new Error(
              `gh ${args.slice(0, 3).join(' ')} failed: ${err.trim().split('\n')[0]}`,
            ),
          ),
    );
    child.stdin.end(input ?? '');
  });
}

/** Calls the REST API. `body` (object) is sent as JSON. */
export async function api(method, route, body) {
  const args = [
    'api',
    '-X',
    method,
    route,
    '-H',
    'Accept: application/vnd.github+json',
  ];
  if (body) {
    args.push('--input', '-');
  }
  const out = await gh(args, body ? JSON.stringify(body) : undefined);
  return out.trim() ? JSON.parse(out) : null;
}

export async function currentLogin() {
  return JSON.parse(await gh(['api', 'user'])).login;
}

/** Polls `read()` until it returns something truthy. Throws `describe` with the elapsed time on timeout. */
export async function poll(describe, read, { timeoutMs, everyMs = 5000 }) {
  const start = Date.now();
  let failures = 0;
  for (;;) {
    let value;
    try {
      value = await read();
      failures = 0;
    } catch (error) {
      if (++failures > 3) {
        throw error;
      }
    }
    if (value) {
      return value;
    }
    if (Date.now() - start > timeoutMs) {
      throw new Error(
        `Timed out after ${Math.round(timeoutMs / 1000)}s waiting for ${describe}.`,
      );
    }
    await sleep(everyMs);
  }
}

/**
 * Creates one commit on top of the default branch with the files of `sourceBranch` at `paths`
 * (blob SHAs are reused, no content is downloaded), then a branch pointing at it.
 * It only reads the default branch; it never writes to it.
 */
export async function createDemoBranch(cfg) {
  const repo = cfg.repo;
  const info = await api('GET', `repos/${repo}`);
  const base = info.default_branch;
  const baseRef = await api('GET', `repos/${repo}/git/ref/heads/${base}`);
  const baseCommit = await api(
    'GET',
    `repos/${repo}/git/commits/${baseRef.object.sha}`,
  );
  const tree = [];
  for (const p of cfg.changePaths) {
    const route = (ref) =>
      `repos/${repo}/contents/${p}?ref=${encodeURIComponent(ref)}`;
    const [source, current] = await Promise.all([
      api('GET', route(cfg.sourceBranch)),
      api('GET', route(base)),
    ]);
    if (source.sha === current.sha) {
      throw new Error(
        `${p} is the same on ${cfg.sourceBranch} and ${base}; the PR would have no visual change.`,
      );
    }
    tree.push({ path: p, mode: '100644', type: 'blob', sha: source.sha });
  }
  const newTree = await api('POST', `repos/${repo}/git/trees`, {
    base_tree: baseCommit.tree.sha,
    tree,
  });
  const commit = await api('POST', `repos/${repo}/git/commits`, {
    message: cfg.prTitle,
    tree: newTree.sha,
    parents: [baseRef.object.sha],
  });
  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\..*/, '')
    .replace('T', '-');
  const branch = `${cfg.branchPrefix}${stamp}`;
  await api('POST', `repos/${repo}/git/refs`, {
    ref: `refs/heads/${branch}`,
    sha: commit.sha,
  });
  return { base, branch, headSha: commit.sha };
}

export async function openPr(cfg, { base, branch }) {
  const pr = await api('POST', `repos/${cfg.repo}/pulls`, {
    title: cfg.prTitle,
    head: branch,
    base,
    body: cfg.prBody,
  });
  return { number: pr.number, url: pr.html_url };
}

const comments = (cfg, n) =>
  api('GET', `repos/${cfg.repo}/issues/${n}/comments?per_page=100`);

/** The newest comment of the bot (by login) whose body contains `text`, or undefined. One read, no waiting. */
export async function findBotComment(cfg, n, text) {
  return (await comments(cfg, n)).findLast(
    (c) =>
      c.user?.login === cfg.botLogin &&
      c.user.type === 'Bot' &&
      c.body.includes(text),
  );
}

/** The bot's comment, once its body contains `text`. The API is the source of truth for what the comment says. */
export function waitForBotComment(cfg, n, text, timeoutMs) {
  return poll(
    `the ${cfg.botLogin} comment containing "${text}" on PR #${n}`,
    () => findBotComment(cfg, n, text),
    { timeoutMs },
  );
}

/** Every check run the App made for `sha` (matched by app slug). */
export async function listAppCheckRuns(cfg, sha) {
  const { check_runs: runs } = await api(
    'GET',
    `repos/${cfg.repo}/commits/${sha}/check-runs?per_page=100`,
  );
  return runs.filter((r) => r.app?.slug === cfg.botAppSlug);
}

/**
 * The App's check run named `cfg.checkName` among `runs`. Returns `null` when there is none and throws when
 * more than one matches (the page to open would be ambiguous).
 */
export function pickCheckRun(cfg, runs, sha) {
  const matches = runs.filter((r) => r.name === cfg.checkName);
  if (matches.length > 1) {
    throw new Error(
      `${matches.length} check runs named "${cfg.checkName}" from the ${cfg.botAppSlug} app on ${sha.slice(0, 7)} (ids ${matches.map((r) => r.id).join(', ')}); not guessing which to open.`,
    );
  }
  return matches[0] ?? null;
}

/** Waits for the check run to exist and be completed (read through the API, no browser) and returns it with its page URL. */
export async function waitForCheckRun(cfg, sha, timeoutMs) {
  let seen = [];
  const found = await poll(
    `the "${cfg.checkName}" check run of the ${cfg.botAppSlug} app on ${sha.slice(0, 7)}`,
    async () => {
      const runs = await listAppCheckRuns(cfg, sha);
      seen = runs.map((r) => r.name);
      const run = pickCheckRun(cfg, runs, sha);
      // The Approve action is shown on a finished check run, so wait for it to finish.
      return run?.status === 'completed' ? run : null;
    },
    { timeoutMs },
  ).catch((error) => {
    throw new Error(
      `${error.message} Check runs of the app seen: ${seen.join(', ') || 'none'}.`,
      { cause: error },
    );
  });
  return { id: found.id, pageUrl: checkRunPageUrl(cfg, found) };
}

/** The page of a check run. Refuses a URL that is not on github.com for this repo and check run id. */
export function checkRunPageUrl(cfg, checkRun) {
  const url = checkRun.html_url ?? '';
  const expected = `https://github.com/${cfg.repo}/runs/${checkRun.id}`;
  if (url !== expected) {
    throw new Error(
      `The check run ${checkRun.id} has the page URL "${url}", not "${expected}"; not opening it.`,
    );
  }
  return url;
}

/** A comment from anyone but the bot whose trimmed body equals `body`. */
export function findCommentByBody(cfg, n, body) {
  return comments(cfg, n).then((all) =>
    all.findLast(
      (c) => c.user.login !== cfg.botLogin && c.body.trim() === body,
    ),
  );
}

export const getPr = (cfg, n) => api('GET', `repos/${cfg.repo}/pulls/${n}`);

/** The newest commit on the PR whose message contains `text`, and which is not in `knownShas`. */
export function waitForCommit(cfg, n, text, knownShas, timeoutMs) {
  return poll(
    `a commit with "${text}" on PR #${n}`,
    async () => {
      const list = await api(
        'GET',
        `repos/${cfg.repo}/pulls/${n}/commits?per_page=100`,
      );
      return list.findLast(
        (c) => c.commit.message.includes(text) && !knownShas.includes(c.sha),
      );
    },
    { timeoutMs },
  );
}

/** Waits for every workflow run of `sha` to finish; the error names the runs when it times out. */
export async function waitForRuns(cfg, sha, timeoutMs) {
  const read = async () =>
    (await api('GET', `repos/${cfg.repo}/actions/runs?head_sha=${sha}`))
      .workflow_runs;
  try {
    return await poll(
      `the workflow runs of ${sha.slice(0, 7)}`,
      async () => {
        const runs = await read();
        return runs.length > 0 && runs.every((r) => r.status === 'completed')
          ? runs
          : null;
      },
      { timeoutMs },
    );
  } catch (error) {
    const urls = (await read().catch(() => []))
      .map((r) => `${r.html_url} (${r.status})`)
      .join(', ');
    throw new Error(`${error.message} Runs: ${urls || 'none found'}`, {
      cause: error,
    });
  }
}

export function waitForReaction(cfg, commentId, content, timeoutMs) {
  return poll(
    `the ${content} reaction on comment ${commentId}`,
    async () => {
      const all = await api(
        'GET',
        `repos/${cfg.repo}/issues/comments/${commentId}/reactions?per_page=100`,
      );
      if (all.some((r) => r.content === 'confused' || r.content === '-1')) {
        throw new Error(
          'The App answered with a confused or thumbs-down reaction: the command was not accepted.',
        );
      }
      return all.find((r) => r.content === content);
    },
    { timeoutMs, everyMs: 3000 },
  );
}

/**
 * Closes the PR and deletes its branch. Refuses anything that is not a same-repo branch under
 * `branchPrefix`, or a merged PR, so a wrong run.json can not touch a real PR or `main`.
 */
export async function cleanup(cfg, { prNumber, branch }) {
  const log = [];
  if (!new RegExp(`^${cfg.branchPrefix}\\d{8}-\\d{6}$`).test(branch ?? '')) {
    throw new Error(
      `Refusing to clean up branch "${branch}": it is not a ${cfg.branchPrefix}<date>-<time> branch.`,
    );
  }
  if (prNumber) {
    const pr = await getPr(cfg, prNumber);
    if (
      pr.head.ref !== branch ||
      pr.head.repo?.full_name !== cfg.repo ||
      pr.merged
    ) {
      throw new Error(
        `Refusing to close PR #${prNumber}: it is not the unmerged demo PR for ${branch}.`,
      );
    }
    if (pr.state === 'open') {
      await api('PATCH', `repos/${cfg.repo}/pulls/${prNumber}`, {
        state: 'closed',
      });
      log.push(`closed PR #${prNumber}`);
    }
  }
  const deleted = await api(
    'DELETE',
    `repos/${cfg.repo}/git/refs/heads/${branch}`,
  ).then(
    () => true,
    (error) =>
      /Reference does not exist/.test(error.message)
        ? false
        : Promise.reject(error),
  );
  log.push(
    deleted ? `deleted branch ${branch}` : `branch ${branch} was already gone`,
  );
  return log;
}

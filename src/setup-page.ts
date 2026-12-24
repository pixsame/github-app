/**
 * HTML of the pages `GET /setup` shows. Self-contained on purpose: the route
 * sends `default-src 'none'; style-src 'unsafe-inline'`, so there are no
 * fonts, images or scripts to load. The look follows pixsame.com (dark by
 * default, light when the browser asks for it, coral accent, serif headings)
 * with system fonts.
 */

export const escapeHtml = (value: unknown): string =>
  String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const CSS = `
:root{color-scheme:dark light;--ground:#0f1316;--ink:#eceff1;--muted:rgb(236 239 241/.76);--glass:rgb(255 255 255/.06);--border:rgb(255 255 255/.13);--hair:rgb(255 255 255/.1);--code:#0b0e11;--coral:#ff4a3d;--coral-text:#ff6a5f;--on-coral:#2a0703;--shadow:0 18px 44px -28px rgb(0 0 0/.7);--glow-a:rgb(224 41 31/.22);--glow-b:rgb(46 107 255/.2);--glow-c:rgb(232 56 143/.12)}
@media (prefers-color-scheme:light){:root{--ground:#f5f7f8;--ink:#101418;--muted:rgb(16 20 24/.78);--glass:rgb(255 255 255/.74);--border:rgb(16 20 24/.13);--hair:rgb(16 20 24/.12);--code:#f1f4f3;--coral:#e0291f;--coral-text:#c4231a;--on-coral:#fff;--shadow:0 18px 44px -28px rgb(16 20 24/.45);--glow-a:rgb(224 41 31/.16);--glow-b:rgb(5 61 179/.14);--glow-c:rgb(232 56 143/.1)}}
*{box-sizing:border-box}
html{background:var(--ground)}
body{margin:0;min-height:100vh;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:24px;padding:32px 16px;color:var(--ink);font:16px/1.55 system-ui,-apple-system,'Segoe UI',sans-serif;-webkit-font-smoothing:antialiased;background:radial-gradient(900px 640px at 2% -16%,var(--glow-a),transparent 62%),radial-gradient(860px 700px at 99% -8%,var(--glow-b),transparent 62%),radial-gradient(760px 560px at 54% 112%,var(--glow-c),transparent 62%),var(--ground)}
.brand{display:flex;align-items:center;gap:10px;font:700 22px/1 Georgia,'Times New Roman',serif;letter-spacing:-.012em;color:var(--ink);text-decoration:none}
.brand svg{width:28px;height:28px}
main{width:100%;max-width:560px;padding:32px;background:var(--glass);border:1px solid var(--border);border-radius:10px;box-shadow:var(--shadow);backdrop-filter:blur(22px);-webkit-backdrop-filter:blur(22px)}
.chip{display:inline-flex;align-items:center;gap:8px;margin:0 0 14px;padding:3px 10px;border:1px solid var(--border);border-radius:999px;font:500 12px/1.6 ui-monospace,'SF Mono',Menlo,monospace;color:var(--muted)}
.chip::before{content:'';width:8px;height:8px;border-radius:2px;background:var(--coral)}
h1{margin:0 0 12px;font:700 30px/1.15 Georgia,'Times New Roman',serif;letter-spacing:-.012em;text-wrap:balance}
h2{margin:28px 0 12px;font:700 18px/1.2 Georgia,'Times New Roman',serif;letter-spacing:-.012em}
p{margin:0 0 12px;color:var(--muted)}
strong{color:var(--ink);font-weight:600}
code{white-space:nowrap;padding:.1em .4em;border-radius:4px;background:var(--code);border:1px solid var(--hair);font:.88em ui-monospace,'SF Mono',Menlo,monospace;color:var(--ink)}
ol.steps{margin:0;padding:0;list-style:none;counter-reset:step}
ol.steps li{position:relative;margin:0 0 12px;padding:0 0 0 40px;color:var(--muted);counter-increment:step}
ol.steps li::before{content:counter(step);position:absolute;left:0;top:0;width:26px;height:26px;display:grid;place-items:center;border-radius:4px;background:var(--coral);color:var(--on-coral);font:600 13px/1 ui-monospace,'SF Mono',Menlo,monospace}
.note{margin-top:20px;padding-top:16px;border-top:1px solid var(--hair);font-size:14px}
.repos{margin:0 0 12px;padding:0;list-style:none}.repos li{display:flex;flex-wrap:wrap;justify-content:space-between;gap:8px;padding:10px 0;border-top:1px solid var(--hair);color:var(--ink);font:14px/1.4 ui-monospace,'SF Mono',Menlo,monospace}.repos li:last-child{border-bottom:1px solid var(--hair)}.repos .links{display:flex;gap:14px}.repos a{font-family:system-ui,sans-serif;font-weight:600}\n.btn{display:inline-block;margin-top:8px;padding:10px 18px;border-radius:4px;background:var(--coral);color:var(--on-coral);font-weight:600;text-decoration:none}
.btn:hover{filter:brightness(1.06)}
.btn:focus-visible,a:focus-visible{outline:2px solid var(--coral-text);outline-offset:2px}
a{color:var(--coral-text)}
footer{font-size:13px;color:var(--muted)}
footer a{color:inherit}
@media (max-width:480px){main{padding:24px 20px}h1{font-size:26px}}
`
  .replace(/\n/g, '')
  .replace(/;}/g, '}');

const SIGNET = `<svg viewBox="0 0 64 64" aria-hidden="true"><rect fill="#e0291f" x="24" y="24" width="16" height="16"/><g fill="none" stroke="currentColor" stroke-width="5" stroke-linejoin="miter"><rect x="6" y="6" width="34" height="34" rx="2"/><rect x="24" y="24" width="34" height="34" rx="2"/></g></svg>`;

/** The page frame: brand header, one card, footer. `body` is trusted HTML (escape input before it gets here). */
export const renderPage = (title: string, chip: string, body: string): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark light"><meta name="robots" content="noindex"><title>${escapeHtml(title)}</title><style>${CSS}</style></head><body><a class="brand" href="https://pixsame.com" rel="noopener noreferrer">${SIGNET}<span>pixsame</span></a><main><p class="chip">${escapeHtml(chip)}</p><h1>${escapeHtml(title)}</h1>${body}</main><footer>pixsame for GitHub · <a href="https://pixsame.com" rel="noopener noreferrer">pixsame.com</a></footer></body></html>`;

export type SetupRepo = { fullName: string; branch: string };

const WORKFLOW_FILE = '.github/workflows/visual-regression.yml';

const workflow = (
  job: string,
  setup: string,
  run: string,
  paths: string[],
): string =>
  `name: visual
on: pull_request
jobs:
  ${job}:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: npm ci
${setup}      - run: ${run}
      - uses: actions/upload-artifact@v4
        if: always()
        with:
          name: visual-regression
          path: |
${paths.map((p) => `            ${p}\n`).join('')}`;

/** Workflow files for the runners with a plugin; the same as the docs on pixsame.com. */
export const WORKFLOWS = {
  playwright: workflow(
    'e2e',
    '      - run: npx playwright install --with-deps\n',
    'npx playwright test',
    [
      'test-results/visual-regression-manifest.*.json',
      'tests/**/__image_snapshots__/**',
    ],
  ),
  cypress: workflow('e2e', '', 'npx cypress run', [
    'cypress/screenshots/visual-regression-manifest.*.json',
    'cypress/**/__image_snapshots__/**',
  ]),
  vitest: workflow(
    'test',
    '      - run: npx playwright install --with-deps chromium\n',
    'npx vitest run',
    [
      'test-results/visual-regression-manifest.*.json',
      'src/**/__image_snapshots__/**',
    ],
  ),
} as const;

/** GitHub's "new file" editor with the name and the content filled in. */
export const newFileUrl = (
  repo: SetupRepo,
  runner: keyof typeof WORKFLOWS,
): string => {
  const [owner = '', name = ''] = repo.fullName.split('/');
  const branch = repo.branch.split('/').map(encodeURIComponent).join('/');
  return `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/new/${branch}?filename=${WORKFLOW_FILE}&value=${encodeURIComponent(WORKFLOWS[runner])}`;
};

export type SuccessInput = {
  repos?: SetupRepo[];
  reposTotal?: number;
  user: string;
  account?: { login: string; type?: string } | null;
  plans: { plan: string; account: string }[];
  docsUrl: string;
};

export const renderSuccess = (input: SuccessInput): string => {
  const who = input.account
    ? `Installed on <strong>${escapeHtml(input.account.login)}</strong>${input.account.type ? ` (${escapeHtml(input.account.type)})` : ''}, signed in as <strong>${escapeHtml(input.user)}</strong>.`
    : `Signed in as <strong>${escapeHtml(input.user)}</strong>.`;
  const plans = input.plans.length
    ? `<p>Marketplace plan: ${input.plans.map((p) => `<strong>${escapeHtml(p.plan)}</strong> (${escapeHtml(p.account)})`).join(', ')}.</p>`
    : '';
  const docs = /^https?:\/\//.test(input.docsUrl)
    ? `<a class="btn" href="${escapeHtml(input.docsUrl)}" rel="noopener noreferrer">Read the setup guide</a>`
    : '';
  const repos = input.repos ?? [];
  const add = repos.length
    ? `<h2>Add the workflow</h2><p>Each link opens GitHub's editor with the file filled in. Check it, then commit it. Change the paths if your snapshots are somewhere else.</p><ul class="repos">${repos
        .map(
          (r) =>
            `<li><span>${escapeHtml(r.fullName)}</span><span class="links"><a href="${escapeHtml(newFileUrl(r, 'playwright'))}" rel="noopener noreferrer">Playwright</a><a href="${escapeHtml(newFileUrl(r, 'cypress'))}" rel="noopener noreferrer">Cypress</a><a href="${escapeHtml(newFileUrl(r, 'vitest'))}" rel="noopener noreferrer">Vitest</a></span></li>`,
        )
        .join(
          '',
        )}</ul>${(input.reposTotal ?? 0) > repos.length ? `<p class="note">Showing ${repos.length} of ${escapeHtml(input.reposTotal)} repositories.</p>` : ''}`
    : '';
  return renderPage(
    'pixsame is installed',
    'Installation complete',
    `<p>${who}</p>${plans}<h2>What to do next</h2><ol class="steps"><li>Make your workflow upload the visual regression manifest and the screenshots as an artifact (with <code>actions/upload-artifact</code>, also when the tests fail).</li><li>Open a pull request with a changed screenshot. pixsame comments with the diffs when the run finishes.</li></ol>${add}${docs}<p class="note">A <code>.github/pixsame.yml</code> file is optional. Add one only to change the defaults.</p>`,
  );
};

export const renderError = (message: string, redirectUri: string): string =>
  renderPage(
    'Setup did not complete',
    'Something went wrong',
    `<p>${escapeHtml(message)}</p><p>Start again from the installation page on GitHub, or open <code>${escapeHtml(redirectUri)}</code>.</p>`,
  );

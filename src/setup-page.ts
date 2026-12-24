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
.btn{display:inline-block;margin-top:8px;padding:10px 18px;border-radius:4px;background:var(--coral);color:var(--on-coral);font-weight:600;text-decoration:none}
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

export type SuccessInput = {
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
  return renderPage(
    'pixsame is installed',
    'Installation complete',
    `<p>${who}</p>${plans}<h2>What to do next</h2><ol class="steps"><li>Make your workflow upload the visual regression manifest and the screenshots as an artifact (with <code>actions/upload-artifact</code>, also when the tests fail).</li><li>Open a pull request with a changed screenshot. pixsame comments with the diffs when the run finishes.</li></ol>${docs}<p class="note">A <code>.github/pixsame.yml</code> file is optional. Add one only to change the defaults.</p>`,
  );
};

export const renderError = (message: string, redirectUri: string): string =>
  renderPage(
    'Setup did not complete',
    'Something went wrong',
    `<p>${escapeHtml(message)}</p><p>Start again from the installation page on GitHub, or open <code>${escapeHtml(redirectUri)}</code>.</p>`,
  );

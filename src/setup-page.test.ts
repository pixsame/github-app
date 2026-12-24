import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  newFileUrl,
  renderError,
  renderPage,
  renderSuccess,
  WORKFLOWS,
} from './setup-page.js';

describe('setup pages', () => {
  it('escapes every value that comes from GitHub', () => {
    const html = renderSuccess({
      user: '<img src=x onerror=alert(1)>',
      account: { login: '"><script>x</script>', type: "O'Reilly" },
      plans: [{ plan: '<b>Free</b>', account: '<i>acme</i>' }],
      docsUrl: 'https://docs.example.test/g?a=1&b="2"',
    });
    expect(html).not.toContain('<img src=x');
    expect(html).not.toContain('<script>x');
    expect(html).not.toContain('<b>Free');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain(
      'href="https://docs.example.test/g?a=1&amp;b=&quot;2&quot;"',
    );
  });

  it('shows no guide button for a docs url that is not http(s)', () => {
    const html = renderSuccess({
      user: 'octocat',
      plans: [],
      docsUrl: 'javascript:alert(1)',
    });
    expect(html).not.toContain('javascript:');
    expect(html).not.toContain('class="btn"');
  });

  it('is self-contained: no scripts, images, fonts or external styles', () => {
    const html = renderPage('t', 'c', '<p>b</p>');
    expect(html).not.toMatch(/<script|<link|<img|@import|url\(/i);
    expect(html).toContain('<style>');
  });

  it('shows the message and the setup address on the error page', () => {
    const html = renderError('Nope <b>', 'https://host.example/setup');
    expect(html).toContain('Setup did not complete');
    expect(html).toContain('Nope &lt;b&gt;');
    expect(html).toContain('https://host.example/setup');
  });

  it('builds the new-file link with the workflow in the query', () => {
    const url = newFileUrl({ fullName: 'acme/web', branch: 'main' }, 'cypress');
    expect(
      url.startsWith(
        'https://github.com/acme/web/new/main?filename=.github/workflows/visual-regression.yml&value=',
      ),
    ).toBe(true);
    const value = new URL(url).searchParams.get('value');
    expect(value).toBe(WORKFLOWS.cypress);
    expect(url.length).toBeLessThan(4000);
    for (const runner of ['playwright', 'cypress', 'vitest'] as const) {
      expect(
        newFileUrl({ fullName: 'acme/web', branch: 'main' }, runner).length,
      ).toBeLessThan(4000);
    }
  });

  it('keeps the workflows in step with the docs when the docs are next to it', () => {
    const path = process.env.PIXSAME_DOCS_WORKFLOW;
    if (!path) return;
    const md = readFileSync(path, 'utf8');
    const blocks = [...md.matchAll(/```yaml\n([\s\S]*?)```/g)].map((m) => m[1]);
    expect(blocks).toContain(WORKFLOWS.cypress);
    expect(blocks).toContain(WORKFLOWS.playwright);
    expect(blocks).toContain(WORKFLOWS.vitest);
  });
});

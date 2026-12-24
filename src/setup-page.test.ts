import { describe, expect, it } from 'vitest';
import { renderError, renderPage, renderSuccess } from './setup-page.js';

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
});

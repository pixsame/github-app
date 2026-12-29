<p align="center">
  <a href="https://pixsame.com">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/pixsame/github-app/main/docs/assets/pixsame-lockup-dark.svg">
      <img src="https://raw.githubusercontent.com/pixsame/github-app/main/docs/assets/pixsame-lockup-light.svg" alt="pixsame logo" height="84">
    </picture>
  </a>
</p>

<h1 align="center">pixsame for GitHub</h1>

<p align="center">Review the screenshots of a CI run on the pull request, and approve new baselines there.</p>

<p align="center">
  <a href="https://github.com/pixsame/github-app/actions/workflows/ci.yml"><img src="https://github.com/pixsame/github-app/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI status"></a>
  <a href="https://github.com/pixsame/github-app/blob/main/LICENSE"><img src="https://img.shields.io/github/license/pixsame/github-app.svg" alt="MIT license"></a>
</p>

<p align="center">
  <a href="https://pixsame.com/docs/integrations/github-app/">Docs</a> ·
  <a href="#use-it">Use it</a> ·
  <a href="#self-hosting">Self-hosting</a> ·
  <a href="https://github.com/pixsame/github-app/issues">Issues</a> ·
  <a href="https://pixsame.com/contact/">Contact</a>
</p>

## How it works

1. A CI run finishes and uploads its screenshots and run manifest as an artifact.
2. The App comments on the pull request with the old, diff and new images, and posts a check run.
3. A reviewer presses **Approve**, or comments `/pixsame approve`, and the App commits the new baselines to the pull request branch as that person.

It reads the [run manifest](https://visual-regression.dev/manifest) written by the [Cypress](https://www.npmjs.com/package/@pixsame/cypress-plugin-visual-regression-diff), [Playwright](https://www.npmjs.com/package/@pixsame/playwright-visual-regression-diff) and [Vitest](https://www.npmjs.com/package/@pixsame/vitest-visual-regression-diff) packages.

## Use it

A free hosted instance runs at <https://github.pixsame.com>. You can also [host it yourself](#self-hosting).

1. Install the App on your repository and follow the [overview](https://pixsame.com/docs/integrations/github-app/).
2. [Upload the manifest and images](https://pixsame.com/docs/integrations/github-app-workflow/) from your workflow. The page has Cypress and Playwright snippets.
3. [Approve from buttons and comments](https://pixsame.com/docs/integrations/github-app-review/) on the pull request.

## Documentation

| Page                                                                                   | What is in it                                                   |
| -------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| [Overview and install](https://pixsame.com/docs/integrations/github-app/)              | What the App does and how to install it.                        |
| [Set up your workflow](https://pixsame.com/docs/integrations/github-app-workflow/)     | Workflow snippets for Cypress and Playwright.                   |
| [Configure](https://pixsame.com/docs/integrations/github-app-config/)                  | The optional `.github/pixsame.yml` file.                        |
| [Review and approve](https://pixsame.com/docs/integrations/github-app-review/)         | Approve with a button or the `/pixsame approve` comment.        |
| [Security and permissions](https://pixsame.com/docs/integrations/github-app-security/) | Why the App asks for each permission, and what guards approval. |
| [Privacy and data](https://pixsame.com/docs/integrations/github-app-privacy/)          | What is stored, where, and for how long.                        |
| [Troubleshooting](https://pixsame.com/docs/integrations/github-app-troubleshooting/)   | Fixes for common problems.                                      |

## Self-hosting

The shortest path. The [self-hosting guide](https://pixsame.com/docs/integrations/github-app-self-hosting/) has every step and setting.

1. Register a GitHub App by hand, with the permissions and events from [`app.yml`](https://github.com/pixsame/github-app/blob/main/app.yml). Set the webhook URL to `https://<your-host>/api/github/webhooks`.
2. Run the image with these variables. `WEBHOOK_SECRET` and `IMAGE_URL_SECRET` must be real secrets of at least 16 characters.

   | Variable           | Meaning                                                |
   | ------------------ | ------------------------------------------------------ |
   | `APP_ID`           | ID of the GitHub App.                                  |
   | `PRIVATE_KEY`      | Private key, as PEM or base64 of the PEM.              |
   | `WEBHOOK_SECRET`   | Webhook secret of the App.                             |
   | `IMAGE_URL_SECRET` | Signs image links, for example `openssl rand -hex 32`. |
   | `PUBLIC_URL`       | Public origin of the server, used in image links.      |

   ```bash
   docker run -d --restart unless-stopped --env-file .env \
     -p 127.0.0.1:3100:3100 -v pixsame-github-app-data:/data \
     ghcr.io/pixsame/github-app:main-<commit>
   ```

3. Put an HTTPS reverse proxy in front of port 3100. `GET /healthz` answers `ok`.

<details>
<summary>GitHub Marketplace, development and where things are</summary>

**Marketplace (optional).** Only for listing your own instance. Set the App's **Setup URL** and **Callback URL** to `https://<your-host>/setup`, then set `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET`. Without them `/setup` answers 404.

**Development.** Node 24 (see `.nvmrc`) and pnpm. Register a development App, point its webhook at a [smee.io](https://smee.io/new) channel, then `pnpm install`, copy `.env.example` to `.env` and run `pnpm dev`. `pnpm test`, `pnpm lint` and `pnpm build` do what they say.

**Where things are.** `src/index.ts` registers the webhook handlers, `src/run.ts` and `src/manifest.ts` read a finished run, `src/report.ts`, `src/checks.ts` and `src/comment.ts` write the report, `src/approve.ts` commits approvals, `src/env.ts` lists every variable.

</details>

## Part of pixsame

The [Cypress](https://www.npmjs.com/package/@pixsame/cypress-plugin-visual-regression-diff), [Playwright](https://www.npmjs.com/package/@pixsame/playwright-visual-regression-diff) and [Vitest](https://www.npmjs.com/package/@pixsame/vitest-visual-regression-diff) packages write the manifest this App reads. [`pixsame`](https://www.npmjs.com/package/pixsame) reviews the same runs on your machine.

## Contributing

Open an [issue](https://github.com/pixsame/github-app/issues) or a pull request, with [conventional commits](https://www.conventionalcommits.org/). For anything else, see [pixsame.com/contact](https://pixsame.com/contact/).

## License

[MIT](https://github.com/pixsame/github-app/blob/main/LICENSE) © [pixsame](https://pixsame.com)

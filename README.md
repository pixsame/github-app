<p align="center">
  <a href="https://pixsame.com">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/assets/pixsame-lockup-dark.svg" />
      <source media="(prefers-color-scheme: light)" srcset="docs/assets/pixsame-lockup-light.svg" />
      <img alt="Pixsame" src="docs/assets/pixsame-lockup-light.svg" width="240" />
    </picture>
  </a>
</p>

# Pixsame for GitHub

A GitHub App that shows the screenshots of a CI run on the pull request, so a reviewer can approve new baselines there.

- A CI run finishes and uploads its screenshots as an artifact.
- The App comments on the pull request with the old, diff and new images, and posts a check run.
- A reviewer approves, and the App commits the new baseline images to the pull request branch.

It reads the [run manifest](https://visual-regression.dev/manifest) written by the [Cypress plugin](https://www.npmjs.com/package/@pixsame/cypress-plugin-visual-regression-diff) and the [Playwright plugin](https://www.npmjs.com/package/@pixsame/playwright-visual-regression-diff). Any tool that writes the manifest works.

## Use it

A free hosted instance runs at <https://github.pixsame.com>. You can also [host it yourself](#self-hosting).

1. Read about the App on the [product page](https://pixsame.com/github-app/).
2. Install it and follow the [overview and install guide](https://pixsame.com/docs/integrations/github-app/).
3. [Upload the manifest and images](https://pixsame.com/docs/integrations/github-app-workflow/) from your workflow (Cypress and Playwright snippets).
4. [Approve from buttons and comments](https://pixsame.com/docs/integrations/github-app-review/) on the pull request.

## Documentation

| Page                                                                                   | What is in it                                                   |
| -------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| [Overview and install](https://pixsame.com/docs/integrations/github-app/)              | What the App does and how to install it.                        |
| [Set up your workflow](https://pixsame.com/docs/integrations/github-app-workflow/)     | Workflow snippets for Cypress and Playwright.                   |
| [Configure](https://pixsame.com/docs/integrations/github-app-config/)                  | The optional `.github/pixsame.yml` file.                        |
| [Review and approve](https://pixsame.com/docs/integrations/github-app-review/)         | Approve with a button or the `/pixsame approve` comment.        |
| [Security and permissions](https://pixsame.com/docs/integrations/github-app-security/) | Why the App asks for each permission, and what guards approval. |
| [Privacy and data](https://pixsame.com/docs/integrations/github-app-privacy/)          | What is stored, where, and for how long.                        |
| [Self-hosting](https://pixsame.com/docs/integrations/github-app-self-hosting/)         | Docker, GitHub App registration, reverse proxy, all settings.   |
| [Troubleshooting](https://pixsame.com/docs/integrations/github-app-troubleshooting/)   | Fixes for common problems.                                      |

## Self-hosting

The shortest path. The [self-hosting guide](https://pixsame.com/docs/integrations/github-app-self-hosting/) has the full steps and every setting.

1. Register a GitHub App by hand (GitHub, Settings, Developer settings, GitHub Apps, New GitHub App). Take the permissions and events from [`app.yml`](./app.yml). Set the webhook URL to `https://<your-host>/api/github/webhooks`. Generate a private key and a webhook secret.
2. Run the image with these variables. `WEBHOOK_SECRET` and `IMAGE_URL_SECRET` must be real secrets of at least 16 characters, or the server refuses to start in production.

   | Variable           | Meaning                                                |
   | ------------------ | ------------------------------------------------------ |
   | `APP_ID`           | ID of the GitHub App.                                  |
   | `PRIVATE_KEY`      | Private key, as PEM or as base64 of the PEM.           |
   | `WEBHOOK_SECRET`   | Webhook secret of the App.                             |
   | `IMAGE_URL_SECRET` | Signs image links, for example `openssl rand -hex 32`. |
   | `PUBLIC_URL`       | Public origin of the server, used in image links.      |

   ```bash
   docker run -d --restart unless-stopped --env-file .env \
     -p 127.0.0.1:3100:3100 -v pixsame-github-app-data:/data \
     ghcr.io/pixsame/github-app:main-<commit>
   ```

3. Put an HTTPS reverse proxy in front of port 3100 and forward every path. `GET /healthz` answers `ok`.

The artifact cache lives in `/data`. Other settings (cache size and lifetime, size limits, rate limits, `TRUST_PROXY_HEADER`) have defaults; see the guide.

### GitHub Marketplace (optional)

Only needed to list your own instance on GitHub Marketplace. The App has a `GET /setup` route for the Setup URL. It sends the installer through GitHub's OAuth flow and shows the installing account. It stores nothing.

1. In the App settings set **Setup URL** and **Callback URL** to `https://<your-host>/setup`, and tick **Redirect on update**.
2. Copy the **Client ID** and generate a **client secret**.
3. Set `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` on the server. The secret is never logged.

When either is missing, `/setup` answers 404. `SETUP_DOCS_URL` sets the page the result links to (default `https://pixsame.com/docs/integrations/github-app/`).

Marketplace also sends `marketplace_purchase` events from the webhook of the listing, not of the App. Give that webhook the URL `https://<your-host>/api/github/webhooks`, content type `application/json` and the value of `WEBHOOK_SECRET`. The App logs one line per event.

## Development

You need Node 24 (see `.nvmrc`) and pnpm.

1. Register a development GitHub App with the permissions and events from [`app.yml`](./app.yml). Install it on a test repository.
2. Create a channel at <https://smee.io/new> and use its URL as the webhook URL of the development App.
3. Install and run:

   ```bash
   pnpm install
   cp .env.example .env   # fill in APP_ID, PRIVATE_KEY and WEBHOOK_PROXY_URL
   pnpm dev
   ```

Webhooks arrive through the smee channel. Image links work only when `PUBLIC_URL` is reachable from GitHub (a tunnel). Otherwise set `images: false` in the test repository's `.github/pixsame.yml`.

| Command        | What it does                       |
| -------------- | ---------------------------------- |
| `pnpm test`    | Vitest in watch mode.              |
| `pnpm test:ci` | One run with coverage, as CI does. |
| `pnpm lint`    | ESLint and a Prettier check.       |
| `pnpm fix`     | Fix lint and formatting problems.  |
| `pnpm build`   | Compile to `dist/`.                |

To build the container locally, run `docker compose build`. The deploy to the maintainer's server is in `.github/workflows/deploy.yml`.

### Where things are

- `src/server.ts`: starts the Probot server and sweeps the cache.
- `src/index.ts`: registers the webhook handlers and the HTTP routes.
- `src/run.ts`, `src/artifacts.ts`, `src/manifest.ts`: a finished workflow run, from artifact download to parsed manifest.
- `src/report.ts`, `src/checks.ts`, `src/comment.ts`: the check runs and the comment.
- `src/approve.ts` and the approval guards: commit approved images to the PR branch.
- `src/images.ts`, `src/disk-cache.ts`: the cache and the signed image links.
- `src/setup.ts`: the optional `/setup` route.
- `src/env.ts`: every environment variable.

## Contributing and support

Open an [issue](https://github.com/pixsame/github-app/issues) or a pull request. Use [conventional commits](https://www.conventionalcommits.org/). For anything else, see <https://pixsame.com/contact/>.

## Licence

[MIT](./LICENSE).

---

Part of [Pixsame](https://pixsame.com).

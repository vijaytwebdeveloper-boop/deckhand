# Deckhand

A small deploy panel for one server, modelled on [Coolify](https://github.com/coollabsio/coolify). Give it a Git repository or a Docker image;
it builds, checks, puts it on your domain with HTTPS, and redeploys on every push.

| | Coolify | Deckhand |
|---|---|---|
| Containers of its own | panel, PostgreSQL, Redis, proxy | panel, proxy |
| Built with | Laravel, PostgreSQL, Redis | one Node.js process with SQLite, no npm packages |
| Servers | many | one |

`upstream/` is the original Coolify source, kept only for reading. It is not used and not in git; delete it whenever you like.

## Install

A Linux server (64-bit) with ports 80 and 443 free. Building a Next.js app needs about 2 GB of memory, or swap.

1. Point a domain for the panel at the server, for example `panel.example.com`.
2. Copy this folder there (without `upstream/`), for example through a private Git repository.
3. In the folder on the server:

       sudo bash install.sh panel.example.com

It installs Docker if missing, starts both containers and prints a setup code. Open the panel and use the code to choose a password.
Without a domain the panel is only reachable through an SSH tunnel; the script prints the command.

**Update:** copy the new files and run `sudo bash install.sh` again. Apps keep running and data stays.
**Forgot the password:** `docker exec deckhand-panel node src/server.js reset-password`, then use the setup code from `.env` again.

## Try the panel without a server

    npm test
    npm run demo

The demo works on Windows too (Node.js 24 or newer, and Git). It runs the real panel on a pretend Docker, so nothing is really deployed.

## Example: a Next.js app that keeps its data in a folder

New app > Git repository:

| Field | Value |
|---|---|
| Repository | `https://github.com/you/your-app` |
| Access token | only if the repository is private |
| Domains | `app.example.com` |
| Port | `3000` |
| Health check path | `/login`, or another page that reads the database |
| Persistent folders | `/app/data` |

**Do not leave out the persistent folder** when an app stores its database (SQLite, PGlite) or uploads on disk: without it every deployment starts empty.
Pick a health check page that uses the database. A `/` that only redirects also answers when the database is broken.

## How a deployment works

1. Fetch the branch. The token never appears in the log or the process list.
2. Build: the repository's `Dockerfile`, otherwise a Node.js app (npm, pnpm or yarn), otherwise a static `index.html` site.
3. Start the new version next to the old one and wait for its health check.
4. Switch the proxy, then stop the old version. If anything fails before that, the old version stays.

Apps with persistent folders are different: the old version stops first, because two versions must not write to the same files. That means a short
pause at every deployment. If the new version fails, the old one is started again.

- One deployment runs at a time. A newer one for the same app replaces one that is still waiting.
- The last 3 images of each app are kept for "Roll back to this". A rollback does not undo changes to data.
- Unused images and build cache are cleaned up daily.

Variables are given to a generated build as a secret file. Your own Dockerfile gets the ones it declares with `ARG`, or all of them through
`RUN --mount=type=secret,id=appenv`.

## Backup

Nothing is backed up automatically. Two things matter:

- **The panel:** `.env` and `data/`. Without the `SECRET_KEY` in `.env`, saved variables cannot be read.
- **App data:** Docker volumes named `dh-<app>-...`. Stop the app in the panel, then:

      docker volume ls --filter name=dh-
      docker run --rm -v <volume>:/v:ro -v "$PWD":/b alpine tar czf /b/backup.tgz -C /v .

## Security

- The panel controls Docker, which equals root on the server. Use a strong password, and only deploy code you trust.
- Variables, tokens and webhook secrets are encrypted in the database; the key is in `.env`.
- All apps share one Docker network and can reach each other by name. The Redis preset has no password.

## Not included

Several servers, several users, Docker Compose apps, preview deployments for pull requests, scheduled backups, notifications, a web terminal and
Coolify's service catalogue. If you need those, use Coolify itself.

## Code

`src/deploy.js` queue, build, rollout, recovery · `src/buildplan.js` build detection · `src/proxy.js` Caddy · `src/server.js` API, sign-in, webhook ·
`public/` interface · `test/fake/` the pretend Docker

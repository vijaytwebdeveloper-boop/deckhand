# Deckhand

A small deploy panel, modelled on [Coolify](https://github.com/coollabsio/coolify). Give it a Git repository or a Docker image;
it builds, checks, puts it on your domain with HTTPS, and redeploys on every push.

| | Coolify | Deckhand |
|---|---|---|
| Containers of its own | panel, PostgreSQL, Redis, proxy | panel, proxy |
| Built with | Laravel, PostgreSQL, Redis | one Node.js process with SQLite, no npm packages |
| Servers | many | this one, and more through SSH |

The panel itself used 28 MB of memory after starting and 33 MB after 1000 requests (`npm run measure`, on Windows; Caddy and Docker come on top).

`upstream/` is the original Coolify source, kept only for reading. It is not used and not in git; delete it whenever you like.

## Install

A Linux server (64-bit) with ports 80 and 443 free. Building a Next.js app needs about 2 GB of memory, or swap. 20 GB of disk is comfortable;
with less than 3 GB free, the build cache is removed before each build.

1. Point a domain for the panel at the server, for example `panel.example.com`.
2. Copy this folder there (without `upstream/`), for example through a private Git repository.
3. In the folder on the server:

       sudo bash install.sh panel.example.com

No domain yet? `sudo bash install.sh auto` uses free addresses below `<ip>.sslip.io`: the panel gets `panel.…`, and every new app is offered
one of its own, with HTTPS. Open ports 80 and 443 in your cloud provider's firewall.

It checks for Docker and installs the latest version if there is none, starts both containers and prints a setup code. Open the panel and use the code to choose a password.
Without a domain the panel is only reachable through an SSH tunnel; the script prints the command.

**Update:** copy the new files and run `sudo bash install.sh` again. Apps keep running and data stays.
**Forgot the password:** `docker exec deckhand-panel node src/server.js reset-password`, then use the setup code from `.env` again.

## Try the panel without a server

    npm test
    npm run demo

The demo works on Windows too (Node.js 24 or newer, and Git). It runs the real panel on a pretend Docker, so nothing is really deployed.

## Connect GitHub

Integrations > Sources > New source. The button there opens GitHub's page for a token with read access to the code; choose the repositories it may read and paste
the token. From then on you pick repositories and branches from a list, private ones too. GitLab and Gitea / Forgejo work the same way.

A source is a token, not a GitHub App as in Coolify: it needs no public address, but it expires on the date chosen at GitHub. The panel warns 14 days
before. For deployment on push, press "Set up on GitHub" on the app's Auto deploy page; the token then also needs Webhooks: Read and write.
Or add the webhook shown there by hand.

## Example: a Next.js app that keeps its data in a folder

New app > Git repository:

| Field | Value |
|---|---|
| Repository | `https://github.com/you/your-app` |
| Source | your GitHub source; none for a public repository |
| Domains | `app.example.com` |
| Port | `3000` |
| Health check path | `/login`, or another page that reads the database |
| Persistent folders | `/app/data` |

**Do not leave out the persistent folder** when an app stores its database (SQLite, PGlite) or uploads on disk: without it every deployment starts empty.
Pick a health check page that uses the database. A `/` that only redirects also answers when the database is broken.

## How a deployment works

1. Fetch the branch. The token never appears in the log or the process list.
2. Build: the repository's `Dockerfile`, otherwise what is found: Node.js (npm, pnpm or yarn), a React, Vite, Vue, Angular or Astro site (built, then served as
   files), Python (Flask, FastAPI, Django, Streamlit), Go, PHP (Laravel) or a static `index.html` site. A `Procfile` is respected; build command, start command
   and output folder can be set by hand.
3. Start the new version next to the old one and wait for its health check.
4. Switch the proxy, then stop the old version. If anything fails before that, the old version stays.

Apps with persistent folders are different: the old version stops first, because two versions must not write to the same files. That means a short
pause at every deployment. If the new version fails, the old one is started again.

- Same commit and same variables as a kept version: no build at all. Otherwise packages are only installed again when the lock file changed, and
  Next.js reuses its build cache. "Rebuild from scratch" ignores all of that.
- One deployment runs at a time. A newer one for the same app replaces one that is still waiting.
- The last 3 images of each app are kept for "Roll back to this". A rollback does not undo changes to data.
- Unused images and build cache are cleaned up daily.

## Variables, errors and live updates

- **Variables** has its own tab: add, hide, or import a whole `.env` file. Names from the repository's `.env.example` that are not set are pointed out,
  and so are changes the running app does not use yet.
- **Errors** lists every failed deployment with the likely cause, what to do and the lines of the log that show it. The cause is found by known
  patterns; for anything unknown you see the end of the log.
- Pages update by themselves: deployments, logs, apps that stop, Docker going down. Forms are left alone. If the whole server is down, an open page
  can only say that the connection is lost.

Each variable is for the build, the running app or both. **Shared variables** are written once and used as `{{shared.NAME}}`.

Variables are given to a generated build as a secret file. Your own Dockerfile gets the ones it declares with `ARG`, or all of them through
`RUN --mount=type=secret,id=appenv`.

## Backups and commands

**Backups** of an app: by hand or on a schedule, with download and restore.

- PostgreSQL and MySQL/MariaDB images are dumped with their own tools while they run. Only the one database named in the variables is copied.
- Everything else is a copy of the persistent folders. The app is frozen during the copy, so its files fit together; visitors wait that long.
- Connect S3-compatible storage under Integrations > Backup storage. Without it, backups are lost together with the server. 5 GB per file at most.
- A restore first saves the present data as another backup. Folders are replaced completely, with the app stopped.
- Backup files are not encrypted. Try a restore once before you rely on it.

**Commands** runs a command inside a running app, once or on a schedule.

**The panel itself** is not backed up: keep `.env` and `data/` somewhere safe. Without the `SECRET_KEY` in `.env`, saved variables cannot be read.

## Docker Compose

New app > Docker Compose runs a repository's `compose.yaml` or `docker-compose.yml`. One service gets the domain: the one with a matching or the only published
port, or the one named in Settings. The app's variables fill `${NAME}` in the file and `env_file: .env`.

- `ports` are not opened on the server and `container_name` is left out, so several apps never collide.
- Files of the repository can be mounted. Folders that do not exist there, like `./data`, become volumes and survive deployments.
- Refused, because they give control of the server or of other apps: `privileged`, `cap_add`, devices, host networking, the server's own folders,
  `docker.sock`, external volumes, and options Deckhand does not know.
- Containers are replaced in place, so a deployment has a short pause. If the new version fails, the previous one is started again.
- Backups do not cover Compose apps yet.

## More servers

Servers > Add a server shows a key to allow on the other machine, which needs Docker 24 or newer and free ports 80 and 443. Deckhand builds and runs apps there through
SSH, with a proxy of its own on that server; point the app's domain to it. An app stays on the server it was created on.

## Domains

App > Domains connects a domain: enter it, add the DNS record shown there, and the page follows along until DNS points to the server and the HTTPS certificate is there.
It names your DNS provider when it knows it, and says what is wrong when a domain leads elsewhere. The first domain is the main one; the others can be sent to it.
DNS is asked at 1.1.1.1 and 8.8.8.8. Without an `sslip.io` address in `.env`, the server's public IP address comes from api.ipify.org.
If another web server holds ports 80 and 443, it has to pass each domain on to Deckhand's proxy.

## Monitoring

Monitoring shows CPU, memory, disk and load of the server you choose, from the last 30 minutes to 30 days. There is no agent to install: once a minute the panel reads
`/proc`, on other servers over the SSH connection it already has, and writes one line to its database. That is about 3 MB of disk per server for 30 days.

## Users

Admin: everything. Member: creates and manages all apps, including their variables. Viewer: sees apps, deployments and logs, but no variables and changes nothing.
There are no separate teams: a member works with every app.

## Proxy

Per app, in Settings: password protection, largest upload, and own Caddyfile rules (admins only). A rule that Caddy refuses is not
used. The Proxy page shows state, log and configuration, and restarts it.

## Notifications

Integrations > Notifications: Discord, Slack, Telegram, e-mail through Resend, or any https address. Sent when a deployment fails, an app stops by
itself, a backup or scheduled command fails, Docker stops or the disk is over 90% full; successes too if you want. A server that is down cannot send anything.

## Security

- The panel controls Docker, which equals root on the server. Use a strong password, and only deploy code you trust.
- Variables, tokens and webhook secrets are encrypted in the database; the key is in `.env`.
- All apps share one Docker network and can reach each other by name. The Redis preset has no password.

## Not included yet

Coolify's service catalogue, preview deployments for pull requests, private image registries, an interactive web terminal, separate teams,
and backups of Compose apps. If you need those now, use Coolify itself.

## Code

`src/deploy.js` queue, build, rollout, recovery · `src/buildplan.js`, `src/languages.js` build detection · `src/stack.js` Docker Compose · `src/servers.js`, `src/where.js` other servers · `src/users.js` · `src/env.js` variables · `src/proxy.js` Caddy · `src/metrics.js` monitoring · `src/domains.js` DNS and certificate checks · `src/sources.js` GitHub, GitLab, Gitea · `src/jobs.js` backups and commands · `src/s3.js` · `src/cron.js` ·
`src/notify.js` messages · `src/diagnose.js` error causes · `src/live.js`, `src/watch.js` live updates · `src/server.js` API, sign-in, webhook ·
`public/` interface · `test/fake/` the pretend Docker

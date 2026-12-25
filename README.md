# Deckhand

**A light, self-hosted deploy panel for small servers.** Give it a Git repository, a Docker Compose file or a Docker image;
it builds, checks, puts it on your domain with HTTPS, and redeploys on every push. Modelled on [Coolify](https://github.com/coollabsio/coolify), written from scratch.

![The dashboard with all apps](docs/dashboard.png)

## Install in one line

On a Linux server (64-bit) with ports 80 and 443 free:

    curl -fsSL https://raw.githubusercontent.com/vijaytwebdeveloper-boop/deckhand/main/get.sh | sudo bash

It installs Docker if there is none, puts Deckhand in `/opt/deckhand`, gives the panel a free `sslip.io` address with HTTPS and prints a setup code.
With your own domain: `… | sudo bash -s -- panel.example.com`. Run the same command again to update; apps and data stay.

> [!WARNING]
> Deckhand is young and has not had an independent security review. Whoever can sign in as admin controls the server: use a long password, and try it on a spare server first.

## What it does

- **Deploys** Node.js, Python, Go, PHP and static sites, Dockerfiles, Docker Compose files and ready images, after every push
- **Keeps the old version running** until the new one passes its health check, and rolls back with one click
- **HTTPS, domains and redirects**, with the DNS record to add shown on the page
- **Backups** of PostgreSQL, MySQL and folders, on a schedule, also to S3-compatible storage
- **Explains failed deployments**: the likely cause, what to do, and the lines of the log that show it
- **Monitoring and visitor analytics** without an agent, several servers over SSH, and users with three roles

| Every deployment, with one-click rollback | Apps on a canvas |
|---|---|
| ![Deployments of an app](docs/app.png) | ![The canvas](docs/canvas.png) |
| **Errors, explained** | **Dark theme** |
| ![Failed deployments with their cause](docs/errors.png) | ![The dashboard in the dark theme](docs/dark.png) |

## Small on purpose

| | Coolify | Deckhand |
|---|---|---|
| Containers of its own | panel, PostgreSQL, Redis, proxy | panel, proxy |
| Built with | Laravel, PostgreSQL, Redis | one Node.js process with SQLite, no npm packages |
| Servers | many | this one, and more through SSH |

The panel itself used 28 MB of memory after starting and 33 MB after 1000 requests (`npm run measure`, on Windows; Caddy and Docker come on top).

## Install by hand

A Linux server (64-bit) with ports 80 and 443 free. Building a Next.js app needs about 2 GB of memory, or swap. 20 GB of disk is comfortable;
with less than 3 GB free, the build cache is removed before each build.

1. Point a domain for the panel at the server, for example `panel.example.com`.
2. Copy this folder there: `git clone https://github.com/vijaytwebdeveloper-boop/deckhand`.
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
before.

An app with a source or an access token is deployed after every push to its branch: Deckhand asks for the newest commit once a minute, so nothing has
to be set up. Public repositories without a login are left alone, as they may belong to somebody else. For a deployment within seconds add a webhook:
with a GitHub source it is added by itself when the token has Webhooks: Read and write, otherwise press "Set up on GitHub" on the app's Webhooks page, or add the one shown there by hand.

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

## Interface

The look follows Coolify's: a sidebar in sections, cards, and a light theme (dark is one click away). Ctrl K, or ⌘K, searches apps and pages from anywhere.
The pencil next to the name of an app changes the name that is shown everywhere. The name it was made with stays in its containers, volumes, first address and as host name for other apps, so nothing restarts and no data moves.
Inside an app its name at the top is a menu: choose another app and the same tab opens there.
The dashboard shows the apps as a list or as a **canvas**. In the list, drag a card to put the apps in another order; with a finger or the arrow keys use its dotted handle. In the canvas, drag cards where you want them, scroll or drag the empty area to look around, Ctrl + wheel to zoom,
arrow keys to move the selected card. The arrangement is the same for all users; viewers cannot change it. It all runs in the browser: the panel stores two numbers per app.
`public/geist.woff2` is the font Geist Sans, Copyright The Geist Project Authors, under the SIL Open Font License 1.1.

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
- A Compose app gives one file (`.stack.tar`): a dump of every PostgreSQL, MySQL and MariaDB service, and a copy of all other named volumes. Only the
  services that use these volumes are frozen. Volumes an image makes for itself, without a name in the Compose file, are left out. For a restore all
  services except the databases are stopped. A database that runs as its own app is backed up there.
- Connect S3-compatible storage under Integrations > Backup storage. Without it, backups are lost together with the server. 5 GB per file at most.
- Tables that were created after the backup stay in a database after a restore; everything the backup knows is put back.
- A restore first saves the present data as another backup. Folders are replaced completely, with the app stopped.
- Backup files are not encrypted. Try a restore once before you rely on it.

**Commands** runs a command inside a running app, once or on a schedule.

**The panel itself** is not backed up: keep `.env` and `data/` somewhere safe. Without the `SECRET_KEY` in `.env`, saved variables cannot be read.

## Docker Compose

A new Git app whose repository has a Compose file and nothing else to build becomes a Compose app by itself.

New app > Docker Compose runs a repository's `compose.yaml` or `docker-compose.yml`. One service gets the domain: the one with a matching or the only published
port, or the one named in Settings. The app's variables fill `${NAME}` in the file and `env_file: .env`.

- `ports` are not opened on the server and `container_name` is left out, so several apps never collide.
- More services can have their own domain, for example a backend that the browser calls: Settings > Domains of other services, one per line,
  like `api.example.com backend:5000`. The Domains tab does the same: choose the service under "Leads to". Password protection and the upload limit count for them too.
- Settings > "Let all services reach my other apps" lets a backend use a database that runs as its own app, by that app's name.
- Files of the repository can be mounted. Folders that do not exist there, like `./data`, become volumes and survive deployments.
- Refused, because they give control of the server or of other apps: `privileged`, `cap_add`, devices, host networking, the server's own folders,
  `docker.sock`, external volumes, and options Deckhand does not know.
- Containers are replaced in place, so a deployment has a short pause. If the new version fails, the previous one is started again.

## Deploy webhook

App > Webhooks shows an address that deploys the app when it is called with POST, for CI jobs and scripts: `curl -X POST "https://panel.example.com/hooks/deploy/1/…"`.
It holds a key of its own that can do nothing else. `?fresh=1` builds without the cache. It also works for Docker images and when automatic deployment is off.

## Advanced

Each app has an Advanced tab. **Build and deploy:** build without cache, `SOURCE_COMMIT`, automatic deployment, stopping an outdated build when a newer push arrives, submodules,
Git LFS and the whole history. **Container:** time to stop, time for open connections after the switch, and how many crashes within ten minutes stop the app for good.
**Proxy:** see below. Not offered, unlike Coolify: own container names (apps reach each other by app name), log drains and GPUs.

## More servers

Servers > Add a server shows a key to allow on the other machine, which needs Docker 24 or newer and free ports 80 and 443. Deckhand builds and runs apps there through
SSH, with a proxy of its own on that server; point the app's domain to it. An app stays on the server it was created on.

## Domains

**Domains** in the sidebar lists the domains of all apps with their state. App > Domains connects a domain: enter it, add the DNS record shown there, and the page follows along until DNS points to the server and the HTTPS certificate is there.
It names your DNS provider when it knows it, and says what is wrong when a domain leads elsewhere. The first domain is the main one; the others can be sent to it.
DNS is asked at 1.1.1.1 and 8.8.8.8. Without an `sslip.io` address in `.env`, the server's public IP address comes from api.ipify.org.
If another web server holds ports 80 and 443, it has to pass each domain on to Deckhand's proxy.

## Analytics

Every app has an Analytics tab: requests, visitors, bandwidth, errors, response time, status codes and paths, for 24 hours, 7 or 30 days. Once a minute the panel
counts the proxy's log and stores sums per hour. Addresses are hashed before they are logged, and the part of an address after `?` is never logged.
Behind Cloudflare its servers are counted as the visitors. Settings can also pass a Google Analytics ID to the app as a variable; the app's code must load Google's script with it.

## Values a Compose file asks for

A Compose file can refuse to start without a value: `${DB_PASSWORD:?…}`. On the first deployment the panel fills in what it can know: passwords of the databases in the same file, secrets
like `JWT_SECRET` (both made up at random), and the app's own address like `APP_ORIGIN`. They appear under Variables and can be changed there. Keys of other services are never made up;
the names that are still missing are listed under Variables.
A shared variable of the same name is the default: it is used for every name the Compose file or `.env.example` mentions and that the app does not set itself. Once an app has run, nothing is filled in any more.

## Google Analytics

Google Analytics in the sidebar connects one Google account with the key of a service account; the page explains each step. From then on every new app with a domain gets a
property of its own, and the proxy adds Google's tag to its pages, whatever they are written in. App > Analytics switches it off and on and shares the property with a client's e-mail
address, who then sees only this app. Deckhand never deletes anything at Google.

The standard proxy cannot change pages. Run `sudo bash analytics.sh` once on the server: it builds Caddy with the module `replace-response` and starts it in place of the old one.
Works for apps on the panel's own server. An app that already has a measurement ID in Settings loads the tag with its own code and is left alone.

## Monitoring

Below the charts every container of the server is listed with its memory, CPU and disk use. This is only read while the page is open.

Monitoring shows CPU, memory, disk and load of the server you choose, from the last 30 minutes to 30 days. There is no agent to install: once a minute the panel reads
`/proc`, on other servers over the SSH connection it already has, and writes one line to its database. That is about 3 MB of disk per server for 30 days.

## Users

Admin: everything. Member: creates and manages all apps, including their variables. Viewer: sees apps, deployments and logs, but no variables and changes nothing.
There are no separate teams: a member works with every app.

## Proxy

Per app, under Advanced: compression, search engines, password protection, largest upload, and own Caddyfile rules (admins only). A rule that Caddy refuses is not
used. The Proxy page shows state, log and configuration, and restarts it.

## Notifications

Integrations > Notifications: Discord, Slack, Telegram, e-mail through Resend, or any https address. Sent when a deployment fails, an app stops by
itself, a backup or scheduled command fails, Docker stops or the disk is over 90% full; successes too if you want. A server that is down cannot send anything.

## Security

How to report a problem, and what members and viewers can and cannot do: [SECURITY.md](SECURITY.md).

- The panel controls Docker, which equals root on the server. Use a strong password, and only deploy code you trust.
- Variables, tokens and webhook secrets are encrypted in the database; the key is in `.env`.
- All apps share one Docker network and can reach each other by name. The Redis preset has no password.

## Not included yet

Coolify's service catalogue, preview deployments for pull requests, private image registries, an interactive web terminal and separate teams. If you need those now, use Coolify itself.

## Code

`src/deploy.js` queue, build, rollout, recovery · `src/buildplan.js`, `src/languages.js` build detection · `src/stack.js` Docker Compose · `src/servers.js`, `src/where.js` other servers · `src/users.js` · `src/env.js` variables · `src/proxy.js` Caddy · `src/metrics.js` monitoring · `src/traffic.js` analytics · `src/domains.js` DNS and certificate checks · `src/sources.js` GitHub, GitLab, Gitea · `src/jobs.js` backups and commands · `src/s3.js` · `src/cron.js` ·
`src/notify.js` messages · `src/diagnose.js` error causes · `src/live.js`, `src/watch.js` live updates · `src/server.js` API, sign-in, webhook ·
`public/` interface · `test/fake/` the pretend Docker

## Contributing and license

Issues and pull requests are welcome; run `npm test` first. Please report a security problem privately through the Security tab, not as an issue.

Deckhand is under the [MIT License](LICENSE). The font Geist Sans in `public/` has its own license, the SIL Open Font License 1.1.

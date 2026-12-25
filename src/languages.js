// Dockerfiles for repositories that have none: web frontends, Python, Go and PHP.
import fs from "node:fs";
import path from "node:path";
import { UserError } from "./util.js";

export const has = (dir, f) => fs.existsSync(path.join(dir, f));
/** Only a normal file of a normal size: a link to something like /dev/zero would never end. */
export const read = (dir, f) => {
  try {
    const file = fs.realpathSync(path.join(dir, f)), s = fs.statSync(file);
    return s.isFile() && s.size <= 5_000_000 && !/^\/(proc|sys|dev)\//.test(file) ? fs.readFileSync(file, "utf8") : "";
  } catch { return ""; }
};
const list = (dir) => { try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; } };
const APT = (...names) => `RUN apt-get update && apt-get install -y --no-install-recommends ${names.join(" ")} && rm -rf /var/lib/apt/lists/*\n`;

/** Runs a line with the app's variables, given as a secret file so that they do not stay in the image. The value makes Docker notice when they change. */
export const withEnv = (line, cache = "") => `ARG DECKHAND_ENV\nRUN --mount=type=secret,id=appenv ${cache}: "$DECKHAND_ENV" && set -a && . /run/secrets/appenv && set +a && ${line}\n`;

/** "exec" hands the stop signal straight to the app; a line of several commands keeps its shell. */
export const startLine = (line) => `CMD ${JSON.stringify(["sh", "-c", /[;&|]|^\s*(exec|\w+=)/.test(line) ? line : `exec ${line}`])}\n`;
export const procfile = (dir) => /^web:\s*(.+)$/m.exec(read(dir, "Procfile"))?.[1].trim() ?? "";

const folders = (mounts, owner) => (mounts.length ? `RUN mkdir -p ${mounts.map((m) => `"${m}"`).join(" ")} && chown -R ${owner} ${mounts.map((m) => `"${m}"`).join(" ")}\n` : "");

// ---- files served by Caddy ----
/** spa: unknown addresses get index.html, because the page itself does the routing. */
export const staticServer = (port, spa) => `COPY <<'CADDY' /etc/caddy/Caddyfile
:${port} {
	root * /srv
	encode zstd gzip
	@hidden path /.git* /.env*
	respond @hidden 404
	try_files {path} {path}.html${spa ? " /index.html" : ""}
	file_server
}
CADDY
CMD ["caddy", "run", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"]
`;

// Their "start" is missing or a development server: the built files are what belongs on the internet.
const FRONTENDS = ["react-scripts", "vite", "@angular/cli", "@vue/cli-service", "astro", "gatsby", "parcel", "@docusaurus/core", "vitepress", "@11ty/eleventy"];
const SERVERS = ["next", "nuxt", "@sveltejs/kit", "@remix-run/node", "@react-router/node", "@react-router/serve", "@tanstack/react-start", "@astrojs/node", "vinxi", "express", "fastify", "koa", "hono", "@nestjs/core"];
const DEV_SERVER = /^(npx )?(react-scripts start|vite( |$)|ng (serve|s)\b|vue-cli-service serve|astro (dev|preview|start)|gatsby (develop|serve)|parcel( |$)|docusaurus (start|serve)|vitepress (dev|preview)|eleventy.*--serve)/;
export function isFrontend(pkg) {
  const deps = { ...pkg.dependencies, ...pkg.devDependencies }, start = pkg.scripts?.start?.trim() ?? "";
  return !!pkg.scripts?.build && FRONTENDS.some((d) => deps[d]) && (DEV_SERVER.test(start) || (!start && !SERVERS.some((d) => deps[d])));
}
/** Finds the folder with the finished index.html (dist, build, dist/name/browser, …) and puts it at /out. */
export const collect = (publish) => (publish
  ? `RUN test -d "${publish}" || { echo "The output folder ${publish} was not created by the build"; exit 1; }; cp -r "${publish}" /out\n`
  : `RUN found=$(find dist build out public _site .vitepress/dist docs/.vitepress/dist -name index.html -not -path '*/node_modules/*' 2>/dev/null | awk '{ print length, $0 }' | sort -n | head -1 | cut -d' ' -f2-); [ -n "$found" ] || { echo "No index.html found after the build. Set the output folder in Settings."; exit 1; }; echo "Using $(dirname "$found")"; cp -r "$(dirname "$found")" /out\n`);

// ---- Python ----
const PY_FILES = ["main.py", "app.py", "server.py", "wsgi.py", "asgi.py", "run.py", "app/main.py", "app/app.py", "app/__init__.py", "src/main.py", "src/app.py", "api/main.py", "backend/main.py"];
export const isPython = (dir) => ["requirements.txt", "pyproject.toml", "Pipfile", "manage.py", "main.py", "app.py"].some((f) => has(dir, f));

/** [start command, extra packages it needs] */
function pythonStart(dir, deps) {
  if (has(dir, "manage.py")) {
    const site = list(dir).find((d) => d.isDirectory() && has(dir, `${d.name}/wsgi.py`));
    if (site) return [`gunicorn ${site.name}.wsgi --bind 0.0.0.0:$PORT`, ["gunicorn"]];
  }
  const module = (f) => f.replace(/\/__init__\.py$|\.py$/, "").replaceAll("/", ".");
  for (const f of PY_FILES) {
    const text = read(dir, f), web = /^(\w+)\s*(?::[^=\n]+)?=\s*(FastAPI|Starlette|Flask)\(/m.exec(text);
    if (web) return web[2] === "Flask" ? [`gunicorn ${module(f)}:${web[1]} --bind 0.0.0.0:$PORT`, ["gunicorn"]] : [`uvicorn ${module(f)}:${web[1]} --host 0.0.0.0 --port $PORT`, ["uvicorn"]];
    if (/^def create_app\(/m.test(text) && /flask/i.test(deps)) return [`gunicorn '${module(f)}:create_app()' --bind 0.0.0.0:$PORT`, ["gunicorn"]];
  }
  const file = PY_FILES.find((f) => has(dir, f) && !f.endsWith("__init__.py")) ?? (/streamlit/i.test(deps) && has(dir, "streamlit_app.py") ? "streamlit_app.py" : null);
  if (file && /streamlit/i.test(deps)) return [`streamlit run ${file} --server.address 0.0.0.0 --server.port $PORT --server.headless true`, []];
  if (file) return [`python ${file}`, []];
  throw new UserError("Found a Python project, but not how to start it. Set the start command in Settings, for example: gunicorn app:app --bind 0.0.0.0:$PORT");
}

export function python(dir, { mounts = [], start, build }) {
  const deps = ["requirements.txt", "pyproject.toml", "Pipfile"].map((f) => read(dir, f)).join("\n");
  const [guess, extra] = start || procfile(dir) ? [start || procfile(dir), []] : pythonStart(dir, deps);
  const version = /3\.\d+/.exec(read(dir, ".python-version") || read(dir, "runtime.txt"))?.[0] ?? "3.13";
  const system = [...(/git\+/.test(deps) ? ["git"] : []),
    // These are compiled while they are installed.
    ...(/psycopg2(?!-binary)|mysqlclient|pycairo|python-ldap|uwsgi/i.test(deps) ? ["build-essential", "pkg-config", "libpq-dev", "default-libmysqlclient-dev", "libcairo2-dev", "libldap-dev", "libsasl2-dev"] : [])];
  const install = has(dir, "uv.lock") ? "pip install uv && uv export --frozen --no-dev --no-emit-project -o /tmp/packages.txt && pip install -r /tmp/packages.txt"
    : has(dir, "poetry.lock") ? "pip install poetry && poetry config virtualenvs.create false && poetry install --only main --no-root"
      : has(dir, "requirements.txt") ? "pip install -r requirements.txt"
        : has(dir, "Pipfile") ? `pip install pipenv && pipenv install --system ${has(dir, "Pipfile.lock") ? "--deploy" : "--skip-lock"}`
          : has(dir, "pyproject.toml") ? "pip install ." : "true";
  // Packages first, when nothing in the list points into the repository: then only a changed list installs again.
  const alone = install === "pip install -r requirements.txt" && !/^\s*(-|\.|file:)/m.test(read(dir, "requirements.txt"));
  const django = has(dir, "manage.py") && /STATIC_ROOT/.test(list(dir).filter((d) => d.isDirectory()).map((d) => read(dir, `${d.name}/settings.py`)).join(""));
  const steps = [build, !build && django && 'python manage.py collectstatic --noinput || echo "collectstatic did not work: static files may be missing"'].filter(Boolean);
  return `# syntax=docker/dockerfile:1
FROM python:${version}-slim
${system.length ? APT(...system) : ""}ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 PIP_DISABLE_PIP_VERSION_CHECK=1 PIP_ROOT_USER_ACTION=ignore
WORKDIR /app
COPY ${alone ? "requirements.txt ./" : ". ."}
RUN --mount=type=secret,id=appenv --mount=type=cache,target=/root/.cache/pip set -a && . /run/secrets/appenv && set +a && ${install}${extra.length ? ` && pip install ${extra.join(" ")}` : ""}
${alone ? "COPY . .\n" : ""}${steps.map((s) => withEnv(s)).join("")}RUN useradd --system --create-home app && chown -R app:app /app
${folders(mounts, "app:app")}USER app
${startLine(guess)}`;
}

// ---- Go ----
export function go(dir, { mounts = [], start, build }) {
  const isMain = (d) => list(path.join(dir, d)).some((f) => f.isFile() && f.name.endsWith(".go") && !f.name.endsWith("_test.go") && /^package main\b/m.test(read(dir, path.join(d, f.name))));
  const commands = list(path.join(dir, "cmd")).filter((d) => d.isDirectory() && isMain(`cmd/${d.name}`)).map((d) => `./cmd/${d.name}`);
  const target = isMain(".") ? "." : commands.find((c) => /\/(server|web|api|app)$/.test(c)) ?? (commands.length === 1 ? commands[0] : isMain("cmd") ? "./cmd" : null);
  if (!target && !build) throw new UserError("Found a Go module, but not which program to build. Set the build command in Settings, for example: go build -o /out/server ./cmd/name");
  // The toolchain that go.mod asks for is fetched by Go itself.
  return `# syntax=docker/dockerfile:1
FROM golang:1-alpine AS build
RUN apk add --no-cache git
ENV CGO_ENABLED=0 GOTOOLCHAIN=auto
WORKDIR /app
COPY . .
RUN mkdir -p /out
${withEnv(build || `go build -trimpath -ldflags="-s -w" -o /out/server ${target}`, "--mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build ")}
FROM alpine:3
RUN apk add --no-cache ca-certificates tzdata && adduser -S -D app
WORKDIR /app
COPY --from=build --chown=app /app /app
COPY --from=build /out/ /usr/local/bin/
${folders(mounts, "app")}USER app
${startLine(start || "server")}`;
}

// ---- PHP ----
export const isPhp = (dir) => has(dir, "composer.json") || has(dir, "index.php") || has(dir, "public/index.php");
export function php(dir, { port, mounts = [], start, build, publish }) {
  const composer = read(dir, "composer.json"), laravel = has(dir, "artisan");
  const root = publish || (has(dir, "public/index.php") ? "public" : has(dir, "web/index.php") ? "web" : "");
  const version = /"php"\s*:\s*"[^"]*?(8\.\d)/.exec(composer)?.[1] ?? "8.4";
  const extensions = new Set(["pdo_mysql", "pdo_pgsql", "mysqli", "zip", "opcache", ...[...composer.matchAll(/"ext-([a-z0-9_]+)"/g)].map((m) => m[1])
    .filter((e) => ["bcmath", "exif", "gd", "imagick", "intl", "mongodb", "pcntl", "redis", "soap", "sockets"].includes(e)), ...(laravel ? ["bcmath", "gd", "intl", "pcntl"] : [])]);
  return `# syntax=docker/dockerfile:1
FROM php:${version}-apache
COPY --from=mlocati/php-extension-installer:2 /usr/bin/install-php-extensions /usr/local/bin/
RUN install-php-extensions ${composer ? "@composer " : ""}${[...extensions].join(" ")}
RUN a2enmod rewrite headers && sed -ri 's/^Listen 80$/Listen ${port}/' /etc/apache2/ports.conf && sed -ri 's!:80>!:${port}>!; s!/var/www/html!/app${root ? `/${root}` : ""}!' /etc/apache2/sites-available/000-default.conf \\
 && printf '<Directory /app>\\n\\tAllowOverride All\\n\\tRequire all granted\\n</Directory>\\n<FilesMatch "^\\\\.(env|git)">\\n\\tRequire all denied\\n</FilesMatch>\\nRedirectMatch 404 /\\\\.git\\nSetEnvIf X-Forwarded-Proto https HTTPS=on\\n' > /etc/apache2/conf-enabled/app.conf
WORKDIR /app
COPY . .
${composer ? "RUN --mount=type=secret,id=appenv --mount=type=cache,target=/tmp/composer set -a && . /run/secrets/appenv && set +a && COMPOSER_CACHE_DIR=/tmp/composer COMPOSER_ALLOW_SUPERUSER=1 composer install --no-dev --no-interaction --optimize-autoloader\n" : ""}${build ? withEnv(build) : ""}RUN chown -R www-data:www-data ${laravel ? "storage bootstrap/cache" : "/app"}
${folders(mounts, "www-data:www-data")}${start ? startLine(start) : ""}`;
}

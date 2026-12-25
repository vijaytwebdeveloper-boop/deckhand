import fs from "node:fs";
import path from "node:path";
import { collect, go, has, isFrontend, isPhp, isPython, php, procfile, python, read, startLine, staticServer } from "./languages.js";
import { UserError } from "./util.js";

/** The ARG names a Dockerfile asks for: only those app variables are passed to its build. */
export const dockerfileArgs = (text) => new Set([...text.matchAll(/^\s*ARG\s+(.+)$/gim)].flatMap((m) => m[1].trim().split(/\s+/).map((a) => a.split("=")[0])));

/** Coolify hands this to Nixpacks or Railpack. Here: the repository's Dockerfile, or one written for what the repository contains. */
export function plan(dir, { name = "app", dockerfile = "", port, mounts = [], build = "", start = "", publish = "" }) {
  const made = (kind, content) => ({ kind, content, args: new Set() });
  const options = { name, port, mounts, build, start, publish };
  if (dockerfile) {
    if (!has(dir, dockerfile)) throw new UserError(`${dockerfile} was not found in the repository`);
    return { kind: "Dockerfile", file: dockerfile, args: dockerfileArgs(read(dir, dockerfile)) };
  }
  if (has(dir, "Dockerfile")) return { kind: "Dockerfile", file: "Dockerfile", args: dockerfileArgs(read(dir, "Dockerfile")) };
  // Django, Laravel and Go projects often have a package.json for their styles only.
  if (has(dir, "go.mod")) return made("Go", go(dir, options));
  if (has(dir, "manage.py") && isPython(dir)) return made("Python", python(dir, options));
  if (has(dir, "composer.json")) return made("PHP", php(dir, options));
  if (has(dir, "package.json")) {
    const p = nodePlan(dir, options);
    if (p) return made(...p);
  }
  if (isPython(dir)) return made("Python", python(dir, options));
  if (isPhp(dir)) return made("PHP", php(dir, options));
  const site = publish || (has(dir, "index.html") ? "." : has(dir, "public/index.html") ? "public" : "");
  if (site) {
    if (!has(dir, site)) throw new UserError(`The output folder ${site} was not found in the repository`);
    return made("static site", `# syntax=docker/dockerfile:1\nFROM caddy:2-alpine\nCOPY ${JSON.stringify([site, "/srv"])}\n${staticServer(port, false)}`);
  }
  throw new UserError(unknown(dir));
}

export const SIGNS = ["Dockerfile", "package.json", "composer.json", "index.php", "requirements.txt", "pyproject.toml", "manage.py", "go.mod", "index.html"];
/** Says what is there instead, and in which folder an app was found. */
function unknown(dir) {
  const inside = (d) => { try { return fs.readdirSync(path.join(dir, d), { withFileTypes: true }).filter((e) => !e.name.startsWith(".") && !["node_modules", "vendor"].includes(e.name)); } catch { return []; } };
  const folders = (d) => inside(d).filter((e) => e.isDirectory()).map((e) => (d ? `${d}/${e.name}` : e.name));
  const first = folders(""), apps = [...first, ...first.flatMap(folders)].flatMap((d) => { const sign = SIGNS.find((f) => has(dir, `${d}/${f}`)); return sign ? [`${d} (${sign})`] : []; });
  if (apps.length) return `The app is not at the top of the repository. Found in: ${apps.slice(0, 5).join(", ")}. Enter that folder in Settings under Folder.`;
  const names = inside("").map((e) => (e.isDirectory() ? `${e.name}/` : e.name)), shown = names.slice(0, 25).join(", ");
  if (has(dir, "docker-compose.yml") || has(dir, "docker-compose.yaml") || has(dir, "compose.yaml") || has(dir, "compose.yml")) return "This repository has a Docker Compose file. Create the app again as Docker Compose.";
  return `Could not tell how to build this: no Dockerfile, package.json, requirements.txt, go.mod, composer.json, index.php or index.html found. ${names.length ? `The repository has: ${shown}${names.length > 25 ? ` and ${names.length - 25} more` : ""}` : "The branch is empty"}. Add a Dockerfile, or check the branch.`;
}

/** Names listed in the repository's example file: the panel points out the ones that are not set. */
export function expectedEnv(dir) {
  const text = [".env.example", ".env.sample", ".env.template"].map((f) => read(dir, f)).find(Boolean) ?? "";
  return [...new Set([...text.matchAll(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/gm)].map((m) => m[1]))].slice(0, 200);
}

/** Can the packages be installed before the source is copied? Then Docker reuses that slow step until the lock file changes. */
function installsAlone(dir, pkg, pm) {
  const deps = { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.optionalDependencies };
  const lock = { npm: "package-lock.json", pnpm: "pnpm-lock.yaml", yarn: "yarn.lock" }[pm];
  return has(dir, lock) && !pkg.workspaces && !has(dir, "pnpm-workspace.yaml") && !has(dir, "patches") && !has(dir, ".yarn") && !has(dir, ".pnpmfile.cjs")
    && !["preinstall", "install", "postinstall", "prepare"].some((s) => pkg.scripts?.[s])
    && !deps.prisma && !deps["@prisma/client"] && !Object.values(deps).some((v) => /^(file|link|portal|patch):/.test(v));
}

/** [kind, Dockerfile], or null when the package.json is only there for tools. */
function nodePlan(dir, { name, port, mounts, build, start: given, publish }) {
  let pkg;
  try { pkg = JSON.parse(read(dir, "package.json")); } catch { throw new UserError("package.json is not valid JSON"); }
  const scripts = pkg.scripts ?? {};
  const pm = has(dir, "pnpm-lock.yaml") ? "pnpm" : has(dir, "yarn.lock") ? "yarn" : "npm";
  const install = {
    npm: has(dir, "package-lock.json") ? "npm ci --include=dev" : "npm install --include=dev",
    pnpm: "corepack enable && pnpm install --frozen-lockfile --prod=false",
    yarn: "corepack enable && yarn install",
  }[pm];
  const web = given || procfile(dir);
  const site = !!publish || (!web && isFrontend(pkg));
  const start = web ? web : scripts.start ? ["npm", "start"] : pkg.main && has(dir, pkg.main) ? ["node", pkg.main] : has(dir, "server.js") ? ["node", "server.js"] : null;
  if (!start && !site) {
    if (["index.html", "requirements.txt", "index.php"].some((f) => has(dir, f))) return null;
    throw new UserError('package.json needs a "start" script. Or set the start command in Settings; for a site that is only built, set its output folder.');
  }
  const buildLine = build || (scripts.build ? `${pm} run build` : "");
  // .nvmrc and .node-version are an exact choice; "engines" is usually a minimum, so it only raises the default.
  const number = (s) => { const n = Number(/\d+/.exec(s ?? "")?.[0]); return n >= 18 && n <= 40 ? n : 0; };
  const major = number(read(dir, ".nvmrc") || read(dir, ".node-version")) || Math.max(24, number(pkg.engines?.node));
  const folders = mounts.map((m) => `"${m}"`).join(" ");
  const first = installsAlone(dir, pkg, pm)
    ? `COPY ${["package.json", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", ".npmrc", ".yarnrc", ".yarnrc.yml"].filter((f) => has(dir, f)).join(" ")} ./` : "COPY . .";
  const next = pkg.dependencies?.next || pkg.devDependencies?.next;
  // Variables reach the build as a secret file, so their values do not stay in the image.
  return [site ? "website built with Node.js" : "Node.js", `# syntax=docker/dockerfile:1
FROM node:${major}-slim${site ? " AS build" : ""}
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git openssl && rm -rf /var/lib/apt/lists/*${major >= 25 && pm !== "npm" ? " && npm install -g corepack" : ""}
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 COREPACK_HOME=/opt/corepack
WORKDIR /app
${first}
RUN --mount=type=secret,id=appenv --mount=type=cache,target=${pm === "yarn" ? "/usr/local/share/.cache" : "/root/.npm"} set -a && . /run/secrets/appenv && set +a && ${install}
${first === "COPY . ." ? "" : "COPY . .\n"}${buildLine ? `# Docker does not notice changed secrets. This value changes with them, so the build runs again.
ARG DECKHAND_ENV
RUN --mount=type=secret,id=appenv ${next ? `--mount=type=cache,id=next-${name},target=/app/.next/cache ` : ""}: "$DECKHAND_ENV" && set -a && . /run/secrets/appenv && set +a && export NODE_ENV=production && ${buildLine}\n` : ""}${site ? `${collect(publish)}
FROM caddy:2-alpine
COPY --from=build /out /srv
${staticServer(port, true)}` : `${folders ? `RUN mkdir -p ${folders}\n` : ""}RUN chown node:node /app${folders ? ` && chown -R node:node ${folders}` : ""} && if [ -d .next ]; then chown -R node:node .next; fi
ENV NODE_ENV=production
USER node
EXPOSE ${port}
${typeof start === "string" ? startLine(start) : `CMD ${JSON.stringify(start)}\n`}`}`];
}

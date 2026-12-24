import fs from "node:fs";
import path from "node:path";
import { UserError } from "./util.js";

const has = (dir, f) => fs.existsSync(path.join(dir, f));
const read = (dir, f) => { try { return fs.readFileSync(path.join(dir, f), "utf8"); } catch { return ""; } };

/** The ARG names a Dockerfile asks for: only those app variables are passed to its build. */
export const dockerfileArgs = (text) => new Set([...text.matchAll(/^\s*ARG\s+(.+)$/gim)].flatMap((m) => m[1].trim().split(/\s+/).map((a) => a.split("=")[0])));

/** Coolify hands this to Nixpacks or Railpack. Here: the repository's Dockerfile, a Node.js app, or a static site. */
export function plan(dir, { name = "app", dockerfile = "", port, mounts = [] }) {
  if (dockerfile) {
    if (!has(dir, dockerfile)) throw new UserError(`${dockerfile} was not found in the repository`);
    return { kind: "Dockerfile", file: dockerfile, args: dockerfileArgs(read(dir, dockerfile)) };
  }
  if (has(dir, "Dockerfile")) return { kind: "Dockerfile", file: "Dockerfile", args: dockerfileArgs(read(dir, "Dockerfile")) };
  if (has(dir, "package.json")) return { kind: "Node.js", content: nodeDockerfile(dir, name, port, mounts), args: new Set() };
  if (has(dir, "index.html")) {
    return {
      kind: "static site", args: new Set(),
      content: `FROM caddy:2-alpine\nCOPY . /srv\nRUN rm -rf /srv/.git\nCMD ["caddy", "file-server", "--root", "/srv", "--listen", ":${port}"]\n`,
    };
  }
  throw new UserError("No Dockerfile, package.json or index.html found. Add a Dockerfile, or set the folder the app is in.");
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

function nodeDockerfile(dir, name, port, mounts) {
  let pkg;
  try { pkg = JSON.parse(read(dir, "package.json")); } catch { throw new UserError("package.json is not valid JSON"); }
  const scripts = pkg.scripts ?? {};
  const pm = has(dir, "pnpm-lock.yaml") ? "pnpm" : has(dir, "yarn.lock") ? "yarn" : "npm";
  const install = {
    npm: has(dir, "package-lock.json") ? "npm ci --include=dev" : "npm install --include=dev",
    pnpm: "corepack enable && pnpm install --frozen-lockfile --prod=false",
    yarn: "corepack enable && yarn install",
  }[pm];
  const start = scripts.start ? ["npm", "start"] : pkg.main && has(dir, pkg.main) ? ["node", pkg.main] : has(dir, "server.js") ? ["node", "server.js"] : null;
  if (!start) throw new UserError('package.json needs a "start" script (or add a Dockerfile)');
  // .nvmrc is an exact choice; "engines" is usually a minimum, so it only raises the default.
  const number = (s) => { const n = Number(/\d+/.exec(s ?? "")?.[0]); return n >= 18 && n <= 40 ? n : 0; };
  const major = number(read(dir, ".nvmrc")) || Math.max(24, number(pkg.engines?.node));
  const folders = mounts.map((m) => `"${m}"`).join(" ");
  const first = installsAlone(dir, pkg, pm)
    ? `COPY ${["package.json", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", ".npmrc", ".yarnrc", ".yarnrc.yml"].filter((f) => has(dir, f)).join(" ")} ./` : "COPY . .";
  const next = pkg.dependencies?.next || pkg.devDependencies?.next;
  // Variables reach the build as a secret file, so their values do not stay in the image.
  return `# syntax=docker/dockerfile:1
FROM node:${major}-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git openssl && rm -rf /var/lib/apt/lists/*${major >= 25 && pm !== "npm" ? " && npm install -g corepack" : ""}
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 COREPACK_HOME=/opt/corepack
WORKDIR /app
${first}
RUN --mount=type=secret,id=appenv --mount=type=cache,target=/root/.npm set -a && . /run/secrets/appenv && set +a && ${install}
${first === "COPY . ." ? "" : "COPY . .\n"}${scripts.build ? `# Docker does not notice changed secrets. This value changes with them, so the build runs again.
ARG DECKHAND_ENV
RUN --mount=type=secret,id=appenv ${next ? `--mount=type=cache,id=next-${name},target=/app/.next/cache ` : ""}: "$DECKHAND_ENV" && set -a && . /run/secrets/appenv && set +a && export NODE_ENV=production && ${pm} run build\n` : ""}${folders ? `RUN mkdir -p ${folders}\n` : ""}RUN chown node:node /app${folders ? ` && chown -R node:node ${folders}` : ""} && if [ -d .next ]; then chown -R node:node .next; fi
ENV NODE_ENV=production
USER node
EXPOSE ${port}
CMD ${JSON.stringify(start)}
`;
}

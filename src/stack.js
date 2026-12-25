// Apps made of several containers: a Docker Compose file from the repository.
import fs from "node:fs";
import path from "node:path";
import { dataDir } from "./db.js";
import { composeConfig, docker, dockerPipe, exec } from "./exec.js";
import { dotenv } from "./env.js";
import { UserError, sha256 } from "./util.js";

export const HELPER = "caddy:2-alpine";
// On the server itself, because Docker mounts files from there and not from inside the panel.
const HOST_DIR = "/var/lib/deckhand/stacks";
const NET = "deckhand_public";
export const project = (app) => `dh-${app.name}`;
const fileOf = (app, id) => path.join(dataDir, "stacks", String(app.id), `${id}.json`);
export const stackId = (image) => Number(/^stack:(\d+)$/.exec(image ?? "")?.[1]) || null;
const FILES = ["compose.yaml", "compose.yml", "docker-compose.yml", "docker-compose.yaml"];

// Everything else could reach the server or other apps, or is not understood. Members may deploy, but must not become root on the server.
const SERVICE = new Set(["annotations", "attach", "build", "cap_drop", "command", "configs", "container_name", "cpu_count", "cpu_percent", "cpu_shares", "cpus", "cpuset", "depends_on", "deploy", "develop", "dns", "dns_search",
  "domainname", "entrypoint", "environment", "expose", "extra_hosts", "group_add", "healthcheck", "hostname", "image", "init", "labels", "links", "logging", "mem_limit", "mem_reservation", "mem_swappiness", "memswap_limit", "network_mode", "networks",
  "oom_kill_disable", "oom_score_adj", "pids_limit", "platform", "ports", "profiles", "pull_policy", "read_only", "restart", "scale", "secrets", "shm_size", "stdin_open", "stop_grace_period", "stop_signal", "sysctls", "tmpfs", "tty", "ulimits", "user", "volumes", "working_dir"]);
const BUILD = new Set(["additional_contexts", "args", "cache_from", "context", "dockerfile", "dockerfile_inline", "labels", "network", "no_cache", "platforms", "pull", "secrets", "shm_size", "tags", "target", "ulimits"]);
const empty = (v) => v == null || v === false || v === "" || (typeof v === "object" && !Object.keys(v).length);
const no = (m) => { throw new UserError(m); };

/** spec: the output of "docker compose config". root: the checkout. Returns the file to run and what was changed. */
export function rewrite(spec, { app, id, root, host }) {
  const notes = [], services = spec.services ?? {}, names = Object.keys(services);
  if (!names.length) no("The Compose file has no services");
  const inside = (given, what) => {
    const p = path.resolve(given);
    if (p !== root && !p.startsWith(root + path.sep)) no(`${what} uses ${p}, which is outside the repository. The server's own files are not available to apps.`);
    if (!fs.existsSync(p)) return false;
    const real = fs.realpathSync(p);
    if (real !== root && !real.startsWith(root + path.sep)) no(`${what} links to a place outside the repository`);
    return true;
  };
  const onHost = (p) => host + path.resolve(p).slice(root.length);
  const volumes = Object.fromEntries(Object.entries(spec.volumes ?? {}).map(([k, v]) => {
    if (v?.external) no(`Volume ${k} is external. Volumes of other apps cannot be used.`);
    if (!empty(v?.driver_opts) || (v?.driver && v.driver !== "local")) no(`Volume ${k} has a driver or options, which are not supported`);
    return [k, { name: `${project(app)}_${k}` }];
  }));
  const dropped = new Set(), networks = {};
  for (const [k, v] of Object.entries(spec.networks ?? {})) {
    if (v?.external) { dropped.add(k); notes.push(`Network ${k} is external: left out. The panel's proxy reaches the app by itself.`); continue; }
    if (v?.driver && v.driver !== "bridge") no(`Network ${k} uses the driver ${v.driver}, which is not supported`);
    networks[k] = { name: `${project(app)}_${k}`, ...(v?.internal ? { internal: true } : {}), ...(empty(v?.ipam) ? {} : { ipam: v.ipam }) };
  }
  const files = (kind) => Object.fromEntries(Object.entries(spec[kind] ?? {}).map(([k, v]) => {
    if (v.file) { if (!inside(v.file, `${kind} ${k}`)) no(`${kind} ${k}: the file is not in the repository`); return [k, { file: v.file, name: `${project(app)}_${k}` }]; }
    if (typeof v.content === "string") return [k, { content: v.content, name: `${project(app)}_${k}` }];
    return no(`${kind} ${k} must come from a file in the repository`);
  }));
  const configs = files("configs"), secrets = files("secrets");
  const once = new Set(Object.values(services).flatMap((s) => Object.entries(s.depends_on ?? {}).filter(([, d]) => d?.condition === "service_completed_successfully").map(([n]) => n)));

  const targets = (s) => [...(s.ports ?? []).map((p) => Number(p.target)), ...(s.expose ?? []).map((e) => Number.parseInt(e, 10))].filter(Boolean);
  const withPorts = names.filter((n) => services[n].ports?.length);
  const main = app.service ? (services[app.service] ? app.service : no(`The Compose file has no service ${app.service}. It has: ${names.join(", ")}`))
    : names.length === 1 ? names[0] : names.find((n) => targets(services[n]).includes(app.port)) ?? (withPorts.length === 1 ? withPorts[0] : null) ?? names.find((n) => /^(web|app|frontend|www|nginx|proxy)$/.test(n))
      ?? no(`Which service gets the domain? Set it in Settings. The file has: ${names.join(", ")}`);
  const offered = targets(services[main]);
  const port = offered.length && !offered.includes(app.port) && !app.service ? offered[0] : app.port;

  const out = {}, builds = {}, made = [];
  for (const [n, s] of Object.entries(services)) {
    for (const [k, v] of Object.entries(s)) if (!SERVICE.has(k) && !empty(v)) no(`Service ${n} uses "${k}", which is not allowed: it could give the app control of the server`);
    if (s.network_mode && !/^(none|bridge|service:[\w.-]+)$/.test(s.network_mode)) no(`Service ${n} uses network_mode ${s.network_mode}, which is not allowed`);
    if (s.scale > 20) no(`Service ${n}: at most 20 copies`);
    if (empty(s.sysctls) === false && Object.keys(s.sysctls).some((k) => !/^(net\.|kernel\.(shm|msg|sem))/.test(k))) no(`Service ${n} changes system settings that are not allowed`);
    const { container_name, ports, develop, build, profiles, attach, ...rest } = s;
    if (container_name) notes.push(`${n}: container_name is left out, services reach each other as "${n}"`);
    const open = (ports ?? []).filter((p) => p.published).map((p) => p.published);
    if (open.length) notes.push(`${n}: port ${open.join(", ")} is not opened on the server${n === main ? "; visitors come through the domain" : ""}`);
    rest.volumes = (s.volumes ?? []).map((v) => {
      if (v.type === "tmpfs") return v;
      if (v.type === "volume") return v;
      if (v.type !== "bind") no(`Service ${n} has a ${v.type} volume, which is not supported`);
      if (["/etc/localtime", "/etc/timezone"].includes(v.source)) return { type: "bind", source: v.source, target: v.target, read_only: true };
      const there = inside(v.source, `Service ${n}`);
      const hollow = there && !v.read_only && fs.statSync(v.source).isDirectory() && !fs.readdirSync(v.source).some((f) => ![".gitkeep", ".gitignore", ".keep"].includes(f));
      if (there && !hollow) return { type: "bind", source: onHost(v.source), target: v.target, ...(v.read_only ? { read_only: true } : {}) };
      // A folder for data: a fresh checkout would lose it, a volume does not.
      const relative = path.relative(root, v.source), key = `data-${sha256(relative).slice(0, 8)}`;
      if (!volumes[key]) notes.push(`${relative} is kept in a volume, so it survives deployments`);
      volumes[key] = { name: `${project(app)}_${key}` };
      return { type: "volume", source: key, target: v.target };
    });
    if (build) {
      for (const [k, v] of Object.entries(build)) if (!BUILD.has(k) && !empty(v)) no(`Service ${n}: build option "${k}" is not allowed`);
      if (build.network && !["default", "none"].includes(build.network)) no(`Service ${n}: build network ${build.network} is not allowed`);
      const local = (p) => !/^(https:\/\/|docker-image:\/\/|service:)/.test(p);
      if (local(build.context) && !inside(path.resolve(root, build.context), `The build of ${n}`)) no(`The build folder of ${n} was not found in the repository`);
      if (local(build.context) && build.dockerfile) inside(path.resolve(build.context, build.dockerfile), `The Dockerfile of ${n}`);
      for (const c of Object.values(build.additional_contexts ?? {})) if (local(c)) inside(path.resolve(root, c), `The build of ${n}`);
      const { tags, cache_from, ...b } = build;
      rest.image = `deckhand/${app.name}-${n}:${id}`.toLowerCase();
      made.push(rest.image);
      builds[n] = { image: rest.image, build: { ...b, labels: { ...b.labels, "deckhand.image": String(app.id) } } };
      rest.pull_policy = "never";
    } else if (/^deckhand[/-]/.test(rest.image ?? "")) no(`Service ${n} may not use an image of another app`);
    rest.labels = { ...Object.fromEntries(Object.entries(s.labels ?? {}).filter(([k]) => !/^(deckhand|com\.docker|coolify|traefik)\b/.test(k))), "deckhand.stack": String(app.id), ...(n === main ? { "deckhand.app": String(app.id) } : {}) };
    rest.restart ??= once.has(n) ? "no" : "unless-stopped";
    rest.logging = { driver: "json-file", options: { "max-size": "10m", "max-file": "3" } };
    if (app.memory_mb && n === main) rest.mem_limit = `${app.memory_mb}m`;
    if (!s.network_mode) {
      const own = Object.entries(s.networks ?? { default: null }).filter(([k]) => !dropped.has(k));
      rest.networks = Object.fromEntries((own.length ? own : [["default", null]]).map(([k, v]) => [k, v?.aliases ? { aliases: v.aliases } : null]));
      for (const k of Object.keys(rest.networks)) networks[k] ??= { name: `${project(app)}_${k}` };
      if (n === main) rest.networks[NET] = { aliases: [app.name] };
    } else if (n === main) no(`Service ${n} gets the domain, so it cannot use network_mode`);
    out[n] = rest;
  }
  if (services[main].scale > 1 || services[main].deploy?.replicas > 1) no(`Service ${main} gets the domain and can only run once`);
  networks[NET] = { external: true, name: "deckhand" };
  const top = { name: project(app), networks, volumes };
  const moved = (list) => Object.fromEntries(Object.entries(list).map(([k, v]) => [k, v.file ? { ...v, file: onHost(v.file) } : v]));
  return {
    main, port, notes, made, builds: Object.keys(builds).length ? { ...top, services: builds, secrets } : null,
    file: { ...top, services: out, configs: moved(configs), secrets: moved(secrets) },
  };
}

const compose = (app, file, args, o) => docker(["compose", "--project-name", project(app), ...(file ? ["--file", file] : []), "--progress", "plain", ...args], o);

/** Reads the Compose file, builds and pulls its images, and puts the files it mounts on the server. */
export async function prepareStack(app, d, src, env, { log, raw, signal }) {
  const root = fs.realpathSync(src), dir = path.join(root, app.base_dir);
  const name = app.compose_file || FILES.find((f) => fs.existsSync(path.join(dir, f))) || no(`No ${FILES.join(", ")} found${app.base_dir ? ` in ${app.base_dir}` : ""}`);
  const file = path.join(dir, name);
  if (!fs.existsSync(file)) no(`${name} was not found in the repository`);
  if (!fs.realpathSync(file).startsWith(root + path.sep)) no("The Compose file points outside the repository");
  fs.rmSync(path.join(root, ".git"), { recursive: true, force: true });
  // Used for ${NAME} in the file and by services with "env_file: .env".
  const dot = path.join(path.dirname(file), ".env"), given = fs.lstatSync(dot, { throwIfNoEntry: false })?.isFile() ? fs.readFileSync(dot, "utf8") : "";
  fs.rmSync(dot, { force: true });
  fs.writeFileSync(dot, `${given}\n${dotenv(env.run)}`, { mode: 0o600 });

  log(`Reading ${name}`);
  const spec = JSON.parse(await composeConfig(root, file, { signal }));
  const host = `${HOST_DIR}/${app.id}/${d.id}`;
  const plan = rewrite(spec, { app, id: d.id, root, host });
  for (const n of plan.notes) log(n);
  log(`Services: ${Object.keys(plan.file.services).join(", ")}. The domain goes to ${plan.main}, port ${plan.port}`);

  if (plan.builds) {
    log("Building");
    const f = path.join(path.dirname(root), "build.json");
    fs.writeFileSync(f, JSON.stringify(plan.builds), { mode: 0o600 });
    await compose(app, f, ["build", ...(d.fresh ? ["--no-cache", "--pull"] : [])], { onOutput: raw, signal, timeout: 60 * 60_000 });
  }
  const mine = fileOf(app, d.id);
  fs.mkdirSync(path.dirname(mine), { recursive: true, mode: 0o700 });
  fs.writeFileSync(mine, JSON.stringify({ ...plan.file, "x-deckhand": { main: plan.main, port: plan.port, images: plan.made } }), { mode: 0o600 });
  log("Pulling images");
  await compose(app, mine, ["pull", "--quiet", "--ignore-buildable", "--policy", "missing"], { onOutput: raw, signal, timeout: 30 * 60_000 });
  if (JSON.stringify(plan.file).includes(host)) {
    const tar = path.join(path.dirname(root), "files.tar");
    await exec("tar", ["-cf", tar, "-C", root, "."], { signal });
    await dockerPipe(["run", "--rm", "--interactive", "--network", "none", "--volume", `${host}:/out`, "--entrypoint", "tar", HELPER, "-xf", "-", "-C", "/out"], { input: tar });
  }
  return `stack:${d.id}`;
}

const readStack = (app, id) => { try { return JSON.parse(fs.readFileSync(fileOf(app, id), "utf8")); } catch { throw new UserError("The files of this version are no longer kept"); } };
export function stackInfo(app, image) {
  const { main, port } = readStack(app, stackId(image))["x-deckhand"];
  return { container: `${project(app)}-${main}-1`, port };
}
export const stackUp = (app, image, o) => compose(app, fileOf(app, stackId(image)), ["up", "--detach", "--no-build", "--remove-orphans"], { timeout: 10 * 60_000, ...o });
export const stackStop = (app) => compose(app, null, ["stop", "--timeout", "30"], { timeout: 5 * 60_000 });
export const stackDown = (app, withData) => compose(app, null, ["down", "--remove-orphans", "--timeout", "30", ...(withData ? ["--volumes"] : [])], { timeout: 5 * 60_000 });
export const stackLogs = (app, lines, o) => compose(app, null, ["logs", "--no-color", "--timestamps", "--tail", String(lines)], { merge: true, timeout: 15_000, ...o });

/** Files and images of a version that is not kept any more. */
export async function forgetStack(app, id) {
  let images = [];
  try { images = readStack(app, id)["x-deckhand"].images; } catch { /* already gone */ }
  for (const i of images) await docker(["image", "rm", i]).catch(() => {});
  await docker(["run", "--rm", "--network", "none", "--volume", `${HOST_DIR}/${app.id}:/s`, "--entrypoint", "rm", HELPER, "-rf", `/s/${id}`]).catch(() => {});
  fs.rmSync(fileOf(app, id), { force: true });
}
export const forgetAllStacks = (app) => fs.rmSync(path.join(dataDir, "stacks", String(app.id)), { recursive: true, force: true });

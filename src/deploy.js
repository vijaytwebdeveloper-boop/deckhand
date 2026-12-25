import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { all, dataDir, disk, get, insert, logFile, run, setSetting, setting, update } from "./db.js";
import { docker, exec } from "./exec.js";
import { diagnose } from "./diagnose.js";
import { changed, logged, notice } from "./live.js";
import { SIGNS, expectedEnv, plan } from "./buildplan.js";
import { locked, withApp } from "./lock.js";
import { deleteBackupsOf, recoverJobs } from "./jobs.js";
import { gitLogin } from "./sources.js";
import { applyProxy, serviceContainer } from "./proxy.js";
import { configOf, envOf, sharedText } from "./env.js";
import { FILES, HELPER, connectServices, firstValues, forgetAllStacks, forgetStack, mentioned, prepareStack, required, stackDown, stackId, stackInfo, stackLogs, stackStop, stackUp } from "./stack.js";
import { onServer, serverHere } from "./where.js";
import { UserError, advancedOf, called, fingerprint, parseEnv, parseServiceDomains, seal, shellQuote, splitMounts, unseal, volumeName } from "./util.js";

const KEEP_DEPLOYMENTS = 50, MAX_LOG = 5_000_000;
const workDir = path.join(dataDir, "work");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const seconds = (since) => `${((Date.now() - since) / 1000).toFixed(1)} s`;
const repoTag = (app) => `deckhand/${app.name}`;
const appById = (id) => get("SELECT * FROM app WHERE id = ?", id);

let current = null; // { id, app_id, abort, reason, building }
let ready = false, pumping = false, closing = false, idle = Promise.resolve();

export const busy = (appId) => !!get("SELECT 1 FROM deployment WHERE app_id = ? AND status IN ('queued', 'running')", appId);

/** A build that a push started may give way to a newer push, when the app is set so. Once containers are replaced, it always finishes. */
const PUSHES = ["Push", "New commit"];
export const givesWay = (appId) => !!current?.building && current.app_id === appId && PUSHES.includes(current.reason) && advancedOf(appById(appId)).cancel_building;

/** Adds a deployment. One that still waits for the same app is replaced: only the newest matters. */
export function enqueue(appId, reason, { image = null, rollbackOf = null, fresh = false, by = null } = {}) {
  run("UPDATE deployment SET status = 'cancelled', error = 'Replaced by a newer deployment', finished = ? WHERE app_id = ? AND status = 'queued'", Date.now(), appId);
  const id = insert("deployment", { app_id: appId, reason, image, rollback_of: rollbackOf, fresh: fresh ? 1 : 0, by, created: Date.now() });
  if (PUSHES.includes(reason) && givesWay(appId)) current.abort.abort();
  changed();
  pump();
  return id;
}

export function cancel(id) {
  const queued = run("UPDATE deployment SET status = 'cancelled', finished = ? WHERE id = ? AND status = 'queued'", Date.now(), id);
  if (!queued.changes && current?.id === id) current.abort.abort();
}

/** Builds run one at a time, so that a small server is not overloaded. */
export function pump() {
  if (!ready || pumping || closing) return;
  pumping = true;
  idle = (async () => {
    let d;
    while (!closing && (d = get("SELECT * FROM deployment WHERE status = 'queued' ORDER BY id LIMIT 1"))) await onServer(appById(d.app_id).server_id, () => deploy(d));
  })().catch((e) => console.error("Deployment queue:", e)).finally(() => { pumping = false; });
}

export async function shutdown() {
  closing = true;
  current?.abort.abort();
  await Promise.race([idle, sleep(15_000)]);
}

/** In a commit message: do not deploy this. */
export const SKIP = /\[(skip (deploy|ci|cd)|ci skip)\]/i;
class Skipped extends Error {}

async function deploy(d) {
  const abort = new AbortController();
  current = { id: d.id, app_id: d.app_id, abort, reason: d.reason, building: true };
  const started = Date.now();
  update("deployment", d.id, { status: "running", started });
  changed();
  const file = logFile(d.id);
  let size = 0;
  const raw = (s) => {
    if (size > MAX_LOG) return;
    size += s.length;
    fs.appendFileSync(file, size > MAX_LOG ? "\n[log cut off here]\n" : s);
    logged(d.id);
  };
  const log = (s) => raw(`==> ${s}\n`);
  const app = appById(d.app_id);
  try {
    const env = envOf(app);
    const image = await prepareImage(app, d, env, { log, raw, signal: abort.signal });
    current.building = false;
    if (advancedOf(app).commit) addCommit(env.run, get("SELECT commit_sha FROM deployment WHERE id = ?", d.id).commit_sha);
    if (locked(app.id)) log("Waiting for a backup or restore to finish");
    await withApp(app.id, () => (stackId(image) ? rollOutStack(appById(app.id), image, { log, raw, signal: abort.signal }) : rollOut(app, d, image, env.run, { log, raw, signal: abort.signal })));
    update("deployment", d.id, { status: "live", finished: Date.now() });
    log(`Live after ${seconds(started)}.`);
    notice({ kind: "ok", text: `${called(app)} is live`, link: `#/deployment/${d.id}` });
  } catch (e) {
    const cancelled = abort.signal.aborted || e instanceof Skipped;
    log(e instanceof Skipped ? e.message : cancelled ? "Cancelled." : `Failed: ${e.message}`);
    const why = cancelled ? null : diagnose(e.message, fs.readFileSync(file, "utf8"));
    update("deployment", d.id, { status: cancelled ? "cancelled" : "failed", error: cancelled ? null : e.message.slice(0, 1000),
      diagnosis: why && JSON.stringify(why), finished: Date.now() });
    if (why) notice({ kind: "bad", text: `${called(app)} failed: ${why.title}`, link: `#/deployment/${d.id}` });
  }
  current = null;
  changed();
  await cleanup(app).catch((e) => console.error("Cleanup:", e.message));
  changed();
}

// ---- image ----

/** The app's own variable of this name wins. */
const addCommit = (env, sha) => { if (sha) env.SOURCE_COMMIT ??= sha; };

/**
 * What nobody has set for a new app: a shared variable of the same name, else what the panel can know. Returns the values.
 * Only until the app has run once: a database that exists already has its password, and a later push must not be able to ask for shared values.
 */
function fillIn(app, names, has, log, make = () => ({})) {
  if (get("SELECT 1 FROM deployment WHERE app_id = ? AND status = 'live'", app.id)) return {};
  const shared = parseEnv(sharedText()), values = {}, lines = {};
  for (const n of names) if (!has[n] && shared[n]) { values[n] = shared[n]; lines[n] = `{{shared.${n}}}`; }
  const made = make({ ...has, ...values });
  Object.assign(values, made); Object.assign(lines, made);
  const list = Object.entries(lines);
  if (!list.length) return {};
  // A name that was added without a value gets it in its place.
  const before = unseal(get("SELECT env FROM app WHERE id = ?", app.id).env).split("\n").filter((l) => !(l.split("=")[0].trim() in lines)).join("\n");
  app.env = seal(`${before.trimEnd()}${before.trim() ? "\n" : ""}${list.map(([k, v]) => `${k}=${v}`).join("\n")}\n`);
  update("app", app.id, { env: app.env });
  log(`Filled in by the panel, see Variables: ${list.map(([k, v]) => (v.startsWith("{{") ? `${k} (from Shared variables)` : /PASS|PWD|SECRET/.test(k) ? `${k} (made up)` : `${k}=${v}`)).join(", ")}`);
  return values;
}

async function prepareImage(app, d, { build: env, run: runEnv }, { log, raw, signal }) {
  if (d.image) {
    log(`Using the existing image ${d.image}`);
    return d.image;
  }
  if (app.type === "image") {
    log(`Pulling ${app.image}`);
    await docker(["pull", "--quiet", app.image], { onOutput: raw, signal, timeout: 30 * 60_000 });
    // The exact version is kept, so that a later rollback does not get whatever the tag means by then.
    const digests = JSON.parse(await docker(["image", "inspect", "--format", "{{json .RepoDigests}}", app.image])) ?? [];
    const image = digests[0] ?? app.image;
    update("deployment", d.id, { image });
    return image;
  }

  const advanced = advancedOf(app);
  d = { ...d, fresh: d.fresh || advanced.no_cache };
  fs.mkdirSync(workDir, { recursive: true, mode: 0o700 });
  const work = fs.mkdtempSync(path.join(workDir, "build-"));
  try {
    const src = path.join(work, "src");
    log(`Fetching ${app.repo} (${app.branch})`);
    await exec("git", ["clone", ...(advanced.full_clone ? [] : ["--depth", "1"]), "--single-branch", "--branch", app.branch, "--", app.repo, src], { env: gitEnv(app), onOutput: raw, signal, timeout: 10 * 60_000 });
    const [sha, message, ...more] = (await exec("git", ["-C", src, "log", "-1", "--format=%H%n%s%n%B"])).split("\n");
    update("deployment", d.id, { commit_sha: sha, commit_message: message.slice(0, 200) });
    // Not when the branch was changed in the meantime: then this is not its newest commit.
    run("UPDATE app SET seen_sha = ? WHERE id = ? AND repo = ? AND branch = ?", sha, app.id, app.repo, app.branch);
    log(`Commit ${sha.slice(0, 7)}: ${message}`);
    if (d.reason === "New commit" && SKIP.test(more.join("\n"))) throw new Skipped("Skipped by the commit message.");
    if (advanced.submodules && fs.existsSync(path.join(src, ".gitmodules"))) {
      log("Fetching submodules");
      await exec("git", ["-C", src, "submodule", "update", "--init", "--recursive", ...(advanced.full_clone ? [] : ["--depth", "1"])], { env: gitEnv(app, true), onOutput: raw, signal, timeout: 10 * 60_000 });
    }
    if (advanced.lfs) {
      log("Fetching Git LFS files");
      await exec("git", ["-C", src, "lfs", "pull"], { env: gitEnv(app), onOutput: raw, signal, timeout: 20 * 60_000 });
    }
    if (advanced.commit === "build") addCommit(env, sha);
    if (advanced.commit) addCommit(runEnv, sha);

    if (isStack(app, path.join(src, app.base_dir))) {
      log("This repository has a Docker Compose file: the app is run with Docker Compose from now on");
      update("app", app.id, { type: "compose" });
      app.type = "compose";
      changed();
    }
    if (app.type === "compose") {
      await makeRoom(log);
      const names = expectedEnv(path.join(src, app.base_dir));
      const complete = (text, has) => {
        update("app", app.id, { expected_env: JSON.stringify([...new Set([...required(text), ...names])].slice(0, 200)) });
        return fillIn(app, [...mentioned(text), ...names], has, log, (rest) => firstValues(text, rest, app.domains));
      };
      const image = await prepareStack(app, d, src, { run: { ...env, ...runEnv } }, { log, raw, signal, complete });
      update("deployment", d.id, { image });
      return image;
    }

    const root = fs.realpathSync(src);
    const dir = path.join(root, app.base_dir);
    if (!fs.existsSync(dir)) throw new UserError(`The folder ${app.base_dir} was not found in the repository`);
    const real = fs.realpathSync(dir);
    if (real !== root && !real.startsWith(root + path.sep)) throw new UserError("The folder points outside the repository");

    const names = expectedEnv(real), filled = fillIn(app, names, { ...env, ...runEnv }, log);
    update("app", app.id, { expected_env: JSON.stringify(names) });
    Object.assign(env, filled); Object.assign(runEnv, filled);
    const p = plan(real, { name: app.name, dockerfile: app.dockerfile, port: app.port, mounts: splitMounts(app.mounts), build: app.build_command, start: app.start_command, publish: app.publish_dir });
    const envKey = fingerprint(env);
    const buildKey = fingerprint([sha, app.repo, app.base_dir, p.file ?? p.content, envKey]);
    const same = !d.fresh && get("SELECT id, image FROM deployment WHERE app_id = ? AND build_key = ? AND status = 'live' AND image IS NOT NULL ORDER BY id DESC LIMIT 1", app.id, buildKey);
    if (same && await docker(["image", "inspect", "--format", "{{.Id}}", same.image]).then(() => true, () => false)) {
      log(`Same commit and variables as deployment #${same.id}: using its image, no build needed`);
      update("deployment", d.id, { image: same.image, build_key: buildKey });
      return same.image;
    }
    await makeRoom(log);
    const begun = Date.now();
    log(`Building: ${p.kind}${d.fresh ? ", from scratch" : ""}`);
    let file = path.join(real, p.file ?? "");
    if (p.content) {
      file = path.join(work, "Dockerfile");
      fs.writeFileSync(file, p.content);
      // Next to a generated Dockerfile this keeps local leftovers out of the image. One in the repository wins.
      const ignore = path.join(real, ".dockerignore");
      // A link that leads nowhere must not decide where this is written.
      if (!fs.existsSync(ignore)) { fs.rmSync(ignore, { force: true }); fs.writeFileSync(ignore, ".git\n**/node_modules\n.next\n.env*\n"); }
    }
    const secrets = path.join(work, "env");
    fs.writeFileSync(secrets, Object.entries(env).map(([k, v]) => `${k}=${shellQuote(v)}\n`).join(""), { mode: 0o600 });
    const args = Object.keys(env).filter((k) => p.args.has(k));
    const image = `${repoTag(app)}:${d.id}`;
    await docker(["buildx", "build", "--load", "--progress", "plain", "--label", `deckhand.image=${app.id}`, "--tag", image, "--file", file,
      ...(d.fresh ? ["--no-cache", "--pull"] : []), "--secret", `id=appenv,src=${secrets}`, ...(p.content ? ["--build-arg", `DECKHAND_ENV=${envKey}`] : []), ...args.flatMap((k) => ["--build-arg", k]), real],
    { env: Object.fromEntries(args.map((k) => [k, env[k]])), onOutput: raw, signal, timeout: 60 * 60_000 });
    log(`Built in ${seconds(begun)}`);
    update("deployment", d.id, { image, build_key: buildKey });
    return image;
  } finally {
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** A new Git app that can only be run from its Compose file. One that already ran keeps its kind: its container and folders are not a stack's. */
const isStack = (app, dir) => app.type === "git" && !app.container && !app.mounts && !app.dockerfile && !app.publish_dir && !app.start_command
  && !SIGNS.some((f) => fs.existsSync(path.join(dir, f))) && FILES.some((f) => fs.existsSync(path.join(dir, f)));

/** The token goes through the environment: not in the address, the process list or the log. */
function gitEnv(app, submodules) {
  const env = { GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: process.env.GIT_ALLOW_PROTOCOL || "https" }, config = [];
  const login = gitLogin(app), { origin, host } = new URL(app.repo);
  if (login) config.push([`http.${origin}/.extraHeader`, `Authorization: Basic ${Buffer.from(login).toString("base64")}`]);
  // Submodules are often written as git@host:owner/name, but there is only a token, no SSH key.
  if (submodules) config.push([`url.${origin}/.insteadOf`, `git@${host}:`], [`url.${origin}/.insteadOf`, `ssh://git@${host}/`]);
  if (config.length) env.GIT_CONFIG_COUNT = String(config.length);
  config.forEach(([k, v], i) => { env[`GIT_CONFIG_KEY_${i}`] = k; env[`GIT_CONFIG_VALUE_${i}`] = v; });
  return env;
}

/** The newest commit of the app's branch, or undefined. */
export async function branchTip(app) {
  const ref = `refs/heads/${app.branch}`;
  const out = await exec("git", ["ls-remote", "--", app.repo, ref], { env: gitEnv(app), timeout: 20_000 });
  return out.split("\n").map((l) => l.split("\t")).find(([, name]) => name === ref)?.[0];
}

/** The branch a repository opens with. When it cannot be read, the first deployment explains why. */
export async function defaultBranch(app) {
  const out = await exec("git", ["ls-remote", "--symref", "--", app.repo, "HEAD"], { env: gitEnv(app), timeout: 20_000 }).catch(() => "");
  return /^ref: refs\/heads\/(\S+)\s+HEAD/m.exec(out)?.[1] ?? "main";
}

// ---- rollout ----

/**
 * Without persistent folders: start new, check it, switch the proxy, stop old (no downtime).
 * With persistent folders: two versions must never write to the same files, so old stops first and comes back if new fails.
 */
async function rollOut(app, d, image, env, { log, raw, signal }) {
  const old = app.container;
  const name = `dh-${app.name}-${d.id}`;
  const mounts = splitMounts(app.mounts);
  const wasRunning = !!old && !app.stopped;
  const stopFirst = wasRunning && mounts.length > 0;
  signal.throwIfAborted();

  const vars = { ...env, PORT: String(app.port), ...(app.type === "git" ? { HOSTNAME: "0.0.0.0" } : {}) };
  let live = false;
  try {
    if (stopFirst) {
      log("This app has persistent folders: stopping the old version first");
      await stopContainer(app, old);
    }
    log(`Starting ${name}`);
    await docker(["run", "--detach", "--name", name, "--network", "deckhand", "--network-alias", app.name,
      "--label", `deckhand.app=${app.id}`, "--log-driver", "json-file", "--log-opt", "max-size=10m", "--log-opt", "max-file=3",
      ...(app.memory_mb ? ["--memory", `${app.memory_mb}m`] : []),
      ...mounts.flatMap((m) => ["--volume", `${volumeName(app.name, m)}:${m}`]),
      ...Object.keys(vars).flatMap((k) => ["--env", k]), image], { env: vars, timeout: 120_000 });
    await waitHealthy(app, name, { log, signal });
    // Only now: a version that crashes while starting must stay down instead of restarting forever.
    await docker(["update", "--restart", "unless-stopped", name]);
    await applyProxy({ app_id: app.id, container: name, port: app.port }, { server: app.server_id });
    update("app", app.id, { container: name, live_port: app.port, stopped: 0, live_config: configOf(app) });
    live = true;
  } finally {
    if (!live) {
      const tail = await docker(["logs", "--tail", "40", name], { merge: true }).catch(() => "");
      if (tail) { log("Last output of the new version:"); raw(tail.endsWith("\n") ? tail : `${tail}\n`); }
      await docker(["rm", "--force", name]).catch(() => {});
      if (stopFirst) {
        log("Starting the old version again");
        await docker(["start", old]).catch((e) => log(`The old version did not start: ${e.message}`));
      } else if (wasRunning) log("The old version keeps running");
    }
  }
  if (old) {
    const drain = wasRunning && !stopFirst ? advancedOf(app).drain_seconds : 0;
    if (drain) { log(`Leaving the old version ${drain} seconds to finish open connections`); await sleep(drain * 1000); }
    log("Removing the old version");
    await stopContainer(app, old).catch(() => {});
    await docker(["rm", "--force", old]).catch((e) => log(`Warning: ${e.message}`));
  }
}

/** Docker Compose replaces the containers itself, so there is a short pause. When the new version fails, the previous files are started again. */
async function rollOutStack(app, image, { log, raw, signal }) {
  const { container, port } = stackInfo(app, image);
  const old = get("SELECT image FROM deployment WHERE app_id = ? AND status = 'live' AND image LIKE 'stack:%' ORDER BY id DESC LIMIT 1", app.id)?.image;
  signal.throwIfAborted();
  let live = false;
  try {
    log("Starting the services");
    await stackUp(app, image, { onOutput: raw, signal });
    // First, as the main service may wait for a backend that needs the database of another app.
    if (app.join_apps) { log("Connecting all services to your other apps"); await connectServices(app, image); }
    await waitHealthy({ ...app, port }, container, { log, signal });
    await connectServices(app);
    for (const r of parseServiceDomains(app.service_domains)) {
      log(`${r.domain} goes to ${r.service}, port ${r.port}`);
      await waitHealthy({ ...app, port: r.port, health_path: "" }, serviceContainer(app, r.service), { log, signal });
    }
    await applyProxy({ app_id: app.id, container, port }, { server: app.server_id });
    update("app", app.id, { container, live_port: port, port, stopped: 0, live_config: configOf({ ...app, port }) });
    live = true;
  } finally {
    if (!live) {
      const tail = await stackLogs(app, 25).catch(() => "");
      if (tail) { log("Last output of the services:"); raw(tail.endsWith("\n") ? tail : `${tail}\n`); }
      if (app.container && old) {
        log("Starting the previous version again");
        await stackUp(app, old).then(() => connectServices(app, old).catch((e) => log(`Warning: ${e.message}`))).then(() => (app.stopped ? stackStop(app) : null)).catch((e) => log(`The previous version did not start: ${e.message}`));
      } else await stackDown(app, false).catch(() => {});
    }
  }
}

const stopContainer = (app, name, seconds = advancedOf(app).stop_seconds) => docker(["stop", "-t", String(seconds), name], { timeout: (seconds + 30) * 1000 });

async function waitHealthy(app, name, { log, signal }) {
  const what = app.health_path ? `http://${name}:${app.port}${app.health_path}` : `port ${app.port}`;
  log(`Waiting up to ${app.health_seconds} seconds for ${what}`);
  const end = Date.now() + app.health_seconds * 1000;
  let last = "no answer", wait = 200;
  while (Date.now() < end) {
    signal.throwIfAborted();
    const state = JSON.parse(await docker(["inspect", "--format", "{{json .State}}", name]));
    if (!state.Running) throw new Error(state.OOMKilled ? "The app ran out of memory while starting" : `The app stopped while starting (exit code ${state.ExitCode})`);
    last = await probe(name, app.port, app.health_path);
    if (last === true) return log("Healthy");
    await sleep(wait);
    wait = Math.min(1000, wait * 1.5);
  }
  throw new Error(`Health check did not pass: ${last}. The app must listen on 0.0.0.0, port ${app.port}`);
}

/** true, or the reason it is not healthy. Runs from the panel, so the image needs no curl or wget. */
async function probe(host, port, healthPath) {
  // Names of containers on another server only mean something there, so its proxy asks.
  if (serverHere()) {
    return docker(["exec", "deckhand-proxy", ...(healthPath ? ["wget", "-q", "-T", "5", "-O", "/dev/null", "-U", "deckhand-health", `http://${host}:${port}${healthPath}`] : ["nc", "-z", "-w", "3", host, String(port)])], { timeout: 20_000 })
      .then(() => true, (e) => (/HTTP\/\S+ (\d+)/.test(e.message) ? `HTTP status ${/HTTP\/\S+ (\d+)/.exec(e.message)[1]} at ${healthPath}` : /refused/i.test(e.message) ? "ECONNREFUSED" : "no answer"));
  }
  return new Promise((resolve) => {
    if (!healthPath) {
      const s = net.connect({ host, port, timeout: 3000 }, () => { s.destroy(); resolve(true); });
      s.on("timeout", () => { s.destroy(); resolve("no answer"); }).on("error", (e) => resolve(e.code ?? e.message));
      return;
    }
    const req = http.get({ host, port, path: healthPath, timeout: 5000, agent: false, headers: { "user-agent": "deckhand-health" } }, (res) => {
      res.destroy();
      resolve(res.statusCode < 400 ? true : `HTTP status ${res.statusCode} at ${healthPath}`);
    });
    req.on("timeout", () => req.destroy(new Error("no answer in 5 seconds"))).on("error", (e) => resolve(e.code ?? e.message));
  });
}

// ---- everything else ----

const refuseBusy = (app) => { if (busy(app.id)) throw new UserError("A deployment of this app is running. Wait for it or cancel it first."); if (locked(app.id)) throw new UserError("A backup or restore of this app is running. Wait for it first."); };

export const stopApp = (app) => onServer(app.server_id, () => stopHere(app));
async function stopHere(app) {
  refuseBusy(app);
  if (!app.container) throw new UserError("This app is not deployed yet");
  update("app", app.id, { stopped: 1 });
  await applyProxy(undefined, { server: app.server_id });
  await (app.type === "compose" ? stackStop(app) : stopContainer(app, app.container));
}

/** Same image, new container: also applies changed settings and variables. */
export function restartApp(app, by) {
  const d = get("SELECT * FROM deployment WHERE app_id = ? AND status = 'live' AND image IS NOT NULL ORDER BY id DESC LIMIT 1", app.id);
  if (!d) throw new UserError("Deploy this app first");
  // The variables are part of a Compose app's files, so these are written anew.
  if (app.type === "compose" && app.live_config !== configOf(app)) return enqueue(app.id, "Restart with changed settings", { by });
  return again(app, d, "Restart", by);
}
export function rollback(app, deploymentId, by) {
  const d = get("SELECT * FROM deployment WHERE id = ? AND app_id = ? AND status = 'live' AND image IS NOT NULL", deploymentId, app.id);
  if (!d) throw new UserError("The image of this deployment is no longer kept");
  return again(app, d, `Rollback to #${d.id}`, by);
}
function again(app, d, reason, by) {
  const id = enqueue(app.id, reason, { image: d.image, rollbackOf: d.id, by });
  update("deployment", id, { commit_sha: d.commit_sha, commit_message: d.commit_message });
  return id;
}

/** What the app prints. */
export const appLogs = (app) => onServer(app.server_id, () => (app.type === "compose" ? stackLogs(app, 300) : docker(["logs", "--tail", "500", "--timestamps", app.container], { merge: true, timeout: 15_000 })));

export const deleteApp = (app, withData) => onServer(app.server_id, () => deleteHere(app, withData));
async function deleteHere(app, withData) {
  refuseBusy(app);
  update("app", app.id, { stopped: 1 }); // going down on purpose
  if (app.type === "compose") {
    await stackDown(app, withData);
    for (const { image } of all("SELECT DISTINCT image FROM deployment WHERE app_id = ? AND image LIKE 'stack:%'", app.id)) await forgetStack(app, stackId(image));
    forgetAllStacks(app);
  }
  const names = (await docker(["ps", "--all", "--filter", `label=deckhand.app=${app.id}`, "--format", "{{.Names}}"])).split("\n").filter(Boolean);
  if (app.container && names.includes(app.container)) await stopContainer(app, app.container).catch(() => {});
  for (const n of names) await docker(["rm", "--force", n]);
  if (withData) deleteBackupsOf(app);
  if (withData) for (const m of splitMounts(app.mounts)) await docker(["volume", "rm", "--force", volumeName(app.name, m)]);
  const images = all("SELECT DISTINCT image FROM deployment WHERE app_id = ? AND image LIKE 'deckhand/%'", app.id);
  for (const { image } of images) await docker(["image", "rm", image]).catch(() => {});
  for (const { id } of all("SELECT id FROM deployment WHERE app_id = ?", app.id)) fs.rmSync(logFile(id), { force: true });
  run("DELETE FROM app WHERE id = ?", app.id);
  await applyProxy(undefined, { server: app.server_id });
}

/** Keeps the live image and the newest few for rollbacks. */
/** How many versions of an app stay available for a rollback. */
export const keepImages = () => Number(setting("keep_images")) || 3;
async function cleanup(app) {
  const kept = new Set(all("SELECT image, MAX(id) AS last FROM deployment WHERE app_id = ? AND status = 'live' AND image IS NOT NULL GROUP BY image ORDER BY last DESC LIMIT ?", app.id, keepImages()).map((d) => d.image));
  // A waiting restart or rollback still needs its image.
  for (const d of all("SELECT image FROM deployment WHERE app_id = ? AND status = 'queued' AND image IS NOT NULL", app.id)) kept.add(d.image);
  for (const { image } of all("SELECT DISTINCT image FROM deployment WHERE app_id = ? AND image IS NOT NULL", app.id)) {
    if (kept.has(image)) continue;
    if (stackId(image)) await forgetStack(app, stackId(image));
    if (image.startsWith("deckhand/")) await docker(["image", "rm", image]).catch(() => {});
    else if (app.type === "image") await forgetPulled(app, image);
    run("UPDATE deployment SET image = NULL WHERE app_id = ? AND image = ?", app.id, image);
  }
  const old = all("SELECT id FROM deployment WHERE app_id = ? AND status NOT IN ('queued', 'running') AND image IS NULL ORDER BY id DESC LIMIT -1 OFFSET ?", app.id, KEEP_DEPLOYMENTS);
  for (const { id } of old) { fs.rmSync(logFile(id), { force: true }); run("DELETE FROM deployment WHERE id = ?", id); }
}

/** A downloaded image may also belong to other programs on the server, like Coolify: only one that nothing uses is removed. */
async function forgetPulled(app, image) {
  if (get("SELECT 1 FROM deployment WHERE app_id <> ? AND image = ?", app.id, image)) return;
  try {
    if ((await docker(["ps", "--all", "--quiet", "--filter", `ancestor=${image}`])).trim()) return;
    await docker(["image", "rm", image]);
  } catch { /* already gone or still needed */ }
}

/** A small disk fills up within a few builds. Better a slower build than one that stops halfway. */
const LOW_DISK = 3e9;
async function makeRoom(log) {
  const free = async () => (serverHere() ? Number((await docker(["run", "--rm", "--network", "none", "--entrypoint", "df", HELPER, "-Pk", "/"], { timeout: 60_000 })).trim().split("\n").at(-1).split(/\s+/)[3]) * 1024 : disk().free);
  const before = await free();
  if (before > LOW_DISK) return;
  log(`Only ${(before / 1e9).toFixed(1)} GB free: removing old build cache`);
  try {
    await docker(["image", "prune", "--force"], { timeout: 300_000 });
    await docker(["builder", "prune", "--all", "--force"], { timeout: 300_000 });
    log(`${((await free()) / 1e9).toFixed(1)} GB free now`);
  } catch (e) { log(`Warning: ${e.message}`); }
}

/** Daily: untagged images and build cache nobody used for a week. Nothing that belongs to a container or a volume. */
export async function pruneDaily() {
  // The time is stored: a panel that restarts every day would otherwise never get here.
  if (Date.now() - Number(setting("pruned") ?? 0) < 86400_000) return;
  setSetting("pruned", String(Date.now()));
  await prune();
}
export async function prune() {
  for (const id of [0, ...all("SELECT id FROM server").map((s) => s.id)]) await onServer(id, pruneHere).catch((e) => console.error("Prune:", e.message));
}
async function pruneHere() {
  if (current) return;
  await docker(["image", "prune", "--force"], { timeout: 600_000 });
  await docker(["builder", "prune", "--force", "--filter", "until=168h"], { timeout: 600_000 });
}

/** After a restart of the panel or the server: finish what was cut off. */
export async function recover() {
  try { await reconcile(); } finally { ready = true; pump(); }
}
async function reconcile() {
  // A build that was cut off leaves its source and variables behind.
  fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 3 });
  const cut = "The panel restarted during this deployment";
  const interrupted = all("SELECT a.* FROM deployment d JOIN app a ON a.id = d.app_id WHERE d.status = 'running' AND a.type = 'compose' AND a.container IS NOT NULL AND a.stopped = 0");
  run("UPDATE deployment SET status = 'failed', error = ?, diagnosis = ?, finished = ? WHERE status = 'running'", cut, JSON.stringify(diagnose(cut)), Date.now());
  await recoverJobs();
  // Half started services go back to the last version that worked.
  for (const a of interrupted) {
    const { image } = get("SELECT image FROM deployment WHERE app_id = ? AND status = 'live' AND image IS NOT NULL ORDER BY id DESC LIMIT 1", a.id) ?? {};
    if (stackId(image)) await onServer(a.server_id, () => stackUp(a, image)).catch((e) => console.error(`${a.name}: ${e.message}`));
  }
  // An unreachable server must not hold up the others.
  await Promise.all([0, ...all("SELECT id FROM server").map((s) => s.id)].map((id) => onServer(id, () => reconcileServer(id)).catch((e) => { if (!id) throw e; console.error(`Server ${id}: ${e.message}`); })));
}
async function reconcileServer(id) {
  const apps = all("SELECT * FROM app WHERE COALESCE(server_id, 0) = ?", id);
  const live = new Set(apps.map((a) => a.container).filter(Boolean));
  const found = (await docker(["ps", "--all", "--filter", "label=deckhand.app", "--format", "{{.Names}}"])).split("\n").filter(Boolean);
  const compose = new Set(apps.filter((a) => a.type === "compose").map((a) => `dh-${a.name}-`));
  for (const n of found) if (!live.has(n) && ![...compose].some((p) => n.startsWith(p) && /-1$/.test(n) && !apps.some((a) => a.type !== "compose" && n === a.container))) await docker(["rm", "--force", n]);
  for (const a of apps) {
    if (a.container && !a.stopped) await docker(["start", a.container]).catch((e) => console.error(`${a.name} did not start: ${e.message}`));
  }
  await applyProxy(undefined, { force: true, server: id }).catch((e) => console.error(e.message));
}

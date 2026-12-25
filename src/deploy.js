import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { all, dataDir, disk, get, insert, logFile, run, update } from "./db.js";
import { docker, exec } from "./exec.js";
import { diagnose } from "./diagnose.js";
import { changed, logged, notice } from "./live.js";
import { expectedEnv, plan } from "./buildplan.js";
import { locked, withApp } from "./lock.js";
import { deleteBackupsOf, recoverJobs } from "./jobs.js";
import { gitLogin } from "./sources.js";
import { applyProxy } from "./proxy.js";
import { UserError, fingerprint, parseEnv, shellQuote, splitMounts, unseal, volumeName } from "./util.js";

const KEEP_IMAGES = 3, KEEP_DEPLOYMENTS = 50, STOP_SECONDS = 30, MAX_LOG = 5_000_000;
const workDir = path.join(dataDir, "work");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const seconds = (since) => `${((Date.now() - since) / 1000).toFixed(1)} s`;
const repoTag = (app) => `deckhand/${app.name}`;
const appById = (id) => get("SELECT * FROM app WHERE id = ?", id);

let current = null; // { id, app_id, abort }
let ready = false, pumping = false, closing = false, idle = Promise.resolve();

/** What a restart applies. The panel compares this with what the running version was started with. */
export const configOf = (app) => fingerprint([unseal(app.env), app.port, app.mounts, app.memory_mb]);
export const busy = (appId) => !!get("SELECT 1 FROM deployment WHERE app_id = ? AND status IN ('queued', 'running')", appId);

/** Adds a deployment. One that still waits for the same app is replaced: only the newest matters. */
export function enqueue(appId, reason, { image = null, rollbackOf = null, fresh = false } = {}) {
  run("UPDATE deployment SET status = 'cancelled', error = 'Replaced by a newer deployment', finished = ? WHERE app_id = ? AND status = 'queued'", Date.now(), appId);
  const id = insert("deployment", { app_id: appId, reason, image, rollback_of: rollbackOf, fresh: fresh ? 1 : 0, created: Date.now() });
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
    while (!closing && (d = get("SELECT * FROM deployment WHERE status = 'queued' ORDER BY id LIMIT 1"))) await deploy(d);
  })().catch((e) => console.error("Deployment queue:", e)).finally(() => { pumping = false; });
}

export async function shutdown() {
  closing = true;
  current?.abort.abort();
  await Promise.race([idle, sleep(15_000)]);
}

async function deploy(d) {
  const abort = new AbortController();
  current = { id: d.id, app_id: d.app_id, abort };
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
    const env = parseEnv(unseal(app.env));
    const image = await prepareImage(app, d, env, { log, raw, signal: abort.signal });
    if (locked(app.id)) log("Waiting for a backup or restore to finish");
    await withApp(app.id, () => rollOut(app, d, image, env, { log, raw, signal: abort.signal }));
    update("deployment", d.id, { status: "live", finished: Date.now() });
    log(`Live after ${seconds(started)}.`);
    notice({ kind: "ok", text: `${app.name} is live`, link: `#/deployment/${d.id}` });
  } catch (e) {
    const cancelled = abort.signal.aborted;
    log(cancelled ? "Cancelled." : `Failed: ${e.message}`);
    const why = cancelled ? null : diagnose(e.message, fs.readFileSync(file, "utf8"));
    update("deployment", d.id, { status: cancelled ? "cancelled" : "failed", error: cancelled ? null : e.message.slice(0, 1000),
      diagnosis: why && JSON.stringify(why), finished: Date.now() });
    if (why) notice({ kind: "bad", text: `${app.name} failed: ${why.title}`, link: `#/deployment/${d.id}` });
  }
  current = null;
  changed();
  await cleanup(app).catch((e) => console.error("Cleanup:", e.message));
  changed();
}

// ---- image ----

async function prepareImage(app, d, env, { log, raw, signal }) {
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

  fs.mkdirSync(workDir, { recursive: true, mode: 0o700 });
  const work = fs.mkdtempSync(path.join(workDir, "build-"));
  try {
    const src = path.join(work, "src");
    log(`Fetching ${app.repo} (${app.branch})`);
    await exec("git", ["clone", "--depth", "1", "--single-branch", "--branch", app.branch, "--", app.repo, src], { env: gitEnv(app), onOutput: raw, signal, timeout: 10 * 60_000 });
    const [sha, message] = (await exec("git", ["-C", src, "log", "-1", "--format=%H%n%s"])).split("\n");
    update("deployment", d.id, { commit_sha: sha, commit_message: message.slice(0, 200) });
    log(`Commit ${sha.slice(0, 7)}: ${message}`);

    const root = fs.realpathSync(src);
    const dir = path.join(root, app.base_dir);
    if (!fs.existsSync(dir)) throw new UserError(`The folder ${app.base_dir} was not found in the repository`);
    const real = fs.realpathSync(dir);
    if (real !== root && !real.startsWith(root + path.sep)) throw new UserError("The folder points outside the repository");

    update("app", app.id, { expected_env: JSON.stringify(expectedEnv(real)) });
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
      if (!fs.existsSync(path.join(real, ".dockerignore"))) fs.writeFileSync(path.join(real, ".dockerignore"), ".git\n**/node_modules\n.next\n.env*\n");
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

/** The token goes through the environment: not in the address, the process list or the log. */
function gitEnv(app) {
  const env = { GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: process.env.GIT_ALLOW_PROTOCOL || "https" };
  const login = gitLogin(app);
  if (login) {
    Object.assign(env, {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: `http.${new URL(app.repo).origin}/.extraHeader`,
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(login).toString("base64")}`,
    });
  }
  return env;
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
      await stopContainer(old);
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
    await applyProxy({ app_id: app.id, container: name, port: app.port });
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
    log("Removing the old version");
    await stopContainer(old).catch(() => {});
    await docker(["rm", "--force", old]).catch((e) => log(`Warning: ${e.message}`));
  }
}

const stopContainer = (name) => docker(["stop", "-t", String(STOP_SECONDS), name], { timeout: (STOP_SECONDS + 30) * 1000 });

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
function probe(host, port, healthPath) {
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

export async function stopApp(app) {
  refuseBusy(app);
  if (!app.container) throw new UserError("This app is not deployed yet");
  update("app", app.id, { stopped: 1 });
  await applyProxy();
  await stopContainer(app.container);
}

/** Same image, new container: also applies changed settings and variables. */
export function restartApp(app) {
  const d = get("SELECT * FROM deployment WHERE app_id = ? AND status = 'live' AND image IS NOT NULL ORDER BY id DESC LIMIT 1", app.id);
  if (!d) throw new UserError("Deploy this app first");
  return again(app, d, "Restart");
}
export function rollback(app, deploymentId) {
  const d = get("SELECT * FROM deployment WHERE id = ? AND app_id = ? AND status = 'live' AND image IS NOT NULL", deploymentId, app.id);
  if (!d) throw new UserError("The image of this deployment is no longer kept");
  return again(app, d, `Rollback to #${d.id}`);
}
function again(app, d, reason) {
  const id = enqueue(app.id, reason, { image: d.image, rollbackOf: d.id });
  update("deployment", id, { commit_sha: d.commit_sha, commit_message: d.commit_message });
  return id;
}

export async function deleteApp(app, withData) {
  refuseBusy(app);
  update("app", app.id, { stopped: 1 }); // going down on purpose
  const names = (await docker(["ps", "--all", "--filter", `label=deckhand.app=${app.id}`, "--format", "{{.Names}}"])).split("\n").filter(Boolean);
  if (app.container && names.includes(app.container)) await stopContainer(app.container).catch(() => {});
  for (const n of names) await docker(["rm", "--force", n]);
  if (withData) deleteBackupsOf(app);
  if (withData) for (const m of splitMounts(app.mounts)) await docker(["volume", "rm", "--force", volumeName(app.name, m)]);
  const images = all("SELECT DISTINCT image FROM deployment WHERE app_id = ? AND image LIKE 'deckhand/%'", app.id);
  for (const { image } of images) await docker(["image", "rm", image]).catch(() => {});
  for (const { id } of all("SELECT id FROM deployment WHERE app_id = ?", app.id)) fs.rmSync(logFile(id), { force: true });
  run("DELETE FROM app WHERE id = ?", app.id);
  await applyProxy();
}

/** Keeps the live image and the newest few for rollbacks. */
async function cleanup(app) {
  const kept = new Set(all("SELECT image, MAX(id) AS last FROM deployment WHERE app_id = ? AND status = 'live' AND image IS NOT NULL GROUP BY image ORDER BY last DESC LIMIT ?", app.id, KEEP_IMAGES).map((d) => d.image));
  // A waiting restart or rollback still needs its image.
  for (const d of all("SELECT image FROM deployment WHERE app_id = ? AND status = 'queued' AND image IS NOT NULL", app.id)) kept.add(d.image);
  for (const { image } of all("SELECT DISTINCT image FROM deployment WHERE app_id = ? AND image IS NOT NULL", app.id)) {
    if (kept.has(image)) continue;
    if (image.startsWith("deckhand/")) await docker(["image", "rm", image]).catch(() => {});
    run("UPDATE deployment SET image = NULL WHERE app_id = ? AND image = ?", app.id, image);
  }
  const old = all("SELECT id FROM deployment WHERE app_id = ? AND status NOT IN ('queued', 'running') AND image IS NULL ORDER BY id DESC LIMIT -1 OFFSET ?", app.id, KEEP_DEPLOYMENTS);
  for (const { id } of old) { fs.rmSync(logFile(id), { force: true }); run("DELETE FROM deployment WHERE id = ?", id); }
}

/** A small disk fills up within a few builds. Better a slower build than one that stops halfway. */
const LOW_DISK = 3e9;
async function makeRoom(log) {
  const before = disk().free;
  if (before > LOW_DISK) return;
  log(`Only ${(before / 1e9).toFixed(1)} GB free: removing old build cache`);
  try {
    await docker(["image", "prune", "--force"], { timeout: 300_000 });
    await docker(["builder", "prune", "--all", "--force"], { timeout: 300_000 });
    log(`${(disk().free / 1e9).toFixed(1)} GB free now`);
  } catch (e) { log(`Warning: ${e.message}`); }
}

/** Daily: untagged images and build cache nobody used for a week. Nothing that belongs to a container or a volume. */
export async function prune() {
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
  run("UPDATE deployment SET status = 'failed', error = ?, diagnosis = ?, finished = ? WHERE status = 'running'", cut, JSON.stringify(diagnose(cut)), Date.now());
  await recoverJobs();
  const apps = all("SELECT * FROM app");
  const live = new Set(apps.map((a) => a.container).filter(Boolean));
  const found = (await docker(["ps", "--all", "--filter", "label=deckhand.app", "--format", "{{.Names}}"])).split("\n").filter(Boolean);
  for (const n of found) if (!live.has(n)) await docker(["rm", "--force", n]);
  for (const a of apps) {
    if (a.container && !a.stopped) await docker(["start", a.container]).catch((e) => console.error(`${a.name} did not start: ${e.message}`));
  }
  await applyProxy(undefined, { force: true }).catch((e) => console.error(e.message));
}

// Backups, restores and commands: by hand or on a schedule.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { pipeline } from "node:stream/promises";
import { all, dataDir, get, insert, run, setSetting, setting, update } from "./db.js";
import { due, parseCron } from "./cron.js";
import { docker, dockerPipe } from "./exec.js";
import { changed, notice } from "./live.js";
import { locked, withApp } from "./lock.js";
import * as s3 from "./s3.js";
import { backupStack, restoreStack, stackBackupKind } from "./stackbackup.js";
import { HELPER, liveStack, stackContainers, stackServices, stackUp } from "./stack.js";
import { serviceContainer } from "./proxy.js";
import { onServer } from "./where.js";
import { UserError, called, seal, splitMounts, unseal } from "./util.js";

const PG = 'export PGUSER="${POSTGRES_USER:-postgres}"; export PGDATABASE="${POSTGRES_DB:-$PGUSER}"; ';
const MY = 'export MYSQL_PWD="${MARIADB_PASSWORD:-${MYSQL_PASSWORD:-${MARIADB_ROOT_PASSWORD:-$MYSQL_ROOT_PASSWORD}}}"; u="${MARIADB_USER:-${MYSQL_USER:-root}}"; d="${MARIADB_DATABASE:-$MYSQL_DATABASE}"; ';

/** How the data of this app is copied. Databases by their own tool, everything else as files. */
export const backupKind = (app) => (app.type === "compose" ? stackBackupKind(app, kindOf) : kindOf(app.type === "image" ? app.image : "", app.mounts));
function kindOf(name, mounts) {
  const image = name.split("@")[0].split("/").at(-1).split(":")[0];
  if (/^(postgres|postgis|pgvector)$/.test(image)) return { title: "PostgreSQL dump", ext: "dump", dump: `${PG}exec pg_dump --format=custom`, restore: `${PG}exec pg_restore --clean --if-exists --no-owner --exit-on-error --single-transaction --dbname="$PGDATABASE"` };
  if (/^(mysql|mariadb)$/.test(image)) return { title: "MySQL dump", ext: "sql.gz", gzip: true, dump: `${MY}if command -v mariadb-dump >/dev/null; then t=mariadb-dump; else t=mysqldump; fi; exec $t --single-transaction --quick --no-tablespaces -u "$u" "$d"`, restore: `${MY}if command -v mariadb >/dev/null; then t=mariadb; else t=mysql; fi; exec $t -u "$u" "$d"` };
  // Redis writes its file only now and then.
  const before = /^(redis|valkey)$/.test(image) ? 'export REDISCLI_AUTH="$REDIS_PASSWORD"; if command -v redis-cli >/dev/null; then redis-cli SAVE; else valkey-cli SAVE; fi' : null;
  return mounts ? { before, title: "Copy of the persistent folders", ext: "tar.gz", files: true } : null;
}

export const storage = () => { const s = setting("storage"); return s ? JSON.parse(unseal(s)) : null; };
export async function saveStorage(body) {
  const old = storage();
  const s = s3.cleanStorage({ ...body, secret: body.secret || old?.secret });
  const probe = path.join(dataDir, `probe-${process.pid}`);
  fs.writeFileSync(probe, "Deckhand");
  try { await s3.upload(s, "deckhand-test", probe); await s3.remove(s, "deckhand-test"); } catch (e) { throw new UserError(e.message); } finally { fs.rmSync(probe, { force: true }); }
  setSetting("storage", seal(JSON.stringify(s)));
}
export const zone = () => setting("zone") ?? "UTC";

const fileOf = (r) => path.join(dataDir, "backups", String(r.app_id), path.basename(r.file));
const started = (app, kind, extra) => { const id = insert("job", { app_id: app.id, kind, status: "running", created: Date.now(), ...extra }); changed(); return id; };
const finish = (id, values) => { update("job", id, { finished: Date.now(), ...values }); changed(); };
const running = (app) => { if (!app.container || app.stopped) throw new UserError("The app must be running for this"); return app.container; };
const fresh = (app) => get("SELECT * FROM app WHERE id = ?", app.id) ?? (() => { throw new UserError("The app was deleted"); })();

/** Returns the job's number at once; the work goes on. */
export function backup(app, schedule = null) {
  if (!backupKind(app)) throw new UserError("This app has no data that is kept, so there is nothing to back up");
  const id = started(app, "backup", { schedule_id: schedule?.id ?? null });
  const done = onServer(app.server_id, () => withApp(app.id, () => copy(fresh(app), id))).then(async (file) => {
    if (schedule) await thin(schedule);
    notice({ kind: "ok", text: `Backup of ${called(app)} finished`, link: `#/app/${app.id}/backups` });
    return file;
  }, (e) => { finish(id, { status: "failed", output: e.message.slice(0, 2000) }); notice({ kind: "bad", text: `Backup of ${called(app)} failed: ${e.message.split("\n")[0]}`, link: `#/app/${app.id}/backups` }); throw e; });
  done.catch(() => {});
  return { id, done };
}

async function copy(app, id) {
  const kind = backupKind(app);
  const file = `${app.name}-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}-${id}.${kind.ext}`;
  const full = path.join(dataDir, "backups", String(app.id), file);
  fs.mkdirSync(path.dirname(full), { recursive: true, mode: 0o700 });
  let output = "";
  try {
    if (kind.stack) output = await backupStack(app, kind.stack, full);
    else if (kind.files) {
      if (!app.container) throw new UserError("Deploy this app first");
      // Frozen for the moment of the copy, so that the files fit together. Embedded databases need this.
      const freeze = !app.stopped;
      if (freeze && kind.before && !/OK/.test(await docker(["exec", app.container, "sh", "-c", kind.before], { timeout: 600_000 }).catch(() => ""))) output = "Redis did not write its data first, so the newest changes may be missing. ";
      if (freeze) await docker(["pause", app.container]);
      try {
        await dockerPipe(["run", "--rm", "--network", "none", "--volumes-from", `${app.container}:ro`, "--entrypoint", "tar", HELPER, "-czf", "-", "-C", "/", ...splitMounts(app.mounts).map((m) => m.slice(1))], { output: full });
      } finally { if (freeze) await docker(["unpause", app.container]); }
    } else await dockerPipe(["exec", running(app), "sh", "-c", kind.dump], { output: full, gzip: kind.gzip });
    const { size } = fs.statSync(full);
    if (size < 25) throw new Error("The backup came out empty");
    let remote = null;
    const s = storage();
    if (s) {
      const name = `deckhand/${app.name}/${file}`;
      try { await s3.upload(s, name, full); remote = name; } catch (e) {
        output += `Kept on this server only. ${e.message}`;
        notice({ kind: "bad", text: `Backup of ${called(app)} was not uploaded: ${e.message}`, link: `#/app/${app.id}/backups` });
      }
    }
    finish(id, { status: "done", file, size, remote, output });
    return file;
  } catch (e) { fs.rmSync(full, { force: true }); throw e; }
}

/** Only backups of the schedule itself; the ones made by hand stay until they are deleted. */
async function thin(schedule) {
  for (const r of all("SELECT * FROM job WHERE schedule_id = ? AND kind = 'backup' AND status = 'done' ORDER BY id DESC LIMIT -1 OFFSET ?", schedule.id, schedule.keep)) await deleteBackup(r).catch((e) => console.error("Old backup:", e.message));
}
export async function deleteBackup(r) {
  if (r.status === "running") throw new UserError("Still running");
  const s = storage();
  if (r.remote && s) await s3.remove(s, r.remote);
  if (r.file) fs.rmSync(fileOf(r), { force: true });
  run("DELETE FROM job WHERE id = ?", r.id);
}

export async function backupFile(r) {
  if (r?.kind !== "backup" || r.status !== "done") throw new UserError("Backup not found");
  const file = fileOf(r);
  if (!fs.existsSync(file)) {
    const s = storage();
    if (!r.remote || !s) throw new UserError("The file is no longer there");
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    await s3.download(s, r.remote, `${file}.part`);
    fs.renameSync(`${file}.part`, file);
  }
  return file;
}

/** The present data is saved first, so a wrong restore can be undone. */
export function restore(app, r) {
  if (r.app_id !== app.id) throw new UserError("This backup belongs to another app");
  const kind = backupKind(app);
  if (!kind || !r.file?.endsWith(`.${kind.ext}`)) throw new UserError("This backup is of another kind than the app's data now");
  if (locked(app.id)) throw new UserError("Another backup or deployment is running");
  running(app);
  const id = started(app, "restore", { file: r.file });
  onServer(app.server_id, () => withApp(app.id, async () => {
    const file = await backupFile(r);
    // Damaged archives are found before anything is touched.
    if (/gz$/.test(file)) await pipeline(fs.createReadStream(file), zlib.createGunzip(), async (parts) => { for await (const _ of parts); });
    if (kind.stack) await restoreStack(fresh(app), backupKind(fresh(app))?.stack, file, { onlyCheck: true });
    const now = fresh(app), saved = started(now, "backup", {});
    try { await copy(now, saved); } catch (e) { finish(saved, { status: "failed", output: e.message }); throw new Error(`Nothing was changed: the present data could not be saved first. ${e.message}`); }
    if (kind.stack) await restoreStack(now, backupKind(now)?.stack, file);
    else if (kind.files) {
      const mounts = splitMounts(now.mounts);
      await docker(["stop", "-t", "30", now.container], { timeout: 60_000 });
      try {
        await dockerPipe(["run", "--rm", "--interactive", "--network", "none", "--volumes-from", now.container, "--entrypoint", "sh", HELPER, "-c", 'for m in "$@"; do find "$m" -mindepth 1 -delete || exit 1; done; exec tar -xzf - -C /', "restore", ...mounts], { input: file });
      } finally { await docker(["start", now.container]); }
    } else await dockerPipe(["exec", "--interactive", running(now), "sh", "-c", kind.restore], { input: file, gunzip: kind.gzip });
  })).then(() => { finish(id, { status: "done" }); notice({ kind: "ok", text: `${called(app)} was restored from ${r.file}`, link: `#/app/${app.id}/backups` }); },
    (e) => { finish(id, { status: "failed", output: e.message.slice(0, 2000) }); notice({ kind: "bad", text: `Restoring ${called(app)} failed: ${e.message.split("\n")[0]}`, link: `#/app/${app.id}/backups` }); });
  return id;
}

// ---- commands ----
/** One of a Compose app's services; empty for the one with the domain. */
function serviceOf(app, name) {
  const service = String(name ?? "");
  if (service && !stackServices(app).some((s) => s.name === service)) throw new UserError(`The app has no service ${service.slice(0, 60)}`);
  return service;
}
export function command(app, text, schedule = null, name = "") {
  const cmd = String(text ?? "").trim();
  if (!cmd || cmd.length > 4000) throw new UserError("Enter a command");
  const main = running(app), service = serviceOf(app, name), container = service ? serviceContainer(app, service) : main;
  const id = started(app, "command", { schedule_id: schedule?.id ?? null, command: cmd, service });
  let output = "";
  onServer(app.server_id, () => docker(["exec", container, "sh", "-c", cmd], { timeout: 30 * 60_000, onOutput: (s) => { output = (output + s).slice(-60_000); } })).then(
    () => finish(id, { status: "done", output }),
    (e) => { finish(id, { status: "failed", output: `${output}${output ? "\n" : ""}${e.code ? `Exit code ${e.code}` : e.message}` }); if (schedule) notice({ kind: "bad", text: `Task ${schedule.name} of ${called(app)} failed`, link: `#/app/${app.id}/tasks` }); });
  return id;
}

// ---- schedules ----
export function saveSchedule(app, b) {
  const kind = b.kind === "backup" ? "backup" : "command", name = String(b.name ?? "").trim() || (kind === "backup" ? "Backup" : "");
  if (!name || name.length > 60) throw new UserError("Give the task a name of up to 60 characters");
  const cron = parseCron(b.cron).source, cmd = kind === "command" ? String(b.command ?? "").trim() : "";
  if (kind === "command" && (!cmd || cmd.length > 4000)) throw new UserError("Enter a command");
  if (kind === "backup" && !backupKind(app)) throw new UserError("This app has no data that is kept, so there is nothing to back up");
  const keep = Number(b.keep || 7);
  if (!Number.isInteger(keep) || keep < 1 || keep > 1000) throw new UserError("Keep between 1 and 1000 backups");
  return insert("schedule", { app_id: app.id, kind, name, cron, command: cmd, keep, enabled: 1, service: kind === "command" ? serviceOf(app, b.service) : "" });
}

export function runDue(now = new Date()) {
  for (const s of all("SELECT * FROM schedule WHERE enabled = 1")) {
    if (!due(parseCron(s.cron), now, zone())) continue;
    const app = get("SELECT * FROM app WHERE id = ?", s.app_id);
    // The previous run still goes on, or the app was stopped on purpose.
    if (get("SELECT 1 FROM job WHERE schedule_id = ? AND status = 'running'", s.id) || app.stopped || !app.container) continue;
    try { if (s.kind === "backup") backup(app, s); else command(app, s.command, s, s.service); } catch (e) { notice({ kind: "bad", text: `${s.name} of ${called(app)}: ${e.message}`, link: `#/app/${app.id}` }); }
  }
  // Long histories of commands are cut; backups follow their own rule.
  run("DELETE FROM job WHERE kind <> 'backup' AND status <> 'running' AND created < ?", now.getTime() - 30 * 86400_000);
}
let last = 0;
export function startSchedules() {
  const next = () => setTimeout(() => { next(); const minute = Math.round(Date.now() / 60_000); if (minute === last) return; last = minute; try { runDue(new Date(minute * 60_000)); } catch (e) { console.error("Schedules:", e); } }, 60_000 - (Date.now() % 60_000)).unref();
  next();
}

/** After a restart: nothing runs any more, and no container may stay frozen. */
export async function recoverJobs() {
  const cut = all("SELECT * FROM job WHERE status = 'running'");
  run("UPDATE job SET status = 'failed', output = CASE kind WHEN 'restore' THEN 'The panel restarted during this. The data may be incomplete: restore again.' ELSE 'The panel restarted during this' END, finished = ? WHERE status = 'running'", Date.now());
  for (const { app_id, kind } of cut) {
    const a = get("SELECT * FROM app WHERE id = ?", app_id);
    if (a?.type === "compose" && a.container && !a.stopped) {
      await onServer(a.server_id, async () => {
        for (const c of await stackContainers(a)) if (c.state === "paused") await docker(["unpause", c.name], { timeout: 20_000 });
        // A restore stops the services that use the data.
        if (kind === "restore" && liveStack(a)) await stackUp(a, liveStack(a));
      }).catch((e) => console.error(`${a.name}: ${e.message}`));
      continue;
    }
    if (a?.container) await onServer(a.server_id, () => docker(["unpause", a.container], { timeout: 20_000 })).catch(() => {});
  }
}
export const deleteBackupsOf = (app) => fs.rmSync(path.join(dataDir, "backups", String(app.id)), { recursive: true, force: true });

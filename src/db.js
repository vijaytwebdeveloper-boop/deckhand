import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";

export const dataDir = path.resolve(process.env.DATA_DIR || "data");
/** The fuller of two disks: the one with the panel's data, and the one Docker keeps this container (and all images) on. */
export function disk() {
  return [dataDir, "/"].map((p) => fs.statfsSync(p)).map((d) => ({ free: d.bavail * d.bsize, total: d.blocks * d.bsize })).sort((a, b) => a.free - b.free)[0];
}
fs.mkdirSync(path.join(dataDir, "logs"), { recursive: true, mode: 0o700 });
fs.chmodSync(dataDir, 0o700);

export const db = new DatabaseSync(path.join(dataDir, "deckhand.db"));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS setting (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS session (id TEXT PRIMARY KEY, expires INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS app (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE, type TEXT NOT NULL,
    repo TEXT NOT NULL, branch TEXT NOT NULL, base_dir TEXT NOT NULL, dockerfile TEXT NOT NULL, image TEXT NOT NULL,
    port INTEGER NOT NULL, domains TEXT NOT NULL, health_path TEXT NOT NULL, health_seconds INTEGER NOT NULL,
    memory_mb INTEGER NOT NULL, mounts TEXT NOT NULL,
    env TEXT NOT NULL DEFAULT '', git_token TEXT NOT NULL DEFAULT '', hook_secret TEXT NOT NULL,
    auto_deploy INTEGER NOT NULL DEFAULT 1,
    container TEXT, live_port INTEGER, stopped INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS deployment (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    app_id INTEGER NOT NULL REFERENCES app(id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'queued', reason TEXT NOT NULL,
    commit_sha TEXT, commit_message TEXT, image TEXT, rollback_of INTEGER, error TEXT,
    created INTEGER NOT NULL, started INTEGER, finished INTEGER
  );
  CREATE TABLE IF NOT EXISTS source (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, url TEXT NOT NULL, token TEXT NOT NULL,
    account TEXT NOT NULL, expires INTEGER, error TEXT NOT NULL DEFAULT '', checked INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS schedule (
    id INTEGER PRIMARY KEY AUTOINCREMENT, app_id INTEGER NOT NULL REFERENCES app(id) ON DELETE CASCADE,
    kind TEXT NOT NULL, name TEXT NOT NULL, cron TEXT NOT NULL, command TEXT NOT NULL, keep INTEGER NOT NULL, enabled INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS job (
    id INTEGER PRIMARY KEY AUTOINCREMENT, app_id INTEGER NOT NULL REFERENCES app(id) ON DELETE CASCADE,
    schedule_id INTEGER REFERENCES schedule(id) ON DELETE SET NULL,
    kind TEXT NOT NULL, status TEXT NOT NULL, command TEXT, output TEXT, file TEXT, size INTEGER, remote TEXT,
    created INTEGER NOT NULL, finished INTEGER
  );
  CREATE INDEX IF NOT EXISTS job_app ON job(app_id, id);
  CREATE TABLE IF NOT EXISTS channel (
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, config TEXT NOT NULL,
    success INTEGER NOT NULL, enabled INTEGER NOT NULL, error TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS user (
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, role TEXT NOT NULL, password TEXT NOT NULL, created INTEGER NOT NULL, seen INTEGER
  );
  CREATE TABLE IF NOT EXISTS server (
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, host TEXT NOT NULL, user TEXT NOT NULL, port INTEGER NOT NULL, error TEXT NOT NULL, checked INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS metric (
    server INTEGER NOT NULL, at INTEGER NOT NULL, cpu REAL NOT NULL, memory INTEGER NOT NULL, memory_total INTEGER NOT NULL,
    disk INTEGER NOT NULL, disk_total INTEGER NOT NULL, load REAL NOT NULL, PRIMARY KEY (server, at)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS traffic (
    app_id INTEGER NOT NULL REFERENCES app(id) ON DELETE CASCADE, hour INTEGER NOT NULL, path TEXT NOT NULL, requests INTEGER NOT NULL, bytes INTEGER NOT NULL,
    s2 INTEGER NOT NULL, s3 INTEGER NOT NULL, s4 INTEGER NOT NULL, s5 INTEGER NOT NULL, times TEXT NOT NULL, PRIMARY KEY (app_id, hour, path)
  ) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS visitor (app_id INTEGER NOT NULL REFERENCES app(id) ON DELETE CASCADE, hour INTEGER NOT NULL, who TEXT NOT NULL, PRIMARY KEY (app_id, hour, who)) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS deployment_app ON deployment(app_id, id);
`);

// Columns added after the first version.
for (const [table, column, type] of [
  ["app", "source_id", "INTEGER"], ["app", "live_config", "TEXT"], ["app", "expected_env", "TEXT NOT NULL DEFAULT '[]'"],
  ["app", "server_id", "INTEGER"], ["app", "advanced", "TEXT NOT NULL DEFAULT '{}'"], ["app", "redirect", "INTEGER NOT NULL DEFAULT 0"], ["app", "join_apps", "INTEGER NOT NULL DEFAULT 0"], ["app", "body_mb", "INTEGER NOT NULL DEFAULT 0"], ["app", "env_scope", "TEXT NOT NULL DEFAULT '{}'"], ["session", "user_id", "INTEGER"], ["deployment", "by", "TEXT"],
  ...["compose_file", "service", "service_domains", "ga_id", "auth_user", "auth_hash", "caddy_extra", "build_command", "start_command", "publish_dir", "seen_sha", "hook_url", "ga_tag", "ga_property", "ga_on", "ga_error", "title"].map((c) => ["app", c, "TEXT NOT NULL DEFAULT ''"]),
  ["job", "service", "TEXT NOT NULL DEFAULT ''"], ["schedule", "service", "TEXT NOT NULL DEFAULT ''"], ["deployment", "build_key", "TEXT"], ["deployment", "fresh", "INTEGER NOT NULL DEFAULT 0"], ["deployment", "diagnosis", "TEXT"],
]) {
  if (!db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
}

const cache = new Map();
const stmt = (sql) => cache.get(sql) ?? cache.set(sql, db.prepare(sql)).get(sql);
export const all = (sql, ...p) => stmt(sql).all(...p);
export const get = (sql, ...p) => stmt(sql).get(...p);
export const run = (sql, ...p) => stmt(sql).run(...p);

export function update(table, id, values) {
  const keys = Object.keys(values);
  run(`UPDATE ${table} SET ${keys.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`, ...Object.values(values), id);
}
export function insert(table, values) {
  const keys = Object.keys(values);
  const r = run(`INSERT INTO ${table} (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`, ...Object.values(values));
  return Number(r.lastInsertRowid);
}
export const setting = (key) => get("SELECT value FROM setting WHERE key = ?", key)?.value;
export const setSetting = (key, value) =>
  run("INSERT INTO setting (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value);
export const logFile = (deploymentId) => path.join(dataDir, "logs", `${deploymentId}.log`);

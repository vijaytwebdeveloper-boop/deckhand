import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";

export const dataDir = path.resolve(process.env.DATA_DIR || "data");
fs.mkdirSync(path.join(dataDir, "logs"), { recursive: true, mode: 0o700 });

const db = new DatabaseSync(path.join(dataDir, "deckhand.db"));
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
  CREATE INDEX IF NOT EXISTS deployment_app ON deployment(app_id, id);
`);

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

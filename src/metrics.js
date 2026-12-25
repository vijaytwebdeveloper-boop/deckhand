// How busy each server is: one line per minute in the database, nothing kept in memory and nothing installed on the servers.
import fs from "node:fs";
import { all, disk, get, run } from "./db.js";
import { exec } from "./exec.js";

const KEEP = 30 * 86400_000, POINTS = 120;
const kb = (text, name) => Number(new RegExp(`^${name}:\\s+(\\d+)`, "m").exec(text)?.[1] ?? NaN) * 1024;

/** The contents of /proc/stat, meminfo, loadavg and uptime. CPU is counted since the start; only the difference of two readings says something. */
export function parse(text) {
  const t = /^cpu\s+(.+)$/m.exec(text)[1].trim().split(/\s+/).slice(0, 8).map(Number), all = t.reduce((a, b) => a + b, 0);
  const total = kb(text, "MemTotal"), [, load, uptime] = /^(\d+\.\d+) \d+\.\d+ \d+\.\d+ \d+\/\d+ \d+\s+(\d+)/m.exec(text);
  const r = { ticks: all, idle: t[3] + (t[4] || 0), cpus: text.match(/^cpu\d+/gm)?.length || 1, memory: total - kb(text, "MemAvailable"), memory_total: total, load: Number(load), uptime: Number(uptime) };
  // Several disks may be listed: the fullest one matters.
  const d = [...text.matchAll(/^\S+\s+(\d+)\s+(\d+)\s+(\d+)\s+\d+%\s/gm)].map((m) => ({ disk: Number(m[2]) * 1024, disk_total: (Number(m[2]) + Number(m[3])) * 1024 })).sort((a, b) => b.disk / b.disk_total - a.disk / a.disk_total)[0];
  if (!Number.isFinite(r.memory)) throw new Error("The server did not report its memory");
  return { ...r, ...d };
}

const FILES = ["/proc/stat", "/proc/meminfo", "/proc/loadavg", "/proc/uptime"];
async function read(server) {
  if (!server) {
    // Inside a container these files still describe the whole server.
    const d = disk();
    return { ...parse(FILES.map((f) => fs.readFileSync(f, "utf8")).join("")), disk: d.total - d.free, disk_total: d.total };
  }
  const s = get("SELECT * FROM server WHERE id = ?", server);
  // The same shared connection that Docker uses.
  return parse(await exec("ssh", ["-p", String(s.port), "-l", s.user, "--", s.host, `cat ${FILES.join(" ")}; df -kP / /var/lib/docker 2>/dev/null; true`], { timeout: 20_000 }));
}
const cpu = (a, b) => (b.ticks > a.ticks ? Math.min(100, Math.max(0, 100 * (1 - (b.idle - a.idle) / (b.ticks - a.ticks)))) : null);

const last = new Map(); // server -> the reading before, for the difference
async function sample(server) {
  const now = await read(server), before = last.get(server);
  last.set(server, now);
  const used = before && cpu(before, now);
  if (used == null) return;
  run("INSERT OR REPLACE INTO metric (server, at, cpu, memory, memory_total, disk, disk_total, load) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", server, Date.now(), used, now.memory, now.memory_total, now.disk ?? 0, now.disk_total ?? 0, now.load);
}
export async function collect() {
  const servers = [0, ...all("SELECT id FROM server").map((s) => s.id)];
  for (const id of last.keys()) if (!servers.includes(id)) last.delete(id);
  // A server that does not answer leaves a gap; the Servers page says why.
  await Promise.all(servers.map((id) => sample(id).catch(() => last.delete(id))));
}
export function startMetrics() {
  let turn = 0;
  const tick = () => { collect().catch((e) => console.error("Metrics:", e.message)); if (turn++ % 60 === 0) run("DELETE FROM metric WHERE at < ? OR (server <> 0 AND server NOT IN (SELECT id FROM server))", Date.now() - KEEP); };
  tick();
  setTimeout(tick, 5000).unref();
  setInterval(tick, 60_000).unref();
}

const live = new Map(); // server -> { at, raw, shown }; many open pages cause one reading
function now(server) {
  const l = live.get(server);
  if (l && Date.now() - l.at < 4000) return l.shown;
  const before = l && Date.now() - l.at < 60_000 ? l.raw : last.get(server), entry = { at: Date.now(), raw: before };
  entry.shown = read(server).then((raw) => {
    entry.raw = raw;
    const { ticks, idle, ...rest } = raw;
    return { ...rest, cpu: before ? cpu(before, raw) : null };
  }).catch(() => null);
  live.set(server, entry);
  return entry.shown;
}

/** At most 120 points: the average of each stretch of time, and the highest CPU in it. */
export async function metrics(server, minutes) {
  const span = [30, 60, 720, 1440, 10080, 43200].includes(minutes) ? minutes : 60, step = Math.max(60_000, (span * 60_000) / POINTS), to = Date.now(), from = to - span * 60_000;
  return {
    from, to, step, now: await now(server),
    points: all("SELECT CAST(AVG(at) AS INTEGER) AS at, AVG(cpu) AS cpu, MAX(cpu) AS peak, 100.0 * AVG(memory) / MAX(memory_total) AS memory, 100.0 * AVG(disk) / NULLIF(MAX(disk_total), 0) AS disk, AVG(load) AS load FROM metric WHERE server = ? AND at >= ? GROUP BY CAST(at / ? AS INTEGER) ORDER BY at", server, from, step),
  };
}

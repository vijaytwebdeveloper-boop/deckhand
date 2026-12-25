// How busy each server is: one line per minute in the database, nothing kept in memory and nothing installed on the servers.
import fs from "node:fs";
import { all, disk, get, run } from "./db.js";
import { docker, exec } from "./exec.js";
import { onServer } from "./where.js";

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

const UNITS = { b: 1, kb: 1e3, mb: 1e6, gb: 1e9, tb: 1e12, kib: 1024, mib: 1024 ** 2, gib: 1024 ** 3, tib: 1024 ** 4 };
/** "41.05MiB" -> bytes. Null when Docker prints no number. */
export const bytes = (s) => { const m = /^([\d.]+)\s*([kmgt]?i?b)$/i.exec(String(s ?? "").trim()); return m ? Math.round(Number(m[1]) * UNITS[m[2].toLowerCase()]) : null; };
const held = new Map(); // server -> { at, work }; many open pages cause one reading
/** Every container of a server, also those of other programs. Only read while somebody looks: nothing is stored. */
export function containers(server) {
  const h = held.get(server);
  if (h && Date.now() - h.at < 10_000) return h.work;
  const lines = (out) => out.split("\n").filter(Boolean).map((l) => l.split("|"));
  const work = onServer(server, async () => {
    const [list, stats] = await Promise.all([
      docker(["ps", "--all", "--size", "--no-trunc", "--format", "{{.Names}}|{{.State}}|{{.Status}}|{{.Size}}"], { timeout: 30_000 }),
      docker(["stats", "--no-stream", "--format", "{{.Name}}|{{.MemUsage}}|{{.CPUPerc}}"], { timeout: 30_000 }),
    ]);
    const use = new Map(lines(stats).map(([name, memory, cpu]) => [name, { memory: bytes(memory.split("/")[0]), cpu: Number.parseFloat(cpu) || 0 }]));
    return lines(list).map(([name, state, status, size]) => {
      const m = /^(.+?) \(virtual (.+)\)$/.exec(size ?? "");
      return { name, running: state === "running", status, memory: null, cpu: null, ...(state === "running" ? use.get(name) : null), disk: bytes(m?.[1]), image: m ? Math.max(0, bytes(m[2]) - bytes(m[1])) : null };
    }).sort((a, b) => (b.memory ?? -1) - (a.memory ?? -1) || a.name.localeCompare(b.name));
  });
  held.set(server, { at: Date.now(), work });
  work.catch(() => held.delete(server));
  return work;
}

/** At most 120 points: the average of each stretch of time, and the highest CPU in it. */
export async function metrics(server, minutes) {
  const span = [30, 60, 720, 1440, 10080, 43200].includes(minutes) ? minutes : 60, step = Math.max(60_000, (span * 60_000) / POINTS), to = Date.now(), from = to - span * 60_000;
  return {
    from, to, step, now: await now(server),
    points: all("SELECT CAST(AVG(at) AS INTEGER) AS at, AVG(cpu) AS cpu, MAX(cpu) AS peak, 100.0 * AVG(memory) / MAX(memory_total) AS memory, 100.0 * AVG(disk) / NULLIF(MAX(disk_total), 0) AS disk, AVG(load) AS load FROM metric WHERE server = ? AND at >= ? GROUP BY CAST(at / ? AS INTEGER) ORDER BY at", server, from, step),
  };
}

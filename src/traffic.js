// Visitors of every app: counted once a minute from the proxy's log. Only sums per hour are stored, never single requests or addresses.
import crypto from "node:crypto";
import { all, get, run, setSetting, setting } from "./db.js";
import { docker } from "./exec.js";
import { onServer } from "./where.js";
import { bareHost, parseDomains, parseServiceDomains } from "./util.js";

const HOUR = 3600_000, KEEP = 30 * 24 * HOUR, PATHS = 100, VISITORS = 20_000, OTHER = "(other)";
// Response times in steps of 1.5, from 1 ms to about 75 seconds: enough for a percentile without keeping every time.
const STEP = 1.5, SLOTS = 28;
const slot = (ms) => Math.min(SLOTS - 1, Math.max(0, Math.ceil(Math.log(Math.max(ms, 1)) / Math.log(STEP))));
const add = (a, b) => a.map((n, i) => n + (b[i] ?? 0));
export function percentile(times, p) {
  const total = times.reduce((a, b) => a + b, 0);
  let seen = 0;
  for (let i = 0; total && i < times.length; i++) { seen += times[i]; if (seen >= total * p) return Math.round(STEP ** i); }
  return null;
}

/** One line of "docker logs --timestamps": { mark, host, path, visitor, status, bytes, ms, at }, or null when it is not a request. */
export function parseLine(line) {
  const cut = line.indexOf(" "), text = line.slice(cut + 1);
  if (!text.startsWith("{") || !text.includes('"http.log.access')) return null;
  try {
    const r = JSON.parse(text), q = r.request;
    if (!q?.host || !r.status) return null;
    return { mark: line.slice(0, cut), at: r.ts * 1000, host: q.host.toLowerCase().replace(/:\d+$/, ""), path: String(q.uri || "/").split("?")[0].slice(0, 200), visitor: q.client_ip ?? "", status: r.status, bytes: r.size || 0, ms: r.duration * 1000 };
  } catch { return null; }
}

const blank = () => ({ requests: 0, bytes: 0, s2: 0, s3: 0, s4: 0, s5: 0, times: Array(SLOTS).fill(0) });
function count(t, r) {
  t.requests++; t.bytes += r.bytes; t.times[slot(r.ms)]++;
  t[r.status < 300 ? "s2" : r.status < 400 ? "s3" : r.status < 500 ? "s4" : "s5"]++;
}
const slotOf = (map, key) => map.get(key) ?? map.set(key, blank()).get(key);

const secret = () => process.env.SECRET_KEY ?? "";
async function collectFrom(server) {
  const key = `traffic_mark_${server}`, since = setting(key);
  // Counting begins now, not with whatever an old log still holds.
  if (!since) return setSetting(key, new Date().toISOString().replace("Z", "000000Z"));
  const apps = new Map(all("SELECT id, domains, service_domains FROM app WHERE COALESCE(server_id, 0) = ?", server)
    .flatMap((a) => [...parseDomains(a.domains), ...parseServiceDomains(a.service_domains).map((r) => r.domain)].map((d) => [bareHost(d), a.id])));
  const sums = new Map(), paths = new Map(), visitors = new Set();
  let mark = since, rest = "";
  const take = (line) => {
    const r = parseLine(line);
    if (!r || r.mark <= since) return;
    if (r.mark > mark) mark = r.mark;
    const app = apps.get(r.host);
    if (!app) return;
    const hour = Math.floor(r.at / HOUR) * HOUR, k = `${app} ${hour}`;
    count(slotOf(sums, k), r);
    // Bots ask for thousands of names that do not exist. The first ones are kept, the rest is counted together.
    const p = `${k} ${r.path}`;
    count(slotOf(paths, paths.has(p) || paths.size < 5000 ? p : `${k} ${OTHER}`), r);
    if (visitors.size < 100_000) visitors.add(`${k} ${crypto.createHmac("sha256", secret()).update(r.visitor).digest("base64url").slice(0, 11)}`);
  };
  await docker(["logs", "--timestamps", "--since", since, "deckhand-proxy"], { timeout: 50_000, onOutput: (s, from) => {
    if (from !== "out") return;
    const lines = (rest + s).split("\n");
    rest = lines.pop();
    lines.forEach(take);
  } });
  take(rest);
  if (mark === since) return;
  run("BEGIN");
  try {
    for (const [k, t] of sums) { const [app, hour] = k.split(" ").map(Number); save(app, hour, "", t); }
    for (const [k, t] of paths) {
      const [app, hour, ...p] = k.split(" "), path = p.join(" ");
      const known = get("SELECT 1 FROM traffic WHERE app_id = ? AND hour = ? AND path = ?", Number(app), Number(hour), path);
      const room = known || get("SELECT COUNT(*) AS n FROM traffic WHERE app_id = ? AND hour = ?", Number(app), Number(hour)).n <= PATHS;
      save(Number(app), Number(hour), room ? path : OTHER, t);
    }
    for (const v of visitors) {
      const [app, hour, who] = v.split(" ");
      run("INSERT OR IGNORE INTO visitor (app_id, hour, who) SELECT ?, ?, ? WHERE (SELECT COUNT(*) FROM visitor WHERE app_id = ? AND hour = ?) < ?", Number(app), Number(hour), who, Number(app), Number(hour), VISITORS);
    }
    setSetting(key, mark);
    run("COMMIT");
  } catch (e) { run("ROLLBACK"); throw e; }
}
/** The row with an empty path is the sum of the hour. */
function save(app, hour, path, t) {
  const old = get("SELECT times FROM traffic WHERE app_id = ? AND hour = ? AND path = ?", app, hour, path);
  run(`INSERT INTO traffic (app_id, hour, path, requests, bytes, s2, s3, s4, s5, times) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(app_id, hour, path) DO UPDATE SET requests = requests + excluded.requests, bytes = bytes + excluded.bytes, s2 = s2 + excluded.s2, s3 = s3 + excluded.s3, s4 = s4 + excluded.s4, s5 = s5 + excluded.s5, times = excluded.times`,
  app, hour, path, t.requests, t.bytes, t.s2, t.s3, t.s4, t.s5, (old ? add(t.times, old.times.split(",").map(Number)) : t.times).join(","));
}

let busy = false;
export async function collectTraffic() {
  if (busy) return;
  busy = true;
  try {
    await Promise.all([0, ...all("SELECT id FROM server").map((s) => s.id)].map((id) => onServer(id, () => collectFrom(id)).catch((e) => { if (!id) console.error("Traffic:", e.message); })));
  } finally { busy = false; }
}
export function startTraffic() {
  let turn = 0;
  const tick = () => {
    collectTraffic().catch((e) => console.error("Traffic:", e.message));
    if (turn++ % 60 === 0) for (const t of ["traffic", "visitor"]) run(`DELETE FROM ${t} WHERE hour < ?`, Date.now() - KEEP);
  };
  tick();
  setInterval(tick, 60_000).unref();
}

export async function traffic(app, hours) {
  await collectTraffic().catch(() => {});
  const span = [24, 168, 720].includes(hours) ? hours : 24, size = { 24: 1, 168: 3, 720: 12 }[span] * HOUR, to = Date.now();
  const first = Math.floor(to / size) * size - (span * HOUR - size);
  const points = Array.from({ length: (span * HOUR) / size }, (_, i) => ({ at: first + i * size, ...blank(), visitors: 0 })), total = blank(), paths = new Map();
  const merge = (t, r) => { for (const k of ["requests", "bytes", "s2", "s3", "s4", "s5"]) t[k] += r[k]; t.times = add(t.times, r.times.split(",").map(Number)); };
  for (const r of all("SELECT * FROM traffic WHERE app_id = ? AND hour >= ?", app.id, first)) {
    const p = points[Math.floor((r.hour - first) / size)];
    if (r.path) merge(slotOf(paths, r.path), r);
    else if (p) { merge(p, r); merge(total, r); }
  }
  for (const r of all("SELECT CAST((hour - ?) / ? AS INTEGER) AS i, COUNT(DISTINCT who) AS n FROM visitor WHERE app_id = ? AND hour >= ? GROUP BY i", first, size, app.id, first)) if (points[r.i]) points[r.i].visitors = r.n;
  const out = ({ times, ...t }) => ({ ...t, p95: percentile(times, 0.95) });
  return {
    from: first, to, step: size, since: get("SELECT MIN(hour) AS h FROM traffic WHERE app_id = ?", app.id).h,
    total: { ...out(total), visitors: get("SELECT COUNT(DISTINCT who) AS n FROM visitor WHERE app_id = ? AND hour >= ?", app.id, first).n },
    points: points.map(out), paths: [...paths].map(([path, t]) => ({ path, ...out(t) })).sort((a, b) => b.requests - a.requests).slice(0, 100),
  };
}

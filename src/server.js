import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import zlib from "node:zlib";
import { all, disk, get, insert, logFile, run, setSetting, setting, update } from "./db.js";
import { docker } from "./exec.js";
import { busy, cancel, configOf, defaultBranch, deleteApp, enqueue, prune, recover, restartApp, rollback, shutdown, stopApp } from "./deploy.js";
import { changed, notice, subscribe } from "./live.js";
import { addHook, branches, checkBelongs, checkSource, checkSources, deleteSource, listSources, repositories, saveSource } from "./sources.js";
import { backup, backupFile, backupKind, command, deleteBackup, restore, saveSchedule, saveStorage, startSchedules, storage, zone } from "./jobs.js";
import { checkZone } from "./cron.js";
import { deleteChannel, listChannels, saveChannel, testChannel } from "./notify.js";
import { containerStates } from "./socket.js";
import { watch } from "./watch.js";
import { applyProxy, appsDomain, panelDomain } from "./proxy.js";
import { UserError, checkPassword, cleanApp, envItems, envText, hashPassword, parseDomains, parseEnv, same, seal, sha256, token, unseal } from "./util.js";

const SESSION_DAYS = 14;
const publicDir = path.join(import.meta.dirname, "..", "public");
// Compressed once at the start. A browser that has the current version gets a short "not changed".
const files = Object.fromEntries([["/", "index.html", "text/html"], ["/app.js", "app.js", "text/javascript"], ["/style.css", "style.css", "text/css"], ["/icon.svg", "icon.svg", "image/svg+xml"]].map(([url, name, type]) => {
  const plain = fs.readFileSync(path.join(publicDir, name));
  return [url, { type: `${type}; charset=utf-8`, plain, small: zlib.gzipSync(plain, { level: 9 }), etag: `"${sha256(plain).slice(0, 16)}"` }];
}));

class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }
const send = (res, status, body, headers = {}) => {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers });
  res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
};

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) { reject(new HttpError(413, "Request is too large")); req.pause(); } else parts.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(parts))).on("error", reject);
  });
}

// ---- sign-in ----
// Caddy, the only way in from outside, replaces X-Forwarded-For with the real address.
const clientIp = (req) => String(req.headers["x-forwarded-for"] ?? req.socket.remoteAddress).split(",").at(-1).trim();
const isHttps = (req) => req.headers["x-forwarded-proto"] === "https";
const cookieName = (req) => (isHttps(req) ? "__Host-deckhand" : "deckhand");

const failures = new Map(); // key -> { count, until }
function guard(key, limit = 8) {
  const f = failures.get(key);
  if (f && f.until < Date.now()) failures.delete(key);
  else if (f?.count >= limit) throw new HttpError(429, "Too many attempts. Try again in 15 minutes.");
}
function failed(key) {
  if (failures.size > 5000) failures.clear();
  failures.set(key, { count: (failures.get(key)?.count ?? 0) + 1, until: Date.now() + 15 * 60_000 });
}

function sessionId(req) {
  const name = cookieName(req);
  const c = String(req.headers.cookie ?? "").split(";").map((s) => s.trim()).find((s) => s.startsWith(`${name}=`));
  return c ? sha256(c.slice(name.length + 1)) : null;
}
const signedIn = (req) => { const id = sessionId(req); return !!id && !!get("SELECT 1 FROM session WHERE id = ? AND expires > ?", id, Date.now()); };
function startSession(req) {
  const t = token();
  run("DELETE FROM session WHERE expires < ?", Date.now());
  run("INSERT INTO session (id, expires) VALUES (?, ?)", sha256(t), Date.now() + SESSION_DAYS * 86400_000);
  return { "set-cookie": `${cookieName(req)}=${t}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_DAYS * 86400}${isHttps(req) ? "; Secure" : ""}` };
}

/** Apps on sibling subdomains count as "same site", so the cookie rule alone does not stop them. */
function sameOrigin(req) {
  try { return new URL(req.headers.origin).host === req.headers.host; } catch { return false; }
}

// ---- API ----
const appOr404 = (id) => get("SELECT * FROM app WHERE id = ?", Number(id)) ?? (() => { throw new HttpError(404, "App not found"); })();

const jobOr404 = (id) => get("SELECT * FROM job WHERE id = ?", Number(id)) ?? (() => { throw new HttpError(404, "Not found"); })();
const sourceOr404 = (id) => get("SELECT * FROM source WHERE id = ?", Number(id)) ?? (() => { throw new HttpError(404, "Source not found"); })();
function sourceFor(app, body) {
  if (app.type !== "git" || !Number(body.source_id)) return null;
  const s = sourceOr404(body.source_id);
  checkBelongs(s, app.repo);
  return s.id;
}

function checkDomains(app, id = 0) {
  const mine = parseDomains(app.domains).map((d) => d.replace("http://", ""));
  const panel = panelDomain().replace("http://", "");
  for (const d of mine) if (d === panel) throw new UserError(`${d} is the address of this panel`);
  if (new Set(mine).size !== mine.length) throw new UserError("A domain is listed twice");
  for (const other of all("SELECT name, domains FROM app WHERE id <> ?", id)) {
    const clash = parseDomains(other.domains).map((d) => d.replace("http://", "")).find((d) => mine.includes(d));
    if (clash) throw new UserError(`${clash} is already used by ${other.name}`);
  }
}

/** Secrets are only sent when the settings are opened, never in lists. */
function present(a) {
  const { env, git_token, hook_secret, live_config, expected_env, ...rest } = a;
  return { ...rest, pending: !!a.container && !a.stopped && !!live_config && live_config !== configOf(a), busy: busy(a.id), last: get("SELECT id, status, reason, commit_sha, commit_message, error, created, finished FROM deployment WHERE app_id = ? ORDER BY id DESC LIMIT 1", a.id) ?? null };
}

/** Only the part that is new: a build log can be megabytes long and is read many times. */
function readFrom(file, from) {
  const fd = fs.openSync(file, "r");
  try {
    const part = Buffer.alloc(Math.max(0, fs.fstatSync(fd).size - from));
    return part.subarray(0, fs.readSync(fd, part, 0, part.length, from));
  } finally { fs.closeSync(fd); }
}

/** Several open pages ask at the same moment: one question to Docker answers them all. */
let states = null;
function statesNow() {
  states ??= containerStates().finally(() => { states = null; });
  return states;
}

/** The newest failure of an app stays open until a later deployment succeeds. A restart only runs the old version again. */
const OPEN = "d.status = 'failed' AND NOT EXISTS (SELECT 1 FROM deployment n WHERE n.app_id = d.app_id AND n.id > d.id AND n.reason <> 'Restart' AND n.status IN ('live', 'failed'))";
const withDiagnosis = (d) => ({ ...d, diagnosis: d.diagnosis ? JSON.parse(d.diagnosis) : null });

const routes = [
  ["GET", /^\/api\/errors$/, async () => ({
    errors: all(`SELECT d.id, d.app_id, a.name AS app, d.reason, d.commit_sha, d.commit_message, d.error, d.diagnosis, d.finished, (${OPEN}) AS open
      FROM deployment d JOIN app a ON a.id = d.app_id WHERE d.status = 'failed' ORDER BY d.id DESC LIMIT 50`).map(withDiagnosis),
  })],
  ["GET", /^\/api\/apps\/(\d+)\/jobs$/, async ([id]) => {
    const a = appOr404(id);
    return {
      backup: backupKind(a)?.title ?? null, storage: !!storage(), zone: zone(),
      schedules: all("SELECT id, kind, name, cron, command, keep, enabled FROM schedule WHERE app_id = ? ORDER BY id", a.id),
      jobs: ["kind = 'command'", "kind <> 'command'"].flatMap((w) => all(`SELECT id, schedule_id, kind, status, command, output, file, size, remote IS NOT NULL AS remote, created, finished FROM job WHERE app_id = ? AND ${w} ORDER BY id DESC LIMIT 50`, a.id)),
    };
  }],
  ["POST", /^\/api\/apps\/(\d+)\/backup$/, async ([id]) => ({ job: backup(appOr404(id)).id })],
  ["POST", /^\/api\/apps\/(\d+)\/command$/, async ([id], body) => ({ job: command(appOr404(id), body.command) })],
  ["POST", /^\/api\/apps\/(\d+)\/schedules$/, async ([id], body) => ({ id: saveSchedule(appOr404(id), body) })],
  ["POST", /^\/api\/schedules\/(\d+)$/, async ([id], body) => { update("schedule", Number(id), { enabled: body.enabled ? 1 : 0 }); return {}; }],
  ["POST", /^\/api\/schedules\/(\d+)\/delete$/, async ([id]) => { run("DELETE FROM schedule WHERE id = ?", Number(id)); return {}; }],
  ["POST", /^\/api\/jobs\/(\d+)\/delete$/, async ([id]) => { await deleteBackup(jobOr404(id)); return {}; }],
  ["POST", /^\/api\/jobs\/(\d+)\/restore$/, async ([id], body) => {
    const j = jobOr404(id), a = appOr404(j.app_id);
    if (body.confirm !== a.name) throw new UserError("Type the name of the app to replace its data");
    return { job: restore(a, j) };
  }],
  ["POST", /^\/api\/apps\/(\d+)\/hook$/, async ([id]) => {
    const a = appOr404(id), panel = panelDomain();
    if (!panel) throw new UserError("The panel needs a public address first");
    await addHook(a, `${panel.startsWith("http") ? panel : `https://${panel}`}/hooks/git/${a.id}`, unseal(a.hook_secret));
    update("app", a.id, { auto_deploy: 1 });
    return {};
  }],
  ["GET", /^\/api\/settings$/, async () => { const s = storage(); return { zone: zone(), storage: s && { ...s, secret: undefined }, channels: listChannels() }; }],
  ["POST", /^\/api\/settings\/zone$/, async (_, body) => { setSetting("zone", checkZone(String(body.zone ?? ""))); return {}; }],
  ["POST", /^\/api\/settings\/storage$/, async (_, body) => { if (body.off) run("DELETE FROM setting WHERE key = 'storage'"); else await saveStorage(body); return {}; }],
  ["POST", /^\/api\/channels$/, async (_, body) => ({ id: await saveChannel(body) })],
  ["POST", /^\/api\/channels\/(\d+)\/test$/, async ([id]) => { await testChannel(Number(id)); return {}; }],
  ["POST", /^\/api\/channels\/(\d+)\/delete$/, async ([id]) => { deleteChannel(Number(id)); return {}; }],
  ["GET", /^\/api\/sources$/, async () => ({ sources: listSources() })],
  ["POST", /^\/api\/sources$/, async (_, body) => ({ id: await saveSource(body) })],
  ["POST", /^\/api\/sources\/(\d+)$/, async ([id], body) => ({ id: await saveSource(body, sourceOr404(id)) })],
  ["POST", /^\/api\/sources\/(\d+)\/check$/, async ([id]) => { await checkSource(sourceOr404(id)); return {}; }],
  ["POST", /^\/api\/sources\/(\d+)\/delete$/, async ([id]) => { deleteSource(sourceOr404(id)); return {}; }],
  ["GET", /^\/api\/sources\/(\d+)\/repos$/, async ([id]) => ({ repos: await repositories(sourceOr404(id)) })],
  ["GET", /^\/api\/sources\/(\d+)\/branches$/, async ([id], _, url) => ({ branches: await branches(sourceOr404(id), url.searchParams.get("repo") ?? "") })],
  ["POST", /^\/api\/env\/read$/, async (_, body) => ({ items: envItems(String(body.text ?? "")) })],
  ["GET", /^\/api\/overview$/, async () => {
    let states = {}, dockerError = null;
    try { states = await statesNow(); } catch (e) { dockerError = e.message; }
    const space = disk();
    return {
      apps: all("SELECT * FROM app ORDER BY name").map((a) => ({ ...present(a), runtime: states[a.container] ?? null })),
      server: { load: os.loadavg()[0], cpus: os.cpus().length, memory: [os.totalmem() - os.freemem(), os.totalmem()], disk: [space.total - space.free, space.total], dockerError },
      panelDomain: panelDomain(), appsDomain: appsDomain(), openErrors: get(`SELECT COUNT(*) AS n FROM deployment d WHERE ${OPEN}`).n,
    };
  }],
  ["POST", /^\/api\/apps$/, async (_, body) => {
    const app = cleanApp(body);
    checkDomains(app);
    if (get("SELECT 1 FROM app WHERE name = ?", app.name)) throw new UserError("An app with this name exists");
    parseEnv(body.env);
    const values = { ...app, source_id: sourceFor(app, body), env: seal(String(body.env ?? "")), git_token: body.git_token ? seal(String(body.git_token).trim()) : "", hook_secret: seal(token()) };
    if (app.type === "git" && !String(body.branch ?? "").trim()) {
      values.branch = await defaultBranch(values);
      if (get("SELECT 1 FROM app WHERE name = ?", app.name)) throw new UserError("An app with this name exists");
    }
    const id = insert("app", values);
    return { id, deployment: body.deploy ? enqueue(id, "First deployment") : null };
  }],
  ["GET", /^\/api\/apps\/(\d+)$/, async ([id]) => {
    const a = appOr404(id);
    return {
      ...present(a), env: unseal(a.env), env_items: envItems(unseal(a.env)), expected_env: JSON.parse(a.expected_env), has_token: !!a.git_token, hook_secret: unseal(a.hook_secret),
      deployments: all("SELECT id, status, reason, commit_sha, commit_message, error, diagnosis, created, started, finished, image IS NOT NULL AND status = 'live' AS can_rollback FROM deployment WHERE app_id = ? ORDER BY id DESC LIMIT 50", a.id).map(withDiagnosis),
    };
  }],
  ["POST", /^\/api\/apps\/(\d+)$/, async ([id], body) => {
    const old = appOr404(id);
    // The name is part of the volume names, so it stays.
    const app = cleanApp({ ...body, name: old.name, type: old.type });
    checkDomains(app, old.id);
    const values = { ...app, source_id: sourceFor(app, body), auto_deploy: body.auto_deploy ? 1 : 0 };
    if (body.git_token) values.git_token = seal(String(body.git_token).trim());
    else if (body.clear_token || (old.repo && new URL(app.repo).origin !== new URL(old.repo).origin)) values.git_token = "";
    update("app", old.id, values);
    try { await applyProxy(); } catch (e) {
      update("app", old.id, { domains: old.domains });
      throw new UserError(`Saved, except for the domains. ${e.message}`);
    }
    return {};
  }],
  ["POST", /^\/api\/apps\/(\d+)\/env$/, async ([id], body) => {
    update("app", appOr404(id).id, { env: seal(envText(body.items)) });
    return {};
  }],
  ["POST", /^\/api\/apps\/(\d+)\/deploy$/, async ([id], body) => ({ deployment: enqueue(appOr404(id).id, body.fresh ? "Rebuild from scratch" : "Started by hand", { fresh: body.fresh === true }) })],
  ["POST", /^\/api\/apps\/(\d+)\/restart$/, async ([id]) => ({ deployment: restartApp(appOr404(id)) })],
  ["POST", /^\/api\/apps\/(\d+)\/stop$/, async ([id]) => { await stopApp(appOr404(id)); return {}; }],
  ["POST", /^\/api\/apps\/(\d+)\/rollback$/, async ([id], body) => ({ deployment: rollback(appOr404(id), Number(body.deployment)) })],
  ["POST", /^\/api\/apps\/(\d+)\/delete$/, async ([id], body) => {
    const a = appOr404(id);
    if (body.confirm !== a.name) throw new UserError("Type the name of the app to delete it");
    await deleteApp(a, body.with_data === true);
    return {};
  }],
  ["GET", /^\/api\/apps\/(\d+)\/logs$/, async ([id]) => {
    const a = appOr404(id);
    return { text: a.container ? await docker(["logs", "--tail", "500", "--timestamps", a.container], { merge: true, timeout: 15_000 }) : "" };
  }],
  ["GET", /^\/api\/deployments\/(\d+)$/, async ([id], _, url) => {
    const d = get("SELECT id, app_id, status, error, diagnosis, started, finished FROM deployment WHERE id = ?", Number(id));
    if (!d) throw new HttpError(404, "Deployment not found");
    const from = Math.max(0, Number(url.searchParams.get("from")) || 0);
    let log = Buffer.alloc(0);
    try {
      log = readFrom(logFile(d.id), from);
      // Do not cut a character in half while the log is still being written.
      if (d.status === "running") log = log.subarray(0, log.lastIndexOf(10) + 1);
    } catch { /* nothing written yet */ }
    return { ...withDiagnosis(d), log: log.toString("utf8"), next: from + log.length };
  }],
  ["POST", /^\/api\/deployments\/(\d+)\/cancel$/, async ([id]) => { cancel(Number(id)); return {}; }],
];

/** GitHub and Gitea sign the message; GitLab sends the secret itself. Same rules as Coolify's manual webhook: signed, right branch, no deleted branch, no "[skip deploy]". */
async function webhook(req, res, id) {
  const key = `hook:${id}:${clientIp(req)}`;
  guard(key, 20);
  const body = await readBody(req, 25_000_000);
  const app = get("SELECT * FROM app WHERE id = ?", id);
  const gitlab = req.headers["x-gitlab-event"];
  const given = String(req.headers[gitlab ? "x-gitlab-token" : "x-hub-signature-256"] ?? "");
  const expected = app && gitlab ? unseal(app.hook_secret) : app && `sha256=${crypto.createHmac("sha256", unseal(app.hook_secret)).update(body).digest("hex")}`;
  if (!app || !same(given, expected)) { failed(key); throw new HttpError(401, "Signature is not valid"); }
  const skip = (message) => send(res, 200, { message });
  if (req.headers["x-github-event"] === "ping") return skip("pong");
  if ((gitlab ?? req.headers["x-github-event"]) !== (gitlab ? "Push Hook" : "push")) return skip("Only push events deploy");
  let p;
  try { p = JSON.parse(body); } catch { throw new HttpError(400, "Set the webhook content type to application/json"); }
  if (app.type !== "git" || !app.auto_deploy) return skip("Automatic deployment is off");
  if (p.ref !== `refs/heads/${app.branch}`) return skip("Another branch");
  if (p.deleted || /^0+$/.test(p.after ?? "")) return skip("Branch deleted");
  if (/\[(skip (deploy|ci|cd)|ci skip)\]/i.test((p.head_commit ?? p.commits?.at(-1))?.message ?? "")) return skip("Skipped by the commit message");
  send(res, 202, { deployment: enqueue(app.id, "Push") });
}

async function handle(req, res) {
  const url = new URL(req.url, "http://panel");
  if (url.pathname === "/healthz") return send(res, 200, "ok");
  const hook = /^\/hooks\/(?:git|github)\/(\d+)$/.exec(url.pathname);
  if (hook && req.method === "POST") return webhook(req, res, Number(hook[1]));

  if (req.method === "GET" && files[url.pathname]) {
    const f = files[url.pathname];
    const headers = { "content-type": f.type, "cache-control": "no-cache", etag: f.etag, vary: "accept-encoding" };
    if (String(req.headers["if-none-match"] ?? "").includes(f.etag)) return send(res, 304, "", headers);
    const zip = /\bgzip\b/.test(req.headers["accept-encoding"] ?? "");
    return send(res, 200, zip ? f.small : f.plain, zip ? { ...headers, "content-encoding": "gzip" } : headers);
  }
  if (!url.pathname.startsWith("/api/")) throw new HttpError(404, "Not found");

  let body = {};
  if (req.method === "POST") {
    if (!sameOrigin(req)) throw new HttpError(403, "Request came from another site");
    try { body = JSON.parse((await readBody(req, 1_000_000)).toString() || "{}"); } catch (e) { throw e.status ? e : new HttpError(400, "Request is not valid JSON"); }
    if (!body || typeof body !== "object") throw new HttpError(400, "Request is not valid");
  }

  if (url.pathname === "/api/me") return send(res, 200, { signedIn: signedIn(req), setup: !setting("password") });
  if (req.method === "POST" && (url.pathname === "/api/setup" || url.pathname === "/api/login")) {
    const key = `login:${clientIp(req)}`;
    guard(key);
    const password = String(body.password ?? "").slice(0, 1000);
    if (url.pathname === "/api/setup") {
      if (setting("password")) throw new HttpError(409, "The panel is already set up");
      if (!process.env.SETUP_CODE || !same(body.code ?? "", process.env.SETUP_CODE)) { failed(key); throw new HttpError(401, "Setup code is not right"); }
      if (password.length < 12) throw new UserError("Use a password of at least 12 characters");
      setSetting("password", hashPassword(password));
    } else if (!setting("password") || !checkPassword(password, setting("password"))) {
      failed(key);
      throw new HttpError(401, "Password is not right");
    }
    failures.delete(key);
    return send(res, 200, {}, startSession(req));
  }
  if (!signedIn(req)) throw new HttpError(401, "Sign in first");
  if (req.method === "POST" && url.pathname === "/api/logout") {
    run("DELETE FROM session WHERE id = ?", sessionId(req));
    return send(res, 200, {});
  }
  if (req.method === "GET" && url.pathname === "/api/events") return subscribe(res, () => signedIn(req));
  const file = req.method === "GET" && /^\/api\/jobs\/(\d+)\/file$/.exec(url.pathname);
  if (file) {
    const job = jobOr404(file[1]), full = await backupFile(job);
    res.writeHead(200, { "content-type": "application/octet-stream", "content-length": fs.statSync(full).size, "content-disposition": `attachment; filename="${job.file}"`, "cache-control": "no-store" });
    return pipeline(fs.createReadStream(full), res).catch(() => {});
  }
  for (const [method, pattern, fn] of routes) {
    const m = method === req.method && pattern.exec(url.pathname);
    if (!m) continue;
    const answer = await fn(m.slice(1), body, url);
    if (method === "POST") changed();
    return send(res, 200, answer);
  }
  throw new HttpError(404, "Not found");
}

const server = http.createServer((req, res) => {
  res.setHeader("content-security-policy", "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader("referrer-policy", "no-referrer");
  handle(req, res).catch((e) => {
    const status = e.status ?? (e instanceof UserError ? 400 : 500);
    if (status === 500) console.error(req.method, req.url.split("?")[0], e);
    if (!res.headersSent) send(res, status, { error: e.message }, status === 413 ? { connection: "close" } : {});
  });
});

if (process.argv[2] === "reset-password") {
  // docker exec deckhand-panel node src/server.js reset-password
  run("DELETE FROM setting WHERE key = 'password'");
  run("DELETE FROM session");
  console.log("Password removed. Open the panel and use the setup code from .env to choose a new one.");
} else {
  if (!process.env.SECRET_KEY) throw new Error("SECRET_KEY is not set");
  if (setting("key_check") && setting("key_check") !== sha256(`check:${process.env.SECRET_KEY}`)) {
    throw new Error("SECRET_KEY is not the one this data was saved with. Restore the old .env file.");
  }
  setSetting("key_check", sha256(`check:${process.env.SECRET_KEY}`));
  server.listen(Number(process.env.PANEL_PORT || 8000), () => console.log(`Deckhand is listening on port ${server.address().port}`));
  recover().catch((e) => console.error("Docker is not reachable:", e.message)).finally(() => { watch(); startSchedules(); });
  let full = false;
  setInterval(() => {
    let d;
    try { d = disk(); } catch { return; }
    const used = 1 - d.free / d.total;
    if (used > 0.9 && !full) notice({ kind: "bad", text: `The server's disk is ${Math.round(used * 100)}% full`, link: "#/" });
    full = used > (full ? 0.85 : 0.9);
  }, 600_000).unref();
  setInterval(() => checkSources().catch((e) => console.error("Sources:", e.message)), 86400_000).unref();
  setInterval(() => prune().catch((e) => console.error("Prune:", e.message)), 86400_000).unref();
  for (const s of ["SIGTERM", "SIGINT"]) process.on(s, async () => { server.close(); await shutdown(); process.exit(0); });
}

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import zlib from "node:zlib";
import { all, disk, get, insert, logFile, run, setSetting, setting, update } from "./db.js";
import { SKIP, appLogs, busy, cancel, defaultBranch, deleteApp, enqueue, keepImages, pruneDaily, recover, restartApp, rollback, shutdown, stopApp } from "./deploy.js";
import { forgetSeen, lastCheck, lookForPushes } from "./pushes.js";
import { changed, notice, subscribe } from "./live.js";
import { addHook, branches, checkBelongs, checkSource, checkSources, deleteSource, listSources, repositories, saveSource } from "./sources.js";
import { backup, backupFile, backupKind, command, deleteBackup, restore, saveSchedule, saveStorage, startSchedules, storage, zone } from "./jobs.js";
import { checkZone } from "./cron.js";
import { deleteChannel, listChannels, saveChannel, testChannel } from "./notify.js";
import { containerStates } from "./socket.js";
import { watch } from "./watch.js";
import { stackServices, connectServices } from "./stack.js";
import { onServer } from "./where.js";
import { containers, metrics, startMetrics } from "./metrics.js";
import { startTraffic, traffic } from "./traffic.js";
import { domainStatus } from "./domains.js";
import { autoGoogle, forgetGoogle, googleInfo, listShares, saveGoogle, share, turnOff, turnOn, unshare } from "./google.js";
import { applyProxy, appsDomain, hashFor, panelDomain, proxyInfo, restartProxy } from "./proxy.js";
import { addServer, checkServer, deleteServer, listServers, pollServers, publicKey, remoteStates } from "./servers.js";
import { addUser, changeOwnPassword, changeUser, deleteUser, listUsers, needsSetup, resetAdmins, setUp, signInAs } from "./users.js";
import { cleanScope, configOf, saveShared, scopeOf, sharedItems } from "./env.js";
import { visitor } from "./visitor.js";
import { UserError, advancedOf, called, cleanAdvanced, cleanApp, cleanTitle, cleanUpload, envItems, envText, parseDomains, parseEnv, parseServiceDomains, same, seal, sha256, token, unseal } from "./util.js";

const SESSION_DAYS = 14;
const publicDir = path.join(import.meta.dirname, "..", "public");
// Compressed once at the start. A browser that has the current version gets a short "not changed".
const files = Object.fromEntries([["/", "index.html", "text/html"], ["/app.js", "app.js", "text/javascript"], ["/chart.js", "chart.js", "text/javascript"], ["/canvas.js", "canvas.js", "text/javascript"], ["/order.js", "order.js", "text/javascript"], ["/style.css", "style.css", "text/css"], ["/icon.svg", "icon.svg", "image/svg+xml"], ["/geist.woff2", "geist.woff2", "font/woff2"]].map(([url, name, type]) => {
  const plain = fs.readFileSync(path.join(publicDir, name));
  return [url, { type: type.startsWith("font/") ? type : `${type}; charset=utf-8`, plain, small: zlib.gzipSync(plain, { level: 9 }), etag: `"${sha256(plain).slice(0, 16)}"` }];
}));

class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }
const send = (res, status, body, headers = {}) => {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers });
  res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
};

/** What people who are not signed in may keep in memory, all of them together. */
const ROOM = 50_000_000;
let held = 0;
function readBody(req, limit, { stranger = false } = {}) {
  return new Promise((resolve, reject) => {
    let parts = [], size = 0;
    const release = () => { if (stranger) held -= size; size = 0; parts = []; clearTimeout(timer); };
    const refuse = (status, message) => { release(); req.removeAllListeners("data"); req.pause(); reject(new HttpError(status, message)); };
    const timer = stranger && setTimeout(() => refuse(408, "The message took too long"), 30_000);
    req.on("data", (c) => {
      size += c.length;
      if (stranger) held += c.length;
      if (size > limit) refuse(413, "Request is too large");
      else if (stranger && held > ROOM) refuse(503, "Too many large messages at once. Try again in a minute.");
      else parts.push(c);
    });
    req.on("end", () => { const all = Buffer.concat(parts); release(); resolve(all); }).on("error", (e) => { release(); reject(e); }).on("close", release);
  });
}

// ---- sign-in ----
const isHttps = (req) => req.headers["x-forwarded-proto"] === "https";
const cookieName = (req) => (isHttps(req) ? "__Host-deckhand" : "deckhand");

const failures = new Map(); // key -> { count, until }
function guard(key, limit = 8) {
  const f = failures.get(key);
  if (f && f.until < Date.now()) failures.delete(key);
  else if (f?.count >= limit) throw new HttpError(429, "Too many attempts. Try again in 15 minutes.");
}
function failed(key) {
  // Never emptied as a whole: whoever fills it on purpose would start again from zero.
  if (failures.size >= 5000) for (const [k, f] of failures) if (f.until < Date.now() || failures.size >= 5000) failures.delete(k);
  failures.set(key, { count: (failures.get(key)?.count ?? 0) + 1, until: Date.now() + 15 * 60_000 });
}

function sessionId(req) {
  const name = cookieName(req);
  const c = String(req.headers.cookie ?? "").split(";").map((s) => s.trim()).find((s) => s.startsWith(`${name}=`));
  return c ? sha256(c.slice(name.length + 1)) : null;
}
const signedIn = (req) => { const id = sessionId(req); return (id && get("SELECT u.* FROM session s JOIN user u ON u.id = s.user_id WHERE s.id = ? AND s.expires > ?", id, Date.now())) || null; };
function startSession(req, user) {
  const t = token();
  run("DELETE FROM session WHERE expires < ?", Date.now());
  run("INSERT INTO session (id, expires, user_id) VALUES (?, ?, ?)", sha256(t), Date.now() + SESSION_DAYS * 86400_000, user);
  update("user", user, { seen: Date.now() });
  return { "set-cookie": `${cookieName(req)}=${t}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_DAYS * 86400}${isHttps(req) ? "; Secure" : ""}` };
}

/** Apps on sibling subdomains count as "same site", so the cookie rule alone does not stop them. */
function sameOrigin(req) {
  try { return new URL(req.headers.origin).host === req.headers.host; } catch { return false; }
}

/** Where others reach the panel: PANEL_DOMAIN, or the address this page was opened at. "" when that only works nearby. */
const NEARBY = /^(localhost|.*\.localhost|127\..*|10\..*|192\.168\..*|172\.(1[6-9]|2\d|3[01])\..*|\[.*\])$/;
function publicAddress(req) {
  const own = panelDomain(), named = own && (own.startsWith("http") ? own : `https://${own}`);
  return [named, sameOrigin(req) && req.headers.origin].find((u) => u && !NEARBY.test(new URL(u).hostname)) ?? "";
}
async function setUpHook(a, base) {
  const url = `${base}/hooks/git/${a.id}`;
  await addHook(a, url, unseal(a.hook_secret));
  update("app", a.id, { hook_url: url });
}
/** Webhooks nobody has to ask for. A token without the permission is no error: new commits are then found by looking once a minute. */
async function autoHooks(apps, req) {
  const base = publicAddress(req);
  if (!base) return;
  for (const a of apps) {
    if (a.type === "image" || !a.auto_deploy || a.hook_url === `${base}/hooks/git/${a.id}` || get("SELECT kind FROM source WHERE id = ?", a.source_id ?? 0)?.kind !== "github") continue;
    await setUpHook(a, base).then(changed, (e) => console.log(`Webhook of ${a.name} not added: ${e.message}`));
  }
}
const appsOf = (source) => all("SELECT * FROM app WHERE source_id = ?", Number(source));

// ---- API ----
const appOr404 = (id) => get("SELECT * FROM app WHERE id = ?", Number(id)) ?? (() => { throw new HttpError(404, "App not found"); })();

/** 0 is the server the panel runs on. */
const serverOr404 = (id) => (Number(id) === 0 ? 0 : get("SELECT id FROM server WHERE id = ?", Number(id))?.id ?? (() => { throw new HttpError(404, "Server not found"); })());
const jobOr404 = (id) => get("SELECT * FROM job WHERE id = ?", Number(id)) ?? (() => { throw new HttpError(404, "Not found"); })();
const sourceOr404 = (id) => get("SELECT * FROM source WHERE id = ?", Number(id)) ?? (() => { throw new HttpError(404, "Source not found"); })();
function sourceFor(app, body) {
  if (app.type === "image" || !Number(body.source_id)) return null;
  const s = sourceOr404(body.source_id);
  checkBelongs(s, app.repo);
  return s.id;
}

const allDomains = (a) => [...parseDomains(a.domains), ...parseServiceDomains(a.service_domains).map((r) => r.domain)].map((d) => d.replace("http://", ""));
function checkDomains(app, id = 0) {
  const mine = allDomains(app);
  const panel = panelDomain().replace("http://", "");
  for (const d of mine) if (d === panel) throw new UserError(`${d} is the address of this panel`);
  if (new Set(mine).size !== mine.length) throw new UserError("A domain is listed twice");
  for (const other of all("SELECT name, title, domains, service_domains FROM app WHERE id <> ?", id)) {
    const clash = allDomains(other).find((d) => mine.includes(d));
    if (clash) throw new UserError(`${clash} is already used by ${called(other)}`);
  }
}

/** Two apps with the same name on the screen would sooner or later mean the wrong one is deleted. */
function freeName(name, id = 0) {
  const same = (x) => x.toLowerCase() === name.toLowerCase();
  if (all("SELECT name, title FROM app WHERE id <> ?", id).some((a) => same(a.name) || same(a.title))) throw new UserError("An app with this name exists");
}

/** Saves what the proxy uses. When the proxy refuses it, the old values come back. */
async function saveProxied(old, values, message) {
  update("app", old.id, values);
  try {
    if (old.container && values.service_domains) await onServer(old.server_id, () => connectServices({ ...old, ...values }));
    await applyProxy(undefined, { server: old.server_id });
  } catch (e) {
    const { domains, service_domains, redirect, body_mb, auth_user, auth_hash, caddy_extra, advanced } = old;
    update("app", old.id, { domains, service_domains, redirect, body_mb, auth_user, auth_hash, caddy_extra, advanced });
    throw new UserError(`${message} ${e.message}`);
  }
}

/** Password protection and own rules. What the form does not name stays. */
async function protection(old, body, me) {
  const values = {};
  // Raw rules can publish files of the proxy itself, so only an admin writes them.
  if (me.role === "admin" && body.caddy_extra !== undefined) values.caddy_extra = String(body.caddy_extra).replace(/\r\n?/g, "\n").trim().slice(0, 10_000);
  if (body.auth_user !== undefined) {
    const name = String(body.auth_user).trim(), password = String(body.auth_password ?? "");
    if (name && !/^[\w.@-]{1,60}$/.test(name)) throw new UserError("Password protection: the name may have letters, digits and . _ @ -");
    if (name && !password && !old.auth_hash) throw new UserError("Password protection needs a password too");
    Object.assign(values, { auth_user: name, auth_hash: !name ? "" : password ? await onServer(old.server_id, () => hashFor(password)) : old.auth_hash });
  }
  return values;
}

/** Secrets are only sent when the settings are opened, never in lists. */
function present(a) {
  const { env, git_token, hook_secret, live_config, expected_env, env_scope, auth_hash, caddy_extra, ...rest } = a;
  return { ...rest, advanced: advancedOf(a), pending: !!a.container && !a.stopped && !!live_config && live_config !== configOf(a), busy: busy(a.id), active: get("SELECT id, status, reason FROM deployment WHERE app_id = ? AND status IN ('queued', 'running') ORDER BY status = 'running' DESC, id LIMIT 1", a.id) ?? null, last: get("SELECT id, status, reason, commit_sha, commit_message, error, created, finished FROM deployment WHERE app_id = ? ORDER BY id DESC LIMIT 1", a.id) ?? null };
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
  return states.then((here) => ({ ...remoteStates, ...here }));
}

/** The newest failure of an app stays open until a later deployment succeeds. A restart only runs the old version again. */
const OPEN = "d.status = 'failed' AND NOT EXISTS (SELECT 1 FROM deployment n WHERE n.app_id = d.app_id AND n.id > d.id AND n.reason <> 'Restart' AND n.status IN ('live', 'failed'))";
const withDiagnosis = (d) => ({ ...d, diagnosis: d.diagnosis ? JSON.parse(d.diagnosis) : null });

/** Where the cards of the canvas are: app id -> [x, y]. */
const layout = () => JSON.parse(setting("canvas") ?? "{}");
/** The order somebody chose; apps that came later follow by name. */
function ordered(apps) {
  const at = new Map(JSON.parse(setting("order") ?? "[]").map((id, i) => [id, i]));
  return apps.toSorted((a, b) => (at.get(a.id) ?? Infinity) - (at.get(b.id) ?? Infinity) || 0);
}

const routes = [
  ["GET", /^\/api\/users$/, async () => ({ users: listUsers() })],
  ["POST", /^\/api\/users$/, async (_, body) => ({ id: addUser(body) })],
  ["POST", /^\/api\/users\/(\d+)$/, async ([id], body) => { changeUser(id, body); return {}; }],
  ["POST", /^\/api\/users\/(\d+)\/delete$/, async ([id]) => { deleteUser(id); return {}; }],
  ["GET", /^\/api\/servers$/, async (_, __, ___, me) => ({ servers: listServers(), keep_images: keepImages(), ...(me.role === "admin" ? { key: await publicKey() } : {}) })],
  ["POST", /^\/api\/servers$/, async (_, body) => ({ id: await addServer(body) })],
  ["POST", /^\/api\/servers\/(\d+)\/check$/, async ([id]) => { await checkServer(Number(id)); return {}; }],
  ["POST", /^\/api\/servers\/(\d+)\/delete$/, async ([id], body) => { await deleteServer(Number(id), body.force === true); return {}; }],
  ["POST", /^\/api\/keep-images$/, async (_, body, __, me) => {
    if (me.role !== "admin") throw new HttpError(403, "Only an admin may change this");
    const n = Number(body.keep);
    if (!Number.isInteger(n) || n < 1 || n > 20) throw new UserError("Keep 1 to 20 versions");
    setSetting("keep_images", String(n));
    return {};
  }],
  ["GET", /^\/api\/apps\/(\d+)\/traffic$/, async ([id], _, url) => traffic(appOr404(id), Number(url.searchParams.get("hours")))],
  ["GET", /^\/api\/containers\/(\d+)$/, async ([id]) => ({ containers: await containers(serverOr404(id)) })],
  ["GET", /^\/api\/metrics\/(\d+)$/, async ([id], _, url) => metrics(serverOr404(id), Number(url.searchParams.get("minutes")))],
  ["GET", /^\/api\/proxy\/(\d+)$/, async ([id]) => proxyInfo(serverOr404(id))],
  ["POST", /^\/api\/proxy\/(\d+)\/restart$/, async ([id]) => { await restartProxy(serverOr404(id)); return {}; }],
  ["POST", /^\/api\/proxy\/(\d+)\/reload$/, async ([id]) => { await applyProxy(undefined, { force: true, server: serverOr404(id) }); return {}; }],
  ["GET", /^\/api\/shared$/, async (_, __, ___, me) => ({ items: sharedItems().map((i) => (me.role === "admin" ? i : { name: i.name })) })],
  ["POST", /^\/api\/shared$/, async (_, body) => { saveShared(body.items); return {}; }],
  ["GET", /^\/api\/errors$/, async () => ({
    errors: all(`SELECT d.id, d.app_id, COALESCE(NULLIF(a.title, ''), a.name) AS app, d.reason, d.commit_sha, d.commit_message, d.error, d.diagnosis, d.finished, (${OPEN}) AS open
      FROM deployment d JOIN app a ON a.id = d.app_id WHERE d.status = 'failed' ORDER BY d.id DESC LIMIT 50`).map(withDiagnosis),
  })],
  ["GET", /^\/api\/apps\/(\d+)\/jobs$/, async ([id]) => {
    const a = appOr404(id);
    return {
      backup: backupKind(a)?.title ?? null, pauses: !!backupKind(a)?.files, storage: !!storage(), zone: zone(), services: stackServices(a).map((s) => s.name),
      schedules: all("SELECT id, kind, name, cron, command, service, keep, enabled FROM schedule WHERE app_id = ? ORDER BY id", a.id),
      jobs: ["kind = 'command'", "kind <> 'command'"].flatMap((w) => all(`SELECT id, schedule_id, kind, status, command, service, output, file, size, remote IS NOT NULL AS remote, created, finished FROM job WHERE app_id = ? AND ${w} ORDER BY id DESC LIMIT 50`, a.id)),
    };
  }],
  ["POST", /^\/api\/apps\/(\d+)\/backup$/, async ([id]) => ({ job: backup(appOr404(id)).id })],
  ["POST", /^\/api\/apps\/(\d+)\/command$/, async ([id], body) => ({ job: command(appOr404(id), body.command, null, body.service) })],
  ["POST", /^\/api\/apps\/(\d+)\/schedules$/, async ([id], body) => ({ id: saveSchedule(appOr404(id), body) })],
  ["POST", /^\/api\/schedules\/(\d+)$/, async ([id], body) => { update("schedule", Number(id), { enabled: body.enabled ? 1 : 0 }); return {}; }],
  ["POST", /^\/api\/schedules\/(\d+)\/delete$/, async ([id]) => { run("DELETE FROM schedule WHERE id = ?", Number(id)); return {}; }],
  ["POST", /^\/api\/jobs\/(\d+)\/delete$/, async ([id]) => { await deleteBackup(jobOr404(id)); return {}; }],
  ["POST", /^\/api\/jobs\/(\d+)\/restore$/, async ([id], body) => {
    const j = jobOr404(id), a = appOr404(j.app_id);
    if (![called(a), a.name].includes(body.confirm)) throw new UserError("Type the name of the app to replace its data");
    return { job: restore(a, j) };
  }],
  ["POST", /^\/api\/apps\/(\d+)\/hook$/, async ([id], _, __, ___, req) => {
    const a = appOr404(id), base = publicAddress(req);
    if (!base) throw new UserError("The panel needs a public address first");
    await setUpHook(a, base);
    update("app", a.id, { auto_deploy: 1 });
    return {};
  }],
  ["GET", /^\/api\/settings$/, async () => { const s = storage(); return { zone: zone(), storage: s && { ...s, secret: undefined }, channels: listChannels() }; }],
  ["POST", /^\/api\/settings\/zone$/, async (_, body) => { setSetting("zone", checkZone(String(body.zone ?? ""))); return {}; }],
  ["POST", /^\/api\/settings\/storage$/, async (_, body) => { if (body.off) run("DELETE FROM setting WHERE key = 'storage'"); else await saveStorage(body); return {}; }],
  ["GET", /^\/api\/settings\/google$/, async () => ({ google: googleInfo(), apps: all("SELECT id, name, title, type, domains, server_id, stopped, ga_id, ga_tag, ga_on, ga_property, ga_error FROM app ORDER BY name") })],
  ["POST", /^\/api\/settings\/google$/, async (_, body) => { if (body.off) forgetGoogle(); else await saveGoogle(body); return { google: googleInfo() }; }],
  ["POST", /^\/api\/apps\/(\d+)\/google$/, async ([id], body) => { const a = appOr404(id); await (body.on ? turnOn(a.id) : turnOff(a)); return {}; }],
  // Gives somebody outside access to numbers, so only an admin does it.
  ["GET", /^\/api\/settings\/google\/(\d+)\/shares$/, async ([id]) => ({ shares: await listShares(appOr404(id)) })],
  ["POST", /^\/api\/settings\/google\/(\d+)\/shares$/, async ([id], body) => { const a = appOr404(id); if (body.remove) await unshare(a, String(body.remove)); else await share(a, body.email); return {}; }],
  ["POST", /^\/api\/channels$/, async (_, body) => ({ id: await saveChannel(body) })],
  ["POST", /^\/api\/channels\/(\d+)\/test$/, async ([id]) => { await testChannel(Number(id)); return {}; }],
  ["POST", /^\/api\/channels\/(\d+)\/delete$/, async ([id]) => { deleteChannel(Number(id)); return {}; }],
  ["GET", /^\/api\/sources$/, async () => ({ sources: listSources() })],
  ["POST", /^\/api\/sources$/, async (_, body) => ({ id: await saveSource(body) })],
  ["POST", /^\/api\/sources\/(\d+)$/, async ([id], body, _, __, req) => { const saved = await saveSource(body, sourceOr404(id)); autoHooks(appsOf(id), req); return { id: saved }; }],
  ["POST", /^\/api\/sources\/(\d+)\/check$/, async ([id], _, __, me, req) => { await checkSource(sourceOr404(id)); if (me.role === "admin") autoHooks(appsOf(id), req); return {}; }],
  ["POST", /^\/api\/sources\/(\d+)\/delete$/, async ([id]) => { deleteSource(sourceOr404(id)); return {}; }],
  ["GET", /^\/api\/sources\/(\d+)\/repos$/, async ([id]) => ({ repos: await repositories(sourceOr404(id)) })],
  ["GET", /^\/api\/sources\/(\d+)\/branches$/, async ([id], _, url) => ({ branches: await branches(sourceOr404(id), url.searchParams.get("repo") ?? "") })],
  ["POST", /^\/api\/env\/read$/, async (_, body) => ({ items: envItems(String(body.text ?? "")) })],
  ["GET", /^\/api\/overview$/, async () => {
    let states = {}, dockerError = null;
    try { states = await statesNow(); } catch (e) { dockerError = e.message; }
    const space = disk();
    return {
      apps: ordered(all("SELECT * FROM app ORDER BY name")).map((a) => ({ ...present(a), runtime: states[a.container] ?? null })),
      server: { load: os.loadavg()[0], cpus: os.cpus().length, memory: [os.totalmem() - os.freemem(), os.totalmem()], disk: [space.total - space.free, space.total], dockerError },
      layout: layout(), panelDomain: panelDomain(), appsDomain: appsDomain(), openErrors: get(`SELECT COUNT(*) AS n FROM deployment d WHERE ${OPEN}`).n,
    };
  }],
  ["POST", /^\/api\/order$/, async (_, body) => {
    if (!Array.isArray(body.ids) || !body.ids.every(Number.isInteger)) throw new UserError("Send the numbers of the apps in their new order");
    const known = new Set(all("SELECT id FROM app").map((a) => a.id));
    setSetting("order", JSON.stringify([...new Set(body.ids)].filter((id) => known.has(id))));
    changed();
    return {};
  }],
  ["POST", /^\/api\/canvas$/, async (_, body) => {
    const known = new Set(all("SELECT id FROM app").map((a) => String(a.id))), moves = body.reset === true ? {} : body.moves;
    if (!moves || typeof moves !== "object") throw new UserError("Nothing to move");
    const next = Object.entries({ ...(body.reset === true ? {} : layout()), ...moves }).filter(([id]) => known.has(id));
    for (const [, p] of next) if (!Array.isArray(p) || p.length !== 2 || !p.every((n) => Number.isInteger(n) && n >= 0 && n <= 20_000)) throw new UserError("This is not a place on the canvas");
    setSetting("canvas", JSON.stringify(Object.fromEntries(next)));
    return {};
  }],
  ["POST", /^\/api\/apps$/, async (_, body, __, me, req) => {
    const app = cleanApp(body);
    checkDomains(app);
    freeName(app.name);
    parseEnv(body.env);
    const values = { ...app, server_id: serverOr404(body.server_id || 0) || null, source_id: sourceFor(app, body), env: seal(String(body.env ?? "")), git_token: body.git_token ? seal(String(body.git_token).trim()) : "", hook_secret: seal(token()) };
    if (app.type !== "image" && !String(body.branch ?? "").trim()) {
      values.branch = await defaultBranch(values);
      freeName(app.name);
    }
    const id = insert("app", values);
    autoHooks([appOr404(id)], req);
    autoGoogle(id);
    return { id, deployment: body.deploy ? enqueue(id, "First deployment", { by: me.name }) : null };
  }],
  ["GET", /^\/api\/apps\/(\d+)$/, async ([id], _, __, me) => {
    const a = appOr404(id), scope = scopeOf(a);
    return {
      ...present(a), expected_env: JSON.parse(a.expected_env), has_token: !!a.git_token, watch: lastCheck(a),
      ...(me.role === "viewer" ? {} : { caddy_extra: a.caddy_extra, env_items: envItems(unseal(a.env)).map((i) => (scope[i.name] ? { ...i, scope: scope[i.name] } : i)), google: !!setting("google"), hook_secret: unseal(a.hook_secret), deploy_key: deployKey(a) }),
      deployments: all("SELECT id, status, reason, by, commit_sha, commit_message, error, diagnosis, created, started, finished, image IS NOT NULL AND status = 'live' AS can_rollback FROM deployment WHERE app_id = ? ORDER BY id DESC LIMIT 50", a.id).map(withDiagnosis),
    };
  }],
  ["POST", /^\/api\/apps\/(\d+)$/, async ([id], body, _, me) => {
    const old = appOr404(id);
    // The name is part of the volume names, so it stays.
    const app = cleanApp({ ...body, name: old.name, type: old.type, domains: body.domains ?? old.domains, redirect: body.redirect ?? old.redirect, join_apps: body.join_apps ?? old.join_apps, service_domains: body.service_domains ?? old.service_domains, ga_id: body.ga_id ?? old.ga_id, body_mb: body.body_mb ?? old.body_mb });
    checkDomains(app, old.id);
    const values = { ...app, source_id: sourceFor(app, body), auto_deploy: (body.auto_deploy ?? old.auto_deploy) ? 1 : 0, ...await protection(old, body, me) };
    if (body.git_token) values.git_token = seal(String(body.git_token).trim());
    else if (body.clear_token || (old.repo && new URL(app.repo).origin !== new URL(old.repo).origin)) values.git_token = "";
    await saveProxied(old, values, "Saved, except for the domains and proxy settings.");
    if (values.repo !== old.repo || values.branch !== old.branch || (values.auto_deploy && !old.auto_deploy)) forgetSeen(old.id);
    return {};
  }],
  ["POST", /^\/api\/apps\/(\d+)\/rename$/, async ([id], body) => {
    const a = appOr404(id), title = cleanTitle(body.title);
    freeName(title, a.id);
    update("app", a.id, { title: title === a.name ? "" : title });
    changed();
    return {};
  }],
  ["POST", /^\/api\/apps\/(\d+)\/advanced$/, async ([id], body, _, me) => {
    const old = appOr404(id), auto_deploy = (body.auto_deploy === undefined ? old.auto_deploy : [true, "1"].includes(body.auto_deploy)) ? 1 : 0;
    const values = { advanced: JSON.stringify(cleanAdvanced({ ...advancedOf(old), ...body })), body_mb: cleanUpload(body.body_mb ?? old.body_mb), auto_deploy, ...await protection(old, body, me) };
    await saveProxied(old, values, "Saved, except for the proxy settings.");
    if (auto_deploy && !old.auto_deploy) forgetSeen(old.id);
    return {};
  }],
  ["GET", /^\/api\/apps\/(\d+)\/domains$/, async ([id]) => domainStatus(appOr404(id))],
  ["POST", /^\/api\/apps\/(\d+)\/domains$/, async ([id], body) => {
    const old = appOr404(id), domains = parseDomains(body.domains).join(", ");
    const service_domains = body.service_domains === undefined || old.type !== "compose" ? old.service_domains : parseServiceDomains(body.service_domains).map((r) => `${r.domain} ${r.service}:${r.port}`).join("\n");
    checkDomains({ domains, service_domains }, old.id);
    await saveProxied(old, { domains, service_domains, redirect: (body.redirect ?? old.redirect) ? 1 : 0 }, "Nothing was changed.");
    autoGoogle(old.id);
    return {};
  }],
  ["POST", /^\/api\/apps\/(\d+)\/env$/, async ([id], body) => {
    update("app", appOr404(id).id, { env: seal(envText(body.items)), env_scope: cleanScope(body.items) });
    return {};
  }],
  ["POST", /^\/api\/apps\/(\d+)\/deploy$/, async ([id], body, _, me) => ({ deployment: enqueue(appOr404(id).id, body.fresh ? "Rebuild from scratch" : "Started by hand", { fresh: body.fresh === true, by: me.name }) })],
  ["POST", /^\/api\/apps\/(\d+)\/restart$/, async ([id], _, __, me) => ({ deployment: restartApp(appOr404(id), me.name) })],
  ["POST", /^\/api\/apps\/(\d+)\/stop$/, async ([id]) => { await stopApp(appOr404(id)); return {}; }],
  ["POST", /^\/api\/apps\/(\d+)\/rollback$/, async ([id], body, _, me) => ({ deployment: rollback(appOr404(id), Number(body.deployment), me.name) })],
  ["POST", /^\/api\/apps\/(\d+)\/delete$/, async ([id], body) => {
    const a = appOr404(id);
    if (![called(a), a.name].includes(body.confirm)) throw new UserError("Type the name of the app to delete it");
    await deleteApp(a, body.with_data === true);
    return {};
  }],
  ["GET", /^\/api\/apps\/(\d+)\/logs$/, async ([id]) => {
    const a = appOr404(id);
    return { text: a.container ? await appLogs(a) : "" };
  }],
  ["GET", /^\/api\/deployments\/(\d+)$/, async ([id], _, url) => {
    const d = get("SELECT id, app_id, status, error, diagnosis, started, finished, reason, commit_sha, commit_message FROM deployment WHERE id = ?", Number(id));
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
/** Part of the address that starts a deployment. Made from the webhook secret, which cannot be found out from it. */
const deployKey = (a) => crypto.createHmac("sha256", unseal(a.hook_secret)).update("deploy address").digest("hex").slice(0, 40);
/** For CI jobs and scripts. Only POST: chat programs and browsers open addresses by themselves, to show a preview. */
async function deployHook(req, res, id, key, url) {
  const from = `deploy:${await visitor(req)}`;
  guard(from, 20);
  const app = get("SELECT * FROM app WHERE id = ?", id);
  if (!app || !same(key, deployKey(app))) { failed(from); throw new HttpError(401, "This deploy address is not valid"); }
  if (req.method !== "POST") throw new HttpError(405, "Use POST, for example: curl -X POST <this address>");
  send(res, 202, { deployment: enqueue(id, "Deploy webhook", { fresh: url.searchParams.get("fresh") === "1" }) });
}

async function webhook(req, res, id) {
  const app = get("SELECT * FROM app WHERE id = ?", id), key = `hook:${id}:${await visitor(req)}`;
  if (!app) throw new HttpError(401, "Signature is not valid");
  guard(key, 20);
  const body = await readBody(req, 25_000_000, { stranger: true });
  const gitlab = req.headers["x-gitlab-event"];
  const given = String(req.headers[gitlab ? "x-gitlab-token" : "x-hub-signature-256"] ?? "");
  const expected = gitlab ? unseal(app.hook_secret) : `sha256=${crypto.createHmac("sha256", unseal(app.hook_secret)).update(body).digest("hex")}`;
  if (!same(given, expected)) { failed(key); throw new HttpError(401, "Signature is not valid"); }
  const skip = (message) => send(res, 200, { message });
  if (req.headers["x-github-event"] === "ping") return skip("pong");
  if ((gitlab ?? req.headers["x-github-event"]) !== (gitlab ? "Push Hook" : "push")) return skip("Only push events deploy");
  let p;
  try { p = JSON.parse(body); } catch { throw new HttpError(400, "Set the webhook content type to application/json"); }
  if (app.type === "image" || !app.auto_deploy) return skip("Automatic deployment is off");
  if (p.ref !== `refs/heads/${app.branch}`) return skip("Another branch");
  if (p.deleted || /^0+$/.test(p.after ?? "")) return skip("Branch deleted");
  if (SKIP.test((p.head_commit ?? p.commits?.at(-1))?.message ?? "")) return skip("Skipped by the commit message");
  send(res, 202, { deployment: enqueue(app.id, "Push") });
}

const ADMIN_ONLY = /^\/api\/(users|proxy|settings|channels)(\/|$)/, ADMIN_CHANGES = /^\/api\/(servers|shared|sources)(\/|$)/;
function allow(me, method, route) {
  if (me.role === "admin") return;
  if (ADMIN_ONLY.test(route) || (method === "POST" && ADMIN_CHANGES.test(route))) throw new HttpError(403, "Only an admin may do this");
  // Backups and command output can hold anything the app knows.
  if (me.role === "viewer" && (method === "POST" || /^\/api\/(jobs|sources)\/|\/jobs$/.test(route))) throw new HttpError(403, "You may look, but not change anything");
}

async function handle(req, res) {
  const url = new URL(req.url, "http://panel");
  if (url.pathname === "/healthz") return send(res, 200, "ok");
  const hook = /^\/hooks\/(?:git|github)\/(\d+)$/.exec(url.pathname);
  const start = /^\/hooks\/deploy\/(\d+)\/([0-9a-f]{40})$/.exec(url.pathname);
  if (start) return deployHook(req, res, Number(start[1]), start[2], url);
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
  const signIn = req.method === "POST" && ["/api/setup", "/api/login"].includes(url.pathname);
  if (req.method === "POST") {
    if (!sameOrigin(req)) throw new HttpError(403, "Request came from another site");
    if (!signIn && !signedIn(req)) throw new HttpError(401, "Sign in first");
    try { body = JSON.parse((await readBody(req, signIn ? 10_000 : 1_000_000, { stranger: signIn })).toString() || "{}"); } catch (e) { throw e.status ? e : new HttpError(400, "Request is not valid JSON"); }
    if (!body || typeof body !== "object") throw new HttpError(400, "Request is not valid");
  }

  if (url.pathname === "/api/me") { const u = signedIn(req); return send(res, 200, { signedIn: !!u, setup: needsSetup(), user: u && { id: u.id, name: u.name, role: u.role } }); }
  if (signIn) {
    // Counted per visitor and name, and per visitor. Only the first starts again after signing in: a user must not get new attempts at another user's password that way.
    const from = `login:${await visitor(req)}`, key = `${from} ${String(body.name || "admin").trim().toLowerCase().slice(0, 80)}`;
    const wrong = () => { failed(from); failed(key); };
    guard(from, 30);
    guard(key);
    let user;
    if (url.pathname === "/api/setup") {
      if (!needsSetup()) throw new HttpError(409, "The panel is already set up");
      if (!process.env.SETUP_CODE || !same(body.code ?? "", process.env.SETUP_CODE)) { wrong(); throw new HttpError(401, "Setup code is not right"); }
      user = setUp(body.name, body.password);
    } else {
      user = signInAs(body.name, body.password)?.id;
      if (!user) { wrong(); throw new HttpError(401, "Name or password is not right"); }
    }
    failures.delete(key);
    return send(res, 200, {}, startSession(req, user));
  }
  const me = signedIn(req);
  if (!me) throw new HttpError(401, "Sign in first");
  if (req.method === "POST" && url.pathname === "/api/logout") {
    run("DELETE FROM session WHERE id = ?", sessionId(req));
    return send(res, 200, {});
  }
  if (req.method === "POST" && url.pathname === "/api/password") {
    const key = `password:${me.id}`;
    guard(key);
    try { changeOwnPassword(me, body, sessionId(req)); } catch (e) { failed(key); throw e; }
    failures.delete(key);
    return send(res, 200, {});
  }
  allow(me, req.method, url.pathname);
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
    const answer = await fn(m.slice(1), body, url, me, req);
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
    if (!res.headersSent) send(res, status, { error: e.message }, [408, 413, 503].includes(status) ? { connection: "close" } : {});
  });
});

if (process.argv[2] === "reset-password") {
  // docker exec deckhand-panel node src/server.js reset-password
  resetAdmins();
  console.log("Password of the admins removed. Open the panel and use the setup code from .env to choose a new one.");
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
  startMetrics();
  startTraffic();
  pollServers();
  setInterval(() => pollServers().catch((e) => console.error("Servers:", e.message)), 20_000).unref();
  setInterval(() => lookForPushes().catch((e) => console.error("New commits:", e.message)), Number(process.env.WATCH_SECONDS || 60) * 1000).unref();
  setInterval(() => checkSources().catch((e) => console.error("Sources:", e.message)), 86400_000).unref();
  const tidy = () => pruneDaily().catch((e) => console.error("Prune:", e.message));
  setTimeout(tidy, 600_000).unref();
  setInterval(tidy, 3600_000).unref();
  for (const s of ["SIGTERM", "SIGINT"]) process.on(s, async () => { server.close(); await shutdown(); process.exit(0); });
}

import fs from "node:fs";
import path from "node:path";
import { all, dataDir } from "./db.js";
import { docker } from "./exec.js";
import { onServer } from "./where.js";
import { UserError, parseDomains } from "./util.js";

const fileFor = (server) => path.join(dataDir, server ? `caddy-${server}` : "caddy", "Caddyfile");
export const panelDomain = () => parseDomains(process.env.PANEL_DOMAIN)[0] ?? "";
/** New Git apps are offered an address below this name, for example 1-2-3-4.sslip.io. */
export const appsDomain = () => parseDomains(process.env.APPS_DOMAIN)[0] ?? "";

// Caddy answers unknown names with an empty page and status 200, which looks like a broken app.
const NOBODY = `http:// {\n\theader -Server\n\trespond "No app is running at this address." 404\n}\n`;
const full = (d) => (d.startsWith("http://") ? d : `https://${d}`);

/** routes: [{ domains, upstream, redirect, user, hash, body_mb, extra }] */
export function caddyfile(routes) {
  return `# Written by Deckhand. Changes made here are overwritten.\n` + routes.filter((r) => r.domains.length).map((r) => {
    const [first, ...others] = r.domains, send = r.redirect && others.length;
    return `${(send ? [first] : r.domains).join(", ")} {\n\tencode zstd gzip\n\theader -Server\n`
      + (r.user ? `\tbasic_auth {\n\t\t${r.user} ${r.hash}\n\t}\n` : "") + (r.body_mb ? `\trequest_body {\n\t\tmax_size ${r.body_mb}MB\n\t}\n` : "")
      + (r.extra ? `${r.extra.split("\n").map((l) => `\t${l}`).join("\n")}\n` : "")
      + `\treverse_proxy ${r.upstream} {\n\t\tstream_close_delay 1m${r.user ? "\n\t\theader_up -Authorization" : ""}\n\t}\n}\n${send ? `${others.join(", ")} {\n\tredir ${full(first)}{uri} permanent\n}\n` : ""}`;
  }).join("") + NOBODY;
}

/** next: { app_id, container, port } replaces what is live, before it is saved as live. */
export function routes(next, server = 0) {
  const list = all("SELECT * FROM app WHERE COALESCE(server_id, 0) = ? ORDER BY id", server)
    .map((a) => (next?.app_id === a.id ? { ...a, container: next.container, live_port: next.port, stopped: 0 } : a))
    .filter((a) => a.container && !a.stopped)
    .map((a) => ({ domains: parseDomains(a.domains), upstream: `${a.container}:${a.live_port}`, redirect: !!a.redirect, user: a.auth_user, hash: a.auth_hash, body_mb: a.body_mb, extra: a.caddy_extra }));
  const panel = panelDomain();
  if (panel && !server) list.unshift({ domains: [panel], upstream: "deckhand-panel:8000" });
  return list;
}

const chains = new Map();
/** Caddy checks a new configuration before using it. When it refuses, the previous file is put back. */
export function applyProxy(next, { force = false, server = 0 } = {}) {
  server = Number(server) || 0;
  const file = fileFor(server);
  // This server's proxy sees the file itself; others get it sent.
  const place = (text) => (server ? docker(["exec", "--interactive", "deckhand-proxy", "sh", "-c", "cat > /etc/caddy/Caddyfile"], { input: text }) : fs.writeFileSync(file, text));
  const work = (chains.get(server) ?? Promise.resolve()).then(() => onServer(server, async () => {
    const before = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : caddyfile([]);
    const after = caddyfile(routes(next, server));
    if (after === before && !force) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    await place(after);
    try {
      await docker(["exec", "deckhand-proxy", "caddy", "reload", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"]);
      if (server) fs.writeFileSync(file, after);
    } catch (e) {
      await place(before);
      throw new Error(`The proxy did not accept the new configuration: ${e.message}`);
    }
  }));
  chains.set(server, work.catch(() => {}));
  return work;
}

export async function hashFor(password) {
  const hash = (await docker(["exec", "--interactive", "deckhand-proxy", "caddy", "hash-password"], { input: `${password}\n` })).trim().split("\n").at(-1).trim();
  if (!/^\$[\w$./+=,-]+$/.test(hash)) throw new UserError("The proxy could not store the password");
  return hash;
}

export const proxyInfo = (server) => onServer(server, async () => {
  const state = JSON.parse(await docker(["inspect", "--format", "{{json .State}}", "deckhand-proxy"], { timeout: 20_000 }));
  const file = fileFor(server);
  return {
    running: !!state.Running, since: Date.parse(state.StartedAt) || null, version: (await docker(["exec", "deckhand-proxy", "caddy", "version"], { timeout: 20_000 }).catch(() => "")).split(" ")[0].trim(),
    logs: await docker(["logs", "--tail", "200", "deckhand-proxy"], { merge: true, timeout: 20_000 }),
    config: fs.existsSync(file) ? fs.readFileSync(file, "utf8").replace(/^(\t\t\S+ )\$\S+$/gm, "$1(password hash)") : "",
  };
});
export const restartProxy = (server) => onServer(server, async () => { await docker(["restart", "deckhand-proxy"], { timeout: 60_000 }); });

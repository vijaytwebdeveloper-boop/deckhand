// More servers than this one. The panel reaches their Docker through SSH, with a key of its own; nothing of the panel is installed there.
import fs from "node:fs";
import path from "node:path";
import { all, dataDir, get, insert, logFile, run, update } from "./db.js";
import { docker, exec } from "./exec.js";
import { changed, notice } from "./live.js";
import { applyProxy } from "./proxy.js";
import { onServer } from "./where.js";
import { busy } from "./deploy.js";
import { locked } from "./lock.js";
import { UserError, called } from "./util.js";

const keyFile = path.join(dataDir, "ssh", "id_ed25519");
export async function publicKey() {
  if (!fs.existsSync(keyFile)) {
    fs.mkdirSync(path.dirname(keyFile), { recursive: true, mode: 0o700 });
    await exec("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "deckhand", "-f", keyFile]);
  }
  return fs.readFileSync(`${keyFile}.pub`, "utf8").trim();
}
export const listServers = () => all("SELECT id, name, host, user, port, error, checked, (SELECT COUNT(*) FROM app WHERE server_id = server.id) AS apps FROM server ORDER BY name");

function clean(b) {
  const s = { name: String(b.name ?? "").trim(), host: String(b.host ?? "").trim().toLowerCase(), user: String(b.user ?? "").trim() || "root", port: Number(b.port || 22) };
  if (!s.name || s.name.length > 60) throw new UserError("Give the server a name of up to 60 characters");
  if (!/^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/.test(s.host)) throw new UserError("Enter the IP address or host name of the server");
  if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(s.user)) throw new UserError("The SSH user is not valid");
  if (!Number.isInteger(s.port) || s.port < 1 || s.port > 65535) throw new UserError("The SSH port must be between 1 and 65535");
  return s;
}
const explain = (m) => (/Permission denied/i.test(m) ? "The server refused the key. Add the public key shown here to the user's ~/.ssh/authorized_keys."
  : /kex_exchange_identification|Connection (reset|closed) by/i.test(m) ? "The server closed the SSH connection. It may block this address for a while after wrong keys: check that the key was added, wait two minutes and try again."
  : /timed out|refused|No route|Could not resolve/i.test(m) ? `The server does not answer on its SSH port. Check the address and its firewall. (${m.split("\n")[0].slice(0, 120)})`
    : /HOST IDENTIFICATION HAS CHANGED|Host key verification/i.test(m) ? "The server's identity is different from last time. If you reinstalled it, remove it here and add it again."
      : /docker: (command )?not found|executable file not found/i.test(m) ? "Docker is not installed there. On that server run: curl -fsSL https://get.docker.com | sh"
        : /permission denied.*docker|docker\.sock/i.test(m) ? "This user may not use Docker. Use root, or add the user to the docker group." : m.slice(0, 400));

/** Checks Docker, then starts the proxy there if it is missing. */
async function prepare(id) {
  await onServer(id, async () => {
    const version = (await docker(["version", "--format", "{{.Server.Version}}"], { timeout: 30_000 })).trim();
    if (Number.parseInt(version, 10) < 24) throw new Error(`Docker ${version} is too old there, version 24 or newer is needed`);
    await docker(["network", "inspect", "deckhand"]).catch(() => docker(["network", "create", "deckhand"]));
    const state = (await docker(["ps", "--all", "--filter", "name=^deckhand-proxy$", "--format", "{{.State}}"])).trim();
    if (!state) {
      await docker(["run", "--detach", "--name", "deckhand-proxy", "--network", "deckhand", "--restart", "unless-stopped", "--publish", "80:80", "--publish", "443:443", "--publish", "443:443/udp",
        "--volume", "deckhand-caddy-config:/etc/caddy", "--volume", "deckhand-caddy-data:/data", "--log-driver", "json-file", "--log-opt", "max-size=10m", "--log-opt", "max-file=3", "caddy:2-alpine"], { timeout: 300_000 })
        .catch(async (e) => { await docker(["rm", "--force", "deckhand-proxy"]).catch(() => {}); throw new Error(/port is already allocated|address already in use/i.test(e.message) ? "Port 80 or 443 is already used on that server. Stop its web server first." : e.message); });
    } else if (state !== "running") await docker(["start", "deckhand-proxy"]);
  });
  await applyProxy(undefined, { force: true, server: id });
}

async function forgetIdentity(s) {
  const known = path.join(dataDir, "ssh", "known_hosts");
  if (fs.existsSync(known)) await exec("ssh-keygen", ["-q", "-R", s.port === 22 ? s.host : `[${s.host}]:${s.port}`, "-f", known], { allowFail: true }).catch(() => {});
}
/** Only saved when it works. */
export async function addServer(b) {
  const s = clean(b);
  await publicKey();
  if (get("SELECT 1 FROM server WHERE name = ? OR host = ?", s.name, s.host)) throw new UserError("This server is already there");
  // Left over from an earlier attempt or a removed server. The identity is remembered from now on.
  await forgetIdentity(s);
  const id = insert("server", { ...s, error: "", checked: Date.now() });
  try { await prepare(id); } catch (e) { run("DELETE FROM server WHERE id = ?", id); throw new UserError(explain(e.message)); }
  return id;
}
export async function checkServer(id) {
  const s = get("SELECT * FROM server WHERE id = ?", id) ?? (() => { throw new UserError("Server not found"); })();
  try { await prepare(s.id); update("server", s.id, { error: "", checked: Date.now() }); } catch (e) { update("server", s.id, { error: explain(e.message), checked: Date.now() }); throw new UserError(explain(e.message)); }
}
/** force: the server is gone for good, so its apps are only forgotten here. */
export async function deleteServer(id, force) {
  if (force) {
    if (!get("SELECT 1 FROM server WHERE id = ? AND error <> ''", id)) throw new UserError("This server can be reached. Delete its apps first.");
    for (const a of all("SELECT id FROM app WHERE server_id = ?", id)) {
      if (busy(a.id) || locked(a.id)) throw new UserError("Something still runs for an app of this server. Cancel it or wait.");
      for (const d of all("SELECT id FROM deployment WHERE app_id = ?", a.id)) fs.rmSync(logFile(d.id), { force: true });
      fs.rmSync(path.join(dataDir, "stacks", String(a.id)), { recursive: true, force: true });
      run("DELETE FROM app WHERE id = ?", a.id);
    }
  }
  const used = all("SELECT name, title FROM app WHERE server_id = ?", id).map(called);
  if (used.length) throw new UserError(`Still used by ${used.join(", ")}. Delete these apps first.`);
  const s = get("SELECT * FROM server WHERE id = ?", id);
  if (!s) return;
  await onServer(id, () => docker(["rm", "--force", "deckhand-proxy"], { timeout: 20_000 })).catch(() => {});
  run("DELETE FROM server WHERE id = ?", id);
  await forgetIdentity(s);
}

/** Other servers are asked now and then; this one reports by itself (watch.js). */
export const remoteStates = {};
export async function pollServers() {
  await Promise.all(all("SELECT * FROM server").map(async (s) => {
    const before = JSON.stringify(remoteStates);
    let error = "";
    try {
      const text = await onServer(s.id, () => docker(["ps", "--all", "--filter", "label=deckhand.app", "--format", "{{json .}}"], { timeout: 25_000 }));
      const now = Object.fromEntries(text.split("\n").filter(Boolean).map((l) => JSON.parse(l)).map((c) => [c.Names, { state: c.State, status: c.Status }]));
      for (const a of all("SELECT * FROM app WHERE server_id = ? AND container IS NOT NULL AND stopped = 0", s.id)) {
        if (now[a.container]?.state !== "running" && remoteStates[a.container]?.state === "running" && !busy(a.id) && !locked(a.id)) notice({ kind: "bad", text: `${called(a)} stopped by itself on ${s.name}`, link: `#/app/${a.id}/logs` });
        delete remoteStates[a.container];
      }
      Object.assign(remoteStates, now);
    } catch (e) {
      error = explain(e.message);
      for (const a of all("SELECT container FROM app WHERE server_id = ?", s.id)) delete remoteStates[a.container];
    }
    if (error !== s.error) {
      if (!!error !== !!s.error) notice(error ? { kind: "bad", text: `Server ${s.name} is not reachable`, link: "#/servers" } : { kind: "ok", text: `Server ${s.name} is reachable again` });
      update("server", s.id, { error });
      changed();
    } else if (JSON.stringify(remoteStates) !== before) changed();
  }));
}

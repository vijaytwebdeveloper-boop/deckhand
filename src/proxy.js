import fs from "node:fs";
import path from "node:path";
import { all, dataDir } from "./db.js";
import { docker } from "./exec.js";
import { parseDomains } from "./util.js";

const file = path.join(dataDir, "caddy", "Caddyfile");
export const panelDomain = () => parseDomains(process.env.PANEL_DOMAIN)[0] ?? "";
/** New Git apps are offered an address below this name, for example 1-2-3-4.sslip.io. */
export const appsDomain = () => parseDomains(process.env.APPS_DOMAIN)[0] ?? "";

// Caddy answers unknown names with an empty page and status 200, which looks like a broken app.
const NOBODY = `http:// {\n\theader -Server\n\trespond "No app is running at this address." 404\n}\n`;

/** routes: [{ domains: string[], upstream: "container:port" }] */
export function caddyfile(routes) {
  return `# Written by Deckhand. Changes made here are overwritten.\n` + routes.filter((r) => r.domains.length).map((r) =>
    `${r.domains.join(", ")} {\n\tencode zstd gzip\n\theader -Server\n\treverse_proxy ${r.upstream} {\n\t\tstream_close_delay 1m\n\t}\n}\n`).join("") + NOBODY;
}

/** next: { app_id, container, port } replaces what is live, before it is saved as live. */
export function routes(next) {
  const list = all("SELECT id, domains, container, live_port, stopped FROM app ORDER BY id")
    .map((a) => (next?.app_id === a.id ? { ...a, container: next.container, live_port: next.port, stopped: 0 } : a))
    .filter((a) => a.container && !a.stopped)
    .map((a) => ({ domains: parseDomains(a.domains), upstream: `${a.container}:${a.live_port}` }));
  const panel = panelDomain();
  if (panel) list.unshift({ domains: [panel], upstream: "deckhand-panel:8000" });
  return list;
}

let chain = Promise.resolve();
/** Caddy checks a new configuration before using it. When it refuses, the previous file is put back. */
export function applyProxy(next, { force = false } = {}) {
  const work = chain.then(async () => {
    const before = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : caddyfile([]);
    const after = caddyfile(routes(next));
    if (after === before && !force) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, after);
    try {
      await docker(["exec", "deckhand-proxy", "caddy", "reload", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"]);
    } catch (e) {
      fs.writeFileSync(file, before);
      throw new Error(`The proxy did not accept the new configuration: ${e.message}`);
    }
  });
  chain = work.catch(() => {});
  return work;
}

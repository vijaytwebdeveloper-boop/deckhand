// Whether a domain really leads to its app: the DNS record, the server it names, and the certificate.
import { BlockList, isIPv4 } from "node:net";
import { Resolver } from "node:dns/promises";
import tls from "node:tls";
import { get } from "./db.js";
import { appsDomain } from "./proxy.js";
import { stackServices } from "./stack.js";
import { bareHost, parseDomains, parseServiceDomains } from "./util.js";

// Public name servers first: they see a new record earlier than the server's own, which may remember that there was none.
const open = new Resolver({ timeout: 2500, tries: 1 }), own = new Resolver({ timeout: 2500, tries: 1 });
open.setServers(["1.1.1.1", "8.8.8.8"]);
const NONE = new Set(["ENOTFOUND", "ENODATA"]);
/** The answers, [] when there are none, null when nobody could be asked. */
async function ask(kind, name) {
  for (const r of [open, own]) {
    try { return [await r[kind](name)].flat(); } catch (e) { if (NONE.has(e.code)) return []; }
  }
  return null;
}

// https://www.cloudflare.com/ips-v4
const cloudflare = new BlockList();
for (const r of ["173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22", "141.101.64.0/18", "108.162.192.0/18", "190.93.240.0/20", "188.114.96.0/20", "197.234.240.0/22", "198.41.128.0/17", "162.158.0.0/15", "104.16.0.0/13", "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22"]) {
  const [net, bits] = r.split("/");
  cloudflare.addSubnet(net, Number(bits));
}

const PROVIDERS = [
  [/\.cloudflare\.com$/, "Cloudflare", "https://dash.cloudflare.com/"], [/\.domaincontrol\.com$/, "GoDaddy", "https://dcc.godaddy.com/"], [/\.registrar-servers\.com$/, "Namecheap", "https://ap.www.namecheap.com/"],
  [/\.dns-parking\.com$/, "Hostinger", "https://hpanel.hostinger.com/"], [/\.awsdns-/, "Amazon Route 53", "https://console.aws.amazon.com/route53/"], [/\.digitalocean\.com$/, "DigitalOcean", "https://cloud.digitalocean.com/networking/domains"],
];

let found = { ip: null, at: 0 };
/** The address visitors reach this server at. */
async function ownAddress() {
  const free = /(?:^|\.)(\d+-\d+-\d+-\d+)\.sslip\.io$/.exec(appsDomain())?.[1].replaceAll("-", ".");
  if (free && isIPv4(free)) return free;
  if (Date.now() - found.at < (found.ip ? 3600_000 : 60_000)) return found.ip;
  let ip = null;
  // The same two services as in install.sh.
  for (const url of ["https://api.ipify.org", "https://ifconfig.me/ip"]) {
    try { ip = (await (await fetch(url, { signal: AbortSignal.timeout(4000) })).text()).trim(); } catch { continue; }
    if (isIPv4(ip)) break;
    ip = null;
  }
  found = { ip, at: Date.now() };
  return ip;
}
async function addressOf(server) {
  if (!server) return ownAddress();
  const { host } = get("SELECT host FROM server WHERE id = ?", server);
  return isIPv4(host) ? host : (await ask("resolve4", host))?.[0] ?? null;
}

/** Only our own proxy is asked, never the address a domain names. */
const certificate = (host, servername) => new Promise((resolve) => {
  const s = tls.connect({ host, port: 443, servername, rejectUnauthorized: false, timeout: 4000 });
  const end = (ok) => { s.destroy(); resolve(ok); };
  s.on("secureConnect", () => end(s.authorized)).on("timeout", () => end(false)).on("error", () => end(false));
});

/** The part of the name that is entered at the DNS provider, and who that is. */
async function zoneOf(host) {
  const labels = host.split(".");
  for (let i = 0; i < labels.length - 1; i++) {
    const zone = labels.slice(i).join(".");
    if (!(await ask("resolveSoa", zone))?.length) continue;
    const ns = (await ask("resolveNs", zone)) ?? [], p = PROVIDERS.find(([re]) => ns.some((n) => re.test(n.toLowerCase())));
    return { zone, name: labels.slice(0, i).join(".") || "@", provider: p ? { name: p[1], url: p[2] } : null };
  }
  return { zone: null, name: host, provider: null };
}

/** dns: ok, missing, wrong, proxied or unknown. https: ok, waiting or off. */
async function check(domain, ip, server) {
  const host = bareHost(domain), off = domain.startsWith("http://"), base = { domain, host };
  if (isIPv4(host)) return { ...base, dns: host === ip ? "ok" : ip ? "wrong" : "unknown", https: "off", found: [host] };
  const a = await ask("resolve4", host);
  const dns = !a || (a.length && !ip) ? "unknown" : !a.length ? "missing" : a.every((x) => x === ip) ? "ok" : a.every((x) => cloudflare.check(x)) ? "proxied" : "wrong";
  const secure = async () => { for (const h of [server ? null : "deckhand-proxy", ip]) if (h && await certificate(h, host)) return "ok"; return "waiting"; };
  const [https, zone, six] = await Promise.all([off ? "off" : ["missing", "wrong"].includes(dns) ? "waiting" : secure(), dns === "ok" ? null : zoneOf(host), ask("resolve6", host)]);
  // Certificates are checked over IPv6 first, so a forgotten AAAA record stops them.
  return { ...base, dns, https, found: a ?? [], six: dns === "proxied" ? [] : six ?? [], ...zone };
}

export async function domainStatus(app) {
  const ip = await addressOf(app.server_id), base = app.server_id ? "" : appsDomain();
  const free = base && base.replace(/^(http:\/\/)?/, (s) => `${s}${app.name}.`), mine = parseDomains(app.domains);
  return { ip, stack: stackServices(app), free: free && !mine.some((d) => bareHost(d) === bareHost(free)) ? free : null, domains: await Promise.all(mine.map((d) => check(d, ip, app.server_id))),
    services: await Promise.all(parseServiceDomains(app.service_domains).map(async (r) => ({ ...await check(r.domain, ip, app.server_id), target: `${r.service}:${r.port}` }))) };
}

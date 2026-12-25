// Container names resolve to the loopback address of their process, like on a Docker network.
import dns from "node:dns";
const real = dns.lookup;
dns.lookup = (host, options, cb) => {
  const n = /^dh-.*-(\d+)$/.exec(host)?.[1];
  if (!n) return real(host, options, cb);
  const address = `127.0.0.${Number(n) + 10}`;
  if (options.all) cb(null, [{ address, family: 4 }]); else cb(null, address, 4);
};

// GitHub, GitLab and a Gitea server at git.test, for the token "good".
import fs from "node:fs";
import path from "node:path";
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, options) => {
  const u = new URL(input);
  if (u.host === "api.ipify.org") return new Response("203.0.113.7");
  if (["discord.com", "api.telegram.org", "hooks.slack.com"].includes(u.host)) {
    if (fs.existsSync(path.join(process.env.FAKE_HOME, "chat-broken"))) return new Response(null, { status: 404 });
    fs.appendFileSync(path.join(process.env.FAKE_HOME, "chat.log"), `${JSON.stringify({ url: u.href, ...JSON.parse(options.body) })}\n`);
    return new Response(null, { status: 204 });
  }
  if (u.host === "oauth2.googleapis.com" || u.host === "analyticsadmin.googleapis.com") return google(u, options);
  const api = { "api.github.com": "", "gitlab.com": "/api/v4", "git.test": "/api/v1" }[u.host];
  if (api === undefined) return realFetch(input, options);
  const token = Object.values(options.headers).join(" "), revoked = fs.existsSync(path.join(process.env.FAKE_HOME, "revoked"));
  if (!/\bgood\b/.test(token) || revoked) return Response.json({}, { status: 401 });
  const route = u.pathname.slice(api.length), names = fs.readdirSync(path.join(process.env.FAKE_HOME, "repos"));
  if (route === "/user") return Response.json({ login: "vera", username: "vera" }, { headers: u.host === "api.github.com" ? { "github-authentication-token-expiration": "2030-01-02 03:04:05 UTC" } : {} });
  if (route === "/personal_access_tokens/self") return Response.json({ expires_at: "2030-01-02" });
  if (route === "/user/repos" || route === "/projects") return Response.json(names.map((n) => ({ full_name: n, path_with_namespace: `team/${n}`, private: true, visibility: "private", default_branch: "main" })));
  if (/\/hooks(\/7)?$/.test(route)) {
    const f = path.join(process.env.FAKE_HOME, "hook.json");
    if (options.method === "POST") { fs.writeFileSync(f, JSON.stringify({ id: 7, route, ...JSON.parse(options.body) })); return Response.json({}, { status: 201 }); }
    return Response.json(fs.existsSync(f) ? [JSON.parse(fs.readFileSync(f, "utf8"))] : []);
  }
  if (route.endsWith("/branches")) return Response.json([{ name: "main" }, { name: "dev" }]);
  return Response.json({}, { status: 404 });
};

// Public DNS and certificates. Everything named good is set up right, on the server 203.0.113.7.
import tls from "node:tls";
import { EventEmitter } from "node:events";
const none = () => { throw Object.assign(new Error("none"), { code: "ENODATA" }); };
Object.assign(dns.promises.Resolver.prototype, {
  resolve4: async (h) => (h.startsWith("good") ? ["203.0.113.7"] : h.startsWith("nocert") ? ["203.0.113.7"] : h.startsWith("wrong") ? ["198.51.100.9"] : h.startsWith("cloud") ? ["104.16.1.1"] : none()),
  resolve6: async () => none(),
  resolveSoa: async (h) => (h === "example.com" ? { nsname: "x" } : none()),
  resolveNs: async () => ["amy.ns.cloudflare.com"],
});
tls.connect = ({ servername }) => { const s = Object.assign(new EventEmitter(), { authorized: /^(good|cloud)/.test(servername), destroy() {} }); setImmediate(() => s.emit("secureConnect")); return s; };

// Google Analytics with one account. What was made is kept in google.json.
import crypto from "node:crypto";
async function google(u, { method = "GET", headers, body }) {
  const f = path.join(process.env.FAKE_HOME, "google.json"), db = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : { properties: [], streams: {}, bindings: {} };
  const answer = (o, status = 200) => { fs.writeFileSync(f, JSON.stringify(db)); return Response.json(o, { status }); };
  if (u.pathname === "/token") {
    const [head, claims, sign] = new URLSearchParams(body).get("assertion").split("."), pub = fs.readFileSync(path.join(process.env.FAKE_HOME, "google.pub"));
    if (!crypto.verify("RSA-SHA256", Buffer.from(`${head}.${claims}`), pub, Buffer.from(sign, "base64url"))) return answer({ error: "invalid_grant", error_description: "Invalid JWT Signature." }, 400);
    return answer({ access_token: JSON.parse(Buffer.from(claims, "base64url")).scope.split("/").at(-1) });
  }
  const scope = headers.authorization.split(" ")[1], data = body && JSON.parse(body), denied = () => answer({ error: { code: 403, message: "denied" } }, 403);
  if (u.pathname === "/v1beta/accountSummaries") return answer({ accountSummaries: db.empty ? [] : [{ account: "accounts/1", displayName: "Agency" }, { account: "accounts/2", displayName: "Other" }] });
  if (u.pathname === "/v1beta/properties") { db.properties.push({ name: `properties/${db.properties.length + 100}`, ...data }); return answer(db.properties.at(-1)); }
  const [, version, p, kind, id] = /^\/(v1\w+)\/(properties\/\d+)\/(\w+)(?:\/(\w+))?$/.exec(u.pathname);
  if (kind === "dataStreams") {
    if (method === "GET") return answer({ dataStreams: db.streams[p] });
    if (fs.existsSync(path.join(process.env.FAKE_HOME, "stream-broken"))) return answer({ error: { message: "try later" } }, 500);
    db.streams[p] = [{ ...data, webStreamData: { ...data.webStreamData, measurementId: `G-FAKE${p.split("/")[1]}` } }]; return answer(db.streams[p][0]);
  }
  if (version !== "v1alpha" || scope !== "analytics.manage.users") return denied();
  const list = db.bindings[p] ??= [];
  if (method === "GET") return answer({ accessBindings: list });
  if (method === "DELETE") { db.bindings[p] = list.filter((b) => !b.name.endsWith(`/${id}`)); return answer({}); }
  list.push({ name: `${p}/accessBindings/b${list.length + 1}`, ...data }); return answer(list.at(-1));
}

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

// Each test file has its own panel and its own app port, so the files can run side by side.
export const PORT = Number(process.env.TEST_PANEL_PORT), APP_PORT = PORT + 2000;
export const home = fs.mkdtempSync(path.join(os.tmpdir(), "deckhand-test-"));
const here = import.meta.dirname, base = `http://127.0.0.1:${PORT}`;
for (const d of ["containers", "images", "volumes", "repos"]) fs.mkdirSync(path.join(home, d));
fs.writeFileSync(path.join(home, "gitconfig"), `[url "${pathToFileURL(path.join(home, "repos")).href}/"]\n\tinsteadOf = https://git.test/\n[user]\n\tname = t\n\temail = t@t\n[init]\n\tdefaultBranch = main\n`);
export const env = { ...process.env, WATCH_SECONDS: "0.5", FAKE_HOME: home, FAKE_OWNER: String(process.pid), DATA_DIR: path.join(home, "data"), SECRET_KEY: "test", SETUP_CODE: "code", PANEL_DOMAIN: "panel.test", PANEL_PORT: String(PORT),
  GIT_CONFIG_GLOBAL: path.join(home, "gitconfig"), GIT_ALLOW_PROTOCOL: "file", DOCKER_BIN: JSON.stringify([process.execPath, path.join(here, "docker.js")]) };
delete env.NODE_TEST_CONTEXT;

/** Docker's own socket: the list of containers and the events. */
const socket = process.platform === "win32" ? `\\\\.\\pipe\\deckhand-${process.pid}` : path.join(home, "docker.sock");
env.DOCKER_SOCKET = socket;
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const states = () => containers().flatMap((n) => { try { const c = JSON.parse(fs.readFileSync(path.join(home, "containers", `${n}.json`), "utf8")); return [[n, alive(c.pid)]]; } catch { return []; } });
const open = new Set();
let engine;
export function dockerUp() {
  engine = http.createServer((req, res) => {
    if (req.url.startsWith("/containers/json")) return res.end(JSON.stringify(states().map(([n, up]) => ({ Names: [`/${n}`], State: up ? "running" : "exited", Status: "" }))));
    res.writeHead(200).flushHeaders();
    let seen = new Map(states());
    const timer = setInterval(() => {
      const now = new Map(states());
      for (const [n, up] of now) if (seen.has(n) && seen.get(n) !== up) res.write(`${JSON.stringify({ Action: up ? "start" : "die", Actor: { Attributes: { name: n, exitCode: "1" } } })}\n`);
      seen = now;
    }, 100);
    open.add(res);
    res.on("close", () => { clearInterval(timer); open.delete(res); });
  }).listen(socket);
}
export function dockerDown() { engine.close(); for (const r of open) r.destroy(); }

let panel, cookie = "", output = "";
export async function boot() {
  if (!engine) dockerUp();
  panel = spawn(process.execPath, ["--max-semi-space-size=1", "--max-old-space-size=96", "--import", pathToFileURL(path.join(here, "dns.js")).href, path.join(here, "..", "..", "src", "server.js")], { env, stdio: ["ignore", "pipe", "pipe"] });
  for (const s of [panel.stdout, panel.stderr]) s.on("data", (d) => { output += d; });
  await until(async () => (await fetch(`${base}/healthz`).catch(() => null))?.ok);
}
export const kill = () => new Promise((r) => { panel.on("exit", r); panel.kill("SIGKILL"); });
export async function until(fn, ms = 20_000) {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) { const v = await fn(); if (v) return v; }
  throw new Error(`Timed out waiting for ${fn}\n${output}`);
}
export async function call(p, body, headers = {}) {
  const res = await fetch(base + p, body === undefined ? { headers: { cookie, ...headers } } : { method: "POST", headers: { cookie, origin: base, ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
  if (res.headers.get("set-cookie")) cookie = res.headers.get("set-cookie").split(";")[0];
  return { status: res.status, ...(await res.json()) };
}
const git = (dir, ...a) => execFileSync("git", ["-C", dir, ...a], { env: { ...env, GIT_ALLOW_PROTOCOL: "file" }, stdio: "pipe" });
export function push(name, fake) {
  const dir = path.join(home, "repos", name);
  if (!fs.existsSync(dir)) { fs.mkdirSync(dir); git(dir, "init", "-q"); fs.writeFileSync(path.join(dir, "Dockerfile"), "FROM x\nARG PUBLIC_URL\n"); }
  fs.writeFileSync(path.join(dir, "fake.json"), JSON.stringify(fake));
  git(dir, "add", "."); git(dir, "commit", "-qm", `version ${fake.version}`);
}
export const finished = async (id) => until(async () => { const d = await call(`/api/deployments/${id}`); return !["queued", "running"].includes(d.status) && d; });
export const deploy = async (app) => finished((await call(`/api/apps/${app}/deploy`, {})).deployment);
export const create = async (o) => { const r = await call("/api/apps", { type: "git", repo: `https://git.test/${o.name}`, port: APP_PORT, health_path: "/", health_seconds: 3, deploy: true, ...o }); assert.equal(r.status, 200, r.error); return { id: r.id, d: await finished(r.deployment) }; };
export const caddy = () => fs.readFileSync(path.join(home, "data", "caddy", "Caddyfile"), "utf8");
/** What a visitor of the domain gets, through the address the proxy was given. */
export const visit = (domain) => new Promise((resolve, reject) => {
  const m = new RegExp(`${domain} \\{[^}]*reverse_proxy dh-[a-z-]+-(\\d+):(\\d+)`).exec(caddy());
  if (!m) return reject(new Error(`no route for ${domain}`));
  http.get({ host: `127.0.0.${Number(m[1]) + 10}`, port: m[2], agent: false }, (r) => { let s = ""; r.on("data", (d) => { s += d; }).on("end", () => resolve(JSON.parse(s))); }).on("error", reject);
});
export const containers = () => fs.readdirSync(path.join(home, "containers")).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5));

export const fakeDocker = (...a) => execFileSync(process.execPath, [path.join(here, "docker.js"), ...a], { env });
export const signUp = () => call("/api/setup", { code: "code", password: "a long password" });
export async function clean() {
  await kill();
  dockerDown();
  for (const n of containers()) fakeDocker("rm", "--force", n);
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
}
/** The live messages of the panel, as an open page gets them. */
export async function listen() {
  const got = [], stop = new AbortController();
  const res = await fetch(`${base}/api/events`, { headers: { cookie }, signal: stop.signal });
  const read = async () => {
    let s = "";
    for await (const c of res.body.pipeThrough(new TextDecoderStream())) {
      s += c;
      for (let i; (i = s.indexOf("\n\n")) >= 0; s = s.slice(i + 2)) {
        const m = /event: (\w+)\ndata: (.*)/.exec(s.slice(0, i));
        if (m) got.push({ event: m[1], at: Date.now(), ...JSON.parse(m[2]) });
      }
    }
  };
  read().catch(() => {});
  return { got, stop: () => stop.abort() };
}
export const pid = () => panel.pid;

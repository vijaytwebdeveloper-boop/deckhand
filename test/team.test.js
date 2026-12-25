import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
process.env.TEST_PANEL_PORT = "18481";
const { until, boot, caddy, call, clean, containers, create, deploy, env, finished, home, push, signUp, visit } = await import("./fake/harness.js");
let web;
before(async () => { await boot(); await signUp(); push("web", { version: 1 }); web = (await create({ name: "web", domains: "web.test, www.web.test" })).id; });
after(clean);
const base = "http://127.0.0.1:18481";
async function as(name, password) {
  const res = await fetch(`${base}/api/login`, { method: "POST", headers: { origin: base, "x-forwarded-for": name }, body: JSON.stringify({ name, password }) });
  const cookie = res.headers.get("set-cookie")?.split(";")[0] ?? "";
  return Object.assign((p, body) => call(p, body, { cookie }), { code: res.status });
}

test("roles: what a member and a viewer may do", async () => {
  assert.equal((await call("/api/users", { name: "Mia", role: "member", password: "member password" })).status, 200);
  assert.equal((await call("/api/users", { name: "vic", role: "viewer", password: "viewer password" })).status, 200);
  for (const b of [{ name: "mia", role: "member", password: "member password" }, { name: "x", role: "boss", password: "member password" }, { name: "x", role: "member", password: "short" }]) assert.equal((await call("/api/users", b)).status, 400);
  await call(`/api/apps/${web}/env`, { items: [{ name: "TOKEN", value: "hush-hush" }] });
  const mia = await as("mia", "member password"), vic = await as("vic", "viewer password");
  assert.equal((await as("mia", "wrong")).code, 401); assert.equal((await as("nobody", "wrong")).code, 401);
  assert.equal((await mia(`/api/apps/${web}`)).env_items[0].value, "hush-hush");
  const d = await finished((await mia(`/api/apps/${web}/deploy`, {})).deployment); assert.equal(d.status, "live");
  assert.equal((await mia(`/api/apps/${web}`)).deployments[0].by, "mia");
  const seen = await vic(`/api/apps/${web}`); assert.equal(seen.status, 200); assert.ok(!JSON.stringify(seen).includes("hush-hush")); assert.equal(seen.hook_secret, undefined);
  for (const p of [`/api/apps/${web}/deploy`, `/api/apps/${web}/stop`, `/api/apps/${web}/env`, `/api/apps/${web}/command`, "/api/apps", "/api/users", "/api/shared"]) assert.equal((await vic(p, {})).status, 403, p);
  assert.equal((await vic(`/api/apps/${web}/jobs`)).status, 403);
  for (const p of ["/api/users", "/api/servers", "/api/shared", "/api/settings/zone", "/api/proxy/0/restart", "/api/channels", "/api/sources"]) assert.equal((await mia(p, {})).status, 403, p);
  for (const p of ["/api/users", "/api/settings", "/api/proxy/0"]) assert.equal((await mia(p)).status, 403, p);
  const { users } = await call("/api/users"), id = (n) => users.find((u) => u.name === n).id;
  assert.ok(!JSON.stringify(users).includes("password"));
  await call(`/api/users/${id("mia")}`, { role: "viewer" }); assert.equal((await mia("/api/overview")).status, 401, "a new role ends the session");
  await call(`/api/users/${id("vic")}/delete`, {}); assert.equal((await vic("/api/overview")).status, 401);
  assert.equal((await call(`/api/users/${id("admin")}`, { role: "viewer" })).status, 400); assert.equal((await call(`/api/users/${id("admin")}/delete`, {})).status, 400);
  assert.equal((await call("/api/password", { old: "no", password: "another password" })).status, 400);
});

test("shared variables, and variables only for the build or the running app", async () => {
  await call("/api/shared", { items: [{ name: "HOST", value: "db.internal" }] });
  assert.equal((await call(`/api/apps/${web}/env`, { items: [{ name: "URL", value: "pg://{{shared.HOST}}/x" }, { name: "PUBLIC_URL", value: "b", scope: "build" }, { name: "R", value: "r", scope: "run" }] })).status, 200);
  assert.equal((await deploy(web)).status, "live");
  const env = (await visit("web.test")).env;
  assert.equal(env.URL, "pg://db.internal/x"); assert.equal(env.R, "r"); assert.equal(env.PUBLIC_URL, undefined);
  const images = fs.readdirSync(path.join(home, "images")).map((f) => JSON.parse(fs.readFileSync(path.join(home, "images", f)))), last = images.find((i) => i.secret?.includes("db.internal"));
  assert.ok(last.secret.includes("PUBLIC_URL='b'") && !last.secret.includes("R='r'"));
  assert.equal((await call(`/api/apps/${web}`)).pending, false);
  assert.equal((await call(`/api/apps/${web}`)).env_items[1].scope, "build");
  await call("/api/shared", { items: [{ name: "HOST", value: "other" }] }); assert.equal((await call(`/api/apps/${web}`)).pending, true);
  assert.match((await call("/api/shared", { items: [] })).error, /still used by web/);
});

test("proxy settings of an app", async () => {
  const a = await call(`/api/apps/${web}`), save = (o) => call(`/api/apps/${web}`, { ...a, ...o });
  assert.equal((await save({ redirect: true, auth_user: "guest" })).status, 400);
  assert.equal((await save({ redirect: true, auth_user: "guest", auth_password: "p", body_mb: 20, caddy_extra: "header X-A b" })).status, 200);
  for (const t of ["\nweb.test {", "www.web.test {\n\tredir https://web.test{uri} permanent", "guest $2a$14$fake", "max_size 20MB", "\theader X-A b", "header_up -Authorization"]) assert.ok(caddy().includes(t), t);
  const p = await call("/api/proxy/0"); assert.ok(p.config.includes("guest (password hash)") && !p.config.includes("$2a$"));
  fs.writeFileSync(path.join(home, "proxy-broken"), "");
  assert.match((await save({ caddy_extra: "nonsense" })).error, /except for the domains/); fs.rmSync(path.join(home, "proxy-broken"));
  assert.equal((await call(`/api/apps/${web}`)).caddy_extra, "header X-A b"); assert.ok(!caddy().includes("nonsense"));
  assert.equal((await call(`/api/apps/${web}`)).auth_hash, undefined);
});

test("Docker Compose: start, bad version, rollback, delete", async () => {
  const repo = path.join(home, "repos", "shop"), version = (v, more = {}) => {
    push("shop", { version: v });
    fs.writeFileSync(path.join(repo, "compose.yaml"), JSON.stringify({ services: { db: { image: "postgres" }, web: { image: "nginx", ports: [{ target: 20481, published: "80" }], environment: { FAKE: JSON.stringify({ version: v, ...more }) } } } }));
    push("shop", { version: v, n: 1 });
  };
  version(1);
  const { id, d } = await create({ name: "shop", type: "compose", domains: "shop.test", port: 3000, env: "A=it's" });
  assert.equal(d.status, "live", d.log); assert.match(d.log, /port 80 is not opened/);
  const up = () => caddy().includes("reverse_proxy dh-shop-web-1:20481");
  assert.ok(up()); assert.ok(containers().includes("dh-shop-web-1"));
  const running = () => JSON.parse(JSON.parse(fs.readFileSync(path.join(home, "stack.json"))).services.web.environment.FAKE).version;
  version(2, { crash: true });
  const bad = await deploy(id); assert.equal(bad.status, "failed"); assert.match(bad.log, /previous version again/); assert.equal(running(), 1); assert.ok(up());
  version(3); assert.equal((await deploy(id)).status, "live"); assert.equal(running(), 3);
  const old = (await call(`/api/apps/${id}`)).deployments.filter((x) => x.can_rollback).at(-1);
  assert.equal((await finished((await call(`/api/apps/${id}/rollback`, { deployment: old.id })).deployment)).status, "live"); assert.equal(running(), 1);
  assert.equal((await call(`/api/apps/${id}/delete`, { confirm: "shop" })).status, 200); assert.ok(!containers().includes("dh-shop-web-1")); assert.ok(!caddy().includes("shop.test"));
});

test("Docker Compose: a backend with its own domain", async () => {
  const repo = path.join(home, "repos", "duo"), fake = (v) => JSON.stringify({ version: v });
  push("duo", { version: 1 });
  fs.writeFileSync(path.join(repo, "compose.yaml"), JSON.stringify({ services: { frontend: { image: "a", ports: [{ target: 20482 }], environment: { FAKE: fake(1) } }, backend: { image: "b", ports: [{ target: 20483 }], environment: { PORT: "20483", FAKE: fake(1) } } } }));
  push("duo", { version: 1, n: 1 });
  const { id, d } = await create({ name: "duo", type: "compose", service: "frontend", port: 20482, domains: "duo.test", service_domains: "API.duo.test backend:20483" });
  assert.equal(d.status, "live", d.log); assert.match(d.log, /api\.duo\.test goes to backend, port 20483/);
  const api = () => /\napi\.duo\.test \{[^}]*reverse_proxy dh-duo-backend-1:20483/.test(caddy());
  assert.ok(caddy().includes("reverse_proxy dh-duo-frontend-1:20482")); assert.ok(api());
  assert.ok(fs.readFileSync(path.join(home, "calls.log"), "utf8").includes('["network","connect","deckhand","dh-duo-backend-1"]'));
  const a = await call(`/api/apps/${id}`), save = (o) => call(`/api/apps/${id}`, { ...a, ...o });
  assert.match((await save({ service_domains: "x.duo.test nothing:1" })).error, /no service nothing/); assert.ok(api());
  assert.match((await save({ service_domains: "duo.test backend:1" })).error, /listed twice/); assert.match((await save({ service_domains: "api.duo.test" })).error, /like api\.example\.com/);
  assert.match((await call("/api/apps", { ...a, name: "thief", type: "git", domains: "api.duo.test", service_domains: "" })).error, /already used by duo/);
  assert.equal((await call(`/api/apps/${id}/domains`)).services[0].target, "backend:20483");
  assert.equal((await call(`/api/apps/${id}/domains`, { domains: "duo.test, www.duo.test" })).status, 200); assert.ok(api());
  assert.equal((await save({ auth_user: "guest", auth_password: "p" })).status, 200); for (const n of ["duo", "api\\.duo"]) assert.match(caddy(), new RegExp(`\\n${n}\\.test \\{[^}]*guest \\$2a`));
  assert.equal((await save({ service_domains: "" })).status, 200); assert.ok(!api());
  // The same from the Domains tab, which knows the services and their ports.
  const tab = (service_domains) => call(`/api/apps/${id}/domains`, { domains: "duo.test", service_domains });
  assert.deepEqual((await call(`/api/apps/${id}/domains`)).stack, [{ name: "frontend", main: true, port: 20482 }, { name: "backend", main: false, port: 20483 }]);
  assert.equal((await tab("api.duo.test backend:20483")).status, 200); assert.ok(api());
  assert.equal((await tab("duo.test backend:1")).status, 400); assert.match((await tab("x.duo.test nothing:1")).error, /no service nothing/); assert.ok(api());
  assert.equal((await tab("")).status, 200); assert.ok(!api());
  // All services on the shared network, only when asked.
  const calls = () => fs.readFileSync(path.join(home, "calls.log"), "utf8").split('["network","connect","deckhand","dh-duo-backend-1"]').length;
  let n = calls(); assert.equal((await deploy(id)).status, "live"); assert.equal(calls(), n);
  assert.equal((await save({ service_domains: "", join_apps: true })).status, 200); assert.equal((await call(`/api/apps/${id}`)).join_apps, 1);
  n = calls(); assert.equal((await deploy(id)).status, "live"); assert.equal(calls(), n + 1);
  await call(`/api/apps/${id}/delete`, { confirm: "duo" });
});

test("a Git app with only a Compose file becomes a Compose app", async () => {
  const repo = path.join(home, "repos", "auto"), git = (...a) => execFileSync("git", ["-C", repo, ...a], { env, stdio: "pipe" });
  push("auto", { version: 1 });
  fs.rmSync(path.join(repo, "Dockerfile"));
  for (const d of ["frontend", "server"]) { fs.mkdirSync(path.join(repo, d)); fs.writeFileSync(path.join(repo, d, "Dockerfile"), "FROM x\n"); }
  const fake = JSON.stringify({ version: 1 });
  fs.writeFileSync(path.join(repo, "docker-compose.yml"), JSON.stringify({ services: { frontend: { image: "a", ports: [{ target: 20484, published: "5003" }], environment: { FAKE: fake } }, backend: { image: "b", ports: [{ target: 20485, published: "4018" }] } } }));
  git("add", "-A"); git("commit", "-qm", "compose");
  const { id, d } = await create({ name: "auto", port: 3000, domains: "auto.test" });
  assert.equal(d.status, "live", d.log); assert.match(d.log, /with Docker Compose from now on/);
  const a = await call(`/api/apps/${id}`); assert.equal(a.type, "compose"); assert.equal(a.port, 20484);
  assert.ok(caddy().includes("reverse_proxy dh-auto-frontend-1:20484")); assert.equal((await deploy(id)).status, "live");
});

test("Docker Compose: values the file asks for are filled in once", async () => {
  const repo = path.join(home, "repos", "fill"), write = (n, more = "") => { push("fill", { version: n }); fs.writeFileSync(path.join(repo, "compose.yaml"), JSON.stringify({ services: { db: { image: "postgres:17", environment: { P: "${DB_PASSWORD:?x}" } }, web: { image: "a", ports: [{ target: 20484 }], environment: { O: `\${APP_ORIGIN:?x}${more}`, FAKE: JSON.stringify({ version: n }) } } } })); push("fill", { version: n, n }); };
  await call("/api/shared", { items: [{ name: "HOST", value: "other" }, { name: "SMTP_HOST", value: "mail.test" }, { name: "MINE", value: "9" }, { name: "UNASKED", value: "secret" }] });
  write(1, "${SMTP_HOST:-}${MINE:-}");
  const { id, d } = await create({ name: "fill", type: "compose", service: "web", port: 20484, domains: "fill.test", env: "APP_ORIGIN=\nMINE=1" });
  assert.equal(d.status, "live", d.log); assert.match(d.log, /APP_ORIGIN=https:\/\/fill\.test/);
  const vars = async () => Object.fromEntries((await call(`/api/apps/${id}`)).env_items.map((i) => [i.name, i.value])), v = await vars();
  assert.deepEqual(Object.keys(v).sort(), ["APP_ORIGIN", "DB_PASSWORD", "MINE", "SMTP_HOST"]); assert.equal(v.SMTP_HOST, "{{shared.SMTP_HOST}}"); assert.equal(v.MINE, "1", "the value of the app wins"); assert.match(v.DB_PASSWORD, /^\w{32}$/); assert.ok(!d.log.includes(v.DB_PASSWORD), "the password is not in the log");
  assert.equal((await call(`/api/apps/${id}`)).pending, false);
  assert.deepEqual((await call(`/api/apps/${id}/jobs`)).services.toSorted(), ["db", "web"]);
  assert.match((await call(`/api/apps/${id}/command`, { command: "ls", service: "other" })).error, /no service other/); assert.equal((await call(`/api/apps/${id}/command`, { command: "ls", service: "db" })).status, 200);
  await until(() => fs.readFileSync(path.join(home, "calls.log"), "utf8").includes('["exec","dh-fill-db-1","sh","-c","ls"]'));
  push("plain", { version: 1, port: 20485 }); fs.writeFileSync(path.join(home, "repos", "plain", ".env.example"), "SMTP_HOST=\nOTHER=\n"); push("plain", { version: 1, n: 1 });
  const p = await create({ name: "plain", port: 20485, domains: "plain.test" }); assert.equal(p.d.status, "live", p.d.log); assert.deepEqual((await call(`/api/apps/${p.id}`)).env_items.map((i) => i.value), ["{{shared.SMTP_HOST}}"]); assert.equal((await call(`/api/apps/${p.id}`)).pending, false);
  write(2, "${JWT_SECRET:?x}${UNASKED:-}"); const n = (await call(`/api/apps/${id}/deploy`, {})).deployment;
  await until(async () => !["queued", "running"].includes((await call(`/api/deployments/${n}`)).status));
  assert.deepEqual(await vars(), v, "nothing is made up for an app that already ran"); assert.ok((await call(`/api/apps/${id}`)).expected_env.includes("JWT_SECRET"));
});

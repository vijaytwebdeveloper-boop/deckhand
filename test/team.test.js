import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
process.env.TEST_PANEL_PORT = "18481";
const { boot, caddy, call, clean, containers, create, deploy, finished, home, push, signUp, visit } = await import("./fake/harness.js");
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

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
process.env.TEST_PANEL_PORT = "18483";
const { boot, caddy, call, clean, create, home, push, signUp } = await import("./fake/harness.js");
let web;
before(async () => { await boot(); await signUp(); for (const n of ["web", "other"]) push(n, { version: 1 }); web = (await create({ name: "web" })).id; await create({ name: "other", domains: "taken.example.com" }); });
after(clean);
const set = (domains, more) => call(`/api/apps/${web}/domains`, { domains, ...more });

test("a domain is connected, checked and explained", async () => {
  assert.equal((await set("good.example.com, nocert.example.com, wrong.example.com, new.shop.example.com, cloud.example.com, http://good2.example.com")).status, 200);
  assert.ok(caddy().includes("good.example.com, nocert.example.com"));
  const r = await call(`/api/apps/${web}/domains`), of = (h) => r.domains.find((d) => d.host === `${h}.example.com`);
  assert.equal(r.ip, "203.0.113.7");
  const seen = (h) => [of(h).dns, of(h).https];
  assert.deepEqual(seen("good"), ["ok", "ok"]); assert.deepEqual(seen("nocert"), ["ok", "waiting"]); assert.deepEqual(seen("cloud"), ["proxied", "ok"]); assert.deepEqual(seen("good2"), ["ok", "off"]);
  assert.deepEqual(seen("wrong"), ["wrong", "waiting"]); assert.deepEqual(of("wrong").found, ["198.51.100.9"]);
  assert.deepEqual(seen("new.shop"), ["missing", "waiting"]); assert.equal(of("new.shop").name, "new.shop"); assert.equal(of("new.shop").zone, "example.com"); assert.equal(of("new.shop").provider.name, "Cloudflare");
});

test("refused domains change nothing, and saving the settings keeps them", async () => {
  await set("good.example.com, www.good.example.com", { redirect: true });
  assert.match(caddy(), /www\.good\.example\.com \{\n\tredir https:\/\/good\.example\.com/);
  assert.match((await set("taken.example.com")).error, /already used by other/); assert.match((await set("panel.test")).error, /this panel/); assert.equal((await set("a b/c")).status, 400);
  const before = caddy();
  fs.writeFileSync(path.join(home, "proxy-broken"), "");
  assert.match((await set("x.example.com")).error, /Nothing was changed/);
  fs.rmSync(path.join(home, "proxy-broken"));
  assert.equal(caddy(), before);
  const { domains, redirect, ...a } = await call(`/api/apps/${web}`);
  assert.equal(domains, "good.example.com, www.good.example.com"); assert.equal(redirect, 1);
  assert.equal((await call(`/api/apps/${web}`, { ...a, memory_mb: 64 })).status, 200);
  assert.equal(caddy(), before);
  assert.equal((await set("")).status, 200); assert.ok(!caddy().includes("good.example.com"));
});

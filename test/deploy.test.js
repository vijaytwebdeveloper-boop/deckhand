import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
process.env.TEST_PANEL_PORT = "18473";
const { APP_PORT, boot, caddy, call, clean, containers, create, deploy, finished, home, push, visit } = await import("./fake/harness.js");

before(boot);
after(clean);

test("setup and sign-in", async () => {
  assert.equal((await call("/api/overview")).status, 401);
  assert.equal((await call("/api/setup", { code: "wrong", password: "a long password" })).status, 401);
  assert.equal((await call("/api/setup", { code: "code", password: "short" })).status, 400);
  assert.equal((await call("/api/setup", { code: "code", password: "a long password" })).status, 200);
  assert.equal((await call("/api/setup", { code: "code", password: "another password" })).status, 409);
  assert.equal((await call("/api/overview")).status, 200);
  assert.equal((await call("/api/apps", {}, { origin: "https://app.panel.test" })).status, 403);
  const other = { "x-forwarded-for": "9.9.9.9" };
  for (let i = 0; i < 8; i++) assert.equal((await call("/api/login", { password: "no" }, other)).status, 401);
  assert.equal((await call("/api/login", { password: "a long password" }, other)).status, 429);
});

let web;
test("deploys from Git and replaces the version without a gap", async () => {
  push("web", { version: 1 });
  const { id, d } = await create({ name: "web", domains: "web.test", env: "PUBLIC_URL=https://web.test\nTOKEN=it's secret" });
  web = id;
  assert.equal(d.status, "live", d.log);
  const seen = await visit("web.test");
  assert.equal(seen.version, 1); assert.equal(seen.env.TOKEN, "it's secret"); assert.equal(seen.env.PORT, String(APP_PORT));
  assert.ok(!seen.env.SECRET_KEY);
  const image = JSON.parse(fs.readFileSync(path.join(home, "images", fs.readdirSync(path.join(home, "images"))[0])));
  assert.deepEqual(image.buildArgs, [["PUBLIC_URL", "https://web.test"]]);
  assert.match(image.secret, /TOKEN='it'\\''s secret'/);
  assert.ok(!d.log.includes("s secret")); assert.ok(!fs.readFileSync(path.join(home, "calls.log"), "utf8").includes("s secret"));

  push("web", { version: 2, warmUp: 1500 });
  let running = true, visits = 0;
  const visitor = (async () => { const got = new Set(); while (running) { got.add((await visit("web.test")).version); visits++; await new Promise((r) => setTimeout(r, 10)); } return got; })();
  const second = await deploy(id);
  await visit("web.test"); running = false;
  assert.equal(second.status, "live", second.log);
  assert.deepEqual([...(await visitor)].filter(Boolean), [1, 2]); assert.ok(visits > 20);
  assert.equal(containers().length, 1);
});

test("a bad version never replaces a good one", async () => {
  for (const [fake, why] of [[{ version: 3, crash: true }, /stopped while starting[\s\S]*/], [{ version: 3, buildFails: true }, /npm run build failed/]]) {
    push("web", { ...fake, n: Math.random() });
    const d = await deploy(web);
    assert.equal(d.status, "failed"); assert.match(d.error, why);
    if (fake.crash) assert.match(d.log, /cannot find DATABASE_URL/);
    assert.equal((await visit("web.test")).version, 2);
  }
  push("web", { version: 3, status: 500 });
  const d = await deploy(web);
  assert.match(d.error, /HTTP status 500/);
  fs.writeFileSync(path.join(home, "proxy-broken"), "");
  push("web", { version: 3 });
  assert.match((await deploy(web)).error, /proxy did not accept/);
  fs.rmSync(path.join(home, "proxy-broken"));
  assert.equal((await visit("web.test")).version, 2);
  assert.equal(containers().length, 1);
});

test("webhook, rollback, stop and start", async () => {
  push("web", { version: 4 });
  const { hook_secret } = await call(`/api/apps/${web}`);
  const hook = (p, secret = hook_secret, event = "push") => { const body = JSON.stringify(p); return call(`/hooks/github/${web}`, body, { cookie: "", origin: "", "x-github-event": event, "x-hub-signature-256": `sha256=${crypto.createHmac("sha256", secret).update(body).digest("hex")}` }); };
  assert.equal((await hook({ ref: "refs/heads/main" }, "wrong")).status, 401);
  for (const p of [{ ref: "refs/heads/dev" }, { ref: "refs/heads/main", deleted: true }, { ref: "refs/heads/main", head_commit: { message: "x [skip deploy]" } }]) assert.equal((await hook(p)).deployment, undefined);
  const r = await hook({ ref: "refs/heads/main", head_commit: { message: "go" } });
  assert.equal(r.status, 202);
  assert.equal((await finished(r.deployment)).status, "live");
  assert.equal((await visit("web.test")).version, 4);

  const first = (await call(`/api/apps/${web}`)).deployments.filter((d) => d.can_rollback).at(-1);
  const back = await finished((await call(`/api/apps/${web}/rollback`, { deployment: first.id })).deployment);
  assert.equal(back.status, "live", back.log);
  assert.equal((await visit("web.test")).version, 1);

  assert.equal((await call(`/api/apps/${web}/stop`, {})).status, 200);
  assert.ok(!caddy().includes("web.test"));
  assert.equal((await finished((await call(`/api/apps/${web}/restart`, {})).deployment)).status, "live");
  assert.equal((await visit("web.test")).version, 1);
});

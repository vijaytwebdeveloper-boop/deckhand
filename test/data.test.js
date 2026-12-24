import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
process.env.TEST_PANEL_PORT = "18474";
const { APP_PORT, boot, caddy, call, clean, containers, create, deploy, fakeDocker, finished, home, kill, push, signUp, until, visit } = await import("./fake/harness.js");

let web;
before(async () => {
  await boot();
  await signUp();
  push("web", { version: 1 });
  web = (await create({ name: "web", domains: "web.test" })).id;
});
after(clean);

let crm;
test("an app with persistent folders never runs twice at once, and comes back after a failure", async () => {
  push("crm", { version: 1 });
  const { id, d } = await create({ name: "crm", domains: "crm.test", mounts: "/app/data" });
  crm = id;
  assert.equal(d.status, "live", d.log);
  push("crm", { version: 2 });
  assert.equal((await deploy(id)).status, "live"); // the fake app exits when the folder is still in use
  assert.equal((await visit("crm.test")).version, 2);
  push("crm", { version: 3, crash: true });
  const bad = await deploy(id);
  assert.equal(bad.status, "failed"); assert.match(bad.log, /Starting the old version again/);
  await until(() => visit("crm.test").then((v) => v.version === 2, () => false));
});

test("cancel, newest wins, and recovery after a crash of the panel", async () => {
  push("web", { version: 5, slowBuild: true });
  const a = (await call(`/api/apps/${web}/deploy`, {})).deployment;
  await until(async () => (await call(`/api/deployments/${a}`)).log.includes("Building"));
  const b = (await call(`/api/apps/${web}/deploy`, {})).deployment, c = (await call(`/api/apps/${web}/deploy`, {})).deployment;
  assert.equal((await call(`/api/deployments/${b}`)).status, "cancelled");
  assert.equal((await call(`/api/apps/${web}/stop`, {})).status, 400);
  await call(`/api/deployments/${c}/cancel`, {}); await call(`/api/deployments/${a}/cancel`, {});
  assert.equal((await finished(a)).status, "cancelled");

  const e = (await call(`/api/apps/${web}/deploy`, {})).deployment;
  await until(async () => (await call(`/api/deployments/${e}`)).log.includes("Building"));
  await kill();
  assert.equal(fs.readdirSync(path.join(home, "data", "work")).length, 1);
  fakeDocker("stop", containers().find((n) => n.startsWith("dh-crm")));
  await boot();
  assert.match((await call(`/api/deployments/${e}`)).error, /restarted/);
  assert.ok(!fs.existsSync(path.join(home, "data", "work")), "the cut-off build is removed");
  await until(() => visit("crm.test").then((v) => v.version === 2, () => false));
  assert.equal((await visit("web.test")).version, 1);
});

test("settings, images and deletion", async () => {
  const a = await call(`/api/apps/${web}`);
  assert.match((await call(`/api/apps/${web}`, { ...a, domains: "crm.test" })).error, /already used by crm/);
  assert.match((await call(`/api/apps/${web}`, { ...a, domains: "http://panel.test" })).error, /address of this panel/);
  assert.equal((await call(`/api/apps/${web}`, { ...a, domains: "new.test", git_token: "ghp_x" })).status, 200);
  assert.ok(caddy().includes("new.test {") && !caddy().includes("web.test"));
  assert.ok(!JSON.stringify(await call("/api/overview")).includes("ghp_x")); assert.ok(!JSON.stringify(await call(`/api/apps/${web}`)).includes("ghp_x"));
  assert.ok(!fs.readFileSync(path.join(home, "data", "deckhand.db")).includes("ghp_x"));

  const img = await create({ name: "cache", type: "image", repo: "", image: "redis:8-alpine", health_path: "", mounts: "/data", port: APP_PORT });
  assert.equal(img.d.status, "live", img.d.log);
  assert.ok(!caddy().includes("dh-cache"));

  assert.equal((await call(`/api/apps/${crm}/delete`, { confirm: "no" })).status, 400);
  assert.equal((await call(`/api/apps/${crm}/delete`, { confirm: "crm" })).status, 200);
  assert.equal(fs.readdirSync(path.join(home, "volumes")).filter((v) => v.startsWith("dh-crm")).length, 1, "data is kept unless asked");
  assert.equal((await call(`/api/apps/${img.id}/delete`, { confirm: "cache", with_data: true })).status, 200);
  assert.equal(fs.readdirSync(path.join(home, "volumes")).filter((v) => v.startsWith("dh-cache")).length, 0);
  assert.ok(fs.readdirSync(path.join(home, "images")).filter((i) => i.includes("web")).length <= 3);
});

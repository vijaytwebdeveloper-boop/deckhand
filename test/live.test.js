import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
process.env.TEST_PANEL_PORT = "18475";
const { boot, call, clean, containers, create, deploy, dockerDown, dockerUp, home, listen, push, signUp, until, visit } = await import("./fake/harness.js");

let web;
before(async () => {
  await boot();
  await signUp();
  push("web", { version: 1 });
  web = (await create({ name: "web", domains: "web.test", env: "# main\nA=1" })).id;
});
after(clean);
const builds = () => fs.readFileSync(path.join(home, "calls.log"), "utf8").split("\n").filter((l) => l.startsWith('["buildx"')).length;
const setEnv = (items) => call(`/api/apps/${web}/env`, { items });

test("page files: compressed, and not sent again", async () => {
  const get = (h) => fetch("http://127.0.0.1:18475/app.js", { headers: h });
  const first = await get({ "accept-encoding": "gzip" });
  assert.equal(first.headers.get("content-encoding"), "gzip"); assert.equal(await first.text(), fs.readFileSync("public/app.js", "utf8"));
  assert.equal((await get({ "if-none-match": first.headers.get("etag") })).status, 304);
});

test("nothing changed: no build; a changed variable or 'from scratch' builds", async () => {
  const n = builds();
  const same = await deploy(web);
  assert.equal(same.status, "live", same.log); assert.match(same.log, /no build needed/); assert.equal(builds(), n);
  await setEnv([{ raw: "# main" }, { name: "A", value: "2" }]);
  assert.equal((await deploy(web)).status, "live"); assert.equal(builds(), n + 1);
  const r = await call(`/api/apps/${web}/deploy`, { fresh: true });
  await until(async () => (await call(`/api/deployments/${r.deployment}`)).status === "live"); assert.equal(builds(), n + 2);
  assert.match(fs.readFileSync(path.join(home, "calls.log"), "utf8"), /"--no-cache","--pull"/);
});

test("variables: kept exactly, checked, and shown as pending until used", async () => {
  const items = [{ raw: "# main" }, { name: "A", value: "2" }, { name: "KEY", value: '-----BEGIN-----\nab"c\\n\\\n-----END-----' }, { name: "URL", value: "postgres://a:p#w@db/x?y=1&z= 2" }, { name: "EMPTY", value: "" }];
  assert.equal((await setEnv(items)).status, 200);
  const a = await call(`/api/apps/${web}`);
  assert.deepEqual(a.env_items, items); assert.equal(a.pending, true);
  for (const bad of [[{ name: "A B", value: "" }], [{ name: "A", value: "1" }, { name: "A", value: "2" }], [{ name: "PATH", value: "x" }], [{ raw: "X=1" }], "x"]) assert.equal((await setEnv(bad)).status, 400);
  assert.deepEqual((await call(`/api/apps/${web}`)).env_items, items);
  const r = await call(`/api/apps/${web}/restart`, {});
  await until(async () => (await call(`/api/deployments/${r.deployment}`)).status === "live");
  const seen = (await visit("web.test")).env;
  assert.equal(seen.KEY, items[2].value); assert.equal(seen.URL, items[3].value);
  assert.equal((await call(`/api/apps/${web}`)).pending, false);
  await call(`/api/apps/${web}`, { ...a, env: undefined, domains: "web.test" });
  assert.deepEqual((await call(`/api/apps/${web}`)).env_items, items, "saving settings leaves the variables alone");
});

test("errors: explained, open until fixed, and announced at once", async () => {
  assert.equal((await fetch("http://127.0.0.1:18475/api/events")).status, 401);
  const live = await listen();
  fs.writeFileSync(path.join(home, "repos", "web", ".env.example"), "DATABASE_URL=\nA=\n");
  push("web", { version: 2, crash: true });
  const d = await deploy(web);
  assert.equal(d.diagnosis.title, "Variable DATABASE_URL is missing"); assert.equal(d.diagnosis.lines, "ARG PUBLIC_URL\n\nstarting 2\ncannot find DATABASE_URL");
  const n = await until(() => live.got.find((e) => e.event === "notice"));
  assert.equal(n.kind, "bad"); assert.match(n.text, /web failed: Variable DATABASE_URL/);
  assert.ok(live.got.some((e) => e.event === "log")); assert.ok(live.got.some((e) => e.event === "change"));
  assert.ok(n.at - d.finished < 1000, "within a second");
  assert.equal((await call("/api/overview")).openErrors, 1);
  assert.equal((await call("/api/errors")).errors[0].open, 1);
  assert.deepEqual((await call(`/api/apps/${web}`)).expected_env, ["DATABASE_URL", "A"]);
  assert.equal((await call(`/api/apps/${web}`)).deployments[0].diagnosis.page, "env");
  const r = await call(`/api/apps/${web}/restart`, {});
  await until(async () => (await call(`/api/deployments/${r.deployment}`)).status === "live");
  assert.equal((await call("/api/overview")).openErrors, 1, "restarting the old version does not fix the new one");
  push("web", { version: 3 });
  assert.equal((await deploy(web)).status, "live");
  assert.equal((await call("/api/overview")).openErrors, 0);
  await until(() => live.got.find((e) => e.kind === "ok" && e.text === "web is live"));
  live.stop();
});

test("an app that dies, and Docker going down, are announced; stopping on purpose is not", async () => {
  const live = await listen(), bad = () => live.got.filter((e) => e.kind === "bad");
  await new Promise((r) => setTimeout(r, 400));
  const c = JSON.parse(fs.readFileSync(path.join(home, "containers", `${containers()[0]}.json`), "utf8"));
  process.kill(c.pid);
  const t = Date.now();
  await until(() => bad().length); assert.ok(Date.now() - t < 1500); assert.match(bad()[0].text, /web stopped by itself/);
  assert.equal((await call("/api/overview")).apps[0].runtime.state, "exited");
  const r = await call(`/api/apps/${web}/restart`, {});
  await until(async () => (await call(`/api/deployments/${r.deployment}`)).status === "live");
  await call(`/api/apps/${web}/stop`, {});
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(bad().length, 1);
  dockerDown();
  await until(() => bad().find((e) => /Docker stopped/.test(e.text)));
  assert.ok((await call("/api/overview")).server.dockerError);
  dockerUp();
  await until(() => live.got.find((e) => /running again/.test(e.text)));
  live.stop();
});

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
process.env.TEST_PANEL_PORT = "18489";
const { boot, caddy, call, clean, containers, create, deploy, env, finished, home, listen, push, signUp, until, visit } = await import("./fake/harness.js");
const base = "http://127.0.0.1:18489";
let web;
before(async () => { await boot(); await signUp(); push("web", { version: 1 }); web = (await create({ name: "web", domains: "web.test" })).id; });
after(clean);
const set = (o, id = web) => call(`/api/apps/${id}/advanced`, o), calls = () => fs.readFileSync(path.join(home, "calls.log"), "utf8");

test("checked, kept, and left alone by the other settings", async () => {
  const a = await call(`/api/apps/${web}`);
  assert.equal(a.advanced.stop_seconds, 30); assert.equal(a.pending, false);
  for (const bad of [{ stop_seconds: 0 }, { stop_seconds: "" }, { max_restarts: 99 }, { drain_seconds: -1 }, { commit: "x" }, { body_mb: -1 }, { auth_user: "guest" }]) assert.equal((await set(bad)).status, 400, JSON.stringify(bad));
  assert.equal((await set({ stop_seconds: "7", no_gzip: "1", noindex: "1", body_mb: "20", auto_deploy: "", unknown: 1 })).status, 200);
  const site = () => /web\.test \{[\s\S]*?\n\}/.exec(caddy())[0];
  assert.ok(!site().includes("encode zstd")); assert.match(caddy(), /X-Robots-Tag "noindex, nofollow"/); assert.match(caddy(), /max_size 20MB/);
  const { auto_deploy, body_mb, advanced, ...rest } = await call(`/api/apps/${web}`);
  assert.equal(auto_deploy, 0); assert.equal(advanced.unknown, undefined);
  assert.equal((await call(`/api/apps/${web}`, rest)).status, 200);
  const b = await call(`/api/apps/${web}`); assert.equal(b.auto_deploy, 0); assert.equal(b.body_mb, 20); assert.equal(b.advanced.stop_seconds, 7);
  fs.writeFileSync(path.join(home, "proxy-broken"), "");
  assert.equal((await set({ no_gzip: "" })).status, 400); fs.rmSync(path.join(home, "proxy-broken"));
  assert.equal((await call(`/api/apps/${web}`)).advanced.no_gzip, true, "refused by the proxy: nothing changed");
  await set({ no_gzip: "", noindex: "", body_mb: 0 }); assert.ok(site().includes("encode zstd"));
});

test("commit variable, no cache, time to stop and to finish", async () => {
  await set({ commit: "run", no_cache: "1", drain_seconds: 1 });
  assert.equal((await call(`/api/apps/${web}`)).pending, true);
  push("web", { version: 2 });
  const d = await deploy(web); assert.equal(d.status, "live", d.log);
  const { commit_sha } = (await call(`/api/apps/${web}`)).deployments[0]; assert.match(commit_sha, /^[0-9a-f]{40}$/);
  assert.equal((await visit("web.test")).env.SOURCE_COMMIT, commit_sha); assert.match(d.log, /Leaving the old version 1 seconds/); assert.match(calls(), /"--no-cache","--pull"/); assert.match(calls(), /\["stop","-t","7"/);
  const r = await call(`/api/apps/${web}/restart`, {}); await finished(r.deployment);
  assert.equal((await visit("web.test")).env.SOURCE_COMMIT, commit_sha, "after a restart too");
  await set({ no_cache: "", commit: "", drain_seconds: 0 });
});

test("submodules and the whole history", async () => {
  push("part", { version: 1 });
  const repo = path.join(home, "repos", "web"), git = (...a) => execFileSync("git", ["-C", repo, ...a], { env, stdio: "pipe" });
  git("submodule", "add", "https://git.test/part", "part"); git("commit", "-qm", "part");
  assert.ok(!(await deploy(web)).log.includes("submodules"));
  await set({ submodules: "1", full_clone: "1" });
  const d = await deploy(web); assert.equal(d.status, "live", d.log); assert.match(d.log, /Fetching submodules/); assert.match(d.log, /part/);
});

test("a newer push replaces an outdated build, but not one started by hand", async () => {
  const crypto = await import("node:crypto"), { hook_secret } = await call(`/api/apps/${web}`), body = JSON.stringify({ ref: "refs/heads/main" });
  const pushed = async () => (await call(`/hooks/git/${web}`, body, { origin: "", "x-github-event": "push", "x-hub-signature-256": `sha256=${crypto.createHmac("sha256", hook_secret).update(body).digest("hex")}` })).deployment;
  const building = (id) => until(async () => /Building/.test((await call(`/api/deployments/${id}`)).log ?? ""));
  await set({ auto_deploy: "1", cancel_building: "1" });
  push("web", { version: 3, slowBuild: true }); const slow = await pushed(); await building(slow);
  push("web", { version: 4 }); const next = await pushed();
  assert.equal((await finished(slow)).status, "cancelled"); assert.equal((await finished(next)).status, "live"); assert.equal((await visit("web.test")).version, 4);
  push("web", { version: 5, slowBuild: true }); const hand = (await call(`/api/apps/${web}/deploy`, {})).deployment; await building(hand);
  push("web", { version: 6 }); const later = await pushed();
  await new Promise((r) => setTimeout(r, 500)); assert.equal((await call(`/api/deployments/${hand}`)).status === "cancelled", false);
  await call(`/api/deployments/${hand}/cancel`, {}); assert.equal((await finished(later)).status, "live");
});

test("the deploy address", async () => {
  const { deploy_key: key } = await call(`/api/apps/${web}`), hit = (p, method = "POST") => fetch(`${base}/hooks/deploy/${p}`, { method });
  const r = await hit(`${web}/${key}`); assert.equal(r.status, 202);
  const d = await finished((await r.json()).deployment); assert.equal(d.status, "live"); assert.equal((await call(`/api/apps/${web}`)).deployments[0].reason, "Deploy webhook");
  assert.equal((await hit(`${web}/${key}`, "GET")).status, 405); assert.equal((await hit(`${web}/${"0".repeat(40)}`)).status, 401); assert.equal((await hit(`999/${key}`)).status, 401);
});

test("an app that keeps crashing is stopped", async () => {
  await set({ max_restarts: 1 });
  const live = await listen(), name = containers().find((n) => n.startsWith("dh-web-")), file = path.join(home, "containers", `${name}.json`);
  const crash = () => process.kill(JSON.parse(fs.readFileSync(file, "utf8")).pid);
  await new Promise((r) => setTimeout(r, 400)); crash();
  await until(() => live.got.find((e) => /stopped by itself/.test(e.text))); assert.equal((await call(`/api/apps/${web}`)).stopped, 0);
  execFileSync(process.execPath, [path.join(import.meta.dirname, "fake", "docker.js"), "start", name], { env }); await new Promise((r) => setTimeout(r, 400)); crash();
  await until(() => live.got.find((e) => /crashed again after 1 restart /.test(e.text))); assert.equal((await call(`/api/apps/${web}`)).stopped, 1);
  live.stop();
});

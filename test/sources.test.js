import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
process.env.TEST_PANEL_PORT = "18476";
const { boot, call, clean, create, home, listen, push, signUp, until } = await import("./fake/harness.js");
before(async () => { await boot(); await signUp(); push("shop", { version: 1 }); });
after(clean);
const add = (o) => call("/api/sources", { token: "good", ...o });

let hub, tea;
test("connect: only a working token is saved, and it is never shown", async () => {
  assert.match((await add({ kind: "github", name: "GitHub", token: "bad" })).error, /wrong or has expired/);
  for (const o of [{ kind: "x", name: "a" }, { kind: "github", name: "" }, { kind: "github", name: "a", token: "" }, { kind: "gitea", name: "a" }, { kind: "gitea", name: "a", url: "http://git.test" }, { kind: "github", name: "a", token: "good\nx: y" }]) assert.equal((await add(o)).status, 400);
  hub = (await add({ kind: "github", name: "GitHub" })).id;
  tea = (await add({ kind: "gitea", name: "Own server", url: "https://git.test/" })).id;
  const lab = (await add({ kind: "gitlab", name: "GitLab" })).id;
  assert.match((await add({ kind: "github", name: "GitHub" })).error, /exists/);
  const { sources } = await call("/api/sources");
  assert.deepEqual(sources.map((s) => [s.name, s.provider, s.account, s.error]), [["GitHub", "GitHub", "vera", ""], ["GitLab", "GitLab", "vera", ""], ["Own server", "Gitea / Forgejo", "vera", ""]]);
  assert.equal(sources[0].expires, Date.UTC(2030, 0, 2, 3, 4, 5)); assert.equal(sources[1].expires, Date.UTC(2030, 0, 2));
  assert.ok(!JSON.stringify(sources).includes("token\"")); assert.ok(!fs.readFileSync(path.join(home, "data", "deckhand.db")).includes("good"));
  assert.deepEqual((await call(`/api/sources/${hub}/repos`)).repos, [{ name: "shop", url: "https://github.com/shop", branch: "main", private: true }]);
  assert.equal((await call(`/api/sources/${lab}/repos`)).repos[0].url, "https://gitlab.com/team/shop");
  assert.deepEqual((await call(`/api/sources/${lab}/branches?repo=${encodeURIComponent("https://gitlab.com/team/shop.git")}`)).branches, ["main", "dev"]);
  assert.equal((await call(`/api/sources/${hub}/branches?repo=${encodeURIComponent("https://evil.test/a")}`)).status, 400);
});

test("deploy through a source; its token only goes to its own server", async () => {
  const bad = await call("/api/apps", { type: "git", name: "x", repo: "https://git.test.evil.com/shop", port: 1, source_id: tea });
  assert.match(bad.error, /must start with https:\/\/git\.test\//);
  const { id, d } = await create({ name: "shop", source_id: tea });
  assert.equal(d.status, "live", d.log);
  const a = await call(`/api/apps/${id}`);
  assert.equal(a.source_id, tea);
  assert.equal((await call(`/api/apps/${id}`, { ...a, source_id: hub })).status, 400);
  assert.match((await call(`/api/sources/${tea}/delete`, {})).error, /Still used by shop/);
  assert.equal((await call(`/api/apps/${id}`, { ...a, auto_deploy: true })).status, 200);

  const lab = (o, secret = a.hook_secret) => call(`/hooks/git/${id}`, { ref: "refs/heads/main", after: "abc", commits: [{ message: "x" }], ...o }, { origin: "", "x-gitlab-event": "Push Hook", "x-gitlab-token": secret });
  assert.equal((await lab({}, "wrong")).status, 401); assert.equal((await lab({}, "")).status, 401);
  assert.equal((await lab({ after: "0".repeat(40) })).deployment, undefined);
  assert.equal((await lab({ commits: [{ message: "x [skip deploy]" }] })).deployment, undefined);
  assert.equal((await lab({})).status, 202);
  const body = JSON.stringify({ ref: "refs/heads/main" }), sign = (s) => ({ origin: "", "x-github-event": "push", "x-hub-signature-256": `sha256=${crypto.createHmac("sha256", s).update(body).digest("hex")}` });
  assert.equal((await call(`/hooks/git/${id}`, body, sign(a.hook_secret))).status, 202);
  assert.equal((await call(`/hooks/git/99`, body, { ...sign("x"), "x-gitlab-event": "Push Hook", "x-gitlab-token": "" })).status, 401);
  await until(async () => !(await call(`/api/apps/${id}`)).busy);
});

test("a new commit is deployed without a webhook, only with a login, and once", async () => {
  push("auto", { version: 1 });
  const wait = (ms) => new Promise((r) => setTimeout(r, ms)), app = async (id) => call(`/api/apps/${id}`);
  const count = async (id) => (await app(id)).deployments.length, settled = (id, n) => until(async () => { const a = await app(id); return a.deployments.length === n && !a.busy && a; });
  const { id } = await create({ name: "auto", source_id: tea }), open = await create({ name: "auto-open", repo: "https://git.test/auto", port: 20576 });
  await until(async () => (await app(id)).watch.at); assert.equal(await count(id), 1);
  push("auto", { version: 2 });
  const a = await settled(id, 2);
  assert.equal(a.deployments[0].reason, "New commit"); assert.equal(a.deployments[0].status, "live"); assert.equal(a.deployments[0].commit_message, "version 2");
  await wait(1500); assert.equal(await count(id), 2, "once per commit");
  assert.equal(await count(open.id), 1, "a public repository without a login is left alone"); assert.equal((await app(open.id)).watch, null);
  // Rolled back: stays so until the next commit.
  await call(`/api/apps/${id}/rollback`, { deployment: a.deployments[1].id }); await settled(id, 3); await wait(1500); assert.equal(await count(id), 3);
  push("auto", { version: "3 [skip deploy]" });
  assert.equal((await settled(id, 4)).deployments[0].status, "cancelled"); await wait(1200); assert.equal(await count(id), 4);
  // Off, a push, and on again: starts from what is there.
  await call(`/api/apps/${id}`, { ...(await app(id)), auto_deploy: false }); push("auto", { version: 4 }); await wait(1200);
  await call(`/api/apps/${id}`, { ...(await app(id)), auto_deploy: true }); await wait(1500); assert.equal(await count(id), 4);
  push("auto", { version: 5 }); assert.equal((await settled(id, 5)).deployments[0].commit_message, "version 5");
});

test("a revoked token is noticed and can be replaced", async () => {
  const live = await listen();
  fs.writeFileSync(path.join(home, "revoked"), "");
  await call(`/api/sources/${hub}/check`, {});
  await until(() => live.got.find((e) => /Source GitHub: The token is wrong/.test(e.text)));
  const now = async () => (await call("/api/sources")).sources.find((s) => s.id === hub);
  assert.match((await now()).error, /expired/);
  assert.equal((await call(`/api/sources/${hub}`, { name: "Work", token: "good" })).status, 400, "not saved while it does not work");
  fs.rmSync(path.join(home, "revoked"));
  assert.equal((await call(`/api/sources/${hub}`, { name: "Work", token: "" })).status, 200);
  assert.equal((await now()).name, "Work"); assert.equal((await now()).error, "");
  assert.equal((await call(`/api/sources/${hub}/delete`, {})).status, 200);
  live.stop();
});

test("the webhook is added on GitHub once, with the app's own secret", async () => {
  const src = (await add({ kind: "github", name: "Hook" })).id;
  const { id } = await call("/api/apps", { type: "git", name: "hooked", repo: "https://github.com/team/shop.git", port: 3000, source_id: src });
  await until(async () => (await call(`/api/apps/${id}`)).hook_url); // by itself
  const read = () => JSON.parse(fs.readFileSync(path.join(home, "hook.json"), "utf8")), one = read(), a = await call(`/api/apps/${id}`);
  assert.equal(one.route, "/repos/team/shop/hooks"); assert.equal(one.config.url, `https://panel.test/hooks/git/${id}`); assert.equal(one.config.secret, a.hook_secret); assert.equal(a.auto_deploy, 1);
  assert.equal((await call(`/api/apps/${id}/hook`, {})).status, 200); assert.equal(read().route, "/repos/team/shop/hooks/7");
});

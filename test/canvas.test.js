import test, { after, before } from "node:test";
import assert from "node:assert/strict";
process.env.TEST_PANEL_PORT = "18487";
const { boot, call, clean, kill, signUp } = await import("./fake/harness.js");
const { arrange, freeSpot } = await import("../public/canvas.js"), { moved } = await import("../public/order.js");
before(async () => { await boot(); await signUp(); });
after(clean);
const app = async (name) => { const r = await call("/api/apps", { type: "image", name, image: "nginx:1", port: 80, health_path: "/", health_seconds: 3 }); assert.equal(r.status, 200, r.error); return r.id; };
const layout = async () => (await call("/api/overview")).layout;

test("places are kept, checked and forgotten", async () => {
  const a = await app("one"), b = await app("two");
  assert.deepEqual(await layout(), {});
  assert.equal((await call("/api/canvas", { moves: { [a]: [40, 60], 999: [0, 0] } })).status, 200);
  await call("/api/canvas", { moves: { [b]: [400, 0] } });
  assert.deepEqual(await layout(), { [a]: [40, 60], [b]: [400, 0] });
  for (const moves of [null, "x", { [a]: [1] }, { [a]: ["1", 2] }, { [a]: [-20, 0] }, { [a]: [0, 1e9] }]) assert.equal((await call("/api/canvas", { moves })).status, 400);
  await kill(); await boot();
  assert.deepEqual(await layout(), { [a]: [40, 60], [b]: [400, 0] });
  await call("/api/canvas", { reset: true }); assert.deepEqual(await layout(), {});
  await call("/api/users", { name: "vic", role: "viewer", password: "viewer password" });
  const res = await fetch("http://127.0.0.1:18487/api/login", { method: "POST", headers: { origin: "http://127.0.0.1:18487" }, body: JSON.stringify({ name: "vic", password: "viewer password" }) });
  assert.equal((await call("/api/canvas", { reset: true }, { cookie: res.headers.get("set-cookie").split(";")[0] })).status, 403);
});

test("the list keeps the order somebody chose, new apps come last", async () => {
  const names = async () => (await call("/api/overview")).apps.map((a) => a.name), ids = Object.fromEntries((await call("/api/overview")).apps.map((a) => [a.name, a.id]));
  assert.deepEqual(await names(), ["one", "two"]);
  assert.equal((await call("/api/order", { ids: [ids.two, 999, ids.one, ids.two] })).status, 200); assert.deepEqual(await names(), ["two", "one"]);
  for (const bad of [null, "x", ["1"], [1.5]]) assert.equal((await call("/api/order", { ids: bad })).status, 400);
  await app("beta"); await app("alpha"); assert.deepEqual(await names(), ["two", "one", "alpha", "beta"]);
  assert.deepEqual(moved(["a", "b", "c", "d"], 0, 2), ["b", "c", "a", "d"]); assert.deepEqual(moved(["a", "b", "c", "d"], 3, 0), ["d", "a", "b", "c"]);
});

test("an app gets another name on the screen, everything else stays", async () => {
  const id = await app("s"), other = await app("shop"), a = () => call(`/api/apps/${id}`), rename = (title, to = id) => call(`/api/apps/${to}/rename`, { title });
  assert.equal((await rename("  Example   स्कूल ")).status, 200);
  assert.deepEqual([(await a()).name, (await a()).title], ["s", "Example स्कूल"]);
  for (const bad of ["", "  ", "x".repeat(61), "a\u202eb", "Shop", null]) assert.equal((await rename(bad)).status, 400, JSON.stringify(bad));
  assert.equal((await rename("example स्कूल", other)).status, 400); assert.equal((await rename("S", other)).status, 400);
  const now = await a(); assert.equal((await call(`/api/apps/${id}`, { ...now, health_path: "/ok" })).status, 200); assert.equal((await a()).title, "Example स्कूल");
  assert.equal((await rename("Second", other)).status, 200);
  assert.equal((await call("/api/apps", { type: "image", name: "second", image: "nginx:1", port: 80 })).status, 400);
  assert.equal((await call(`/api/apps/${other}/delete`, { confirm: "wrong" })).status, 400);
  assert.equal((await call(`/api/apps/${other}/delete`, { confirm: "Second" })).status, 200);
  assert.equal((await rename("s")).status, 200); assert.equal((await a()).title, "");
  const res = await fetch("http://127.0.0.1:18487/api/login", { method: "POST", headers: { origin: "http://127.0.0.1:18487" }, body: JSON.stringify({ name: "vic", password: "viewer password" }) });
  assert.equal((await call(`/api/apps/${id}/rename`, { title: "x" }, { cookie: res.headers.get("set-cookie").split(";")[0] })).status, 403);
  await call(`/api/apps/${id}/delete`, { confirm: "s" });
});

test("cards never cover each other", () => {
  const apps = Array.from({ length: 12 }, (_, i) => ({ id: i + 1 })), at = [...arrange(apps, { 5: [0, 0], 6: [10, 10] }).values()];
  const apart = (list) => list.every((p, i) => list.every((q, j) => i === j || Math.abs(p[0] - q[0]) >= 260 || Math.abs(p[1] - q[1]) >= 84));
  assert.equal(at.length, 12); assert.ok(apart(at));
  const p = freeSpot([0, 0], at); assert.ok(p[0] >= 0 && p[1] >= 0 && apart([...at, p]));
});

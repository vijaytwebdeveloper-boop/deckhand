import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
process.env.TEST_PANEL_PORT = "18487";
const { boot, caddy, call, clean, create, deploy, home, push, signUp, until } = await import("./fake/harness.js");
const { parseLine, percentile } = await import("../src/traffic.js");
let web, n = 0;
before(async () => { await boot(); await signUp(); push("web", { version: 1 }); web = (await create({ name: "web", domains: "web.test" })).id; });
after(clean);
const stamp = () => new Date(Date.now() + 1000 + n++).toISOString().replace("Z", "000000Z");
const line = (uri, status, ip = "aa", host = "web.test", more = {}) => `${stamp()} ${JSON.stringify({ ts: Date.now() / 1000, logger: "http.log.access.log0", request: { client_ip: ip, host, uri }, duration: 0.02, size: 1000, status, ...more })}\n`;
const get = (h = 24) => call(`/api/apps/${web}/traffic?hours=${h}`);

test("visits are counted once, per app, without addresses", async () => {
  assert.equal((await get()).total.requests, 0);
  const log = path.join(home, "access.log");
  fs.writeFileSync(log, line("/", 200) + line("/", 200, "bb") + line("/x?token=abc", 404) + line("/api", 502) + line("/", 301) + line("/", 200, "aa", "other.test") + `${stamp()} {"logger":"admin","msg":"x"}\n${stamp()} no json\n`);
  let r = await get();
  assert.deepEqual([r.total.requests, r.total.visitors, r.total.bytes, r.total.s2, r.total.s3, r.total.s4, r.total.s5], [5, 2, 5000, 2, 1, 1, 1]);
  assert.deepEqual([r.paths[0].path, r.paths[0].requests], ["/", 3]); assert.ok(r.paths.some((p) => p.path === "/x")); assert.equal(r.points.length, 24); assert.equal(r.points.at(-1).requests, 5);
  assert.ok(r.total.p95 >= 20 && r.total.p95 <= 30);
  assert.equal((await get()).total.requests, 5);
  fs.appendFileSync(log, line("/", 200, "aa", "WEB.test:80"));
  assert.equal((await get()).total.requests, 6); assert.equal((await get(168)).points.length, 56); assert.equal((await get(720)).points.length, 60);
  fs.appendFileSync(log, Array.from({ length: 300 }, (_, i) => line(`/bot${i}`, 404)).join(""));
  r = await get(); assert.equal(r.total.requests, 306); assert.ok(r.paths.some((p) => p.path === "(other)" && p.requests >= 200));
  const db = new DatabaseSync(path.join(home, "data", "deckhand.db"), { readOnly: true });
  assert.ok(db.prepare("SELECT COUNT(*) AS n FROM traffic").get().n <= 102); assert.ok(!db.prepare("SELECT who FROM visitor").all().some((v) => ["aa", "bb"].includes(v.who))); db.close();
});
test("the proxy logs apps without what identifies visitors", () => {
  const f = caddy();
  assert.match(f, /web\.test \{[^}]*reverse_proxy/); assert.match(f, /import deckhand_log/); assert.match(f, /client_ip hash/); assert.ok(!/panel\.test \{[^}]*\}[^}]*import/.test(f));
});
test("lines and percentiles", () => {
  assert.equal(parseLine("x {"), null); assert.equal(parseLine('t {"logger":"http.log.access","request":{}}'), null);
  assert.equal(percentile(Array(28).fill(0), 0.95), null); assert.equal(percentile([95, 5], 0.95), 1);
});
test("a Google Analytics ID becomes variables of the app", async () => {
  const a = await call(`/api/apps/${web}`), save = (o) => call(`/api/apps/${web}`, { ...a, ...o });
  assert.match((await save({ ga_id: "UA-1" })).error, /G-XXXX/); assert.equal((await call(`/api/apps/${web}`)).pending, false);
  assert.equal((await save({ ga_id: "g-abc123" })).status, 200); assert.equal((await call(`/api/apps/${web}`)).pending, true);
  assert.equal((await deploy(web)).status, "live");
  const c = JSON.parse(fs.readFileSync(path.join(home, "containers", fs.readdirSync(path.join(home, "containers")).filter((f) => f.endsWith(".json")).at(-1))));
  assert.equal(c.env.GA_MEASUREMENT_ID, "G-ABC123"); assert.equal(c.env.NEXT_PUBLIC_GA_ID, "G-ABC123");
});
test("the number of kept versions can be chosen", async () => {
  assert.equal((await call("/api/keep-images", { keep: 0 })).status, 400); assert.equal((await call("/api/servers")).keep_images, 3);
  assert.equal((await call("/api/keep-images", { keep: 1 })).status, 200); assert.equal((await call("/api/servers")).keep_images, 1);
  push("web", { version: 2 }); assert.equal((await deploy(web)).status, "live");
  await until(async () => (await call(`/api/apps/${web}`)).deployments.filter((d) => d.can_rollback).length === 1);
});

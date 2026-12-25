import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
process.env.TEST_PANEL_PORT = "18477";
const h = await import("./fake/harness.js");
const { APP_PORT, call, clean, create, deploy, env, home, listen, push, signUp, until } = h;
import { due, parseCron } from "../src/cron.js";
import { sign } from "../src/s3.js";

const bucket = new Map();
let refuse = false;
const store = http.createServer(async (req, res) => {
  const parts = []; for await (const p of req) parts.push(p);
  if (refuse || !/^AWS4-HMAC-SHA256 Credential=key\/\d{8}\/auto\/s3\/aws4_request,/.test(req.headers.authorization)) return res.writeHead(403).end("<Error><Message>Access Denied</Message></Error>");
  if (req.method === "PUT") bucket.set(req.url, Buffer.concat(parts)); else if (req.method === "DELETE") bucket.delete(req.url);
  if (req.method === "GET" && !bucket.has(req.url)) return res.writeHead(404).end();
  res.writeHead(200).end(req.method === "GET" ? bucket.get(req.url) : "");
}).listen(18499, "127.0.0.1");
before(async () => { await h.boot(); await signUp(); });
after(async () => { store.close(); (await import("../src/db.js")).db.close(); await clean(); });

const jobs = async (id) => (await call(`/api/apps/${id}/jobs`)).jobs;
const ended = (id, job) => until(async () => { const j = (await jobs(id)).find((x) => x.id === job); return j && j.status !== "running" && j; });
const volume = (name) => path.join(home, "volumes", fs.readdirSync(path.join(home, "volumes")).find((v) => v.startsWith(`dh-${name}-`)));
const chat = () => (fs.existsSync(path.join(home, "chat.log")) ? fs.readFileSync(path.join(home, "chat.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);

test("schedules follow cron and the time zone", () => {
  const at = (cron, iso, zone = "UTC") => due(parseCron(cron), new Date(iso), zone);
  assert.ok(at("0 3 * * *", "2026-01-05T03:00:30Z")); assert.ok(!at("0 3 * * *", "2026-01-05T03:01:00Z"));
  assert.ok(at("30 8 * * *", "2026-01-05T03:00:00Z", "Asia/Kolkata"));
  assert.ok(at("*/15 9-17 * * 1-5", "2026-01-05T09:45:00Z")); assert.ok(!at("*/15 9-17 * * 1-5", "2026-01-04T09:45:00Z"));
  assert.ok(at("0 0 1 * 1", "2026-01-05T00:00:00Z")); assert.ok(at("0 0 1 * 1", "2026-01-01T00:00:00Z")); assert.ok(!at("0 0 1 * 1", "2026-01-06T00:00:00Z"));
  assert.ok(at("@weekly", "2026-01-04T00:00:00Z")); assert.ok(at("0 0 * * 7", "2026-01-04T00:00:00Z"));
  for (const bad of ["", "* * * *", "60 * * * *", "5-1 * * * *", "*/0 * * * *", "a * * * *", "* * 0 * *"]) assert.throws(() => parseCron(bad), /not a valid schedule/, bad);
});

test("S3 signature equals the example in Amazon's documentation", () => {
  const empty = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
  const s = sign({ method: "GET", host: "examplebucket.s3.amazonaws.com", path: "/test.txt", headers: { range: "bytes=0-9" }, region: "us-east-1", key: "AKIAIOSFODNN7EXAMPLE", secret: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", payload: empty, now: new Date("2013-05-24T00:00:00Z") });
  assert.match(s.authorization, /Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41$/);
});

let pg;
test("database: dump, upload, restore, and nothing half-finished is kept", async () => {
  const s = { endpoint: "http://127.0.0.1:18499", bucket: "backups", region: "auto", key: "key", secret: "hidden" };
  refuse = true; assert.match((await call("/api/settings/storage", s)).error, /Access Denied/); refuse = false;
  assert.match((await call("/api/settings/storage", { ...s, endpoint: "http://example.com" })).error, /https/);
  assert.equal((await call("/api/settings/storage", s)).status, 200); assert.equal(bucket.size, 0);
  assert.ok(!JSON.stringify(await call("/api/settings")).includes("hidden"));
  pg = (await create({ name: "db", type: "image", repo: "", image: "postgres:18-alpine", health_path: "", mounts: "/var/lib/postgresql" })).id;
  const rows = path.join(volume("db"), "rows");
  fs.writeFileSync(rows, "first rows of the table");
  const b = await ended(pg, (await call(`/api/apps/${pg}/backup`, {})).job);
  assert.equal(b.status, "done", b.output); assert.equal(b.remote, 1); assert.equal(bucket.size, 1);
  fs.writeFileSync(rows, "damaged rows of the table");
  // The local copy is gone: it comes back from S3.
  fs.rmSync(path.join(home, "data", "backups", String(pg)), { recursive: true });
  assert.equal((await call(`/api/jobs/${b.id}/restore`, { confirm: "x" })).status, 400);
  const r = await ended(pg, (await call(`/api/jobs/${b.id}/restore`, { confirm: "db" })).job);
  assert.equal(r.status, "done", r.output); assert.equal(fs.readFileSync(rows, "utf8"), "first rows of the table");
  const safety = (await jobs(pg)).find((j) => j.kind === "backup" && j.id > b.id);
  assert.match(bucket.get([...bucket.keys()].find((k) => k.endsWith(safety.file))).toString(), /damaged rows/);

  fs.writeFileSync(path.join(home, "dump-broken"), "");
  const f = await ended(pg, (await call(`/api/apps/${pg}/backup`, {})).job);
  assert.equal(f.status, "failed"); assert.match(f.output, /connection refused/);
  const again = await ended(pg, (await call(`/api/jobs/${b.id}/restore`, { confirm: "db" })).job);
  assert.match(again.output, /Nothing was changed/);
  fs.rmSync(path.join(home, "dump-broken"));
  assert.equal(fs.readdirSync(path.join(home, "data", "backups", String(pg))).length, 2);
  refuse = true;
  const local = await ended(pg, (await call(`/api/apps/${pg}/backup`, {})).job);
  assert.equal(local.status, "done"); assert.match(local.output, /this server only.*Access Denied/); refuse = false;
  assert.equal((await call(`/api/jobs/${b.id}/delete`, {})).status, 200); assert.ok(![...bucket.keys()].some((k) => k.endsWith(b.file)));
});

let shop;
test("folders: frozen while copied, stopped while restored, no false alarm, commands", async () => {
  push("shop", { version: 1 });
  shop = (await create({ name: "shop", mounts: "/app/data", port: APP_PORT + 1 })).id;
  const file = path.join(volume("shop"), "note"), live = await listen();
  fs.writeFileSync(file, "good");
  const { job } = await call(`/api/apps/${shop}/backup`, {});
  const deployed = deploy(shop); // waits for the copy
  const b = await ended(shop, job);
  assert.equal(b.status, "done", b.output); assert.ok(!fs.existsSync(path.join(home, "paused")));
  assert.equal((await deployed).status, "live");
  fs.writeFileSync(file, "bad"); fs.writeFileSync(path.join(volume("shop"), "extra"), "x");
  const r = await ended(shop, (await call(`/api/jobs/${b.id}/restore`, { confirm: "shop" })).job);
  assert.equal(r.status, "done", r.output);
  assert.equal(fs.readFileSync(file, "utf8"), "good"); assert.ok(!fs.existsSync(path.join(volume("shop"), "extra")));
  await new Promise((x) => setTimeout(x, 400));
  assert.ok(!live.got.some((e) => /by itself/.test(e.text))); live.stop();
  assert.equal((await call(`/api/jobs/${b.id}/restore`, { confirm: "db" })).status, 400);

  const c = await ended(shop, (await call(`/api/apps/${shop}/command`, { command: "echo hello" })).job);
  assert.deepEqual([c.status, c.output.trim()], ["done", "hello"]);
  const bad = await ended(shop, (await call(`/api/apps/${shop}/command`, { command: "nope" })).job);
  assert.equal(bad.status, "failed"); assert.match(bad.output, /no such command\s+Exit code 3/);
});

test("Docker Compose: database and volumes in one file, and back", async () => {
  const fake = JSON.stringify({ version: 1 }), v = (source) => [{ type: "volume", source, target: "/d" }], repo = path.join(home, "repos", "duo");
  const compose = (more = {}) => { fs.writeFileSync(path.join(repo, "compose.yaml"), JSON.stringify({ services: { web: { image: "a", ports: [{ target: APP_PORT + 50 }], volumes: v("uploads"), environment: { FAKE: fake } }, db: { image: "postgres:15", volumes: v("pg"), environment: { PORT: String(APP_PORT + 51), FAKE: fake } }, ...more }, volumes: { uploads: {}, pg: {} } })); push("duo", { version: 1, n: Math.random() }); };
  push("duo", { version: 1 }); compose();
  const { id, d } = await create({ name: "duo", type: "compose", service: "web", port: APP_PORT + 50 });
  assert.equal(d.status, "live", d.log); assert.match((await call(`/api/apps/${id}/jobs`)).backup, /PostgreSQL dump of db\. Copy of the volume uploads$/);
  const rows = path.join(home, "volumes", "dh-duo_pg", "rows"), photo = path.join(home, "volumes", "dh-duo_uploads", "photo");
  fs.writeFileSync(rows, "first rows of the shop table"); fs.writeFileSync(photo, "good");
  const live = await listen(), b = await ended(id, (await call(`/api/apps/${id}/backup`, {})).job);
  assert.equal(b.status, "done", b.output); assert.match(b.file, /\.stack\.tar$/); assert.ok(!fs.existsSync(path.join(home, "paused")));
  fs.writeFileSync(rows, "damaged rows of the shop table"); fs.writeFileSync(photo, "bad"); fs.writeFileSync(`${photo}2`, "x");
  const r = await ended(id, (await call(`/api/jobs/${b.id}/restore`, { confirm: "duo" })).job);
  assert.equal(r.status, "done", r.output);
  assert.equal(fs.readFileSync(rows, "utf8"), "first rows of the shop table"); assert.equal(fs.readFileSync(photo, "utf8"), "good"); assert.ok(!fs.existsSync(`${photo}2`));
  assert.ok(!live.got.some((e) => /by itself/.test(e.text))); live.stop();
  // Damaged: found before anything changes.
  const file = path.join(home, "data", "backups", String(id), b.file), bytes = fs.readFileSync(file);
  fs.writeFileSync(file, bytes.subarray(0, 700)); fs.writeFileSync(photo, "now");
  const bad = await ended(id, (await call(`/api/jobs/${b.id}/restore`, { confirm: "duo" })).job);
  assert.equal(bad.status, "failed"); assert.match(bad.output, /damaged/); assert.equal(fs.readFileSync(photo, "utf8"), "now");
  // A backup of a service that is gone has nowhere to go.
  fs.writeFileSync(file, bytes); compose({ db: undefined }); assert.equal((await deploy(id)).status, "live");
  const lost = await ended(id, (await call(`/api/jobs/${b.id}/restore`, { confirm: "duo" })).job); assert.match(lost.output, /no longer has a place for: db-db\.dump/); assert.equal(fs.readFileSync(photo, "utf8"), "now");
});

test("schedules run, keep only the newest, and skip stopped apps", async () => {
  for (const o of [{ kind: "backup", cron: "x" }, { kind: "command", name: "a", cron: "@daily" }, { kind: "backup", cron: "@daily", keep: 0.5 }]) assert.equal((await call(`/api/apps/${shop}/schedules`, o)).status, 400);
  const s = (await call(`/api/apps/${shop}/schedules`, { kind: "backup", cron: "0 3 * * *", keep: 2 })).id;
  await call(`/api/apps/${shop}/schedules`, { kind: "command", name: "Bad job", command: "nope", cron: "0 4 * * *" });
  // The same database, in this process, so that the clock can be chosen.
  Object.assign(process.env, env);
  const { runDue } = await import("../src/jobs.js");
  const mine = async () => (await jobs(shop)).filter((j) => j.schedule_id === s);
  for (let i = 0; i < 3; i++) { runDue(new Date("2030-01-01T03:00:00Z")); await until(async () => { const l = await mine(); return l.length === Math.min(i + 1, 2) && l.every((j) => j.status === "done") && (i < 2 || l[0].id > 0); }); await new Promise((r) => setTimeout(r, 300)); }
  assert.equal((await mine()).length, 2); assert.equal((await mine()).filter((j) => fs.existsSync(path.join(home, "data", "backups", String(shop), j.file))).length, 2);
  runDue(new Date("2030-01-01T04:00:00Z"));
  await until(async () => (await jobs(shop)).find((j) => j.command === "nope" && j.schedule_id && j.status === "failed"));
  await call(`/api/schedules/${s}`, { enabled: false });
  const count = async () => (await mine()).length, n = await count();
  runDue(new Date("2030-01-01T03:00:00Z")); assert.equal(await count(), n);
  await call(`/api/schedules/${s}`, { enabled: true }); assert.equal((await call(`/api/apps/${shop}/stop`, {})).status, 200);
  runDue(new Date("2030-01-01T03:00:00Z")); assert.equal(await count(), n);
});

test("notifications: tested when added, sent on failures, secrets stay hidden", async () => {
  const add = (o) => call("/api/channels", o);
  assert.equal((await add({ kind: "discord", name: "D", url: "https://evil.test/x" })).status, 400);
  fs.writeFileSync(path.join(home, "chat-broken"), "");
  assert.match((await add({ kind: "discord", name: "D", url: "https://discord.com/api/webhooks/1/hush" })).error, /refused/);
  fs.rmSync(path.join(home, "chat-broken"));
  assert.equal((await add({ kind: "discord", name: "D", url: "https://discord.com/api/webhooks/1/hush" })).status, 200);
  assert.equal((await add({ kind: "telegram", name: "T", token: "1:hush", chat: "-5", success: true })).status, 200);
  assert.ok(!JSON.stringify(await call("/api/settings")).includes("hush"));
  push("web", { version: 1, crash: true });
  await create({ name: "web", port: APP_PORT + 2 });
  await until(() => chat().filter((m) => /web/.test(m.content ?? m.text) && /https:\/\/panel\.test\/#\/deployment/.test(m.content ?? m.text)).length === 2);
  push("web", { version: 2 });
  await deploy((await call("/api/overview")).apps.find((a) => a.name === "web").id);
  await until(() => chat().some((m) => m.chat_id && /✅.*web/.test(m.text)));
  assert.ok(!chat().some((m) => /✅.*web/.test(m.content ?? "")));
});

test("cut off by a restart: marked as failed and never left frozen", async () => {
  await call(`/api/apps/${shop}/restart`, {}); await until(async () => !(await call(`/api/apps/${shop}`)).busy);
  await h.kill();
  const { insert } = await import("../src/db.js");
  insert("job", { app_id: shop, kind: "restore", status: "running", created: 1 });
  fs.writeFileSync(path.join(home, "paused"), "");
  await h.boot();
  await until(async () => /restore again/.test((await jobs(shop)).find((j) => j.created === 1)?.output));
  await until(() => !fs.existsSync(path.join(home, "paused")));
});

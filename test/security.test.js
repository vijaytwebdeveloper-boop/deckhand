import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
process.env.TEST_PANEL_PORT = "18497";
const { boot, call, clean, create, push, signUp } = await import("./fake/harness.js");
const { visitorOf } = await import("../src/visitor.js");
const { read } = await import("../src/languages.js");
const base = "http://127.0.0.1:18497";
let web;
before(async () => { await boot(); await signUp(); push("web", { version: 1 }); web = (await create({ name: "web", domains: "web.test" })).id; await call("/api/users", { name: "vic", role: "viewer", password: "viewer password" }); });
after(clean);
const login = async (name, password, from) => (await fetch(`${base}/api/login`, { method: "POST", headers: { origin: base, "x-forwarded-for": from }, body: JSON.stringify({ name, password }) })).status;

test("signing in as oneself gives no new attempts at somebody else's password", async () => {
  for (let i = 0; i < 8; i++) { assert.equal(await login("admin", "no", "9.9.9.1"), 401); if (i % 3 === 0) assert.equal(await login("vic", "viewer password", "9.9.9.1"), 200); }
  assert.equal(await login("Admin ", "a long password", "9.9.9.1"), 429);
  assert.equal(await login("vic", "viewer password", "9.9.9.1"), 200, "another user at the same address is not locked out");
  assert.equal(await login("admin", "a long password", "9.9.9.2"), 200, "nor the same user elsewhere");
  for (let i = 0; i < 40; i++) await login(`name${i}`, "no", "9.9.9.3");
  assert.equal(await login("vic", "viewer password", "9.9.9.3"), 429, "many names from one address");
});
test("the present password cannot be guessed with a stolen session", async () => {
  const cookie = (await fetch(`${base}/api/login`, { method: "POST", headers: { origin: base }, body: JSON.stringify({ name: "vic", password: "viewer password" }) })).headers.get("set-cookie").split(";")[0];
  const change = (old) => call("/api/password", { old, password: "viewer password" }, { cookie });
  for (let i = 0; i < 8; i++) assert.equal((await change("no")).status, 400);
  assert.equal((await change("viewer password")).status, 429);
});
test("the address of a visitor", () => {
  assert.equal(visitorOf("172.18.0.9", "1.2.3.4", false), "172.18.0.9", "an app cannot pretend to be somebody else");
  assert.equal(visitorOf("172.18.0.2", "6.6.6.6, 1.2.3.4", true), "1.2.3.4"); assert.equal(visitorOf("172.18.0.2", "1.2.3.4, 172.20.0.3", true), "1.2.3.4", "another proxy in front");
  assert.equal(visitorOf("::ffff:172.18.0.2", undefined, true), "172.18.0.2"); assert.equal(visitorOf("172.18.0.2", "10.0.0.8", true), "10.0.0.8");
  assert.equal(visitorOf("x", "2001:db8:1:1::5", true), visitorOf("x", "2001:db8:1:1:aa:bb:cc:dd", true)); assert.notEqual(visitorOf("x", "2001:db8:1:1::5", true), visitorOf("x", "2001:db8:1:2::5", true));
});
test("strangers cannot fill the memory", async () => {
  assert.equal((await fetch(`${base}/hooks/git/99999`, { method: "POST", body: "{}" })).status, 401);
  assert.equal((await fetch(`${base}/api/login`, { method: "POST", headers: { origin: base }, body: "x".repeat(20_000) })).status, 413);
  assert.equal((await fetch(`${base}/api/apps`, { method: "POST", headers: { origin: base }, body: "{}" })).status, 401);
  // Unfinished messages that together are over the limit: the late ones are refused, and the room is free again afterwards.
  const answers = [], open = Array.from({ length: 4 }, () => {
    const r = http.request(`${base}/hooks/git/${web}`, { method: "POST", headers: { "content-length": 20_000_001 } });
    r.on("error", () => {}).on("response", (x) => { answers.push(x.statusCode); x.resume(); });
    r.write(Buffer.alloc(20_000_000));
    return r;
  });
  for (const end = Date.now() + 10_000; !answers.includes(503) && Date.now() < end;) await new Promise((r) => setTimeout(r, 50));
  for (const r of open) r.destroy();
  assert.ok(answers.length && answers.every((s) => s === 503), String(answers));
  await new Promise((r) => setTimeout(r, 200));
  assert.equal((await fetch(`${base}/hooks/git/${web}`, { method: "POST", body: Buffer.alloc(20_000_000) })).status, 401, "a complete one is looked at again");
});
test("a repository cannot make the panel read something endless", { skip: process.platform === "win32" }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "deckhand-read-"));
  try {
    fs.writeFileSync(path.join(dir, "real"), "yes"); fs.symlinkSync("real", path.join(dir, "link")); fs.symlinkSync("/dev/zero", path.join(dir, "package.json")); fs.symlinkSync("/proc/self/environ", path.join(dir, "Procfile"));
    assert.equal(read(dir, "link"), "yes"); assert.equal(read(dir, "package.json"), ""); assert.equal(read(dir, "Procfile"), "");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

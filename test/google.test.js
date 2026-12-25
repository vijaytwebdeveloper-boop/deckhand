import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
process.env.TEST_PANEL_PORT = "18491";
const { boot, caddy, call, clean, create, home, push, signUp, until } = await import("./fake/harness.js");
const pair = () => crypto.generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
const good = pair(), file = (private_key) => JSON.stringify({ type: "service_account", client_email: "bot@x.iam.gserviceaccount.com", private_key_id: crypto.randomUUID(), private_key });
let web;
before(async () => { await boot(); await signUp(); fs.writeFileSync(path.join(home, "google.pub"), good.publicKey); push("web", { version: 1 }); web = (await create({ name: "web", domains: "web.test, www.web.test" })).id; });
after(clean);
const app = (id = web) => call(`/api/apps/${id}`), set = (o, id = web) => call(`/api/apps/${id}/google`, o), db = () => JSON.parse(fs.readFileSync(path.join(home, "google.json"), "utf8"));
const google = (o) => call("/api/settings/google", o);

test("connect: only a working key, which is never shown", async () => {
  assert.match((await set({ on: true })).error, /Connect a Google account/);
  assert.match((await google({ key: "{}" })).error, /whole content/); assert.match((await google({ key: file(pair().privateKey) })).error, /does not accept this key/);
  const r = await google({ key: file(good.privateKey) }); assert.equal(r.status, 200, r.error);
  const s = await google(); assert.equal(s.google.account, "accounts/1"); assert.equal(s.google.auto, true); assert.ok(!JSON.stringify(s).includes("PRIVATE"));
  assert.equal((await google({ account: "accounts/9" })).status, 400); assert.equal((await google({ account: "accounts/2", auto: "1" })).google.account, "accounts/2");
});

test("one property for each app, and the tag in its pages", async () => {
  fs.writeFileSync(path.join(home, "plain-proxy"), ""); assert.match((await set({ on: true })).error, /analytics\.sh/); assert.ok(!fs.existsSync(path.join(home, "google.json")) || !db().properties.length); fs.rmSync(path.join(home, "plain-proxy"));
  fs.writeFileSync(path.join(home, "stream-broken"), ""); assert.match((await set({ on: true })).error, /try later/); assert.match((await app()).ga_error, /try later/); fs.rmSync(path.join(home, "stream-broken"));
  const both = await Promise.all([set({ on: true }), set({ on: true })]); assert.deepEqual(both.map((r) => r.status), [200, 200]);
  assert.equal(db().properties.length, 1, "the one from the failed attempt is used"); assert.equal(db().properties[0].parent, "accounts/2");
  const a = await app(); assert.equal(a.ga_tag, "G-FAKE100"); assert.equal(a.ga_error, ""); assert.equal(a.pending, false);
  assert.match(caddy(), /gtag\/js\?id=G-FAKE100/); assert.match(caddy(), /header_up Accept-Encoding identity/);
  assert.equal((await set({ on: false })).status, 200); assert.ok(!caddy().includes("G-FAKE100")); await set({ on: true }); assert.equal(db().properties.length, 1); assert.ok(caddy().includes("G-FAKE100"));
  // An old proxy must not be given a file it refuses.
  fs.writeFileSync(path.join(home, "plain-proxy"), ""); await call("/api/proxy/0/reload", {}); assert.ok(!caddy().includes("G-FAKE100")); assert.match(caddy(), /\nweb\.test/); fs.rmSync(path.join(home, "plain-proxy")); await call("/api/proxy/0/reload", {});
});

test("new apps get it by themselves, when they have a domain and no ID of their own", async () => {
  push("shop", { version: 1 }); push("quiet", { version: 1 });
  const { id } = await create({ name: "shop", domains: "shop.test", port: 20493 }); await until(async () => (await app(id)).ga_on);
  const q = (await create({ name: "quiet", port: 20494 })).id; assert.equal((await app(q)).ga_tag, "");
  await call(`/api/apps/${q}/domains`, { domains: "quiet.test" }); await until(async () => (await app(q)).ga_on);
  assert.equal(new Set(db().properties.map((p) => p.name)).size, 3);
});

test("a client sees one property, and only admins give access", async () => {
  const at = `/api/settings/google/${web}/shares`;
  assert.equal((await call(at, { email: "nobody" })).status, 400); assert.equal((await call(at, { email: "Client@Gmail.com" })).status, 200);
  assert.deepEqual(db().bindings["properties/100"].map((b) => [b.user, b.roles]), [["client@gmail.com", ["predefinedRoles/viewer"]]]);
  const { shares } = await call(at); assert.equal(shares[0].email, "client@gmail.com"); assert.equal((await call(at, { remove: shares[0].id })).status, 200); assert.equal((await call(at)).shares.length, 0);
  await call("/api/users", { name: "mia", role: "member", password: "member password" });
  const res = await fetch("http://127.0.0.1:18491/api/login", { method: "POST", headers: { origin: "http://127.0.0.1:18491" }, body: JSON.stringify({ name: "mia", password: "member password" }) }), cookie = res.headers.get("set-cookie").split(";")[0];
  for (const p of [at, "/api/settings/google"]) assert.equal((await call(p, {}, { cookie })).status, 403);
  assert.equal((await google({ off: true })).google, null); assert.ok(caddy().includes("G-FAKE100"), "tags stay");
});

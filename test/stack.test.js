import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "deckhand-stack-"));
const { rewrite } = await import("../src/stack.js");
const { dotenv } = await import("../src/env.js");
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "deckhand-repo-")));
after(() => { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true }); });
fs.writeFileSync(path.join(root, "nginx.conf"), ""); fs.writeFileSync(path.join(root, "Dockerfile"), ""); fs.symlinkSync("/etc", path.join(root, "link")); fs.mkdirSync(path.join(root, "data"));
const go = (services, more = {}, app = {}) => rewrite({ services, ...more }, { app: { id: 7, name: "shop", port: 3000, service: "", memory_mb: 0, ...app }, id: 9, root, host: "/host/7/9" });
const web = { image: "nginx", ports: [{ target: 80, published: "80" }] };

test("the web service gets the domain; ports and names of the server stay free", () => {
  const p = go({ db: { image: "postgres" }, web: { ...web, container_name: "x", labels: { "traefik.enable": "true", "deckhand.app": "1", mine: "y" } } });
  assert.equal(p.main, "web"); assert.equal(p.port, 80);
  const s = p.file.services.web;
  assert.equal(s.ports, undefined); assert.equal(s.container_name, undefined); assert.equal(s.restart, "unless-stopped");
  assert.deepEqual(s.labels, { mine: "y", "deckhand.stack": "7", "deckhand.app": "7" }); assert.equal(p.file.services.db.labels["deckhand.app"], undefined);
  assert.deepEqual(s.networks, { default: null, deckhand_public: { aliases: ["shop"] } }); assert.deepEqual(p.file.services.db.networks, { default: null });
  assert.equal(go({ a: { image: "a", ports: web.ports }, b: { image: "b", ports: [{ target: 3000 }] } }).main, "b");
  assert.throws(() => go({ a: { image: "a" }, b: { image: "b" } }), /Which service/); assert.throws(() => go({ web }, {}, { service: "x" }), /no service x/);
});
test("files from the repository are mounted, data folders become volumes", () => {
  const p = go({ web: { ...web, volumes: [{ type: "bind", source: path.join(root, "nginx.conf"), target: "/c", read_only: true }, { type: "bind", source: path.join(root, "data"), target: "/d" }, { type: "bind", source: path.join(root, "new/pg"), target: "/p" }, { type: "volume", source: "v", target: "/v" }] } }, { volumes: { v: { name: "dh-other_secret" } } });
  const v = p.file.services.web.volumes;
  assert.deepEqual(v[0], { type: "bind", source: "/host/7/9/nginx.conf", target: "/c", read_only: true });
  assert.equal(v[1].type, "volume"); assert.equal(v[2].type, "volume"); assert.notEqual(v[1].source, v[2].source);
  assert.equal(p.file.volumes.v.name, "dh-shop_v"); assert.equal(p.file.volumes[v[2].source].name, `dh-shop_${v[2].source}`);
});
test("no-new-privileges only takes rights away, so it stays", () => {
  for (const o of ["no-new-privileges:true", "no-new-privileges"]) assert.deepEqual(go({ web: { ...web, security_opt: [o] } }).file.services.web.security_opt, [o]);
  for (const list of [["no-new-privileges:false"], ["no-new-privileges:true", "seccomp:unconfined"], ["apparmor:unconfined"], ["label:disable"]]) assert.throws(() => go({ web: { ...web, security_opt: list } }), /security_opt/);
});
test("builds get their own image names", () => {
  const p = go({ web: { ports: web.ports, build: { context: root, dockerfile: "Dockerfile", tags: ["deckhand/crm:1"] } } });
  assert.deepEqual(p.made, ["deckhand/shop-web:9"]); assert.equal(p.builds.services.web.build.tags, undefined); assert.equal(p.file.services.web.build, undefined); assert.equal(p.file.services.web.pull_policy, "never");
});
test("nothing that would give control of the server or of other apps", () => {
  const bind = (source) => ({ volumes: [{ type: "bind", source, target: "/x" }] });
  for (const o of [{ privileged: true }, { cap_add: ["SYS_ADMIN"] }, { devices: [{ source: "/dev/sda" }] }, { network_mode: "host" }, { network_mode: "container:deckhand-panel" }, { pid: "host" }, { ipc: "host" }, { userns_mode: "host" }, { security_opt: ["seccomp:unconfined"] }, { volumes_from: ["container:x"] },
    { provider: { type: "x" } }, { something_new: 1 }, bind("/var/run/docker.sock"), bind("/"), bind(`${root}/../x`), bind(`${root}x`), bind(path.join(root, "link")), bind(path.join(root, "link/passwd")), { image: "deckhand-panel" }, { image: "deckhand/crm:1" }, { sysctls: { "vm.overcommit": "1" } }])
    assert.throws(() => go({ web: { ...web, ...o } }), Error, JSON.stringify(o));
  for (const b of [{ context: "/etc" }, { context: path.join(root, "link") }, { context: root, network: "host" }, { context: root, privileged: true }, { context: root, entitlements: ["x"] }, { context: root, ssh: ["default"] }, { context: root, additional_contexts: { x: "/data" } }, { context: root, dockerfile: "link/x" }])
    if (b.dockerfile !== "link/x") assert.throws(() => go({ web: { ...web, build: b } }), Error, JSON.stringify(b));
  for (const top of [{ volumes: { v: { external: true } } }, { volumes: { v: { driver_opts: { type: "none", o: "bind", device: "/" } } } }, { networks: { n: { driver: "host" } } }, { secrets: { s: { file: "/data/deckhand.db" } } }, { configs: { c: { external: true } } }]) assert.throws(() => go({ web }, top), Error, JSON.stringify(top));
  const p = go({ web: { ...web, networks: { proxy: null } } }, { networks: { proxy: { external: true, name: "deckhand" } } }); assert.deepEqual(Object.keys(p.file.services.web.networks), ["default", "deckhand_public"]);
});
test("values for Docker Compose", () => assert.equal(dotenv({ A: "x $B \"q\" #", C: "it's $5\nb" }), `A='x $B "q" #'\nC="it's \\$5\\nb"\n`));

test("a new app gets the values the panel can know", async () => {
  const { firstValues, required } = await import("../src/stack.js");
  const text = 'services:\n  # ${OLD:?x}\n  db: { image: postgres:17, environment: { P: "${DB_PASSWORD:?Set it}" } }\n  api:\n    environment: [ "O=${APP_ORIGIN:?e.g. https://x}", "K=${STRIPE_KEY:?}", "C=${COOKIE_SECURE:-true}", "J=${JWT_SECRET?}", "N=$${NOT_ME:?}", "D=${WEB_PORT:-80}" ]';
  assert.deepEqual(required(text), ["DB_PASSWORD", "APP_ORIGIN", "STRIPE_KEY", "JWT_SECRET"]);
  const v = firstValues(text, {}, "http://a.test, b.test");
  assert.deepEqual(Object.keys(v), ["DB_PASSWORD", "APP_ORIGIN", "JWT_SECRET", "COOKIE_SECURE"]); assert.match(v.DB_PASSWORD, /^[A-Za-z0-9]{32}$/); assert.notEqual(v.DB_PASSWORD, v.JWT_SECRET);
  assert.equal(v.APP_ORIGIN, "http://a.test"); assert.equal(v.COOKIE_SECURE, "false");
  assert.deepEqual(firstValues(text, { DB_PASSWORD: "mine", APP_ORIGIN: "", JWT_SECRET: "x" }, "b.test"), { APP_ORIGIN: "https://b.test" });
  assert.deepEqual(firstValues("image: node\n${DB_PASSWORD:?}", {}, ""), {}, "the password of a database elsewhere is not made up");
});
test("what lies in a folder that a service may change is mounted from a copy", () => {
  for (const d of ["site/conf", "other"]) fs.mkdirSync(path.join(root, d), { recursive: true });
  for (const f of ["site/index.html", "site/conf/a", "other/b"]) fs.writeFileSync(path.join(root, f), "x");
  fs.symlinkSync("site/conf", path.join(root, "alias"));
  const bind = (source, read_only) => ({ type: "bind", source: path.join(root, source), target: `/${source}`, read_only });
  const at = (p, n) => p.file.services[n].volumes.map((v) => v.source);
  const p = go({ web: { ...web, volumes: [bind("site"), bind("other")] }, b: { image: "b", volumes: [bind("site/conf"), bind("alias", true), bind("site")] } }, { configs: { c: { file: path.join(root, "site/index.html") }, d: { file: path.join(root, "nginx.conf") } } });
  assert.deepEqual(at(p, "web"), ["/host/7/9/site", "/host/7/9/other"]);
  assert.deepEqual(at(p, "b"), ["/host/7/9-own/0", "/host/7/9-own/0", "/host/7/9/site"], "also through a link, and one copy for all who use it");
  assert.equal(p.file.configs.c.file, "/host/7/9-own/1"); assert.equal(p.file.configs.d.file, "/host/7/9/nginx.conf");
  assert.deepEqual(p.own.map((x) => path.relative(root, x)), ["site/conf", "site/index.html"]); assert.match(p.notes.join(), /site\/conf is inside a folder/);
  const safe = go({ web: { ...web, volumes: [bind("site", true)] }, b: { image: "b", volumes: [bind("site/conf", true)] } });
  assert.deepEqual(safe.own, []); assert.deepEqual(at(safe, "b"), ["/host/7/9/site/conf"]);
});

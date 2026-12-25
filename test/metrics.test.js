import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
process.env.TEST_PANEL_PORT = "18485";
// Stands in for ssh: the files of a server with two cores, busier with every call.
const bin = fs.mkdtempSync(path.join(os.tmpdir(), "ssh-")), proc = (n) => `cpu  ${n * 30} 0 0 ${n * 70} 0 0 0 0 0 0\ncpu0 1 0 0 1\ncpu1 1 0 0 1\nMemTotal: 1000 kB\nMemAvailable: 250 kB\n0.50 0.40 0.30 1/200 999\n90000.10 1.0\nFilesystem 1024-blocks Used Available Capacity Mounted on\n/dev/sda1 100 40 60 40% /\n/dev/sdb1 100 80 20 80% /var/lib/docker\n`;
fs.writeFileSync(path.join(bin, "ssh"), `#!/bin/sh\necho "$@" >> ${bin}/calls\n[ -e ${bin}/down ] && exit 255\nn=$(wc -l < ${bin}/calls)\ncat <<END\n${proc("$n").replace(/NaN/, "$((n * 30))").replace(/NaN/, "$((n * 70))")}END\n`, { mode: 0o755 });
process.env.PATH = `${bin}:${process.env.PATH}`;
const { boot, call, clean, home, signUp, until } = await import("./fake/harness.js");
let db;
before(async () => { await boot(); await signUp(); db = new DatabaseSync(path.join(home, "data", "deckhand.db")); });
after(async () => { db.close(); await clean(); fs.rmSync(bin, { recursive: true }); });
const skip = process.platform !== "linux";

test("this server is measured", { skip }, async () => {
  const r = await until(async () => { const x = await call("/api/metrics/0?minutes=30"); return x.points.length && x; });
  assert.ok(r.points[0].cpu >= 0 && r.points[0].cpu <= 100); assert.ok(r.points[0].memory > 0 && r.points[0].memory < 100);
  assert.equal(r.now.cpus, os.cpus().length); assert.ok(r.now.disk > 0);
  assert.equal((await call("/api/metrics/9")).status, 404);
});

test("another server is read through SSH, and may be down", { skip }, async () => {
  db.exec("INSERT INTO server (id, name, host, user, port, error, checked) VALUES (3, 'far', '192.0.2.1', 'root', 2222, '', 0)");
  assert.equal((await call("/api/metrics/3")).now.memory, 750 * 1024);
  await new Promise((r) => setTimeout(r, 4100));
  const { now } = await call("/api/metrics/3");
  assert.equal(Math.round(now.cpu), 30); assert.equal(now.cpus, 2); assert.equal(now.load, 0.5); assert.equal(now.uptime, 90000); assert.equal(now.disk, 80 * 1024);
  assert.match(fs.readFileSync(path.join(bin, "calls"), "utf8"), /-p 2222 -l root -- 192\.0\.2\.1 cat/);
  fs.writeFileSync(path.join(bin, "down"), "");
  await new Promise((r) => setTimeout(r, 4100));
  const gone = await call("/api/metrics/3"); assert.equal(gone.status, 200); assert.equal(gone.now, null);
});

test("a long time is summed up in few points", async () => {
  const add = db.prepare("INSERT INTO metric VALUES (3, ?, ?, 50, 100, 20, 100, 1)"), now = Date.now();
  db.exec("BEGIN"); for (let i = 1; i < 43200; i++) add.run(now - i * 60_000, i % 2 ? 10 : 30); db.exec("COMMIT");
  const { points } = await call("/api/metrics/3?minutes=43200");
  assert.ok(points.length >= 119 && points.length <= 121); assert.equal(Math.round(points[5].cpu), 20); assert.equal(points[5].peak, 30); assert.equal(points[5].memory, 50); assert.equal(points[5].disk, 20);
  assert.equal((await call("/api/metrics/3?minutes=30")).points.length, 29);
});

test("containers are listed with their memory and disk, the biggest first", async () => {
  const { containers: c } = await call("/api/containers/0");
  assert.deepEqual(c.map((x) => x.name), ["big", "dh-a-1", "old"]);
  assert.equal(c[0].memory, 1.5 * 1024 ** 3); assert.equal(c[0].cpu, 12); assert.equal(c[0].disk, 54.4e6); assert.equal(c[0].image, 609.6e6);
  assert.equal(c[1].memory, 41.5 * 1024 ** 2); assert.equal(c[2].running, false); assert.equal(c[2].memory, null);
  assert.equal((await call("/api/containers/99")).status, 404);
});

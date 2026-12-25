// The data of a Docker Compose app in one file: a dump of each database, and a copy of every other named volume.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { pipeline } from "node:stream/promises";
import { dataDir } from "./db.js";
import { docker, dockerPipe, exec } from "./exec.js";
import { HELPER, stackContainers, stackFile } from "./stack.js";
import { UserError } from "./util.js";

const FILES = "files.tar.gz", MANIFEST = "manifest.json";

export function stackBackupKind(app, kindOf) {
  const spec = stackFile(app);
  if (!spec) return null;
  const mounted = (s) => (s.volumes ?? []).filter((v) => v.type === "volume" && v.source && spec.volumes?.[v.source]).map((v) => v.source);
  const dumps = [], before = [], dumped = new Set(), volumes = new Map(), users = new Set();
  const services = Object.entries(spec.services).map(([service, s]) => ({ service, kind: kindOf(s.image ?? "", "x"), keys: mounted(s) }));
  for (const { service, kind, keys } of services) if (kind.dump) { dumps.push({ service, ...kind, file: `db-${service}.${kind.ext}` }); for (const k of keys) dumped.add(k); }
  for (const { service, kind, keys } of services) for (const k of keys) {
    if (dumped.has(k)) continue;
    volumes.set(k, spec.volumes[k].name); users.add(service);
    if (kind.before && !before.some((b) => b.service === service)) before.push({ service, run: kind.before });
  }
  if (!dumps.length && !volumes.size) return null;
  const title = [...dumps.map((d) => `${d.title} of ${d.service}`), ...(volumes.size ? [`Copy of the volume${volumes.size > 1 ? "s" : ""} ${[...volumes.keys()].join(", ")}`] : [])].join(". ");
  return { title, ext: "stack.tar", files: volumes.size > 0, stack: { dumps, before, volumes: [...volumes], users } };
}

const inWork = async (work) => {
  // Emptied when the panel starts, so a cut off job leaves nothing behind.
  const root = path.join(dataDir, "work");
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const dir = fs.mkdtempSync(path.join(root, "backup-"));
  try { return await work(dir); } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); }
};
const databaseOf = (all, service) => all.find((c) => c.service === service && c.state === "running")?.name ?? (() => { throw new UserError(`The database ${service} must be running for this`); })();
const mountsOf = (volumes, mode) => volumes.flatMap(([key, name]) => ["--volume", `${name}:/v/${key}${mode}`]);

export const backupStack = (app, { dumps, before, volumes, users }, full) => inWork(async (dir) => {
  const all = await stackContainers(app), names = [];
  let output = "";
  if (!all.length) throw new UserError("Deploy this app first");
  // First the databases: a file that is added meanwhile is then too much, never missing.
  for (const d of dumps) {
    await dockerPipe(["exec", databaseOf(all, d.service), "sh", "-c", d.dump], { output: path.join(dir, d.file), gzip: d.gzip }).catch((e) => { throw new Error(`${d.service}: ${e.message}`); });
    if (fs.statSync(path.join(dir, d.file)).size < 25) throw new Error(`The dump of ${d.service} came out empty`);
    names.push(d.file);
  }
  if (volumes.length) {
    for (const b of before) for (const c of all.filter((c) => c.service === b.service && c.state === "running")) {
      if (!/OK/.test(await docker(["exec", c.name, "sh", "-c", b.run], { timeout: 600_000 }).catch(() => ""))) output += `${b.service} did not write its data first, so its newest changes may be missing. `;
    }
    const frozen = [];
    try {
      for (const c of all) if (users.has(c.service) && c.state === "running") { await docker(["pause", c.name]); frozen.push(c.name); }
      await dockerPipe(["run", "--rm", "--network", "none", ...mountsOf(volumes, ":ro"), "--entrypoint", "tar", HELPER, "-czf", "-", "-C", "/v", ...volumes.map(([key]) => key)], { output: path.join(dir, FILES) });
    } finally {
      const stuck = (await Promise.allSettled(frozen.map((n) => docker(["unpause", n])))).find((r) => r.status === "rejected");
      if (stuck) output += `A service may still be frozen, restart the app: ${stuck.reason.message}. `;
    }
    names.push(FILES);
  }
  fs.writeFileSync(path.join(dir, MANIFEST), JSON.stringify({ app: app.name, databases: dumps.map((d) => d.file), volumes: volumes.map(([key]) => key) }));
  await exec("tar", ["-cf", full, "-C", dir, MANIFEST, ...names], { timeout: 6 * 3600_000 });
  fs.chmodSync(full, 0o600);
  return output;
});

/** With onlyCheck nothing is changed: a damaged file, or one that does not fit the app any more, is found first. */
export const restoreStack = (app, now, full, { onlyCheck = false } = {}) => inWork(async (dir) => {
  await exec("tar", ["-xf", full, "-C", dir, MANIFEST]).catch(() => { throw new Error("The backup file is damaged"); });
  const saved = JSON.parse(fs.readFileSync(path.join(dir, MANIFEST), "utf8"));
  const dumps = (now?.dumps ?? []).filter((d) => saved.databases.includes(d.file)), volumes = (now?.volumes ?? []).filter(([key]) => saved.volumes.includes(key));
  const lost = [...saved.databases.filter((f) => !dumps.some((d) => d.file === f)), ...saved.volumes.filter((k) => !volumes.some(([key]) => key === k))];
  if (lost.length) throw new UserError(`This backup has data the app no longer has a place for: ${lost.join(", ")}. Deploy the version it was made with first.`);
  const names = [...dumps.map((d) => d.file), ...(volumes.length ? [FILES] : [])];
  await exec("tar", ["-xf", full, "-C", dir, ...names], { timeout: 6 * 3600_000 }).catch(() => { throw new Error("The backup file is damaged"); });
  for (const n of names.filter((n) => n.endsWith("gz"))) await pipeline(fs.createReadStream(path.join(dir, n)), zlib.createGunzip(), async (parts) => { for await (const _ of parts); });
  const all = await stackContainers(app);
  for (const d of dumps) databaseOf(all, d.service);
  if (onlyCheck) return;

  const databases = new Set(dumps.map((d) => d.service));
  const others = all.filter((c) => !databases.has(c.service) && ["running", "restarting"].includes(c.state)).map((c) => c.name);
  try {
    if (others.length) await docker(["stop", "-t", "30", ...others], { timeout: 5 * 60_000 });
    // Databases first: each one changes completely or not at all.
    for (const d of dumps) await dockerPipe(["exec", "--interactive", databaseOf(all, d.service), "sh", "-c", d.restore], { input: path.join(dir, d.file), gunzip: d.gzip }).catch((e) => { throw new Error(`${d.service}: ${e.message}`); });
    if (volumes.length) await dockerPipe(["run", "--rm", "--interactive", "--network", "none", ...mountsOf(volumes, ""), "--entrypoint", "sh", HELPER, "-c", 'for m in "$@"; do find "/v/$m" -mindepth 1 -delete || exit 1; done; exec tar -xzf - -C /v', "restore", ...volumes.map(([key]) => key)], { input: path.join(dir, FILES) });
  } finally {
    // A second try, for a service that shares the network of one that was not up yet.
    if (others.length) await docker(["start", ...others], { timeout: 120_000 }).catch(() => docker(["start", ...others], { timeout: 120_000 }));
  }
});

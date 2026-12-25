// Stands in for the docker program. Every "container" is a real HTTP process on its own loopback address.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const home = process.env.FAKE_HOME, args = process.argv.slice(2);
const at = (...p) => path.join(home, ...p);
const read = (p) => JSON.parse(fs.readFileSync(p, "utf8"));
const die = (m) => { console.error(m); process.exit(1); };
fs.appendFileSync(at("calls.log"), JSON.stringify(args) + "\n");
const cfile = (n) => at("containers", `${n}.json`);
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const container = (n) => (fs.existsSync(cfile(n)) ? read(cfile(n)) : die(`No such container: ${n}`));
const opts = (name) => args.flatMap((a, i) => (a === name ? [args[i + 1]] : []));
const imageFile = (i) => at("images", encodeURIComponent(i));

async function start(c) {
  const out = fs.openSync(at("containers", `${c.name}.log`), "a");
  const p = spawn(process.execPath, [path.join(import.meta.dirname, "app.js"), JSON.stringify(c)], { detached: true, stdio: ["ignore", out, out], windowsHide: true, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, FAKE_HOME: home, FAKE_OWNER: process.env.FAKE_OWNER } });
  p.unref();
  fs.writeFileSync(cfile(c.name), JSON.stringify({ ...c, pid: p.pid }));
}
async function stop(c) {
  if (alive(c.pid)) process.kill(c.pid);
  while (alive(c.pid)) await new Promise((r) => setTimeout(r, 20));
  for (const v of c.volumes) fs.rmSync(at("volumes", v, "lock"), { force: true });
}

const [cmd, sub] = args;
if (cmd === "compose") {
  // Only the main service is a real process. The file is JSON already.
  const file = opts("--file")[0], p = opts("--project-name")[0];
  if (args.includes("config")) process.stdout.write(fs.readFileSync(file, "utf8").replaceAll("$DIR", path.dirname(file)));
  else if (args.includes("up")) {
    const f = read(file), main = f["x-deckhand"].main, s = f.services[main], name = `${p}-${main}-1`;
    fs.writeFileSync(at("stack.json"), JSON.stringify(f));
    if (fs.existsSync(cfile(name))) await stop(read(cfile(name)));
    await start({ name, ip: "127.0.0.11", env: { PORT: s.ports?.[0] ?? f["x-deckhand"].port, ...s.environment }, volumes: [], app: s.labels["deckhand.app"], ...JSON.parse(s.environment?.FAKE ?? "{}") });
  } else if (["stop", "down"].some((x) => args.includes(x))) for (const n of fs.readdirSync(at("containers")).filter((n) => n.startsWith(`${p}-`) && n.endsWith(".json"))) { await stop(read(at("containers", n))); if (args.includes("down")) fs.rmSync(at("containers", n)); }
} else if (args.includes("hash-password")) console.log("$2a$14$fake");
else if (cmd === "buildx") {
  const dir = args.at(-1);
  const app = read(path.join(dir, "fake.json"));
  console.log(fs.readFileSync(opts("--file")[0], "utf8"));
  if (app.slowBuild) await new Promise((r) => setTimeout(r, 60_000));
  if (app.buildFails) die("npm run build failed");
  const secret = fs.readFileSync(opts("--secret")[0].split("src=")[1], "utf8");
  fs.writeFileSync(imageFile(opts("--tag")[0]), JSON.stringify({ ...app, secret, buildArgs: opts("--build-arg").map((k) => [k, process.env[k]]) }));
} else if (cmd === "pull") { fs.writeFileSync(imageFile(`${args.at(-1).split(":")[0]}@sha256:abc`), "{}");
} else if (cmd === "image" && sub === "inspect") { if (args.at(-1).startsWith("deckhand/") && !fs.existsSync(imageFile(args.at(-1)))) die("No such image"); console.log(JSON.stringify([`${args.at(-1).split(":")[0]}@sha256:abc`]));
} else if (cmd === "image" && sub === "rm") { fs.rmSync(imageFile(args[2]));
} else if (cmd === "run" && args.includes("--volumes-from")) {
  // The copy of persistent folders, as JSON inside gzip.
  const [name, ro] = opts("--volumes-from")[0].split(":"), c = container(name), zlib = await import("node:zlib");
  const files = (v) => fs.readdirSync(at("volumes", v)).filter((f) => f !== "lock");
  if (ro) {
    if (alive(c.pid) && !fs.existsSync(at("paused"))) die("the files change while they are copied");
    process.stdout.write(zlib.gzipSync(JSON.stringify(c.volumes.map((v) => files(v).map((f) => [v, f, fs.readFileSync(at("volumes", v, f), "utf8")])))));
  } else {
    if (alive(c.pid)) die("the app still runs");
    const data = JSON.parse(zlib.gunzipSync(fs.readFileSync(0)));
    for (const v of c.volumes) for (const f of files(v)) fs.rmSync(at("volumes", v, f));
    for (const [v, f, text] of data.flat()) fs.writeFileSync(at("volumes", v, f), text);
  }
} else if (cmd === "pause") { container(sub); fs.writeFileSync(at("paused"), "");
} else if (cmd === "unpause") { if (!fs.existsSync(at("paused"))) die("not paused"); fs.rmSync(at("paused"));
} else if (cmd === "exec" && args.at(-2) === "-c") {
  const c = container(args.at(-4)), line = args.at(-1), db = () => at("volumes", c.volumes[0], "rows");
  if (!alive(c.pid)) die("container is not running");
  if (line.includes("pg_dump")) { if (fs.existsSync(at("dump-broken"))) { process.stdout.write("half a dump that is long enough"); die("connection refused"); } process.stdout.write(`PGDMP ${fs.readFileSync(db(), "utf8")}`); }
  else if (line.includes("pg_restore")) fs.writeFileSync(db(), fs.readFileSync(0, "utf8").slice(6));
  else if (line.startsWith("echo ")) console.log(line.slice(5));
  else { console.error("no such command"); process.exit(3); }
} else if (cmd === "run") {
  const name = opts("--name")[0], image = args.at(-1);
  if (!fs.existsSync(imageFile(image))) die(`No such image: ${image}`);
  const n = Number(/\d+$/.exec(name)[0]);
  const env = Object.fromEntries(opts("--env").map((k) => [k, process.env[k]]));
  const volumes = opts("--volume").map((v) => v.split(":")[0]);
  for (const v of volumes) fs.mkdirSync(at("volumes", v), { recursive: true });
  await start({ name, image, ip: `127.0.0.${n + 10}`, env, volumes, app: opts("--label")[0].split("=")[1], ...read(imageFile(image)) });
} else if (cmd === "start") { const c = container(sub); if (!alive(c.pid)) await start(c);
} else if (cmd === "stop") await stop(container(args.at(-1)));
else if (cmd === "rm") { const n = args.at(-1); if (fs.existsSync(cfile(n))) { await stop(read(cfile(n))); fs.rmSync(cfile(n)); } }
else if ((cmd === "inspect" || cmd === "logs") && args.at(-1) === "deckhand-proxy") console.log(cmd === "logs" ? "ready" : JSON.stringify({ Running: true }));
else if (cmd === "inspect") { const up = alive(container(args.at(-1)).pid); console.log(JSON.stringify({ Running: up, ExitCode: up ? 0 : 1 }));
} else if (cmd === "logs") process.stdout.write(fs.readFileSync(at("containers", `${args.at(-1)}.log`)));
else if (cmd === "ps") {
  for (const f of fs.readdirSync(at("containers")).filter((f) => f.endsWith(".json"))) {
    const c = read(at("containers", f)), id = opts("--filter")[0].split("=")[2];
    if (id && c.app !== id) continue;
    console.log(opts("--format")[0] === "{{.Names}}" ? c.name : JSON.stringify({ Names: c.name, State: alive(c.pid) ? "running" : "exited", Status: "" }));
  }
} else if (cmd === "exec") { if (fs.existsSync(at("proxy-broken"))) die("adapting config: broken");
} else if (cmd === "volume") fs.rmSync(at("volumes", args.at(-1)), { recursive: true, force: true });
else if (cmd !== "update" && sub !== "prune") die(`fake docker does not know: ${args.join(" ")}`);

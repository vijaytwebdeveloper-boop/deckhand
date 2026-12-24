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
  const p = spawn(process.execPath, [path.join(import.meta.dirname, "app.js"), JSON.stringify(c)], { detached: true, stdio: ["ignore", out, out], windowsHide: true, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, FAKE_HOME: home } });
  p.unref();
  fs.writeFileSync(cfile(c.name), JSON.stringify({ ...c, pid: p.pid }));
}
async function stop(c) {
  if (alive(c.pid)) process.kill(c.pid);
  while (alive(c.pid)) await new Promise((r) => setTimeout(r, 20));
  for (const v of c.volumes) fs.rmSync(at("volumes", v, "lock"), { force: true });
}

const [cmd, sub] = args;
if (cmd === "buildx") {
  const dir = args.at(-1);
  const app = read(path.join(dir, "fake.json"));
  console.log(fs.readFileSync(opts("--file")[0], "utf8"));
  if (app.slowBuild) await new Promise((r) => setTimeout(r, 60_000));
  if (app.buildFails) die("npm run build failed");
  const secret = fs.readFileSync(opts("--secret")[0].split("src=")[1], "utf8");
  fs.writeFileSync(imageFile(opts("--tag")[0]), JSON.stringify({ ...app, secret, buildArgs: opts("--build-arg").map((k) => [k, process.env[k]]) }));
} else if (cmd === "pull") { fs.writeFileSync(imageFile(`${args.at(-1).split(":")[0]}@sha256:abc`), "{}");
} else if (cmd === "image" && sub === "inspect") { console.log(JSON.stringify([`${args.at(-1).split(":")[0]}@sha256:abc`]));
} else if (cmd === "image" && sub === "rm") { fs.rmSync(imageFile(args[2]));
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
else if (cmd !== "update") die(`fake docker does not know: ${args.join(" ")}`);

// npm run measure: memory and answer times of the panel with 3 apps.
import { execFileSync } from "node:child_process";
process.env.TEST_PANEL_PORT = "18480";
const h = await import("./harness.js");
const mb = (pid) => {
  const n = process.platform === "win32" ? Number(execFileSync("powershell", ["-NoProfile", "-Command", `(Get-Process -Id ${pid}).PrivateMemorySize64`]).toString())
    : Number(/RssAnon:\s+(\d+)/.exec(execFileSync("cat", [`/proc/${pid}/status`]).toString())[1]) * 1024;
  return `${(n / 1048576).toFixed(0)} MB`;
};
const time = async (name, fn, n = 20) => { const t = []; for (let i = 0; i < n; i++) { const s = performance.now(); await fn(); t.push(performance.now() - s); } t.sort((a, b) => a - b); console.log(`${name.padEnd(28)} median ${t[n >> 1].toFixed(1)} ms, slowest ${t.at(-1).toFixed(1)} ms`); };
try {
  await h.boot(); await h.signUp();
  console.log("memory after start ", mb(h.pid()));
  for (const name of ["one", "two", "three"]) { h.push(name, { version: 1 }); await h.create({ name, domains: `${name}.test` }); }
  const pages = await Promise.all([1, 2, 3].map(() => h.listen()));
  const base = "http://127.0.0.1:18480";
  await time("page files", () => Promise.all(["/", "/app.js", "/style.css"].map(async (p) => (await fetch(base + p)).arrayBuffer())));
  await time("overview, one after another", () => h.call("/api/overview"));
  await time("overview, 5 at once", () => Promise.all(Array.from({ length: 5 }, () => h.call("/api/overview"))), 5);
  await time("one app", () => h.call("/api/apps/1"));
  for (let i = 0; i < 40; i++) await Promise.all(Array.from({ length: 25 }, () => h.call("/api/apps/1")));
  console.log("memory after 1000 requests", mb(h.pid()));
  await new Promise((r) => setTimeout(r, 6000));
  console.log("memory when quiet again", mb(h.pid()));
  pages.forEach((p) => p.stop());
} finally { await h.clean(); }

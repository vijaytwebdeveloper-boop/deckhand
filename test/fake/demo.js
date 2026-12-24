// npm run demo: the real panel on a pretend Docker, to look at the interface on any computer. Nothing is kept.
process.env.TEST_PANEL_PORT = "8010";
import fs from "node:fs";
import path from "node:path";
const { boot, clean, create, deploy, home, push, signUp } = await import("./harness.js");
await boot();
await signUp();
push("estate-crm", { version: 1 });
const crm = await create({ name: "estate-crm", domains: "crm.example.com", mounts: "/app/data", env: "COOKIE_SECURE=true\nDATA_DIR=/app/data" });
push("estate-crm", { version: 2 });
await deploy(crm.id);
push("estate-crm", { version: 3, crash: true });
await deploy(crm.id);
await create({ name: "postgres", type: "image", repo: "", image: "postgres:18-alpine", health_path: "", mounts: "/var/lib/postgresql", port: 15432 });
for (const v of fs.readdirSync(path.join(home, "volumes"))) fs.writeFileSync(path.join(home, "volumes", v, "rows"), "customers, visits and payments ".repeat(40));
console.log('Demo on http://127.0.0.1:8010, password "a long password". Ctrl+C ends it.');
for (const s of ["SIGINT", "SIGTERM"]) process.on(s, async () => { await clean(); process.exit(0); });

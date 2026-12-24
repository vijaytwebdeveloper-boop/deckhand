import fs from "node:fs";
import http from "node:http";
import path from "node:path";
const c = JSON.parse(process.argv[2]);
console.log(`starting ${c.version}`);
if (c.crash) { console.log("cannot find DATABASE_URL"); process.exit(1); }
// Like PGlite: a second process on the same folder is an error.
for (const v of c.volumes) fs.writeFileSync(path.join(process.env.FAKE_HOME, "volumes", v, "lock"), "", { flag: "wx" });
const begun = Date.now();
http.createServer((req, res) => {
  const ready = Date.now() - begun > (c.warmUp ?? 0);
  res.writeHead(ready ? c.status ?? 200 : 503).end(JSON.stringify({ version: c.version, env: c.env }));
}).listen(Number(c.env.PORT), c.ip);

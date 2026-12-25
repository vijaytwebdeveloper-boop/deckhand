import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { dockerfileArgs, plan } from "../src/buildplan.js";
const top = fs.mkdtempSync(path.join(os.tmpdir(), "deckhand-plan-"));
after(() => fs.rmSync(top, { recursive: true, force: true }));
const repo = (files) => { const d = fs.mkdtempSync(path.join(top, "r-")); for (const [n, c] of Object.entries(files)) fs.writeFileSync(path.join(d, n), typeof c === "string" ? c : JSON.stringify(c)); return d; };

test("a Next.js app like the CRM", () => {
  const p = plan(repo({ "package.json": { scripts: { build: "next build", start: "next start" } }, "package-lock.json": "{}" }), { port: 3000, mounts: ["/app/data"] });
  assert.equal(p.kind, "Node.js");
  for (const s of ["FROM node:24-slim", "npm ci --include=dev", "npm run build", 'mkdir -p "/app/data"', 'chown -R node:node "/app/data"', "USER node", 'CMD ["npm","start"]']) assert.ok(p.content.includes(s), s);
  assert.ok(!/^\s*$/m.test(p.content.trim().split("\n").join("|")));
});
test("package managers and versions", () => {
  const pkg = { scripts: { start: "x" } };
  assert.match(plan(repo({ "package.json": pkg, "pnpm-lock.yaml": "" }), { port: 1 }).content, /pnpm install --frozen-lockfile/);
  assert.match(plan(repo({ "package.json": pkg, "yarn.lock": "" }), { port: 1 }).content, /yarn install/);
  assert.match(plan(repo({ "package.json": pkg, ".nvmrc": "v20.1" }), { port: 1 }).content, /node:20-slim/);
  assert.match(plan(repo({ "package.json": { ...pkg, engines: { node: ">=20" } } }), { port: 1 }).content, /node:24-slim/);
});
test("Dockerfile, static site and nothing", () => {
  assert.deepEqual([...dockerfileArgs("ARG A=1\nFROM x\n arg B C=2\n")], ["A", "B", "C"]);
  assert.equal(plan(repo({ Dockerfile: "FROM x", "package.json": "{}" }), { port: 1 }).file, "Dockerfile");
  assert.match(plan(repo({ "index.html": "" }), { port: 81 }).content, /:81/);
  for (const [files, o] of [[{}, {}], [{ "package.json": "{}" }, {}], [{ "package.json": "{" }, {}], [{}, { dockerfile: "X" }]]) assert.throws(() => plan(repo(files), { port: 1, ...o }));
});
test("packages are installed before the source is copied, but only when that is safe", () => {
  const order = (pkg, more = { "package-lock.json": "{}" }) => { const c = plan(repo({ "package.json": { scripts: { start: "x", build: "y" }, ...pkg }, ...more }), { port: 1, name: "a" }).content; return c.indexOf("COPY . .") > c.indexOf("npm ci") && c.includes("COPY package.json package-lock.json ./"); };
  assert.ok(order({}));
  assert.ok(!order({ workspaces: ["a"] })); assert.ok(!order({ scripts: { start: "x", postinstall: "y" } }));
  assert.ok(!order({ dependencies: { "@prisma/client": "1" } })); assert.ok(!order({ dependencies: { a: "file:./a" } })); assert.ok(!order({}, {}));
  const next = plan(repo({ "package.json": { dependencies: { next: "1" }, scripts: { start: "x", build: "y" } } }), { port: 1, name: "crm" }).content;
  assert.match(next, /id=next-crm,target=\/app\/\.next\/cache/); assert.equal(next.split("COPY . .").length, 2);
});
test("frontends are built and served as files, never by their development server", () => {
  const react = { devDependencies: { vite: "1" }, scripts: { dev: "vite", build: "vite build" } };
  for (const pkg of [react, { dependencies: { "react-scripts": "5" }, scripts: { start: "react-scripts start", build: "react-scripts build" } }]) {
    const p = plan(repo({ "package.json": pkg, "index.html": "" }), { port: 3000 });
    assert.equal(p.kind, "website built with Node.js"); assert.match(p.content, /AS build[\s\S]*npm run build[\s\S]*FROM caddy[\s\S]*:3000[\s\S]*\/index\.html/);
  }
  const server = { ...react, dependencies: { express: "5" }, scripts: { build: "vite build", start: "node server.js" } };
  assert.equal(plan(repo({ "package.json": server }), { port: 1 }).kind, "Node.js");
  assert.match(plan(repo({ "package.json": server }), { port: 1, publish: "out" }).content, /cp -r "out" \/out/);
  assert.equal(plan(repo({ "package.json": { devDependencies: { prettier: "1" } }, "index.html": "" }), { port: 1 }).kind, "static site");
});
test("Python: how it starts and what it installs", () => {
  const py = (files, o) => plan(repo(files), { port: 1, ...o }).content;
  assert.match(py({ "requirements.txt": "flask", "app.py": "app = Flask(__name__)" }), /pip install gunicorn[\s\S]*exec gunicorn app:app --bind 0\.0\.0\.0:\$PORT/);
  assert.match(py({ "requirements.txt": "fastapi", "main.py": "api: FastAPI = FastAPI()" }), /exec uvicorn main:api/);
  assert.match(py({ "requirements.txt": "streamlit", "app.py": "" }), /streamlit run app\.py/);
  assert.match(py({ "requirements.txt": "x", "app.py": "", Procfile: "web: python app.py --fast\nworker: y" }), /exec python app\.py --fast"/);
  assert.match(py({ "requirements.txt": "psycopg2==2", "app.py": "" }), /libpq-dev/); assert.doesNotMatch(py({ "requirements.txt": "psycopg2-binary", "app.py": "" }), /libpq-dev/);
  assert.match(py({ "requirements.txt": "x" }, { start: "a && b" }), /\["sh","-c","a && b"\]/);
  assert.throws(() => py({ "requirements.txt": "x" }), /start command/);
  const d = repo({ "manage.py": "", "requirements.txt": "django", "package.json": "{}" }); fs.mkdirSync(path.join(d, "site")); fs.writeFileSync(path.join(d, "site/wsgi.py"), "");
  assert.match(plan(d, { port: 1, mounts: ["/app/data"] }).content, /mkdir -p "\/app\/data"[\s\S]*gunicorn site\.wsgi/);
});
test("Go and PHP", () => {
  assert.match(plan(repo({ "go.mod": "", "main.go": "package main" }), { port: 1 }).content, /-o \/out\/server \.\n[\s\S]*exec server/);
  const d = repo({ "go.mod": "", "lib.go": "package lib" }); assert.throws(() => plan(d, { port: 1 }), /build command/);
  fs.mkdirSync(path.join(d, "cmd/web"), { recursive: true }); fs.writeFileSync(path.join(d, "cmd/web/main.go"), "package main"); assert.match(plan(d, { port: 1 }).content, /\.\/cmd\/web/);
  const p = plan(repo({ "composer.json": { require: { php: "^8.2", "ext-intl": "*" } }, artisan: "", "package.json": "{}" }), { port: 81 });
  assert.equal(p.kind, "PHP"); assert.match(p.content, /php:8\.2-apache[\s\S]*intl[\s\S]*Listen 81/);
  assert.equal(plan(repo({ "index.php": "" }), { port: 1 }).kind, "PHP");
});
test("an unknown repository: says what is there and where the app is", () => {
  const d = repo({ "README.md": "", "home.php": "" }); assert.throws(() => plan(d, { port: 1 }), /The repository has: README\.md, home\.php|The repository has: home\.php, README\.md/);
  fs.mkdirSync(path.join(d, "code/site"), { recursive: true }); fs.writeFileSync(path.join(d, "code/site/index.php"), "");
  assert.throws(() => plan(d, { port: 1 }), /Found in: code\/site \(index\.php\)/);
  assert.throws(() => plan(repo({}), { port: 1 }), /branch is empty/); assert.throws(() => plan(repo({ "compose.yml": "" }), { port: 1 }), /as Docker Compose/);
});

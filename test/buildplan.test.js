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

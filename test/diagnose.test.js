import test from "node:test";
import assert from "node:assert/strict";
import { diagnose } from "../src/diagnose.js";

test("names the cause of common failures", () => {
  for (const [error, log, title, page] of [
    ["fatal: Remote branch dev not found in upstream origin", "", "Branch dev does not exist", "settings"],
    ["fatal: could not read Username for 'https://github.com': terminal prompts disabled", "", "No access to the repository", "settings"],
    ["remote: Repository not found.", "", "No access to the repository", "settings"],
    ["Health check did not pass: ECONNREFUSED. The app must", "ready", "Nothing answers on the app's port", "settings"],
    ["Health check did not pass: HTTP status 500 at /. The app", "", "The app answers with an error (status 500)", "settings"],
    ["The app is not at the top of the repository. Found in: web (index.php).", "", "The app is in a folder of the repository", "settings"],
    ["build failed", "#9 write /app/x: no space left on device", "The server's disk is full", null],
    ["build failed", "FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory", "Not enough memory", "settings"],
    ["build failed", "npm error `npm ci` can only install packages when your package.json and package-lock.json are in sync.", "The lock file does not match package.json", null],
    ["build failed", "./a.tsx\nModule not found: Can't resolve '@/lib/Db'", "The code imports @/lib/Db, which is not there", null],
    ["build failed", "./src/a.ts:3:5\nType error: Type 'string' is not assignable to type 'number'.", "TypeScript error", null],
    ["exit code 1", "Error: DATABASE_URL is not set", "Variable DATABASE_URL is missing", "env"],
    ["exit code 1", "Missing required environment variable: STRIPE_SECRET_KEY", "Variable STRIPE_SECRET_KEY is missing", "env"],
    ["exit code 1", "error: Environment variable not found: DATABASE_URL.", "Variable DATABASE_URL is missing", "env"],
    ["exit code 1", "cannot find DATABASE_URL", "Variable DATABASE_URL is missing", "env"],
    ["exit code 1", "Error: connect ECONNREFUSED 127.0.0.1:5432", "The app cannot reach a service (127.0.0.1:5432)", "env"],
    ["exit code 1", "Error: getaddrinfo ENOTFOUND maindb", "The app cannot find the host maindb", "env"],
    ["exit code 1", "Error: EACCES: permission denied, mkdir '/app/uploads'", "The app may not write to /app/uploads", "settings"],
  ]) { const d = diagnose(error, log); assert.equal(d.title, title); assert.equal(d.page, page, title); assert.ok(d.advice && !d.advice.includes("$1")); }
  assert.equal(diagnose("x", "Error: DATABASE_URL is not set").variable, "DATABASE_URL");
});
test("shows the lines around the cause, without colour codes; unknown errors stay readable", () => {
  const log = `==> Building\n${"noise\n".repeat(500)}before\n\x1b[31mType error:\x1b[0m bad thing\nafter\n${"later\n".repeat(50)}`;
  const d = diagnose("npm failed", log);
  assert.match(d.lines, /before\nType error: bad thing\nafter/); assert.ok(d.lines.split("\n").length <= 10);
  assert.deepEqual(diagnose("odd thing\nmore", "==> a\nlast words\n==> b"), { title: "odd thing", advice: "The end of the log usually shows the reason.", page: null, variable: null, lines: "last words" });
  assert.equal(diagnose("", "").title, "The deployment failed");
  const t = Date.now(); diagnose("x", "Missing A_B ".repeat(20_000)); diagnose("x", "a".repeat(200_000)); assert.ok(Date.now() - t < 2000);
});

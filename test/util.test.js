import test from "node:test";
import assert from "node:assert/strict";
process.env.SECRET_KEY = "k";
const { cleanApp, parseDomains, parseEnv, seal, unseal, shellQuote, hashPassword, checkPassword, UserError } = await import("../src/util.js");
const base = { name: "crm", type: "git", repo: "https://github.com/a/b.git", port: 3000 };
const bad = (fn) => assert.throws(fn, UserError);

test("env text", () => {
  assert.deepEqual(parseEnv(`# note\nA=1\r\nexport B = two words # why\nC="x\\ny \\"q\\""\nD='a#b$c'\nE=\nF=a=b#c`), { A: "1", B: "two words", C: 'x\ny "q"', D: "a#b$c", E: "", F: "a=b#c" });
  for (const s of ["nonsense", "1A=2", 'A="open', "PATH=/x", "DOCKER_HOST=tcp://x", "GIT_SSH_COMMAND=x"]) bad(() => parseEnv(s));
});
test("domains", () => {
  assert.deepEqual(parseDomains("CRM.example.com, https://www.example.com/ http://1.2.3.4"), ["crm.example.com", "www.example.com", "http://1.2.3.4"]);
  for (const s of ["a b{", "x.com/path", "*.x.com", "1.2.3.4", "x.com:80", "a..b", "{$SECRET}", "x.com\n}"]) if (s !== "a b{") bad(() => parseDomains(s)); else bad(() => parseDomains(s));
});
test("app settings", () => {
  const a = cleanApp({ ...base, mounts: "/app/data/\n/app/data", base_dir: "./web/" });
  assert.equal(a.mounts, "/app/data"); assert.equal(a.base_dir, "web"); assert.equal(a.branch, "main");
  for (const o of [{ name: "A b" }, { name: "deckhand-x" }, { repo: "file:///etc" }, { repo: "--upload-pack=x" }, { repo: "https://u:p@github.com/a" }, { branch: "--x" }, { base_dir: "../.." }, { dockerfile: "a/../../b" }, { port: 0 }, { port: "3e" }, { mounts: "data" }, { mounts: "/app" }, { mounts: "/x/../etc" }, { mounts: "/a:ro" }, { health_path: "x" }, { start_command: "a\nUSER root" }, { build_command: "a \\" }, { publish_dir: "../x" }, { memory_mb: 3 }, { type: "image", image: "--privileged" }]) bad(() => cleanApp({ ...base, ...o }));
});
test("secrets and passwords", () => {
  const s = seal("päss"); assert.equal(unseal(s), "päss"); assert.ok(!s.includes("p"  + "äss"));
  const b = Buffer.from(s, "base64"); b[14] ^= 1; assert.throws(() => unseal(b.toString("base64")));
  const h = hashPassword("long enough"); assert.ok(checkPassword("long enough", h)); assert.ok(!checkPassword("x", h));
  assert.equal(shellQuote("a'b"), `'a'\\''b'`);
});

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { StringDecoder } from "node:string_decoder";
import zlib from "node:zlib";
import { dockerEnv } from "./where.js";

// The panel's own secrets are not passed on.
const { SECRET_KEY: _key, SETUP_CODE: _code, ...parentEnv } = process.env;

/**
 * Runs a program without a shell. Resolves with its stdout; rejects when it exits with an error.
 * onOutput gets stdout and stderr as they arrive.
 */
export function exec(cmd, args, { env, cwd, onOutput, signal, timeout = 60_000, allowFail = false, merge = false, input, clean = false, uid } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, env: clean ? env : { ...parentEnv, ...env }, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"], windowsHide: true, ...(uid ? { uid, gid: uid } : {}) });
    if (input !== undefined) child.stdin.on("error", () => {}).end(input);
    let out = "", err = "", why = "";
    const stop = (reason) => {
      why ||= reason;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 5000).unref();
    };
    const timer = setTimeout(() => stop(`${cmd} ${args[0]} took longer than ${Math.round(timeout / 1000)} seconds`), timeout);
    const onAbort = () => stop("Cancelled");
    if (signal?.aborted) onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });
    const read = (stream, add) => {
      const decoder = new StringDecoder("utf8");
      stream.on("data", (chunk) => { const s = decoder.write(chunk); add(s); onOutput?.(s, stream === child.stdout ? "out" : "err"); });
    };
    // Only the end is kept, so a chatty build cannot fill the memory.
    read(child.stdout, (s) => { out = (out + s).slice(-2_000_000); });
    read(child.stderr, (s) => { if (merge) out = (out + s).slice(-2_000_000); else err = (err + s).slice(-20_000); });
    const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", onAbort); };
    child.on("error", (e) => { done(); reject(new Error(e.code === "ENOENT" ? `${cmd} is not installed` : e.message)); });
    child.on("close", (code) => {
      done();
      if (why) reject(new Error(why));
      else if (code !== 0 && !allowFail) reject(Object.assign(new Error(err.trim().split("\n").slice(-5).join("\n") || `${cmd} ${args[0]} failed (exit code ${code})`), { code }));
      else resolve(out);
    });
  });
}

// Tests replace these programs through DOCKER_BIN and its arguments.
const [dockerCmd, ...dockerPrefix] = JSON.parse(process.env.DOCKER_BIN || '["docker"]');
export const docker = (args, options) => exec(dockerCmd, [...dockerPrefix, ...args], { ...options, env: { ...options?.env, ...dockerEnv() } });

/**
 * "docker compose config": resolves variables, includes and defaults of a Compose file.
 * Such a file can name any file to read, so this runs without rights, without the panel's environment and on a copy.
 */
export async function composeConfig(root, file, { signal }) {
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), "stack-")), uid = process.getuid?.() === 0 && !process.env.DOCKER_BIN ? 65534 : 0;
  try {
    fs.cpSync(root, copy, { recursive: true, verbatimSymlinks: true });
    if (uid) await exec("chown", ["-hR", `${uid}:${uid}`, copy]);
    const at = path.join(copy, path.relative(root, file));
    const text = await exec(dockerCmd, [...dockerPrefix, "compose", "--file", at, "config", "--format", "json"], { cwd: path.dirname(at), clean: !!uid, env: uid ? { PATH: process.env.PATH, HOME: copy } : {}, uid, signal })
      .catch((e) => { throw new Error(e.message.replaceAll(copy, "")); });
    return text.replaceAll(copy, root);
  } finally { fs.rmSync(copy, { recursive: true, force: true }); }
}

/** Between a file and a program inside a container, piece by piece: a backup of any size needs little memory. */
export async function dockerPipe(args, { input, output, gzip, gunzip, timeout = 6 * 3600_000 }) {
  const child = spawn(dockerCmd, [...dockerPrefix, ...args], { env: { ...parentEnv, ...dockerEnv() }, stdio: [input ? "pipe" : "ignore", output ? "pipe" : "ignore", "pipe"], windowsHide: true });
  const timer = setTimeout(() => child.kill("SIGKILL"), timeout);
  let err = "";
  child.stderr.on("data", (d) => { err = (err + d).slice(-4000); });
  const ended = new Promise((resolve, reject) => child.on("error", reject).on("close", resolve));
  const work = [ended];
  if (output) work.push(pipeline([child.stdout, ...(gzip ? [zlib.createGzip()] : []), fs.createWriteStream(output, { mode: 0o600 })]));
  if (input) work.push(pipeline([fs.createReadStream(input), ...(gunzip ? [zlib.createGunzip()] : []), child.stdin]));
  const [code, ...pipes] = await Promise.allSettled(work);
  clearTimeout(timer);
  if (code.status === "rejected") throw code.reason;
  // The program's own message explains more than the broken pipe that follows from it.
  if (code.value !== 0) throw new Error(err.trim() || `docker ${args[0]} failed (exit code ${code.value})`);
  for (const p of pipes) if (p.status === "rejected") throw p.reason;
}

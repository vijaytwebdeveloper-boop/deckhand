import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

// The panel's own secrets are not passed on.
const { SECRET_KEY: _key, SETUP_CODE: _code, ...parentEnv } = process.env;

/**
 * Runs a program without a shell. Resolves with its stdout; rejects when it exits with an error.
 * onOutput gets stdout and stderr as they arrive.
 */
export function exec(cmd, args, { env, cwd, onOutput, signal, timeout = 60_000, allowFail = false, merge = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, env: { ...parentEnv, ...env }, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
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
      stream.on("data", (chunk) => { const s = decoder.write(chunk); add(s); onOutput?.(s); });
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
export const docker = (args, options) => exec(dockerCmd, [...dockerPrefix, ...args], options);

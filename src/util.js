import crypto from "node:crypto";

export class UserError extends Error {}
const fail = (m) => { throw new UserError(m); };

// ---- secrets at rest ----
const key = () => crypto.createHash("sha256").update(process.env.SECRET_KEY || fail("SECRET_KEY is not set")).digest();

export function seal(text) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", key(), iv);
  return Buffer.concat([iv, c.update(text, "utf8"), c.final(), c.getAuthTag()]).toString("base64");
}

export function unseal(sealed) {
  if (!sealed) return "";
  const b = Buffer.from(sealed, "base64");
  const d = crypto.createDecipheriv("aes-256-gcm", key(), b.subarray(0, 12));
  d.setAuthTag(b.subarray(-16));
  return d.update(b.subarray(12, -16), undefined, "utf8") + d.final("utf8");
}

export const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");
/** Shows whether something changed without revealing it. */
export const fingerprint = (value) => crypto.createHmac("sha256", key()).update(JSON.stringify(value)).digest("hex").slice(0, 32);
export const token = (bytes = 32) => crypto.randomBytes(bytes).toString("base64url");
export const same = (a, b) => crypto.timingSafeEqual(Buffer.from(sha256(String(a))), Buffer.from(sha256(String(b))));

export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  return `${salt.toString("hex")}:${crypto.scryptSync(password, salt, 64).toString("hex")}`;
}
export function checkPassword(password, stored) {
  const [salt, hash] = stored.split(":");
  return crypto.timingSafeEqual(crypto.scryptSync(password, Buffer.from(salt, "hex"), 64), Buffer.from(hash, "hex"));
}

// ---- .env text ----
// These would change how the docker and git programs run by the panel behave, instead of only reaching the app.
const RESERVED = /^(PATH|HOME|IFS|ENV|SSH_.*|DOCKER_.*|BUILDX_.*|BUILDKIT_.*|COMPOSE_.*|LD_.*|GIT_.*)$/;

export function parseEnv(text) {
  const env = {};
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
  for (const [i, raw] of lines.entries()) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) fail(`Environment line ${i + 1} is not NAME=value`);
    let [, name, value] = m;
    if (RESERVED.test(name)) fail(`${name} is reserved and cannot be set for an app`);
    const double = /^"((?:[^"\\]|\\.)*)"\s*(?:#.*)?$/.exec(value);
    const single = /^'([^']*)'\s*(?:#.*)?$/.exec(value);
    if (double) value = double[1].replace(/\\(.)/g, (_, c) => ({ n: "\n", r: "\r", t: "\t" })[c] ?? c);
    else if (single) value = single[1];
    else if (/^["']/.test(value)) fail(`Environment line ${i + 1}: the quote is not closed. Write line breaks as \\n inside "..."`);
    else value = value.replace(/\s+#.*$/, "");
    if (value.includes("\0")) fail(`Environment line ${i + 1} has an invalid character`);
    env[name] = value;
  }
  return env;
}

/** Comments and empty lines are kept as { raw }, so editing single variables does not lose them. */
export function envItems(text) {
  return String(text ?? "").replace(/\r\n?/g, "\n").replace(/\n+$/, "").split("\n").filter((l, i, all) => all.length > 1 || l).map((line) => {
    const [found] = Object.entries(parseEnv(line));
    return found ? { name: found[0], value: found[1] } : { raw: line };
  });
}
export function envText(items) {
  if (!Array.isArray(items)) fail("Variables are not valid");
  const seen = new Set();
  const text = items.map((i) => {
    if (typeof i?.raw === "string") return /^\s*(#[^\n\r]*)?$/.test(i.raw) ? i.raw : fail("Variables are not valid");
    const name = String(i?.name ?? "").trim(), value = String(i?.value ?? "");
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) fail(name ? `"${name}" is not a valid name: use letters, digits and _` : "A variable has no name");
    if (seen.has(name)) fail(`${name} is listed twice`);
    seen.add(name);
    if (/^[\w.,:/@%+=?&~!*$()[\]{}|;<>^-]*$/.test(value)) return `${name}=${value}`;
    return `${name}="${value.replace(/[\\"]/g, "\\$&").replace(/\r\n?|\n/g, "\\n").replace(/\t/g, "\\t")}"`;
  }).join("\n");
  parseEnv(text);
  return text;
}

export const shellQuote = (s) => `'${String(s).replaceAll("'", `'\\''`)}'`;

// ---- app settings ----
const HOST = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;

/** "example.com, http://1.2.3.4" -> normalised list. No scheme means HTTPS with an automatic certificate. */
export function parseDomains(text) {
  const out = [];
  for (const part of String(text ?? "").toLowerCase().split(/[\s,]+/).filter(Boolean)) {
    const m = /^(https?:\/\/)?([^/]+)\/?$/.exec(part);
    if (!m || !HOST.test(m[2])) fail(`"${part}" is not a valid domain`);
    const isIp = /^[\d.]+$/.test(m[2]);
    if (isIp && m[1] !== "http://") fail(`Write http://${m[2]} for a plain IP address: certificates need a domain name`);
    const d = (m[1] === "http://" ? "http://" : "") + m[2];
    if (!out.includes(d)) out.push(d);
  }
  return out;
}
export const bareHost = (d) => d.replace(/^https?:\/\//, "");

const relPath = (s, label) => {
  const p = String(s ?? "").trim().replace(/^\.?\/+|\/+$/g, "");
  if (p && (!/^[\w.@ -]+(\/[\w.@ -]+)*$/.test(p) || p.split("/").includes(".."))) fail(`${label} must be a path inside the repository`);
  return p;
};

export function cleanApp(input) {
  const s = (k) => String(input[k] ?? "").trim();
  const app = { name: s("name").toLowerCase(), type: s("type") };
  if (!/^[a-z]([a-z0-9-]{0,38}[a-z0-9])?$/.test(app.name)) fail("Name: use 1 to 40 small letters, digits and dashes, starting with a letter");
  if (app.name.startsWith("deckhand") || app.name === "localhost") fail("This name is reserved");
  if (!["git", "image", "compose"].includes(app.type)) fail("Choose a Git repository, Docker Compose or a Docker image");

  Object.assign(app, { repo: "", branch: "", base_dir: "", dockerfile: "", image: "", build_command: "", start_command: "", publish_dir: "", compose_file: "", service: "" });
  if (app.type !== "image") {
    let url;
    try { url = new URL(s("repo")); } catch { fail("Repository: enter its https:// address"); }
    if (url.protocol !== "https:") fail("Repository: only https:// addresses are supported");
    if (url.username || url.password) fail("Repository: put the access token in its own field, not in the address");
    if (url.search || url.hash) fail("Repository: remove everything after ? or # in the address");
    app.repo = url.href.replace(/\/+$/, "");
    app.branch = s("branch") || "main";
    if (!/^[\w][\w./-]{0,199}$/.test(app.branch) || app.branch.includes("..")) fail("Branch name is not valid");
    app.base_dir = relPath(input.base_dir, "Folder");
    app.dockerfile = relPath(input.dockerfile, "Dockerfile");
    app.compose_file = relPath(input.compose_file, "Compose file");
    app.service = s("service");
    if (app.service && !/^[a-zA-Z0-9][\w.-]{0,62}$/.test(app.service)) fail("Service name is not valid");
    app.publish_dir = relPath(input.publish_dir, "Output folder");
    for (const [k, label] of [["build_command", "Build command"], ["start_command", "Start command"]]) {
      app[k] = s(k);
      // It becomes one line of a Dockerfile.
      if (app[k].length > 1000 || /[\0-\x1f]|\\$/.test(app[k]) || app[k].includes("<<")) fail(`${label} must be a single line of up to 1000 characters`);
    }
  } else {
    app.image = s("image");
    if (!/^[a-z0-9][\w./:@-]{0,254}$/.test(app.image)) fail("Docker image is not valid, for example postgres:18-alpine");
  }

  app.port = Number(s("port"));
  if (!Number.isInteger(app.port) || app.port < 1 || app.port > 65535) fail("Port must be between 1 and 65535");
  app.domains = parseDomains(input.domains).join(", ");
  app.health_path = s("health_path");
  if (app.health_path && !/^\/[\w./~%?&=+-]*$/.test(app.health_path)) fail("Health check path must start with /");
  app.health_seconds = Number(s("health_seconds") || 90);
  if (!Number.isInteger(app.health_seconds) || app.health_seconds < 2 || app.health_seconds > 1800) fail("Start-up time must be 2 to 1800 seconds");
  app.memory_mb = Number(s("memory_mb") || 0);
  if (!Number.isInteger(app.memory_mb) || app.memory_mb < 0 || (app.memory_mb && app.memory_mb < 16)) fail("Memory limit must be 0 (none) or at least 16 MB");

  app.redirect = input.redirect ? 1 : 0;
  app.body_mb = Number(s("body_mb") || 0);
  if (!Number.isInteger(app.body_mb) || app.body_mb < 0 || app.body_mb > 100_000) fail("Largest upload must be 0 (no limit) to 100000 MB");

  const mounts = [];
  for (const m of s("mounts").split(/[\n,]+/).map((x) => x.trim().replace(/\/+$/, "")).filter(Boolean)) {
    if (!/^(\/[\w.-]+)+$/.test(m) || /\/\.\.?(\/|$)/.test(m)) fail(`Persistent folder "${m}" must be a full path like /app/data`);
    if (/^\/(proc|sys|dev|etc|bin|sbin|lib|usr|app)$/.test(m)) fail(`Persistent folder "${m}" would hide the app's own files; use a folder inside it`);
    if (!mounts.includes(m)) mounts.push(m);
  }
  if (mounts.length && app.type === "compose") fail("Persistent folders of a Compose app are the volumes in its file");
  app.mounts = mounts.join("\n");
  return app;
}

export const splitMounts = (s) => s.split("\n").filter(Boolean);
export const volumeName = (app, mount) => `dh-${app}-${sha256(mount).slice(0, 8)}`;

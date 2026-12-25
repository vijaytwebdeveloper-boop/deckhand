// The variables an app gets: its own, with shared ones filled in, split into build and run time.
import { all, setSetting, setting } from "./db.js";
import { UserError, advancedOf, called, envItems, envText, fingerprint, parseEnv, seal, unseal } from "./util.js";

const REF = /\{\{\s*shared\.([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g;
export const sharedText = () => unseal(setting("shared_env") ?? "");
export const sharedItems = () => envItems(sharedText()).filter((i) => i.name);
export function saveShared(items) {
  const text = envText(items), names = parseEnv(text);
  for (const a of all("SELECT name, title, env FROM app")) for (const [, n] of unseal(a.env).matchAll(REF)) if (!Object.hasOwn(names, n)) throw new UserError(`${n} is still used by ${called(a)}`);
  setSetting("shared_env", seal(text));
}

const GA_NAMES = ["GA_MEASUREMENT_ID", "NEXT_PUBLIC_GA_ID", "NEXT_PUBLIC_GA_MEASUREMENT_ID", "VITE_GA_ID", "REACT_APP_GA_ID"];
export const scopeOf = (app) => JSON.parse(app.env_scope || "{}");
export function cleanScope(items) {
  return JSON.stringify(Object.fromEntries((items ?? []).filter((i) => i?.name && ["build", "run"].includes(i.scope)).map((i) => [String(i.name).trim(), i.scope])));
}

/** { build, run }. A name marked for one of them is missing in the other. */
export function envOf(app) {
  const env = parseEnv(unseal(app.env)), shared = parseEnv(sharedText()), scope = scopeOf(app);
  for (const k of Object.keys(env)) {
    env[k] = env[k].replace(REF, (_, n) => (Object.hasOwn(shared, n) ? shared[n] : (() => { throw new UserError(`${k} uses the shared variable ${n}, which does not exist`); })()));
  }
  // Every kind of project looks for its own name. The app's own variable wins.
  if (app.ga_id) for (const k of GA_NAMES) env[k] ??= app.ga_id;
  const only = (not) => Object.fromEntries(Object.entries(env).filter(([k]) => scope[k] !== not));
  return { build: only("run"), run: only("build") };
}

/** What a restart applies. The panel compares this with what the running version was started with. */
export function configOf(app) {
  const text = unseal(app.env), scope = app.env_scope && app.env_scope !== "{}" ? [app.env_scope] : [];
  let used = [];
  if (text.includes("{{")) { const shared = parseEnv(sharedText()); used = [...text.matchAll(REF)].map((m) => shared[m[1]] ?? null); }
  return fingerprint([text, app.port, app.mounts, app.memory_mb, ...scope, ...used, ...(app.ga_id ? [`ga:${app.ga_id}`] : []), ...(app.join_apps ? ["join"] : []), ...(advancedOf(app).commit ? [`commit:${advancedOf(app).commit}`] : [])]);
}

/** For Docker Compose, which reads quotes and $ in its own way. */
export const dotenv = (env) => Object.entries(env).map(([k, v]) => (/['\n\r]/.test(v)
  ? `${k}="${v.replace(/[\\"$]/g, "\\$&").replaceAll("\n", "\\n").replaceAll("\r", "\\r")}"` : `${k}='${v}'`)).join("\n") + "\n";

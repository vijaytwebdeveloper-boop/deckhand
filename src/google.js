// Google Analytics: one connected account, and a property of its own for every app, so that each can be shared with its client alone.
import crypto from "node:crypto";
import { get, run, setSetting, setting, update } from "./db.js";
import { docker } from "./exec.js";
import { zone } from "./jobs.js";
import { changed } from "./live.js";
import { applyProxy } from "./proxy.js";
import { onServer } from "./where.js";
import { UserError, bareHost, called, parseDomains, seal, unseal } from "./util.js";

const API = "https://analyticsadmin.googleapis.com", EDIT = "https://www.googleapis.com/auth/analytics.edit", SHARE = "https://www.googleapis.com/auth/analytics.manage.users";
const saved = () => { const s = setting("google"); return s ? JSON.parse(unseal(s)) : null; };
const save = (g) => setSetting("google", seal(JSON.stringify(g)));

const tokens = new Map(); // address of the key and scope -> { token, until }
async function tokenFor(g, scope) {
  const id = `${g.email} ${g.key_id} ${scope}`, known = tokens.get(id);
  if (known?.until > Date.now()) return known.token;
  const now = Math.floor(Date.now() / 1000), part = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const text = `${part({ alg: "RS256", typ: "JWT", kid: g.key_id })}.${part({ iss: g.email, scope, aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 })}`;
  const assertion = `${text}.${crypto.sign("RSA-SHA256", Buffer.from(text), g.private_key).toString("base64url")}`;
  const r = await request("https://oauth2.googleapis.com/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }).toString() });
  if (!r.ok || !r.data.access_token) throw new UserError(`Google does not accept this key. It may have been deleted. ${r.data.error_description ?? ""}`.trim());
  tokens.set(id, { token: r.data.access_token, until: Date.now() + 50 * 60_000 });
  return r.data.access_token;
}
async function request(url, options) {
  let res;
  try { res = await fetch(url, { ...options, redirect: "error", signal: AbortSignal.timeout(20_000) }); } catch { throw new UserError("Google is not reachable"); }
  return { ok: res.ok, status: res.status, data: await res.json().catch(() => ({})) };
}
async function ask(g, route, { method = "GET", body, scope = EDIT } = {}) {
  const r = await request(API + route, { method, headers: { authorization: `Bearer ${await tokenFor(g, scope)}`, ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  if (r.ok) return r.data;
  const e = r.data.error ?? {};
  if ((e.details ?? []).some((d) => d.reason === "SERVICE_DISABLED")) throw new UserError("Switch on the \"Google Analytics Admin API\" in the Google Cloud project of this key, wait a minute and try again.");
  if (r.status === 403) throw new UserError(`${g.email} may not do this. In Google Analytics open Admin > Account access management and give it the role ${scope === SHARE ? "Administrator" : "Editor or Administrator"}.`);
  throw new UserError(`Google Analytics answered: ${String(e.message ?? `status ${r.status}`).slice(0, 300)}`);
}

async function accountsOf(g) {
  const out = [];
  let page = "";
  do {
    const r = await ask(g, `/v1beta/accountSummaries?pageSize=200${page && `&pageToken=${encodeURIComponent(page)}`}`);
    out.push(...(r.accountSummaries ?? []).map((a) => ({ id: a.account, name: a.displayName ?? a.account })));
    page = r.nextPageToken ?? "";
  } while (page && out.length < 1000);
  return out;
}

/** Never contains the key. */
export const googleInfo = () => { const g = saved(); return g && { email: g.email, account: g.account, accounts: g.accounts, auto: g.auto }; };

/** key: the file Google gives for a service account. Only saved when it reaches an account. */
export async function saveGoogle(body) {
  const old = saved();
  let g = old;
  if (body.key) {
    let k;
    try { k = JSON.parse(body.key); crypto.createPrivateKey(k.private_key); } catch { throw new UserError("Paste the whole content of the JSON key file"); }
    if (k.type !== "service_account" || !k.client_email) throw new UserError("This is not the key of a service account");
    g = { email: String(k.client_email), key_id: String(k.private_key_id ?? ""), private_key: k.private_key, auto: old?.auto ?? true, account: old?.account };
  }
  if (!g) throw new UserError("Paste the JSON key first");
  const accounts = await accountsOf(g);
  if (!accounts.length) throw new UserError(`The key works, but ${g.email} sees no Google Analytics account yet. In Google Analytics open Admin > Account access management, add this address as Administrator, and try again.`);
  const account = body.account || g.account;
  if (body.account && !accounts.some((a) => a.id === body.account)) throw new UserError("This account is not available");
  save({ ...g, accounts, account: accounts.some((a) => a.id === account) ? account : accounts[0].id, auto: body.auto === undefined ? g.auto : [true, "1"].includes(body.auto) });
}
export const forgetGoogle = () => { run("DELETE FROM setting WHERE key = 'google'"); tokens.clear(); };

/** The standard proxy cannot change pages. analytics.sh replaces it with one that can. */
export const canTag = (server) => onServer(server ?? 0, () => docker(["exec", "deckhand-proxy", "caddy", "list-modules"], { timeout: 20_000 })).then((t) => t.includes("replace_response"), () => false);

const working = new Map(); // app id -> the work, so that two clicks do not make two properties
/** Makes the property when there is none yet, then lets the proxy add the tag to every page. */
export function turnOn(id) {
  if (!working.has(id)) working.set(id, start(id).finally(() => working.delete(id)));
  return working.get(id);
}
async function start(id) {
  const app = () => get("SELECT * FROM app WHERE id = ?", id) ?? (() => { throw new UserError("The app was deleted"); })();
  const g = saved(), a = app(), domain = parseDomains(a.domains)[0];
  try {
    if (!g) throw new UserError("Connect a Google account first");
    if (!domain) throw new UserError("Give this app a domain first");
    if (!await canTag(a.server_id)) throw new UserError(a.server_id ? "Not possible yet for apps on other servers: their proxy cannot change pages" : "The proxy cannot add the tag yet. Run on the server, in Deckhand's folder: sudo bash analytics.sh");
    const url = domain.startsWith("http://") ? domain : `https://${domain}`, tz = zone();
    if (!a.ga_property) {
      const p = await ask(g, "/v1beta/properties", { method: "POST", body: { parent: g.account, displayName: `${called(a)} (${bareHost(domain)})`.slice(0, 100), timeZone: tz === "UTC" ? "Etc/UTC" : tz, currencyCode: /^Asia\/(Kolkata|Calcutta)$/.test(tz) ? "INR" : "USD" } });
      update("app", id, { ga_property: p.name });
    }
    const property = app().ga_property;
    if (!app().ga_tag) {
      // One that was made just before a failure is used again.
      const there = (await ask(g, `/v1beta/${property}/dataStreams`)).dataStreams?.find((s) => s.webStreamData?.measurementId);
      const s = there ?? await ask(g, `/v1beta/${property}/dataStreams`, { method: "POST", body: { type: "WEB_DATA_STREAM", displayName: a.name, webStreamData: { defaultUri: url } } });
      const tag = s.webStreamData?.measurementId ?? "";
      if (!/^G-[A-Z0-9]{4,20}$/.test(tag)) throw new UserError("Google gave no measurement ID");
      update("app", id, { ga_tag: tag });
    }
    await tagging(app(), true);
    update("app", id, { ga_error: "" });
  } catch (e) {
    if (get("SELECT 1 FROM app WHERE id = ?", id)) update("app", id, { ga_error: e.message.slice(0, 400) });
    throw e;
  } finally { changed(); }
}
async function tagging(a, on) {
  update("app", a.id, { ga_on: on ? "1" : "" });
  try { await applyProxy(undefined, { server: a.server_id }); } catch (e) { update("app", a.id, { ga_on: a.ga_on }); throw e; }
}
/** The property and its numbers stay at Google. */
export const turnOff = async (a) => { await tagging(a, false); update("app", a.id, { ga_error: "" }); };

/** For a new app, or one that gets its first domain. An app with a measurement ID of its own is left alone. */
export function autoGoogle(id) {
  const a = get("SELECT * FROM app WHERE id = ?", id);
  if (!saved()?.auto || !a || !a.domains || a.ga_id || a.ga_on || a.ga_tag) return;
  turnOn(id).catch((e) => console.log(`Google Analytics of ${a.name}: ${e.message}`));
}

// ---- clients ----
const need = (a) => { const g = saved(); if (!g || !a.ga_property) throw new UserError("Switch on Google Analytics for this app first"); return g; };
/** Who was given access to this app's property alone. People with access to the whole account are not listed by Google here. */
export async function listShares(a) {
  const r = await ask(need(a), `/v1alpha/${a.ga_property}/accessBindings?pageSize=200`, { scope: SHARE });
  return (r.accessBindings ?? []).filter((b) => b.user).map((b) => ({ id: b.name.split("/").at(-1), email: b.user, role: (b.roles ?? []).map((x) => x.split("/").at(-1)).join(", ") }));
}
export async function share(a, email) {
  const user = String(email ?? "").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(user) || user.length > 254) throw new UserError("Enter the client's e-mail address");
  await ask(need(a), `/v1alpha/${a.ga_property}/accessBindings`, { method: "POST", scope: SHARE, body: { user, roles: ["predefinedRoles/viewer"] } });
}
export async function unshare(a, id) {
  await ask(need(a), `/v1alpha/${a.ga_property}/accessBindings/${encodeURIComponent(id)}`, { method: "DELETE", scope: SHARE });
}

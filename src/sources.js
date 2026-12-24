// Git accounts that are connected once and used by many apps.
import { all, get, insert, run, update } from "./db.js";
import { notice } from "./live.js";
import { UserError, seal, unseal } from "./util.js";

const path = (name) => name.split("/").map(encodeURIComponent).join("/");
const kinds = {
  github: {
    title: "GitHub", home: "https://github.com", gitUser: () => "x-access-token",
    api: (url) => (url === "https://github.com" ? "https://api.github.com" : `${url}/api/v3`),
    headers: (t) => ({ authorization: `Bearer ${t}`, accept: "application/vnd.github+json" }),
    account: (u) => u.login, size: 100, repos: (p) => `/user/repos?per_page=100&sort=pushed&page=${p}`, repo: (r) => r.full_name,
    branches: (n) => `/repos/${path(n)}/branches?per_page=100`,
  },
  gitlab: {
    title: "GitLab", home: "https://gitlab.com", gitUser: () => "oauth2",
    api: (url) => `${url}/api/v4`, headers: (t) => ({ "private-token": t }),
    account: (u) => u.username, size: 100, repos: (p) => `/projects?membership=true&archived=false&order_by=last_activity_at&per_page=100&page=${p}`, repo: (r) => r.path_with_namespace,
    branches: (n) => `/projects/${encodeURIComponent(n)}/repository/branches?per_page=100`,
  },
  gitea: {
    title: "Gitea / Forgejo", home: "", gitUser: (s) => s.account,
    api: (url) => `${url}/api/v1`, headers: (t) => ({ authorization: `token ${t}` }),
    account: (u) => u.login, size: 50, repos: (p) => `/user/repos?limit=50&page=${p}`, repo: (r) => r.full_name,
    branches: (n) => `/repos/${path(n)}/branches?limit=50`,
  },
};

async function ask(source, route, body) {
  const k = kinds[source.kind];
  let res;
  try {
    // Redirects are refused: the token must not travel to another address.
    res = await fetch(k.api(source.url) + route, { headers: { "user-agent": "deckhand", ...k.headers(unseal(source.token)) }, redirect: "error", signal: AbortSignal.timeout(15_000), ...(body ? { method: "POST", body: JSON.stringify(body) } : {}) });
  } catch { throw new UserError(`${new URL(source.url).host} is not reachable`); }
  if (res.status === 401) throw new UserError("The token is wrong or has expired");
  if (res.status === 403 || res.status === 429) throw new UserError("The token may not do this, or too many requests were made");
  if (res.status === 404) throw new UserError("Not found, or the token has no access to it");
  if (!res.ok) throw new UserError(`${k.title} answered with status ${res.status}`);
  try { return { data: await res.json(), headers: res.headers }; } catch { throw new UserError(`This address is not a ${k.title} server`); }
}

/** Who does the token belong to, and until when is it valid (when the service says so)? */
async function identify(source) {
  const { data, headers } = await ask(source, "/user");
  const account = kinds[source.kind].account(data);
  if (!account) throw new UserError(`This address is not a ${kinds[source.kind].title} server`);
  let expires = Date.parse(headers.get("github-authentication-token-expiration")?.replace(" UTC", "Z").replace(" ", "T") ?? "") || null;
  if (source.kind === "gitlab") expires = await ask(source, "/personal_access_tokens/self").then((r) => Date.parse(r.data.expires_at) || null, () => null);
  return { account, expires, error: "", checked: Date.now() };
}

function clean(body, old) {
  const kind = old?.kind ?? String(body.kind ?? "");
  if (!Object.hasOwn(kinds, kind)) throw new UserError("Choose GitHub, GitLab or Gitea");
  const name = String(body.name ?? "").trim();
  if (!name || name.length > 60) throw new UserError("Give the source a name of up to 60 characters");
  if (get("SELECT 1 FROM source WHERE name = ? AND id <> ?", name, old?.id ?? 0)) throw new UserError("A source with this name exists");
  let url;
  try { url = new URL(old?.url ?? (String(body.url ?? "").trim() || kinds[kind].home)); } catch { throw new UserError("Enter the https:// address of the server"); }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) throw new UserError("Enter only the https:// address of the server");
  const token = String(body.token ?? "").trim();
  if (!token && !old) throw new UserError("Enter an access token");
  if (/[^\x21-\x7e]/.test(token)) throw new UserError("The token has a space or an invalid character in it");
  return { kind, name, url: url.href.replace(/\/+$/, ""), token: token ? seal(token) : old.token };
}

/** Only saved when the token works. */
export async function saveSource(body, old) {
  const s = clean(body, old);
  Object.assign(s, await identify(s));
  if (!old) return insert("source", s);
  update("source", old.id, s);
  return old.id;
}

export const listSources = () => all("SELECT id, name, kind, url, account, expires, error, checked, (SELECT COUNT(*) FROM app WHERE source_id = source.id) AS apps FROM source ORDER BY name")
  .map((s) => ({ ...s, provider: kinds[s.kind].title }));

export async function checkSource(s) {
  try { update("source", s.id, await identify(s)); } catch (e) {
    if (!s.error) notice({ kind: "bad", text: `Source ${s.name}: ${e.message}`, link: `#/source/${s.id}` });
    update("source", s.id, { error: e.message, checked: Date.now() });
  }
}
export const checkSources = () => Promise.all(all("SELECT * FROM source").map(checkSource));

export function deleteSource(s) {
  const used = all("SELECT name FROM app WHERE source_id = ?", s.id).map((a) => a.name);
  if (used.length) throw new UserError(`Still used by ${used.join(", ")}. Choose another source in their settings first.`);
  run("DELETE FROM source WHERE id = ?", s.id);
}

/** The most recently used repositories, 500 at most. */
export async function repositories(s) {
  const k = kinds[s.kind], out = [];
  for (let page = 1; page <= 500 / k.size; page++) {
    const { data } = await ask(s, k.repos(page));
    out.push(...data.map((r) => ({ name: k.repo(r), url: `${s.url}/${k.repo(r)}`, branch: r.default_branch || "main", private: r.private ?? r.visibility !== "public" })));
    if (data.length < k.size) break;
  }
  return out;
}

const repoName = (s, repo) => repo.slice(s.url.length + 1).replace(/\/+$/, "").replace(/\.git$/, "");

export async function branches(s, repo) {
  checkBelongs(s, repo);
  const name = repoName(s, repo);
  return (await ask(s, kinds[s.kind].branches(name))).data.map((b) => b.name);
}

/** Lets GitHub report every push, without copying anything by hand. */
export async function addHook(app, url, secret) {
  const s = app.source_id && get("SELECT * FROM source WHERE id = ?", app.source_id);
  if (s?.kind !== "github") throw new UserError("Choose a GitHub source in the settings of this app first");
  checkBelongs(s, app.repo);
  const route = `/repos/${path(repoName(s, app.repo))}/hooks`;
  try {
    const { data } = await ask(s, `${route}?per_page=100`);
    const old = data.find((x) => x.config?.url === url);
    await ask(s, old ? `${route}/${old.id}` : route, { active: true, events: ["push"], config: { url, secret, content_type: "json", insecure_ssl: "0" } });
  } catch (e) {
    if (/may not do this|Not found/.test(e.message)) throw new UserError("The token may not add webhooks. Give it the permission Webhooks: Read and write, or add the webhook by hand as shown.");
    throw e;
  }
}

/** A token is only ever sent to the server it was entered for. */
export function checkBelongs(s, repo) {
  if (!repo.startsWith(`${s.url}/`) || repo.includes("..")) throw new UserError(`The repository address must start with ${s.url}/ to use the source ${s.name}`);
}

export function gitLogin(app) {
  const s = app.source_id && get("SELECT * FROM source WHERE id = ?", app.source_id);
  if (s) { checkBelongs(s, app.repo); return `${kinds[s.kind].gitUser(s)}:${unseal(s.token)}`; }
  const own = unseal(app.git_token);
  return own && `x-access-token:${own}`;
}

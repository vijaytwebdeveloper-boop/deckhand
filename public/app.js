const root = document.getElementById("root");
// White unless dark was chosen here. Storage can be blocked by the browser; then the choice lasts until the page is closed.
const theme = (dark) => { document.documentElement.dataset.theme = dark ? "dark" : "light"; };
try { theme(localStorage.getItem("theme") === "dark"); } catch { theme(false); }

/** Text always goes in as text, never as HTML: names, logs and commit messages come from outside. */
function h(tag, props, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "value" || k === "checked") el[k] = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  el.append(...children.flat(9).filter((c) => c != null && c !== false));
  return el;
}

let toastTimer;
/** link: where to read more. Failures stay until closed or replaced. */
function toast(message, error, link) {
  const t = document.getElementById("toast");
  t.replaceChildren(message, ...(link ? [" ", h("a", { href: link, onclick: () => { t.className = ""; } }, "Show")] : []), ...(error ? [h("button", { "aria-label": "Close", onclick: () => { t.className = ""; } }, "×")] : []));
  t.className = `show ${error ? "error" : ""}`;
  clearTimeout(toastTimer);
  if (!error) toastTimer = setTimeout(() => { t.className = ""; }, 4000);
}

async function api(path, body) {
  const res = await fetch(`/api${path}`, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({ error: `The panel answered with status ${res.status}` }));
  if (res.status === 401 && path !== "/me" && !["/login", "/setup"].includes(path)) { disconnect(); show(); throw new Error("Sign in again"); }
  if (!res.ok) throw new Error(data.error);
  return data;
}

/** Wraps a click or submit: one at a time, errors shown. */
const act = (fn) => async (e) => {
  e.preventDefault();
  const b = e.submitter ?? e.currentTarget;
  b.disabled = true;
  try { await fn(e); } catch (err) { toast(err.message, true); } finally { b.disabled = false; }
};

const ago = (t) => {
  const s = Math.round((Date.now() - t) / 1000);
  return s < 60 ? "just now" : s < 3600 ? `${Math.floor(s / 60)} min ago` : s < 86400 ? `${Math.floor(s / 3600)} h ago` : new Date(t).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
};
const took = (d) => { const s = Math.max(0, Math.round((d.finished - d.started) / 1000)); return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`; };
const gb = (n) => `${(n / 1e9).toFixed(1)} GB`;
const label = { queued: ["wait", "Waiting"], running: ["wait", "Deploying"], live: ["ok", "Succeeded"], failed: ["bad", "Failed"], cancelled: ["dim", "Cancelled"] };
const status = ([cls, text]) => h("span", { class: `status ${cls}` }, text);

function appStatus(a, runtime) {
  if (a.busy) return ["wait", "Deploying"];
  if (!a.container) return a.last?.status === "failed" ? ["bad", "First deployment failed"] : ["dim", "Not deployed"];
  if (a.stopped) return ["dim", "Stopped"];
  if (runtime === undefined) return ["dim", "Deployed"];
  if (runtime?.state === "paused") return ["wait", "Copying data"];
  return runtime?.state === "running" ? ["ok", "Running"] : ["bad", runtime ? `Not running (${runtime.state})` : "Container missing"];
}
const links = (domains) => domains.split(", ").filter(Boolean).map((d) => (d.startsWith("http://") ? d : `https://${d}`));

// ---- live updates ----
// The server says that something changed; the open page then updates the parts that show it. Forms are never touched.
let me = { role: "viewer" };
const admin = () => me.role === "admin", mayChange = () => me.role !== "viewer";
let events, page = {}, updating = false, again = false;
async function refresh() {
  if (updating) { again = true; return; }
  updating = true;
  const mine = page;
  try { await Promise.all([badge(), page.change?.()]); } catch { /* the connection notice covers it */ }
  updating = false;
  if (again) { again = false; if (mine === page) refresh(); }
}
function connect() {
  if (events) return;
  let lost = false;
  events = new EventSource("/api/events");
  events.addEventListener("hello", () => { document.getElementById("offline").hidden = true; if (lost) { lost = false; toast("Connected again"); } refresh(); page.log?.(); });
  events.addEventListener("change", refresh);
  events.addEventListener("log", (e) => page.log?.(JSON.parse(e.data).id));
  events.addEventListener("notice", (e) => { const n = JSON.parse(e.data); if (location.hash !== n.link) toast(n.text, n.kind === "bad", n.link); });
  events.onerror = () => {
    lost = true;
    document.getElementById("offline").hidden = false;
    // The browser retries by itself, except when the server refused: then the session may have ended.
    if (events?.readyState === EventSource.CLOSED) { disconnect(); setTimeout(() => api("/me").then((x) => { if (x.signedIn) connect(); else show(); }, connect), 2000); }
  };
}
function disconnect() { events?.close(); events = null; }

async function badge() {
  const o = await api("/overview");
  const n = document.getElementById("errors");
  if (n) { n.textContent = o.openErrors || ""; n.hidden = !o.openErrors; }
}
// ---- pages ----
/** Every opened page gets its own object; only the current one is updated. */
class Page {
  /** Repeats while this page is open and visible. */
  every(ms, fn) {
    const tick = async () => { if (this !== page) return; if (!document.hidden) await fn().catch(() => {}); if (this === page) setTimeout(tick, ms); };
    setTimeout(tick, ms);
  }
}

async function show() {
  const p = page = new Page();
  try {
    const now = await api("/me");
    if (now.signedIn) me = now.user; else disconnect();
    const [, name, id, tab] = /^#\/(\w+)?(?:\/(\d+))?(?:\/(\w+))?/.exec(location.hash) ?? [];
    const content = !now.signedIn ? await signIn(now.setup)
      : name === "new" ? await newApp()
      : name === "integrations" ? await (tab === "storage" ? storagePage() : tab === "notifications" ? notifications(p) : integrations(p))
      : name === "source" ? await sourcePage(Number(id) || null)
      : name === "servers" ? await serversPage(p)
      : name === "monitoring" ? await monitoringPage(p, Number(id) || 0)
      : name === "proxy" ? await proxyPage(p, Number(id) || 0)
      : name === "shared" ? await sharedPage()
      : name === "users" ? await usersPage()
      : name === "account" ? accountPage()
      : name === "errors" ? await errorsPage(p)
      : name === "app" ? await appPage(p, Number(id), tab ?? "deployments")
      : name === "deployment" ? await deploymentPage(p, Number(id))
      : await home(p);
    if (p !== page) return;
    root.replaceChildren(now.signedIn ? layout(content) : content);
    if (now.signedIn) { if (events) badge().catch(() => {}); else connect(); }
  } catch (e) {
    if (p === page) root.replaceChildren(layout([h("div", { class: "card notice" }, h("p", null, e.message), h("a", { href: "#/" }, "Back to apps"))]));
  }
}
addEventListener("hashchange", () => { show(); scrollTo(0, 0); });
const go = (hash) => { if (location.hash === hash) show(); else location.hash = hash; };
/** Redraws only when the data is different, so focus and selection stay. */
const painter = (paint) => { let last; return (data) => { const now = JSON.stringify(data); if (now !== last) { last = now; paint(data); } }; };

function layout(content) {
  const [, name = "", tab = ""] = /^#\/(\w+)?(?:\/\d+)?(?:\/(\w+))?/.exec(location.hash) ?? [];
  const here = name === "integrations" ? tab || "sources" : name === "source" ? "sources" : ["errors", "new", "servers", "monitoring", "proxy", "shared", "users", "account"].includes(name) ? name : "apps";
  const item = (key, href, text, extra) => h("a", { href, "aria-current": here === key ? "page" : null, onclick: () => open(false) }, text, extra);
  const menu = h("button", { class: "menu", "aria-expanded": "false", "aria-controls": "side", onclick: () => open(!side.classList.contains("open")) }, "Menu");
  const open = (yes) => { side.classList.toggle("open", yes); menu.setAttribute("aria-expanded", yes); };
  const isDark = () => document.documentElement.dataset.theme === "dark";
  const look = h("button", { onclick: () => { const dark = !isDark(); theme(dark); try { localStorage.setItem("theme", dark ? "dark" : "light"); } catch { /* lasts until closed */ } look.textContent = dark ? "White theme" : "Dark theme"; } }, isDark() ? "White theme" : "Dark theme");
  const side = h("aside", { id: "side" }, h("div", { class: "top" }, h("a", { class: "brand", href: "#/" }, h("img", { src: "/icon.svg", alt: "" }), "Deckhand"), menu),
    h("nav", { "aria-label": "Main" }, mayChange() && h("a", { class: "button primary", href: "#/new", "aria-current": here === "new" ? "page" : null }, "New app"),
      item("apps", "#/", "Apps"), item("errors", "#/errors", "Errors", h("span", { id: "errors", class: "count", hidden: true })),
      mayChange() && item("shared", "#/shared", "Shared variables"),
      h("p", null, "Infrastructure"), item("servers", "#/servers", "Servers"), item("monitoring", "#/monitoring", "Monitoring"), admin() && item("proxy", "#/proxy", "Proxy"),
      mayChange() && [h("p", null, "Integrations"), item("sources", "#/integrations", "Sources")], admin() && [item("storage", "#/integrations/storage", "Backup storage"), item("notifications", "#/integrations/notifications", "Notifications")],
      h("p", null, "People"), admin() && item("users", "#/users", "Users"), item("account", "#/account", "My account", h("span", { class: "dim small" }, me.name))),
    h("div", { class: "foot" }, look, h("button", { onclick: act(async () => { await api("/logout", {}); disconnect(); show(); }) }, "Sign out")));
  return h("div", { class: "shell" }, side, h("main", null, content));
}
/** A list with column titles, where the whole row is a link. */
const linkTable = (titles, rows, none) => h("div", { class: "card apps" }, h("div", { class: "titles", "aria-hidden": "true" }, titles.map((t) => h("span", null, t))),
  rows.length ? h("ul", { class: "apps" }, rows.map(([href, name, ...cells]) => h("li", null, h("a", { href }, h("b", { class: "cut" }, name), cells)))) : h("p", { class: "none dim" }, none));

async function signIn(setup) {
  return h("div", { class: "login" }, h("form", { class: "card", onsubmit: act(async (e) => {
    await api(setup ? "/setup" : "/login", Object.fromEntries(new FormData(e.target)));
    show();
  }) },
  h("h1", null, setup ? "Set up Deckhand" : "Sign in"),
  setup && h("label", null, "Setup code", h("input", { name: "code", required: true, autocomplete: "off" }), h("small", null, "Shown at the end of install.sh, and kept in .env")),
  h("label", null, "User name", h("input", { name: "name", required: true, value: "admin", autocomplete: "username", autocapitalize: "none" })),
  h("label", null, setup ? "Choose a password" : "Password", h("input", { name: "password", type: "password", required: true, minlength: setup ? 12 : null, autocomplete: setup ? "new-password" : "current-password" }), setup && h("small", null, "At least 12 characters")),
  h("button", { class: "primary" }, setup ? "Finish setup" : "Sign in")));
}

async function home(p) {
  let apps = [];
  const box = h("div"), search = h("input", { type: "search", placeholder: "Search apps", "aria-label": "Search apps", oninput: () => list() }), server = h("section", { class: "card", "aria-label": "Server" }), alert = h("div");
  const from = (a) => a.image || a.repo.replace(/^https:\/\/[^/]+\//, "");
  const list = () => {
    const found = apps.filter((a) => `${a.name} ${a.domains} ${from(a)}`.toLowerCase().includes(search.value.trim().toLowerCase()));
    search.hidden = !apps.length;
    box.replaceChildren(apps.length ? linkTable(["Name", "Address", "Source", "Status"], found.map((a) => [`#/app/${a.id}`, a.name, h("span", { class: "dim cut where" }, a.domains || "Private"), h("span", { class: "dim cut extra" }, from(a)), status(appStatus(a, a.runtime))]), "Nothing found.")
      : h("div", { class: "card" }, h("h2", null, "No apps yet"), h("p", { class: "dim" }, "Deploy a Git repository, a Docker image or a database."), mayChange() && h("a", { class: "button primary", href: "#/new" }, "Add the first app")));
  };
  const drawApps = painter((x) => { apps = x; list(); });
  const paint = painter((o) => {
    alert.replaceChildren(...(o.server.dockerError ? [h("div", { class: "card notice" }, h("b", null, "Docker is not reachable. "), o.server.dockerError)] : []));
    drawApps(o.apps);
    const m = (name, used, total, text) => h("div", null, h("div", { class: "row spread small" }, h("b", null, name), h("span", { class: "dim" }, text)), h("meter", { min: 0, max: total, high: total * 0.85, value: Math.min(used, total), "aria-label": name }));
    const s = o.server;
    server.replaceChildren(h("div", { class: "meters" }, m("Memory", ...s.memory, `${gb(s.memory[0])} of ${gb(s.memory[1])}`), m("Disk", ...s.disk, `${gb(s.disk[0])} of ${gb(s.disk[1])}`), m("Load", s.load, s.cpus, `${s.load.toFixed(2)} on ${s.cpus} CPU`)));
  });
  paint(await api("/overview"));
  p.change = async () => paint(await api("/overview"));
  p.every(5000, async () => paint(await api("/overview")));
  return [h("h1", null, "Apps"), alert, search, box, server];
}

const secret = () => Array.from(crypto.getRandomValues(new Uint8Array(24)), (b) => b.toString(16).padStart(2, "0")).join("");
const presets = {
  git: ["Git repository", () => ({ type: "git", port: 3000, health_path: "/" })],
  compose: ["Docker Compose (several containers)", () => ({ type: "compose", port: 3000, health_path: "/" })],
  image: ["Docker image", () => ({ type: "image", port: 80, health_path: "/" })],
  postgres: ["PostgreSQL", () => { const p = secret(); return { type: "image", name: "postgres", image: "postgres:18-alpine", port: 5432, mounts: "/var/lib/postgresql", env: `POSTGRES_USER=app\nPOSTGRES_DB=app\nPOSTGRES_PASSWORD=${p}`, hint: (n) => `postgres://app:${p}@${n}:5432/app` }; }],
  mariadb: ["MariaDB (MySQL)", () => { const p = secret(); return { type: "image", name: "mariadb", image: "mariadb:11", port: 3306, mounts: "/var/lib/mysql", env: `MARIADB_USER=app\nMARIADB_DATABASE=app\nMARIADB_PASSWORD=${p}\nMARIADB_RANDOM_ROOT_PASSWORD=1`, hint: (n) => `mysql://app:${p}@${n}:3306/app` }; }],
  redis: ["Redis", () => ({ type: "image", name: "redis", image: "redis:8-alpine", port: 6379, mounts: "/data", hint: (n) => `redis://${n}:6379` })],
};

const providers = {
  github: { title: "GitHub", url: "https://github.com", make: () => "https://github.com/settings/personal-access-tokens/new?name=Deckhand&description=Deploys+with+Deckhand&contents=read&webhooks=write",
    help: "Under Repository access choose the repositories. Under Permissions set Contents to Read-only, and Webhooks to Read and write if pushes should deploy by themselves." },
  gitlab: { title: "GitLab", url: "https://gitlab.com", make: (u) => `${u}/-/user_settings/personal_access_tokens?name=Deckhand&scopes=read_api,read_repository`, help: "Tick read_api and read_repository." },
  gitea: { title: "Gitea / Forgejo", url: "", make: (u) => `${u}/user/settings/applications`, help: "Allow reading for user and repository." },
};
function sourceStatus(s) {
  if (s.error) return ["bad", s.error];
  const days = s.expires && Math.floor((s.expires - Date.now()) / 86400_000);
  return days != null && s.expires && days < 14 ? ["wait", days < 0 ? "Token expired" : `Token expires in ${days} days`] : ["ok", "Connected"];
}

async function integrations(p) {
  const box = h("div"), search = h("input", { type: "search", placeholder: "Search sources", "aria-label": "Search sources", oninput: () => paint() });
  let sources = [];
  const paint = () => {
    const found = sources.filter((s) => `${s.name} ${s.provider} ${s.account}`.toLowerCase().includes(search.value.trim().toLowerCase()));
    search.hidden = !sources.length;
    box.replaceChildren(!sources.length ? h("section", { class: "card" }, h("h2", null, "No sources yet"), h("p", { class: "dim" }, "Connect GitHub once. After that you pick repositories and branches from a list, private ones too."), h("a", { class: "button primary", href: "#/source" }, "Add GitHub"))
      : linkTable(["Source", "Provider", "Account", "Status"], found.map((s) => [`#/source/${s.id}`, s.name, h("span", { class: "dim cut where" }, s.provider), h("span", { class: "dim cut extra" }, s.account), status(sourceStatus(s))]), "Nothing found."));
  };
  const draw = painter((list) => { sources = list; paint(); });
  const fill = async () => draw((await api("/sources")).sources);
  await fill();
  p.change = fill;
  // Shows an expired token without waiting for the daily check.
  for (const s of sources) if (Date.now() - s.checked > 600_000) api(`/sources/${s.id}/check`, {}).catch(() => {});
  return [h("div", { class: "row spread" }, h("h1", null, "Sources"), admin() && h("a", { class: "button primary", href: "#/source" }, "New source")), search, box];
}

const field = (name, title, help, props = {}) => h("label", null, title, h("input", { name, autocomplete: "off", ...props }), help && h("small", null, help));

async function storagePage() {
  const { storage: s, zone } = await api("/settings");
  return [h("h1", null, "Backup storage"),
    h("form", { class: "card", onsubmit: act(async (e) => { await api("/settings/storage", Object.fromEntries(new FormData(e.target))); toast("Works. New backups are also uploaded."); show(); }) },
      h("div", { class: "row spread" }, h("h2", null, "S3 storage"), status(s ? ["ok", "Connected"] : ["dim", "Not connected"])),
      h("p", { class: "dim" }, "Backups on the same server are lost together with it. Amazon S3, Cloudflare R2, Backblaze B2 and MinIO work."),
      h("div", { class: "fields" }, field("endpoint", "Address", "Without the bucket", { required: true, type: "url", placeholder: "https://s3.eu-central-1.amazonaws.com", value: s?.endpoint ?? "" }), field("bucket", "Bucket", null, { required: true, value: s?.bucket ?? "" }), field("region", "Region", "For R2: auto", { placeholder: "us-east-1", value: s?.region ?? "" }),
        field("key", "Access key", null, { required: true, value: s?.key ?? "" }), field("secret", "Secret key", s ? "Leave empty to keep the saved one" : "Stored encrypted", { type: "password", required: !s })),
      h("div", { class: "row" }, h("button", { class: "primary" }, "Test and save"), s && h("button", { type: "button", class: "danger", onclick: act(async () => { if (!confirm("Stop uploading backups? Files already there stay, but Deckhand can no longer read them.")) return; await api("/settings/storage", { off: true }); show(); }) }, "Disconnect"))),
    h("form", { class: "card", onsubmit: act(async (e) => { await api("/settings/zone", Object.fromEntries(new FormData(e.target))); toast("Saved"); }) }, h("h2", null, "Time zone of schedules"),
      h("label", null, "Time zone", h("input", { name: "zone", required: true, list: "zones", value: zone }), h("datalist", { id: "zones" }, ["UTC", ...Intl.supportedValuesOf("timeZone")].map((z) => h("option", { value: z })))),
      h("div", null, h("button", { class: "primary" }, "Save")))];
}

const channelKinds = {
  discord: ["Discord", () => [field("url", "Webhook address", "Server settings > Integrations > Webhooks", { type: "password", required: true })]],
  slack: ["Slack", () => [field("url", "Webhook address", "From an incoming webhook of a Slack app", { type: "password", required: true })]],
  telegram: ["Telegram", () => [field("token", "Bot token", "From @BotFather", { type: "password", required: true }), field("chat", "Chat ID", null, { required: true })]],
  email: ["E-mail (Resend)", () => [field("key", "Resend API key", null, { type: "password", required: true }), field("from", "Sender", "On a domain verified at Resend", { required: true }), field("to", "Recipients", "Separate with commas", { required: true })]],
  webhook: ["Other address", () => [field("url", "Address", "Gets a POST request with JSON: text, kind, link", { type: "url", required: true })]],
};
async function notifications(p) {
  const list = h("div"), extra = h("div", { class: "fields" }), pick = (k) => extra.replaceChildren(...channelKinds[k][1]());
  const paint = painter((channels) => list.replaceChildren(channels.length ? h("section", { class: "card scroll" }, h("table", null, h("tbody", null, channels.map((c) => h("tr", null, h("td", null, h("b", null, c.name)), h("td", { class: "dim" }, channelKinds[c.kind][0], c.success ? "" : " · failures only"), h("td", null, status(c.error ? ["bad", c.error] : ["ok", "Working"])),
    h("td", { class: "end" }, h("div", { class: "row end" }, h("button", { class: "small", onclick: act(async () => { await api(`/channels/${c.id}/test`, {}); toast("Sent"); fill(); }) }, "Send test"), h("button", { class: "small danger", onclick: act(async () => { await api(`/channels/${c.id}/delete`, {}); fill(); }) }, "Remove")))))))) : h("p", { class: "dim" }, "Get a message when a deployment fails, an app stops or a backup does not work.")));
  const fill = async () => paint((await api("/settings")).channels);
  await fill(); pick("discord");
  p.change = fill;
  return [h("h1", null, "Notifications"), list,
    h("form", { class: "card", onsubmit: act(async (e) => { await api("/channels", { ...Object.fromEntries(new FormData(e.target)), success: e.target.elements.success.checked }); toast("Added. A test message was sent."); show(); }) }, h("h2", null, "Add a channel"),
      h("div", { class: "fields" }, h("label", null, "Send to", h("select", { name: "kind", onchange: (e) => pick(e.target.value) }, Object.entries(channelKinds).map(([k, [name]]) => h("option", { value: k }, name)))), field("name", "Name", null, { required: true, maxlength: 60 })), extra,
      h("label", { class: "check" }, h("input", { type: "checkbox", name: "success" }), "Also when something succeeds"),
      h("div", null, h("button", { class: "primary" }, "Send a test and add")))];
}

let prefill = null;
async function sourcePage(id) {
  const s = id ? (await api("/sources")).sources.find((x) => x.id === id) : null;
  if (id && !s) throw new Error("Source not found");
  let kind = s?.kind ?? "github";
  const url = h("input", { name: "url", type: "url", placeholder: "https://git.example.com", oninput: () => hint() }), name = h("input", { name: "name", required: true, maxlength: 60, autocomplete: "off", value: s?.name ?? "GitHub" });
  const link = h("a", { class: "button", target: "_blank", rel: "noopener noreferrer" }), help = h("span", { class: "dim small" }), urlField = h("label", null, "Server address", url, h("small", null, "Change it only for your own server"));
  const hint = () => {
    const at = (s?.url ?? url.value.trim()).replace(/\/+$/, ""), k = providers[kind];
    link.hidden = !/^https:\/\/[^/]+/.test(at);
    if (!link.hidden) link.href = kind === "github" ? k.make().replace("https://github.com", at) : k.make(at);
    link.textContent = `Create a token on ${k.title}`;
    help.textContent = k.help;
  };
  const choose = (k) => { if (!s && (!name.value || Object.values(providers).some((x) => x.title === name.value))) name.value = providers[k].title; kind = k; url.value = providers[k].url; url.required = !providers[k].url; hint(); };
  choose(kind);
  const form = h("form", { class: "card", onsubmit: act(async (e) => {
    const r = await api(s ? `/sources/${s.id}` : "/sources", { kind, ...Object.fromEntries(new FormData(e.target)) });
    toast(s ? "Saved" : "Connected"); go(`#/source/${r.id}`);
  }) },
  !s && h("label", null, "Provider", h("select", { onchange: (e) => choose(e.target.value) }, Object.entries(providers).map(([k, x]) => h("option", { value: k }, x.title)))),
  h("div", { class: "fields" }, h("label", null, "Name", name), !s && urlField),
  h("label", null, "Access token", h("input", { name: "token", type: "password", autocomplete: "off", required: !s }), h("small", null, s ? "Leave empty to keep the saved one" : "Stored encrypted, and only sent to this server")),
  h("div", { class: "row" }, link, help),
  h("div", null, h("button", { class: "primary" }, s ? "Save" : "Connect")));
  if (!s) return [h("div", null, h("p", { class: "small crumb" }, h("a", { href: "#/integrations" }, "Sources")), h("h1", null, "New source")), form];

  const list = h("div", { class: "repos" }, h("p", { class: "dim" }, "Loading repositories…")), search = h("input", { type: "search", placeholder: "Search repositories", "aria-label": "Search repositories", oninput: () => paint() });
  let repos = [];
  const paint = () => {
    const found = repos.filter((r) => r.name.toLowerCase().includes(search.value.trim().toLowerCase()));
    list.replaceChildren(found.length ? h("table", null, h("tbody", null, found.slice(0, 50).map((r) => h("tr", null, h("td", null, r.name, r.private && h("span", { class: "dim small" }, " · private")), h("td", { class: "end" }, h("button", { class: "small", onclick: () => { prefill = { source_id: s.id, repo: r.url, branch: r.branch, name: appName(r.name) }; go("#/new"); } }, "Deploy")))))) : h("p", { class: "dim" }, repos.length ? "Nothing found." : "The token gives access to no repositories."),
      ...(found.length > 50 ? [h("p", { class: "dim small" }, `${found.length - 50} more. Search to find them.`)] : []));
  };
  api(`/sources/${s.id}/repos`).then((r) => { repos = r.repos; paint(); }, (e) => list.replaceChildren(h("p", { class: "bad" }, e.message)));
  return [
    h("div", { class: "row spread" }, h("div", null, h("p", { class: "small crumb" }, h("a", { href: "#/integrations" }, "Sources")), h("h1", null, s.name), h("div", { class: "row small" }, status(sourceStatus(s)), h("span", { class: "dim" }, `${s.provider} · ${s.account} · used by ${s.apps} ${s.apps === 1 ? "app" : "apps"}`))),
      h("button", { onclick: act(async () => { await api(`/sources/${s.id}/check`, {}); show(); }) }, "Check now")),
    h("section", { class: "card stack" }, h("h2", null, "Repositories"), search, list), form,
    h("div", null, h("button", { class: "danger", onclick: act(async () => { if (!confirm(`Remove the source ${s.name}? The token itself stays valid until you delete it at ${s.provider}.`)) return; await api(`/sources/${s.id}/delete`, {}); toast("Removed"); go("#/integrations"); }) }, "Remove source")),
  ];
}
const appName = (repo) => repo.split("/").at(-1).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^[^a-z]+|-+$/g, "").slice(0, 40).replace(/-+$/, "");

/** Source, repository and branch. With a source, both are picked from what it offers. */
function gitFields(a, sources, input) {
  const repoList = h("datalist", { id: "repo-list" }), branchList = h("datalist", { id: "branch-list" });
  const repo = input("repo", "Repository", null, { required: true, type: "url", placeholder: "https://github.com/you/project", list: "repo-list" });
  const branch = input("branch", "Branch", a.id ? null : "Empty: the repository's default branch", { required: !!a.id, list: "branch-list" });
  const token = input("git_token", "Access token", a.has_token ? "A token is saved. Leave empty to keep it." : "Only for a private repository, when you use no source", { type: "password", autocomplete: "off" });
  const note = h("small"), select = h("select", { name: "source_id" }, h("option", { value: "" }, "None: public repository or own token"), sources.map((s) => h("option", { value: s.id }, `${s.name} (${s.account})`)));
  select.value = a.source_id ?? "";
  let repos = [], asked = 0;
  const loadBranches = async () => {
    const url = repo.querySelector("input").value.trim();
    branchList.replaceChildren();
    if (!select.value || !url) return;
    const mine = ++asked, r = await api(`/sources/${select.value}/branches?repo=${encodeURIComponent(url)}`).catch(() => null);
    if (r && mine === asked) branchList.replaceChildren(...r.branches.map((b) => h("option", { value: b })));
  };
  const load = async () => {
    const id = select.value;
    token.hidden = !!id;
    repos = []; repoList.replaceChildren(); note.textContent = id ? "Loading repositories…" : "";
    if (!id) return;
    try {
      const r = (await api(`/sources/${id}/repos`)).repos;
      if (select.value !== id) return;
      repos = r;
      repoList.replaceChildren(...r.map((x) => h("option", { value: x.url }, x.name)));
      note.textContent = `${r.length} ${r.length === 1 ? "repository" : "repositories"}: click the field below or type part of a name`;
    } catch (e) { note.textContent = e.message; }
    loadBranches();
  };
  select.addEventListener("change", load);
  repo.querySelector("input").addEventListener("change", (e) => {
    const r = repos.find((x) => x.url === e.target.value.trim());
    if (r) { branch.querySelector("input").value = r.branch; const n = e.target.form.elements.name; if (n && !n.value) n.value = appName(r.name); }
    loadBranches();
  });
  load();
  return [h("label", { class: "wide" }, "Source", select, note, !sources.length && h("small", null, h("a", { href: "#/source" }, "Connect GitHub"), " to pick repositories from a list")), repo, branch, token, repoList, branchList];
}

function fields(a, isNew, sources = [], servers = []) {
  const input = (name, title, help, props = {}) => h("label", { class: props.wide ? "wide" : null }, title, h("input", { name, value: a[name] ?? "", ...props, wide: null }), help && h("small", null, help));
  const area = (name, title, help, rows) => h("label", { class: "wide" }, title, h("textarea", { name, rows, spellcheck: "false", value: a[name] ?? "" }), h("small", null, help));
  return [
    h("section", { class: "card" }, h("h2", null, "Source"), h("div", { class: "fields" },
      isNew && input("name", "Name", "Small letters, digits and dashes. Other apps reach it by this name. Cannot be changed later.", { required: true, autocomplete: "off" }),
      isNew && servers.length > 0 && h("label", null, "Server", h("select", { name: "server_id" }, h("option", { value: "" }, "This server"), servers.map((s) => h("option", { value: s.id }, `${s.name} (${s.host})`))), h("small", null, "Cannot be changed later. The domain must point to the chosen server.")),
      a.type === "compose" ? [
        gitFields(a, sources, input),
        input("base_dir", "Folder", "Only when the Compose file is not at the top of the repository"),
        input("compose_file", "Compose file", "Empty: compose.yaml or docker-compose.yml"),
        input("service", "Service with the domain", "Empty: found by its port. Only this service is reachable from outside."),
      ] : a.type === "git" ? [
        gitFields(a, sources, input),
        input("base_dir", "Folder", "Only when the app is not at the top of the repository"),
        input("dockerfile", "Dockerfile", "Leave empty to detect: Dockerfile, Node.js, React/Vite, Python, Go, PHP or static site"),
        input("build_command", "Build command", "Only to replace the detected one. Not used with a Dockerfile.", { autocomplete: "off" }),
        input("start_command", "Start command", "Only to replace the detected one. $PORT is the port below.", { autocomplete: "off", placeholder: "gunicorn app:app --bind 0.0.0.0:$PORT" }),
        input("publish_dir", "Output folder", "Only for a site that is built to files and not found by itself, like dist"),
      ] : input("image", "Docker image", null, { required: true, placeholder: "nginx:alpine" }))),
    h("section", { class: "card" }, h("h2", null, "Address and start-up"), h("div", { class: "fields" },
      isNew && input("domains", "Domains", "Separate with commas. HTTPS certificates are automatic once DNS points here. Leave empty to keep it private.", { placeholder: "crm.example.com" }),
      input("port", "Port", "The port the app listens on, also given to it as PORT", { required: true, type: "number", min: 1, max: 65535 }),
      input("health_path", "Health check path", "Must answer with a status below 400. Empty: only checks that the port is open."),
      input("health_seconds", "Start-up time (seconds)", "A new version that is not healthy by then is not used", { type: "number", min: 2, max: 1800, value: a.health_seconds ?? 90 }),
      input("memory_mb", "Memory limit (MB)", "0 means no limit", { type: "number", min: 0, value: a.memory_mb ?? 0 }))),
    !isNew && h("section", { class: "card" }, h("h2", null, "Proxy"), h("div", { class: "fields" },
      input("auth_user", "Password protection: user name", "Empty: everyone may visit", { autocomplete: "off" }),
      h("label", null, "Password protection: password", h("input", { name: "auth_password", type: "password", autocomplete: "new-password" }), h("small", null, a.auth_user ? "Leave empty to keep the saved one" : "Asked by the browser before the app opens")),
      input("body_mb", "Largest upload (MB)", "0 means no limit", { type: "number", min: 0, value: a.body_mb ?? 0 }),
      admin() && area("caddy_extra", "Own proxy rules", "Lines of a Caddyfile for these domains, for example: header X-Frame-Options DENY. Checked before they are used.", 3))),
    (isNew || a.type !== "compose") && h("section", { class: "card" }, h("h2", null, isNew ? "Data and variables" : "Data"), h("div", { class: "fields" },
      a.type === "compose" ? h("p", { class: "wide dim" }, "Data is kept in the volumes of the Compose file.") : area("mounts", "Persistent folders", "Full paths inside the app, one per line, like /app/data. They survive deployments. The old version is stopped before the new one starts, so there is a short pause.", 2),
      isNew && area("env", "Environment variables", "NAME=value, one per line. Stored encrypted. Used for the build and while running.", 8))),
  ];
}
const formData = (form) => ({ ...Object.fromEntries(new FormData(form)), auto_deploy: form.elements.auto_deploy?.checked, redirect: form.elements.redirect?.checked, clear_token: form.elements.clear_token?.checked });

const isRepo = (type) => type === "git" || type === "compose";
async function newApp() {
  const body = h("div"), [{ sources }, { appsDomain }, { servers }] = await Promise.all([api("/sources"), api("/overview"), api("/servers")]), given = prefill;
  prefill = null;
  const pick = (key) => {
    const a = { ...(isRepo(key) ? { source_id: sources[0]?.id } : {}), ...presets[key][1](), ...(isRepo(key) ? given : {}) };
    const uri = a.hint && h("code", { class: "mono" }, a.hint(a.name));
    const form = h("form", { onsubmit: act(async (e) => {
      const r = await api("/apps", { ...formData(e.target), type: a.type, deploy: true });
      go(`#/deployment/${r.deployment}`);
    }) }, fields(a, true, sources, servers), uri && h("section", { class: "card" }, h("h2", null, "Connection address"), h("p", { class: "dim small" }, "For your other apps on this server. It is not reachable from the internet."), uri),
    h("div", null, h("button", { class: "primary" }, "Create and deploy")));
    // A ready address that follows the name, until it is changed by hand.
    const { name, domains, repo } = form.elements;
    if (isRepo(key) && appsDomain) {
      let own = false;
      const suggest = () => { if (!own && !form.elements.server_id?.value) domains.value = name.value ? appsDomain.replace(/^(http:\/\/)?/, (s) => `${s}${name.value.trim().toLowerCase()}.`) : ""; };
      // The ready address points to this server.
      form.elements.server_id?.addEventListener("change", (e) => { if (!own) { if (e.target.value) domains.value = ""; else suggest(); } });
      domains.addEventListener("input", () => { own = !!domains.value; });
      name.addEventListener("input", suggest);
      repo.addEventListener("change", () => { if (!name.value) name.value = appName(repo.value.replace(/\/+$|\.git$/g, "")); suggest(); });
      suggest();
    }
    if (uri) form.elements.name.addEventListener("input", (e) => { uri.textContent = a.hint(e.target.value); });
    body.replaceChildren(form);
  };
  pick("git");
  return [h("h1", null, "New app"),
    h("label", null, "What do you want to run?", h("select", { onchange: (e) => pick(e.target.value) }, Object.entries(presets).map(([k, [name]]) => h("option", { value: k }, name)))), body];
}

async function appPage(p, id, tab) {
  let a = await api(`/apps/${id}`);
  const post = (path, message, body = {}) => act(async () => {
    const r = await api(`/apps/${id}/${path}`, body);
    if (r.deployment) go(`#/deployment/${r.deployment}`); else toast(message);
  });
  const tabs = { deployments: "Deployments", logs: "Logs", ...(mayChange() ? { domains: "Domains", env: "Variables", ...(a.type === "compose" ? {} : { backups: "Backups" }), tasks: "Commands", settings: "Settings", ...(isRepo(a.type) ? { webhook: "Auto deploy" } : {}) } : {}) };
  const panes = { deployments, logs, domains: domainsPane, env: variables, backups, tasks, settings, webhook };
  const head = h("div", { class: "head" });
  const paint = painter(({ a, runtime }) => head.replaceChildren(
    h("div", { class: "row spread" }, h("div", null, h("h1", null, a.name), h("div", { class: "row small" }, status(appStatus(a, runtime)), links(a.domains).map((u) => h("a", { href: u, target: "_blank", rel: "noopener noreferrer" }, u.replace("https://", ""))), !a.domains && isRepo(a.type) && mayChange() && h("a", { href: `#/app/${id}/domains` }, "Connect a domain"))),
      mayChange() && h("div", { class: "row" }, h("button", { class: "primary", onclick: post("deploy") }, "Deploy"),
        a.container && h("button", { onclick: post("restart"), title: "Same version, with the current settings and variables" }, a.stopped ? "Start" : "Restart"),
        a.container && !a.stopped && h("button", { onclick: post("stop", "Stopped") }, "Stop"))),
    ...(a.pending && !a.busy && mayChange() ? [h("div", { class: "card row spread pending" }, h("span", null, h("b", null, "Changes are not in use yet. "), "Restart applies them to the running app. Deploy if the build needs them too."), h("button", { onclick: post("restart") }, "Restart now"))] : [])));
  const pane = await ((tabs[tab] && panes[tab]) || deployments)(a, p);
  // Until every domain is connected, look again now and then.
  if (pane.check) p.every(10_000, pane.check);
  const update = async (o) => { paint({ a: { name: a.name, type: a.type, domains: a.domains, busy: a.busy, container: a.container, stopped: a.stopped, pending: a.pending, last: a.last && { status: a.last.status } }, runtime: o.apps.find((x) => x.id === id)?.runtime }); };
  await update(await api("/overview"));
  p.change = async () => {
    const [n, o] = await Promise.all([api(`/apps/${id}`), api("/overview")]);
    a = n;
    await update(o);
    pane.update?.(a);
  };
  return [head, h("nav", { class: "tabs" }, Object.entries(tabs).map(([k, name]) => h("a", { href: `#/app/${id}/${k}`, "aria-current": k === tab ? "page" : null }, name))), pane];
}

/** The reason of a failure, what to do about it, and the lines that show it. */
function failure(d, app, retry = true) {
  const x = d.diagnosis ?? { title: d.error || "The deployment failed", advice: "", lines: "" };
  return [
    h("p", { class: "why" }, h("b", { class: "bad" }, x.title)), x.advice && h("p", null, x.advice),
    x.lines && h("pre", { class: "excerpt", tabindex: "0", "aria-label": "Lines from the log" }, x.lines),
    mayChange() && h("div", { class: "row" },
      x.page === "env" && h("button", { class: "primary", onclick: () => { addName = x.variable; go(`#/app/${app}/env`); } }, x.variable ? `Add ${x.variable}` : "Open variables"),
      x.page === "settings" && h("a", { class: "button primary", href: `#/app/${app}/settings` }, "Open settings"),
      retry && h("button", { onclick: act(async () => { const r = await api(`/apps/${app}/deploy`, {}); go(`#/deployment/${r.deployment}`); }) }, "Deploy again")),
  ];
}

async function errorsPage(p) {
  const box = h("div", { class: "stack" });
  const paint = painter(({ errors }) => {
    const open = errors.filter((e) => e.open), old = errors.filter((e) => !e.open);
    box.replaceChildren(
      ...(open.length ? open.map((e) => h("section", { class: "card notice" },
        h("div", { class: "row spread" }, h("h2", null, h("a", { href: `#/app/${e.app_id}` }, e.app)), h("span", { class: "dim small" }, e.commit_sha && [h("span", { class: "mono" }, e.commit_sha.slice(0, 7)), " · "], ago(e.finished), " · ", h("a", { href: `#/deployment/${e.id}` }, "Full log"))),
        failure(e, e.app_id))) : [h("section", { class: "card" }, h("h2", null, "No open errors"), h("p", { class: "dim" }, "The last finished deployment of every app succeeded, or none has run yet."))]),
      ...(old.length ? [h("section", { class: "card scroll" }, h("h2", null, "Earlier"), h("table", null, h("tbody", null, old.map((e) => h("tr", null, h("td", null, e.app), h("td", null, e.diagnosis?.title ?? e.error), h("td", { class: "dim" }, ago(e.finished)), h("td", null, h("a", { href: `#/deployment/${e.id}` }, "Log")))))))] : []));
  });
  const fill = async () => paint(await api("/errors"));
  await fill();
  p.change = fill;
  return [h("h1", null, "Deployment errors"), box];
}

// ---- servers, proxy, people ----
async function serversPage(p) {
  const box = h("div"), first = await api("/servers");
  const paint = painter((servers) => box.replaceChildren(h("section", { class: "card scroll" }, h("table", null, h("tbody", null,
    h("tr", null, h("td", null, h("b", null, "This server")), h("td", { class: "dim" }, "The panel runs here"), h("td", null, status(["ok", "Connected"])), h("td", { class: "end" }, h("div", { class: "row end" }, h("a", { class: "button small", href: "#/monitoring" }, "Monitoring"), admin() && h("a", { class: "button small", href: "#/proxy" }, "Proxy")))),
    servers.map((s) => h("tr", null, h("td", null, h("b", null, s.name), h("div", { class: "dim small" }, `${s.apps} ${s.apps === 1 ? "app" : "apps"}`)), h("td", { class: "mono" }, `${s.user}@${s.host}${s.port === 22 ? "" : `:${s.port}`}`), h("td", null, status(s.error ? ["bad", s.error] : ["ok", "Connected"])),
      h("td", { class: "end" }, h("div", { class: "row end" }, h("a", { class: "button small", href: `#/monitoring/${s.id}` }, "Monitoring"), admin() && [h("a", { class: "button small", href: `#/proxy/${s.id}` }, "Proxy"), h("button", { class: "small", onclick: act(async () => { try { await api(`/servers/${s.id}/check`, {}); toast("Works"); } finally { fill(); } }) }, "Check"),
        h("button", { class: "small danger", onclick: act(async () => { const gone = s.error && s.apps > 0; if (!confirm(gone ? `${s.name} cannot be reached. Forget it together with its ${s.apps} app(s)? Containers and data that still exist there are not touched.` : `Remove ${s.name}? Its proxy is stopped too.`)) return; await api(`/servers/${s.id}/delete`, { force: gone }); fill(); }) }, "Remove")])))))))));
  const fill = async () => paint((await api("/servers")).servers);
  paint(first.servers); p.change = fill;
  return [h("h1", null, "Servers"), box, admin() && h("form", { class: "card", onsubmit: act(async (e) => { await api("/servers", Object.fromEntries(new FormData(e.target))); toast("Connected. Choose it when you create an app."); show(); }) },
    h("h2", null, "Add a server"), h("p", { class: "dim" }, "A Linux server with Docker 24 or newer, and ports 80 and 443 free. Deckhand connects through SSH and starts its proxy there."),
    h("div", null, h("b", null, "1. Allow this key on that server"), h("p", { class: "dim small" }, "Run this there, as the user you enter below:"), h("div", { class: "row" }, h("code", { class: "mono key" }, `mkdir -p ~/.ssh && echo '${first.key}' >> ~/.ssh/authorized_keys`), h("button", { type: "button", onclick: act(async () => { await navigator.clipboard.writeText(`mkdir -p ~/.ssh && echo '${first.key}' >> ~/.ssh/authorized_keys`); toast("Copied"); }) }, "Copy"))),
    h("b", null, "2. Connect"), h("div", { class: "fields" }, field("name", "Name", null, { required: true, maxlength: 60 }), field("host", "IP address or host name", null, { required: true, placeholder: "203.0.113.10" }), field("user", "SSH user", "root, or a user in the docker group", { value: "root", required: true }), field("port", "SSH port", null, { type: "number", min: 1, max: 65535, value: 22 })),
    h("div", null, h("button", { class: "primary" }, "Connect")))];
}

const ranges = { 30: "Last 30 minutes", 60: "Last hour", 720: "Last 12 hours", 1440: "Last 24 hours", 10080: "Last 7 days", 43200: "Last 30 days" };
let range = 60;
async function monitoringPage(p, id) {
  const [{ servers }, { chart }] = await Promise.all([api("/servers"), import("./chart.js")]), server = servers.find((s) => s.id === id);
  if (id && !server) throw new Error("Server not found");
  const percent = (v) => `${v < 10 && v % 1 ? v.toFixed(1) : Math.round(v)}%`, number = (v) => v.toFixed(v % 1 ? 2 : 0);
  const kinds = [
    { title: "CPU", wide: true, value: (x) => x.cpu, format: percent, detail: (x) => (x.peak - x.cpu >= 1 ? ` average, ${percent(x.peak)} at most` : ""), max: () => 100, now: (n) => [n.cpu == null ? "…" : percent(n.cpu), `of ${n.cpus} ${n.cpus === 1 ? "core" : "cores"}`] },
    { title: "Memory", value: (x) => x.memory, format: percent, max: () => 100, now: (n) => [percent((n.memory / n.memory_total) * 100), `${gb(n.memory)} of ${gb(n.memory_total)}`] },
    { title: "Disk", value: (x) => x.disk, format: percent, max: () => 100, now: (n) => (n.disk_total ? [percent((n.disk / n.disk_total) * 100), `${gb(n.disk)} of ${gb(n.disk_total)}`] : ["…", ""]) },
    { title: "Load", wide: true, value: (x) => x.load, format: number, max: (d) => Math.max(d.now?.cpus ?? 1, Math.ceil(Math.max(0, ...d.points.map((x) => x.load)))), now: (n) => [n.load.toFixed(2), `${n.cpus} means that all cores are busy`] },
  ].map((k) => ({ ...k, plot: chart(k.title, k), figure: h("div", { class: "figure" }) }));
  const charts = h("div", { class: "charts" }, kinds.map((k) => h("section", { class: `card ${k.wide ? "wide" : ""}` }, h("div", { class: "row spread" }, h("h2", null, k.title), k.figure), k.plot.el)));
  const up = h("span", { class: "dim small" }), rows = h("tbody"), table = h("details", { class: "card" }, h("summary", null, "Values as a table"), h("div", { class: "scroll" }, h("table", null, h("thead", null, h("tr", null, ["Time", "CPU", "CPU at most", "Memory", "Disk", "Load"].map((t) => h("th", null, t)))), rows)));
  let data, turn = 0;
  const list = () => { if (table.open && data) rows.replaceChildren(...data.points.toReversed().map((x) => h("tr", null, [new Date(x.at).toLocaleString(), percent(x.cpu), percent(x.peak), percent(x.memory), x.disk == null ? "" : percent(x.disk), x.load.toFixed(2)].map((t) => h("td", null, t))))); };
  table.addEventListener("toggle", list);
  const fill = async () => {
    const mine = ++turn, d = await api(`/metrics/${id}?minutes=${range}`);
    if (mine !== turn) return;
    data = d;
    const n = d.now, days = n && Math.floor(n.uptime / 86400), hours = n && Math.floor(n.uptime / 3600) % 24;
    up.replaceChildren(status(n ? ["ok", "Reporting"] : ["bad", "No answer"]), n ? ` Running for ${days ? `${days} d ` : ""}${hours} h` : server?.error ? ` ${server.error}` : "");
    for (const k of kinds) {
      const [big, small] = n ? k.now(n) : ["–", ""];
      k.figure.replaceChildren(h("b", null, big), h("span", { class: "dim small" }, small));
      k.plot.set({ ...d, max: k.max(d) });
    }
    list(); charts.classList.remove("old");
  };
  await fill();
  p.every(10_000, fill);
  const pick = h("select", { onchange: (e) => { range = Number(e.target.value); charts.classList.add("old"); fill().catch((err) => { charts.classList.remove("old"); toast(err.message, true); }); } }, Object.entries(ranges).map(([k, t]) => h("option", { value: k }, t)));
  pick.value = range;
  return [h("div", { class: "row spread" }, h("h1", null, "Monitoring"), up),
    h("div", { class: "filters" }, h("label", null, "Time", pick), h("label", null, "Server", h("select", { onchange: (e) => go(`#/monitoring/${e.target.value}`) }, h("option", { value: 0 }, "This server"), servers.map((s) => h("option", { value: s.id, selected: s.id === id }, `${s.name} (${s.host})`))))),
    charts, table];
}

async function proxyPage(p, id) {
  const { servers } = await api("/servers"), state = h("div"), logs = h("pre", { tabindex: "0", "aria-label": "Proxy log" }), config = h("pre", { tabindex: "0", "aria-label": "Proxy configuration" });
  const paint = painter((x) => { state.replaceChildren(h("div", { class: "row" }, status(x.running ? ["ok", "Running"] : ["bad", "Not running"]), h("span", { class: "dim small" }, `Caddy ${x.version}${x.since ? ` · started ${ago(x.since)}` : ""}`))); logs.textContent = x.logs || "Nothing printed yet."; config.textContent = x.config; });
  const fill = async () => paint(await api(`/proxy/${id}`));
  await fill(); p.every(5000, fill);
  requestAnimationFrame(() => { logs.scrollTop = logs.scrollHeight; });
  return [h("h1", null, "Proxy"), h("p", { class: "dim" }, "Brings visitors from a domain to its app and gets the HTTPS certificates. Domains, redirects and password protection are in the settings of each app."),
    servers.length > 0 && h("label", null, "Server", h("select", { onchange: (e) => go(`#/proxy/${e.target.value}`) }, h("option", { value: 0 }, "This server"), servers.map((s) => h("option", { value: s.id, selected: s.id === id }, s.name)))),
    h("section", { class: "card row spread" }, state, h("div", { class: "row" }, h("button", { onclick: act(async () => { await api(`/proxy/${id}/reload`, {}); toast("Configuration loaded again"); fill(); }) }, "Reload"),
      h("button", { class: "danger", onclick: act(async () => { if (!confirm("Restart the proxy? All sites on this server are unreachable for a moment.")) return; await api(`/proxy/${id}/restart`, {}).catch((e) => { if (id) throw e; }); toast("Restarted"); setTimeout(fill, 2000); }) }, "Restart"))),
    h("section", { class: "stack" }, h("h2", null, "Log"), logs), h("section", { class: "stack" }, h("h2", null, "Configuration in use"), config)];
}

async function sharedPage() {
  const { items } = await api("/shared"), list = h("div", { class: "vars" });
  if (!admin()) return [h("h1", null, "Shared variables"), h("section", { class: "card" }, h("p", { class: "dim" }, "Only an admin sees and changes the values. Use them in an app's variables like this:"), items.length ? items.map((i) => h("p", { class: "mono" }, `{{shared.${i.name}}}`)) : "None yet.")];
  const add = (i = {}) => { const value = h("textarea", { rows: 1, spellcheck: "false", "aria-label": "Value", class: i.name ? "masked" : "", value: i.value ?? "" });
    const r = h("div", { class: "var" }, h("input", { value: i.name ?? "", placeholder: "NAME", spellcheck: "false", autocomplete: "off", "aria-label": "Name" }), value, h("button", { type: "button", onclick: (e) => { e.target.textContent = value.classList.toggle("masked") ? "Show" : "Hide"; } }, i.name ? "Show" : "Hide"), h("button", { type: "button", class: "danger", onclick: () => r.remove() }, "Remove")); list.append(r); };
  items.forEach(add); if (!items.length) add();
  return [h("h1", null, "Shared variables"), h("form", { class: "card", onsubmit: act(async () => { await api("/shared", { items: [...list.children].map((r) => ({ name: r.querySelector("input").value.trim(), value: r.querySelector("textarea").value })).filter((i) => i.name || i.value) }); toast("Saved. Restart the apps that use a changed value."); }) },
    h("p", { class: "dim small" }, "Written once, used by many apps. In an app's variables write ", h("code", { class: "mono" }, "{{shared.NAME}}"), ", also inside a longer value. Stored encrypted."), list, h("div", { class: "row" }, h("button", { type: "button", onclick: () => add() }, "Add variable"), h("span", { class: "grow" }), h("button", { class: "primary" }, "Save")))];
}

const roles = { admin: "Admin: everything", member: "Member: creates and manages apps", viewer: "Viewer: only looks, no secrets" };
async function usersPage() {
  const { users } = await api("/users"), pick = (value, props) => { const s = h("select", props, Object.entries(roles).map(([k, t]) => h("option", { value: k }, t))); s.value = value; return s; };
  return [h("h1", null, "Users"), h("section", { class: "card scroll" }, h("table", null, h("tbody", null, users.map((u) => h("tr", null, h("td", null, h("b", null, u.name), h("div", { class: "dim small" }, u.id === me.id ? "You" : u.seen ? `Last sign-in ${ago(u.seen)}` : "Never signed in")),
    h("td", null, pick(u.role, { "aria-label": `Role of ${u.name}`, disabled: u.id === me.id, onchange: (e) => { api(`/users/${u.id}`, { role: e.target.value }).then(() => toast("Changed. This user has to sign in again."), (err) => { toast(err.message, true); show(); }); } })),
    h("td", { class: "end" }, u.id !== me.id && h("div", { class: "row end" }, h("button", { class: "small", onclick: act(async () => { const password = secret().slice(0, 20); if (!confirm(`Set a new password for ${u.name}?`)) return; await api(`/users/${u.id}`, { password }); prompt(`New password for ${u.name}. Copy it now, it is not shown again:`, password); }) }, "New password"),
      h("button", { class: "small danger", onclick: act(async () => { if (!confirm(`Remove ${u.name}?`)) return; await api(`/users/${u.id}/delete`, {}); show(); }) }, "Remove")))))))),
  h("form", { class: "card", onsubmit: act(async (e) => { await api("/users", Object.fromEntries(new FormData(e.target))); toast("Added"); show(); }) }, h("h2", null, "Add a user"),
    h("div", { class: "fields" }, field("name", "User name", "Small letters, or an e-mail address", { required: true }), h("label", null, "Role", pick("member", { name: "role" })), field("password", "Password", "At least 12 characters. Pass it on yourself; the user can change it under My account.", { required: true, minlength: 12, value: secret().slice(0, 20) })),
    h("p", { class: "dim small" }, "Members can read the variables of all apps and run commands in them. Add only people you trust."), h("div", null, h("button", { class: "primary" }, "Add user")))];
}
const accountPage = () => [h("h1", null, "My account"), h("form", { class: "card", onsubmit: act(async (e) => { await api("/password", Object.fromEntries(new FormData(e.target))); e.target.reset(); toast("Password changed. Other devices were signed out."); }) },
  h("p", null, h("b", null, me.name), h("span", { class: "dim" }, ` · ${roles[me.role]}`)), h("div", { class: "fields" }, field("old", "Present password", null, { type: "password", required: true, autocomplete: "current-password" }), field("password", "New password", "At least 12 characters", { type: "password", required: true, minlength: 12, autocomplete: "new-password" })), h("div", null, h("button", { class: "primary" }, "Change password")))];

let addName = null;
const scopes = { "": "Build and run", run: "Only running", build: "Only build" };
async function variables(a) {
  const sharedNames = (await api("/shared")).items.map((i) => i.name);
  const list = h("div", { class: "vars" }), missing = h("div"), file = h("textarea", { rows: 8, spellcheck: "false", "aria-label": "Contents of a .env file", placeholder: "NAME=value" });
  const nameOf = (r) => r.querySelector("input").value.trim();
  const rows = () => [...list.children];
  const row = (i, open) => {
    // A textarea keeps line breaks, which keys and certificates have.
    const value = h("textarea", { rows: 1, spellcheck: "false", autocomplete: "off", "aria-label": "Value", class: open ? "" : "masked", value: i.value ?? "" });
    const eye = h("button", { type: "button", onclick: () => { eye.textContent = value.classList.toggle("masked") ? "Show" : "Hide"; value.rows = value.classList.contains("masked") ? 1 : Math.min(8, value.value.split("\n").length); } }, open ? "Hide" : "Show");
    const r = h("div", { class: "var" },
      h("input", { value: i.name ?? "", placeholder: "NAME", spellcheck: "false", autocomplete: "off", "aria-label": "Name", oninput: () => hints(),
        onpaste: (e) => { const t = e.clipboardData.getData("text"); if (/\n|=/.test(t)) { e.preventDefault(); if (!nameOf(r)) r.remove(); act(() => merge(t))(e); } } }),
      value, h("select", { "aria-label": "Used for" }, Object.entries(scopes).map(([k, t]) => h("option", { value: k }, t))), eye, h("button", { type: "button", class: "danger", onclick: () => { r.remove(); hints(); } }, "Remove"));
    r.querySelector("select").value = i.scope ?? "";
    return r;
  };
  const comments = new Map(); // row -> comment lines in front of it
  let after = [];
  const add = (name, value = "") => { const r = row({ name, value }, true); list.append(r); hints(); r.querySelector(name ? "textarea" : "input").focus(); return r; };
  const hints = () => {
    const have = new Set(rows().map(nameOf)), lack = a.expected_env.filter((n) => !have.has(n));
    missing.replaceChildren(...(lack.length ? [h("div", { class: "card pending" }, h("p", null, h("b", null, "Not set yet. "), "The repository's example file also lists:"), h("div", { class: "row" }, lack.map((n) => h("button", { type: "button", class: "mono", onclick: () => add(n) }, `+ ${n}`))))] : []));
  };
  async function merge(text) {
    const { items } = await api("/env/read", { text });
    let n = 0;
    for (const i of items) {
      if (!i.name) continue;
      const found = rows().find((r) => nameOf(r) === i.name);
      if (found) found.querySelector("textarea").value = i.value; else list.append(row(i));
      n++;
    }
    hints();
    toast(`${n} variables read. Save to keep them.`);
  }
  let pendingComments = [];
  for (const i of a.env_items) {
    if (!i.name) { pendingComments.push(i); continue; }
    const r = row(i);
    comments.set(r, pendingComments); pendingComments = [];
    list.append(r);
  }
  after = pendingComments;
  const save = async () => {
    const items = [...rows().filter((r) => nameOf(r) || r.querySelector("textarea").value).flatMap((r) => [...(comments.get(r) ?? []), { name: nameOf(r), value: r.querySelector("textarea").value, scope: r.querySelector("select").value }]), ...after];
    await api(`/apps/${a.id}/env`, { items });
  };
  const el = h("div", { class: "stack" }, missing,
    h("form", { class: "card", onsubmit: act(async (e) => {
      const restart = e.submitter?.value === "restart";
      await save();
      if (restart) { const r = await api(`/apps/${a.id}/restart`, {}); go(`#/deployment/${r.deployment}`); } else toast("Saved");
    }) }, h("p", { class: "dim small" }, "Stored encrypted. PORT is set by the panel.", sharedNames.length > 0 && [" Shared variables are filled in where a value contains them: ", sharedNames.map((n) => [h("code", { class: "mono" }, `{{shared.${n}}}`), " "])]), list,
    h("div", { class: "row" }, h("button", { type: "button", onclick: () => add("") }, "Add variable"), h("button", { type: "button", title: "Adds a variable with a new random value", onclick: () => { add("", secret()); } }, "Add random secret"), h("span", { class: "grow" }), h("button", { class: "primary" }, "Save"), a.container && !a.stopped && h("button", { value: "restart" }, "Save and restart"))),
    h("details", { class: "card" }, h("summary", null, "Import a .env file"), h("div", { class: "stack" }, h("p", { class: "dim small" }, "Paste its contents. Variables with the same name are replaced, the others stay."), file,
      h("div", null, h("button", { onclick: act(async () => { await merge(file.value); file.value = ""; }) }, "Read variables")))));
  hints();
  if (addName) { const n = addName; addName = null; const r = rows().find((x) => nameOf(x) === n); setTimeout(() => (r ? r.querySelector("textarea").focus() : add(n)), 50); }
  // New hints may arrive while editing; what was typed stays.
  el.update = (n) => { a.expected_env = n.expected_env; hints(); };
  return el;
}

function deployments(a) {
  const el = h("div", { class: "stack" });
  const paint = painter((list) => {
    if (!list.length) return el.replaceChildren(h("p", { class: "dim" }, "No deployments yet."));
    const newest = list.find((d) => d.status === "live")?.id;
    const finished = list.find((d) => ["live", "failed"].includes(d.status) && d.reason !== "Restart");
    el.replaceChildren(...(finished?.status === "failed" ? [h("section", { class: "card notice" }, h("h2", null, "The last deployment failed"), failure(finished, a.id))] : []),
      h("section", { class: "card scroll" }, h("table", null, h("thead", null, h("tr", null, ["Status", "Version", "When", ""].map((t) => h("th", null, t)))),
        h("tbody", null, list.map((d) => h("tr", null, h("td", null, status(label[d.status])),
          h("td", null, d.commit_sha && [h("span", { class: "mono" }, d.commit_sha.slice(0, 7)), " ", d.commit_message, h("br")], h("span", { class: "dim small" }, d.reason, d.by && ` by ${d.by}`, (d.diagnosis?.title ?? d.error) && `: ${d.diagnosis?.title ?? d.error}`)),
          h("td", { class: "dim" }, ago(d.created), d.finished && d.started && h("div", { class: "small" }, took(d))),
          h("td", null, h("div", { class: "row" }, h("a", { class: "button small", href: `#/deployment/${d.id}` }, "Log"),
            d.can_rollback && d.id !== newest && mayChange() ? h("button", { class: "small", onclick: act(async () => { const r = await api(`/apps/${a.id}/rollback`, { deployment: d.id }); go(`#/deployment/${r.deployment}`); }) }, "Roll back to this") : null))))))),
      ...(isRepo(a.type) && mayChange() ? [h("div", null, h("button", { class: "small", onclick: act(async () => { const r = await api(`/apps/${a.id}/deploy`, { fresh: true }); go(`#/deployment/${r.deployment}`); }) }, "Rebuild from scratch"), h("span", { class: "dim small" }, " Ignores everything kept from earlier builds. Slower."))] : []));
  });
  paint(a.deployments);
  el.update = (n) => paint(n.deployments);
  return el;
}

async function logs(a, p) {
  const pre = h("pre", { tabindex: "0", "aria-label": "App output" });
  const fill = async () => {
    const { text } = await api(`/apps/${a.id}/logs`);
    if (pre.textContent === text) return;
    const atEnd = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 40;
    pre.textContent = text || "Nothing printed yet.";
    if (atEnd) pre.scrollTop = pre.scrollHeight;
  };
  await fill();
  requestAnimationFrame(() => { pre.scrollTop = pre.scrollHeight; });
  p.every(2000, fill);
  return pre;
}

const size = (n) => (n < 1e6 ? `${Math.max(1, Math.round(n / 1e3))} KB` : n < 1e9 ? `${(n / 1e6).toFixed(1)} MB` : gb(n));
const jobLabel = { running: ["wait", "Running"], done: ["ok", "Done"], failed: ["bad", "Failed"] };
const times = { "0 3 * * *": "Every day at 3:00", "0 * * * *": "Every hour", "0 3 * * 0": "Every Sunday at 3:00", "0 3 1 * *": "On the 1st of each month at 3:00" };
/** A list of usual times, or a cron expression. */
function when() {
  const cron = h("input", { name: "cron", required: true, value: "0 3 * * *", spellcheck: "false", class: "mono", "aria-label": "Cron expression" }), own = h("label", { hidden: true }, "Cron expression", cron, h("small", null, "Minute, hour, day, month, weekday"));
  return [h("label", null, "When", h("select", { onchange: (e) => { own.hidden = !!e.target.value; if (e.target.value) cron.value = e.target.value; } }, Object.entries(times).map(([k, t]) => h("option", { value: k }, t)), h("option", { value: "" }, "Other"))), own];
}
const scheduleList = (list, zone, refill) => (list.length ? h("table", null, h("tbody", null, list.map((s) => h("tr", null, h("td", null, h("b", null, s.name), s.command && h("div", { class: "mono dim" }, s.command)), h("td", null, times[s.cron] ?? h("span", { class: "mono" }, s.cron), h("div", { class: "dim small" }, zone, s.kind === "backup" && ` · keeps ${s.keep}`)),
  h("td", { class: "end" }, h("div", { class: "row end" }, h("button", { class: "small", onclick: act(async () => { await api(`/schedules/${s.id}`, { enabled: !s.enabled }); refill(); }) }, s.enabled ? "Pause" : "Resume"), h("button", { class: "small danger", onclick: act(async () => { if (!confirm(`Remove ${s.name}?`)) return; await api(`/schedules/${s.id}/delete`, {}); refill(); }) }, "Remove"))))))) : null);

async function backups(a) {
  const first = await api(`/apps/${a.id}/jobs`);
  if (!first.backup) return h("section", { class: "card" }, h("h2", null, "Nothing to back up"), h("p", { class: "dim" }, "This app has no persistent folders. Its code is in the repository."));
  const plan = h("div"), done = h("div");
  const paint = painter((d) => {
    plan.replaceChildren(...[scheduleList(d.schedules.filter((s) => s.kind === "backup"), d.zone, fill)].filter(Boolean));
    const list = d.jobs.filter((j) => j.kind !== "command");
    done.replaceChildren(list.length ? h("table", null, h("tbody", null, list.map((j) => h("tr", null, h("td", null, status(j.kind === "restore" ? [jobLabel[j.status][0], `Restore: ${jobLabel[j.status][1].toLowerCase()}`] : jobLabel[j.status])),
      h("td", null, new Date(j.created).toLocaleString(), h("div", { class: "dim small" }, [j.kind === "restore" ? `From ${j.file}` : j.schedule_id ? "Scheduled" : "By hand", j.size && size(j.size), j.remote ? "also on S3" : "", j.output].filter(Boolean).join(" · "))),
      h("td", { class: "end" }, j.kind === "backup" && j.status === "done" ? h("div", { class: "row end" }, h("a", { class: "button small", href: `/api/jobs/${j.id}/file`, download: "" }, "Download"),
        h("button", { class: "small", onclick: act(async () => { const name = prompt(`This replaces the present data of ${a.name} with the backup of ${new Date(j.created).toLocaleString()}. The present data is saved as a backup first.\n\nType ${a.name} to go on:`); if (name === null) return; await api(`/jobs/${j.id}/restore`, { confirm: name }); fill(); }) }, "Restore"),
        h("button", { class: "small danger", onclick: act(async () => { if (!confirm("Delete this backup? This cannot be undone.")) return; await api(`/jobs/${j.id}/delete`, {}); fill(); }) }, "Delete")) : null))))) : h("p", { class: "dim" }, "No backups yet."));
  });
  const fill = async () => paint(await api(`/apps/${a.id}/jobs`));
  paint(first);
  const el = h("div", { class: "stack" },
    !first.storage && h("div", { class: "card pending" }, h("b", null, "Backups stay on this server only. "), h("a", { href: "#/integrations/storage" }, "Connect S3 storage"), " to keep a copy elsewhere."),
    h("section", { class: "card stack scroll" }, h("div", { class: "row spread" }, h("div", null, h("h2", null, "Backups"), h("span", { class: "dim small" }, first.backup, first.backup.startsWith("Copy") && ". The app pauses while its files are copied.")), h("button", { class: "primary", onclick: act(async () => { await api(`/apps/${a.id}/backup`, {}); fill(); }) }, "Back up now")), done),
    h("section", { class: "card stack scroll" }, h("h2", null, "Schedule"), plan, h("form", { onsubmit: act(async (e) => { await api(`/apps/${a.id}/schedules`, { kind: "backup", ...Object.fromEntries(new FormData(e.target)) }); toast("Added"); fill(); }) },
      h("div", { class: "fields" }, when(), field("keep", "Keep the newest", "Older ones of this schedule are deleted", { type: "number", min: 1, max: 1000, value: 7 })), h("div", null, h("button", null, "Add schedule")))));
  el.update = () => fill().catch(() => {});
  return el;
}

async function tasks(a) {
  const plan = h("div"), done = h("div", { class: "stack" });
  const paint = painter((d) => {
    plan.replaceChildren(...[scheduleList(d.schedules.filter((s) => s.kind === "command"), d.zone, fill)].filter(Boolean));
    const open = new Set([...done.querySelectorAll("details[open]")].map((x) => x.id));
    done.replaceChildren(...d.jobs.filter((j) => j.kind === "command").map((j, i) => h("details", { class: "card", id: `job${j.id}`, open: i === 0 || open.has(`job${j.id}`) }, h("summary", null, status(jobLabel[j.status]), " ", h("span", { class: "mono" }, j.command), h("span", { class: "dim small" }, ` · ${j.schedule_id ? "scheduled" : "by hand"} · ${ago(j.created)}`)), h("pre", { class: "excerpt", tabindex: "0" }, j.output || (j.status === "running" ? "Running…" : "No output")))));
  });
  const fill = async () => paint(await api(`/apps/${a.id}/jobs`));
  await fill();
  const el = h("div", { class: "stack" },
    h("form", { class: "card", onsubmit: act(async (e) => { await api(`/apps/${a.id}/command`, Object.fromEntries(new FormData(e.target))); fill(); }) }, h("h2", null, "Run a command"), h("label", null, "Command", h("input", { name: "command", required: true, spellcheck: "false", autocomplete: "off", class: "mono", placeholder: "npm run migrate" }), h("small", null, "Runs with sh inside the running app, for 30 minutes at most. It cannot ask questions.")), h("div", null, h("button", { class: "primary" }, "Run"))),
    done,
    h("section", { class: "card stack scroll" }, h("h2", null, "Scheduled commands"), plan, h("form", { onsubmit: act(async (e) => { await api(`/apps/${a.id}/schedules`, { kind: "command", ...Object.fromEntries(new FormData(e.target)) }); e.target.reset(); toast("Added"); fill(); }) },
      h("div", { class: "fields" }, field("name", "Name", null, { required: true, maxlength: 60 }), field("command", "Command", null, { required: true, spellcheck: "false", class: "mono" }), when()), h("div", null, h("button", null, "Add schedule")))));
  el.update = () => fill().catch(() => {});
  return el;
}

/** What the checks of a domain mean: colour, words, and what to do next. */
function domainState(d, a, ip) {
  const free = d.host.endsWith(".sslip.io");
  if (d.dns === "missing") return ["wait", "Waiting for DNS", "Add this record where the domain is managed. It usually works within minutes, sometimes it takes hours.", true];
  if (d.dns === "wrong") return ["bad", "Points to another server", `It leads to ${d.found.filter((x) => x !== ip).join(", ")} now. Change it to this one, and remove other A records of this name.`, !free];
  if (d.dns === "unknown") return ["dim", "Could not be checked", ip ? "The name servers did not answer. This is tried again." : "The public address of this server could not be found, so the DNS record cannot be compared."];
  if (a.stopped || !a.container) return ["dim", "Ready", a.stopped ? "The domain works again when the app is started." : "The domain works after the first successful deployment."];
  if (d.https === "waiting") return ["wait", "Waiting for HTTPS", [d.dns === "proxied" ? "Cloudflare passes visitors on, but this server has no certificate yet. If it stays like this, set the record to \"DNS only\" at Cloudflare. " : "DNS is right. The certificate normally arrives within a minute. ",
    d.six?.length ? `The domain also has an IPv6 (AAAA) record, ${d.six.join(", ")}. Remove it unless it belongs to this server.` : "If it does not, check that ports 80 and 443 are open and lead to Deckhand's proxy, not to another web server."]];
  return ["ok", d.dns === "proxied" ? "Connected through Cloudflare" : "Connected", d.https === "off" ? "Without HTTPS" : null];
}

function domainsPane(a) {
  const list = h("div", { class: "stack" }), extra = h("div");
  const names = () => a.domains.split(", ").filter(Boolean);
  const copy = (text, what) => h("button", { type: "button", class: "small", "aria-label": `Copy ${what}`, onclick: act(async () => { await navigator.clipboard.writeText(text); toast("Copied"); }) }, "Copy");
  let known = null, turn = 0;
  const save = async (domains, message, redirect) => {
    await api(`/apps/${a.id}/domains`, { domains: domains.join(", "), redirect });
    a.domains = domains.join(", ");
    if (redirect !== undefined) a.redirect = redirect;
    draw(); toast(message);
    check().catch(() => {});
  };

  const card = (domain, i) => {
    const d = known?.domains.find((x) => x.domain === domain), [cls, text, help, record] = d ? domainState(d, a, known.ip) : ["dim", "Checking…"];
    const url = links(domain)[0], first = i === 0 && names().length > 1;
    const step = (state, title) => h("li", { class: state }, title, h("span", { class: "sr" }, { done: ": done", now: ": waiting", todo: ": not yet" }[state]));
    const dns = d && ["ok", "proxied"].includes(d.dns), done = cls === "ok";
    return h("section", { class: "card domain", "aria-label": domain },
      h("div", { class: "row spread" }, h("div", { class: "who" }, h("div", { class: "row" }, h("a", { class: "name", href: url, target: "_blank", rel: "noopener noreferrer" }, domain.replace("http://", "")), first && h("span", { class: "tag" }, "Main")), status([cls, text])),
        h("div", { class: "row" }, i > 0 && h("button", { class: "small", onclick: act(() => save([domain, ...names().filter((x) => x !== domain)], `${domain} is the main domain now`)) }, "Make main"),
          h("button", { class: "small danger", "aria-label": `Remove ${domain}`, onclick: act(async () => { if (confirm(`Remove ${domain}? Visitors no longer reach ${a.name} there. The DNS record stays until you delete it.`)) await save(names().filter((x) => x !== domain), "Removed"); }) }, "Remove"))),
      d && !done && d.dns !== "unknown" && h("ol", { class: "steps" }, step("done", "Added"), step(dns ? "done" : "now", "DNS points here"), d.https !== "off" && step(d.https === "ok" ? "done" : dns ? "now" : "todo", "HTTPS certificate")),
      help && h("p", { class: "dim" }, help),
      record && known.ip && h("div", { class: "record" },
        h("dl", null, h("div", null, h("dt", null, "Type"), h("dd", null, h("code", { class: "mono" }, "A"))),
          h("div", null, h("dt", null, "Name"), h("dd", null, h("code", { class: "mono" }, d.name ?? d.host), copy(d.name ?? d.host, "the name"))),
          h("div", null, h("dt", null, "Value"), h("dd", null, h("code", { class: "mono" }, known.ip), copy(known.ip, "the address")))),
        d.provider && h("a", { class: "button small", href: d.provider.url, target: "_blank", rel: "noopener noreferrer" }, `Open ${d.provider.name}`)));
  };
  // The focus would be lost with every check otherwise.
  const paint = painter(() => {
    list.replaceChildren(...names().map(card));
    extra.replaceChildren(...(names().length > 1 ? [h("section", { class: "card" }, h("label", { class: "check" }, h("input", { type: "checkbox", checked: !!a.redirect, onchange: async (e) => { const box = e.target; box.disabled = true; try { await save(names(), "Saved", box.checked); } catch (err) { box.checked = !box.checked; toast(err.message, true); } finally { box.disabled = false; } } }), h("span", null, `Send visitors of the other domains to ${names()[0].replace("http://", "")}`)))] : []));
    offer.replaceChildren(...(known?.free ? [h("span", { class: "dim small" }, "No domain of your own? This one is free and needs no DNS record:"), h("button", { type: "button", class: "small", onclick: act(() => save([...names(), known.free], "Added")) }, `Use ${known.free.replace("http://", "")}`)] : []));
  });
  const draw = () => paint([a.domains, a.redirect, a.container, a.stopped, known]);
  const check = async () => { const mine = ++turn, r = await api(`/apps/${a.id}/domains`); if (mine === turn) { known = r; draw(); } };

  // A whole address may be pasted; only its host counts. "http://" stays, it means: without HTTPS.
  const clean = (s) => s.trim().toLowerCase().replace(/^https:\/\//, "").replace(/^((?:http:\/\/)?[^/?#]*).*$/, "$1");
  const input = h("input", { name: "domain", required: true, autocomplete: "off", autocapitalize: "none", spellcheck: "false", inputmode: "url", placeholder: "app.example.com", oninput: () => hint() });
  const also = h("input", { type: "checkbox", checked: true }), alsoText = h("span"), www = h("label", { class: "check", hidden: true }, also, alsoText), offer = h("div", { class: "row" });
  const hint = () => { const d = clean(input.value); www.hidden = !/^(?!www\.)[a-z0-9-]+\.([a-z]{2,}|(co|com|org|net|ac|gov|edu)\.[a-z]{2})$/.test(d); alsoText.textContent = `Also connect www.${d}`; };
  const form = h("form", { class: "card connect", onsubmit: act(async () => {
    const d = clean(input.value), add = [d, ...(!www.hidden && also.checked ? [`www.${d}`] : [])].filter((x) => !names().includes(x));
    if (!add.length) throw new Error(`${d} is already connected`);
    await save([...names(), ...add], "Added");
    input.value = ""; hint();
  }) }, h("h2", null, "Connect a domain"),
  h("label", null, "Domain", h("div", { class: "join" }, input, h("button", { class: "primary" }, "Connect"))), www,
  h("p", { class: "dim small" }, "You then see the DNS record to add. The HTTPS certificate is set up and renewed by itself."), offer);

  draw();
  check().catch((e) => toast(e.message, true));
  const el = h("div", { class: "stack" }, form, list, extra);
  el.update = (n) => { a = n; draw(); };
  el.check = check;
  return el;
}

async function settings(a) {
  const { sources } = await api("/sources");
  return h("div", { class: "stack" },
    h("form", { onsubmit: act(async (e) => { await api(`/apps/${a.id}`, formData(e.target)); toast("Saved"); show(); }) },
      fields(a, false, sources),
      isRepo(a.type) && h("section", { class: "card row" }, h("label", { class: "check" }, h("input", { type: "checkbox", name: "auto_deploy", checked: !!a.auto_deploy }), "Deploy when a push is reported"),
        a.has_token && h("label", { class: "check" }, h("input", { type: "checkbox", name: "clear_token" }), "Remove the saved access token")),
      h("div", null, h("button", { class: "primary" }, "Save"))),
    h("section", { class: "card" }, h("h2", null, "Delete this app"), h("form", { onsubmit: act(async (e) => {
      await api(`/apps/${a.id}/delete`, { confirm: e.target.elements.confirm.value, with_data: !!e.target.elements.with_data?.checked });
      toast(`${a.name} deleted`); go("#/");
    }) }, h("label", null, `Type ${a.name} to confirm`, h("input", { name: "confirm", required: true, autocomplete: "off" })),
    (a.mounts || a.type === "compose") && h("label", { class: "check" }, h("input", { type: "checkbox", name: "with_data" }), "Also delete its persistent data and the backups on this server. This cannot be undone."),
    h("div", null, h("button", { class: "danger" }, "Delete app")))),
  );
}

async function webhook(a) {
  const { panelDomain } = await api("/overview");
  const base = panelDomain ? (panelDomain.startsWith("http") ? panelDomain : `https://${panelDomain}`) : null;
  const copy = (text) => h("button", { type: "button", onclick: act(async () => { await navigator.clipboard.writeText(text); toast("Copied"); }) }, "Copy");
  const row = (name, value) => h("div", null, h("b", null, name), h("div", { class: "row" }, h("code", { class: "mono" }, value), copy(value)));
  const kind = (await api("/sources")).sources.find((s) => s.id === a.source_id)?.kind ?? (a.repo.includes("gitlab") ? "gitlab" : "github"), title = providers[kind].title;
  if (!base) return h("p", { class: "card" }, title, " needs a public address for the panel. Set PANEL_DOMAIN in .env and run install.sh again.");
  const auto = kind === "github" && a.source_id && h("section", { class: "card row spread" }, h("span", null, h("b", null, "Let Deckhand set it up. "), "Adds the webhook to the repository on GitHub."), h("button", { class: "primary", onclick: act(async () => { await api(`/apps/${a.id}/hook`, {}); toast(`Every push to ${a.branch} is now deployed`); }) }, "Set up on GitHub"));
  return h("div", { class: "stack" }, auto, h("section", { class: "card fields" }, h("p", { class: "wide" }, `${auto ? "Or by hand: in" : "In"} ${title} open the repository's Settings > Webhooks and add one for push events${kind === "gitlab" ? "" : " with content type application/json"}. Enter:`),
    row("Payload URL", `${base}/hooks/git/${a.id}`), row(kind === "gitlab" ? "Secret token" : "Secret", a.hook_secret),
    h("p", { class: "wide dim" }, `Every push to ${a.branch} is then deployed. Put [skip deploy] in a commit message to leave it out.`)));
}

async function deploymentPage(p, id) {
  let d = await api(`/deployments/${id}`);
  const a = await api(`/apps/${d.app_id}`);
  const pre = h("pre", { tabindex: "0", "aria-label": "Deployment log" }, d.log), state = h("span"), why = h("div"), clock = h("span", { class: "dim small" });
  const stop = h("button", { onclick: act(async () => { await api(`/deployments/${id}/cancel`, {}); }) }, "Cancel");
  const active = () => ["queued", "running"].includes(d.status);
  const tick = () => { clock.textContent = d.started ? took({ started: d.started, finished: d.finished ?? Date.now() }) : ""; };
  const paint = painter(() => {
    state.replaceChildren(status(label[d.status]));
    stop.hidden = !active();
    why.replaceChildren(...(d.status === "failed" ? [h("section", { class: "card notice" }, failure(d, a.id))] : []));
    why.hidden = d.status !== "failed";
    tick();
  });
  paint(d.status);
  let reading = null;
  const read = async () => {
    const n = await api(`/deployments/${id}?from=${d.next}`);
    const atEnd = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 40;
    if (n.log) { pre.append(n.log); if (atEnd) pre.scrollTop = pre.scrollHeight; }
    d = n;
    paint(d.status);
  };
  // One read after the other, so that no part of the log is added twice.
  const next = () => { reading = (reading ?? Promise.resolve()).then(read).catch(() => {}); return reading; };
  p.change = next;
  p.log = (n) => { if (n === undefined || n === id) next(); };
  p.every(1000, async () => { if (active()) tick(); });
  requestAnimationFrame(() => { pre.scrollTop = pre.scrollHeight; });
  return [h("div", { class: "row spread" }, h("div", null, h("a", { href: `#/app/${a.id}` }, a.name), h("h1", null, `Deployment #${id}`), h("div", { class: "row" }, state, clock)), stop), why, pre];
}

show();

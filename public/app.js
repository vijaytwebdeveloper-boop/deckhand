const root = document.getElementById("root");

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
function toast(message, error) {
  const t = document.getElementById("toast");
  t.textContent = message;
  t.className = `show ${error ? "error" : ""}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.className = ""; }, error ? 8000 : 3000);
}

async function api(path, body) {
  const res = await fetch(`/api${path}`, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({ error: `The panel answered with status ${res.status}` }));
  if (res.status === 401 && !["/login", "/setup"].includes(path)) { show(); throw new Error("Sign in again"); }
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
const gb = (n) => `${(n / 1e9).toFixed(1)} GB`;
const label = { queued: ["wait", "Waiting"], running: ["wait", "Deploying"], live: ["ok", "Succeeded"], failed: ["bad", "Failed"], cancelled: ["dim", "Cancelled"] };
const status = ([cls, text]) => h("span", { class: `status ${cls}` }, text);

function appStatus(a, runtime) {
  if (a.busy) return ["wait", "Deploying"];
  if (!a.container) return a.last?.status === "failed" ? ["bad", "First deployment failed"] : ["dim", "Not deployed"];
  if (a.stopped) return ["dim", "Stopped"];
  if (runtime === undefined) return ["dim", "Deployed"];
  return runtime?.state === "running" ? ["ok", "Running"] : ["bad", runtime ? `Not running (${runtime.state})` : "Container missing"];
}
const links = (domains) => domains.split(", ").filter(Boolean).map((d) => (d.startsWith("http://") ? d : `https://${d}`));

// ---- pages ----
let timer, shown = 0;
const every = (ms, fn) => {
  const mine = shown;
  const tick = async () => { if (mine !== shown) return; await fn().catch(() => {}); if (mine === shown) timer = setTimeout(tick, ms); };
  timer = setTimeout(tick, ms);
};

async function show() {
  clearTimeout(timer);
  const mine = ++shown;
  try {
    const me = await api("/me");
    const [, page, id, tab] = /^#\/(\w+)?(?:\/(\d+))?(?:\/(\w+))?/.exec(location.hash) ?? [];
    const view = !me.signedIn ? await signIn(me.setup)
      : page === "new" ? layout(await newApp())
      : page === "app" ? layout(await appPage(Number(id), tab ?? "deployments"))
      : page === "deployment" ? layout(await deploymentPage(Number(id)))
      : layout(await home());
    if (mine === shown) root.replaceChildren(view);
  } catch (e) {
    if (mine === shown) root.replaceChildren(layout([h("div", { class: "card notice" }, h("p", null, e.message), h("a", { href: "#/" }, "Back to apps"))]));
  }
}
addEventListener("hashchange", () => { show(); scrollTo(0, 0); });
const go = (hash) => { if (location.hash === hash) show(); else location.hash = hash; };

const layout = (content) => h("div", null,
  h("header", null, h("div", null, h("a", { class: "brand", href: "#/" }, h("img", { src: "/icon.svg", alt: "" }), "Deckhand"),
    h("a", { class: "button primary", href: "#/new" }, "New app"),
    h("button", { onclick: act(async () => { await api("/logout", {}); show(); }) }, "Sign out"))),
  h("main", null, content));

async function signIn(setup) {
  return h("div", { class: "login" }, h("form", { class: "card", onsubmit: act(async (e) => {
    await api(setup ? "/setup" : "/login", Object.fromEntries(new FormData(e.target)));
    show();
  }) },
  h("h1", null, setup ? "Set up Deckhand" : "Sign in"),
  setup && h("label", null, "Setup code", h("input", { name: "code", required: true, autocomplete: "off" }), h("small", null, "Shown at the end of install.sh, and kept in .env")),
  h("label", null, setup ? "Choose a password" : "Password", h("input", { name: "password", type: "password", required: true, minlength: setup ? 12 : null, autocomplete: setup ? "new-password" : "current-password" }), setup && h("small", null, "At least 12 characters")),
  h("button", { class: "primary" }, setup ? "Finish setup" : "Sign in")));
}

async function home() {
  const box = h("div", { class: "card apps" }), server = h("section", { class: "card", "aria-label": "Server" }), alert = h("div");
  const fill = async () => {
    const o = await api("/overview");
    alert.replaceChildren(...(o.server.dockerError ? [h("div", { class: "card notice" }, h("b", null, "Docker is not reachable. "), o.server.dockerError)] : []));
    box.replaceChildren(o.apps.length ? h("ul", { class: "apps" }, o.apps.map((a) => h("li", null, h("a", { href: `#/app/${a.id}` },
      h("b", { class: "cut" }, a.name), h("span", { class: "dim cut where" }, a.domains || a.image || a.repo.replace("https://", "")), status(appStatus(a, a.runtime))))))
      : h("div", { class: "card" }, h("h2", null, "No apps yet"), h("p", { class: "dim" }, "Deploy a Git repository, a Docker image or a database."), h("a", { class: "button primary", href: "#/new" }, "Add the first app")));
    const m = (name, used, total, text) => h("div", null, h("div", { class: "row spread small" }, h("b", null, name), h("span", { class: "dim" }, text)), h("meter", { min: 0, max: total, high: total * 0.85, value: Math.min(used, total), "aria-label": name }));
    const s = o.server;
    server.replaceChildren(h("div", { class: "meters" }, m("Memory", ...s.memory, `${gb(s.memory[0])} of ${gb(s.memory[1])}`), m("Disk", ...s.disk, `${gb(s.disk[0])} of ${gb(s.disk[1])}`), m("Load", s.load, s.cpus, `${s.load.toFixed(2)} on ${s.cpus} CPU`)));
  };
  await fill();
  every(5000, fill);
  return [h("h1", null, "Apps"), alert, box, server];
}

const secret = () => Array.from(crypto.getRandomValues(new Uint8Array(24)), (b) => b.toString(16).padStart(2, "0")).join("");
const presets = {
  git: ["Git repository", () => ({ type: "git", port: 3000, branch: "main", health_path: "/" })],
  image: ["Docker image", () => ({ type: "image", port: 80, health_path: "/" })],
  postgres: ["PostgreSQL", () => { const p = secret(); return { type: "image", name: "postgres", image: "postgres:18-alpine", port: 5432, mounts: "/var/lib/postgresql", env: `POSTGRES_USER=app\nPOSTGRES_DB=app\nPOSTGRES_PASSWORD=${p}`, hint: (n) => `postgres://app:${p}@${n}:5432/app` }; }],
  mariadb: ["MariaDB (MySQL)", () => { const p = secret(); return { type: "image", name: "mariadb", image: "mariadb:11", port: 3306, mounts: "/var/lib/mysql", env: `MARIADB_USER=app\nMARIADB_DATABASE=app\nMARIADB_PASSWORD=${p}\nMARIADB_RANDOM_ROOT_PASSWORD=1`, hint: (n) => `mysql://app:${p}@${n}:3306/app` }; }],
  redis: ["Redis", () => ({ type: "image", name: "redis", image: "redis:8-alpine", port: 6379, mounts: "/data", hint: (n) => `redis://${n}:6379` })],
};

function fields(a, isNew) {
  const input = (name, title, help, props = {}) => h("label", { class: props.wide ? "wide" : null }, title, h("input", { name, value: a[name] ?? "", ...props, wide: null }), help && h("small", null, help));
  const area = (name, title, help, rows) => h("label", { class: "wide" }, title, h("textarea", { name, rows, spellcheck: "false", value: a[name] ?? "" }), h("small", null, help));
  return [
    h("section", { class: "card" }, h("h2", null, "Source"), h("div", { class: "fields" },
      isNew && input("name", "Name", "Small letters, digits and dashes. Other apps reach it by this name. Cannot be changed later.", { required: true, autocomplete: "off" }),
      a.type === "git" ? [
        input("repo", "Repository", null, { required: true, type: "url", placeholder: "https://github.com/you/project" }),
        input("branch", "Branch", null, { required: true }),
        input("git_token", "Access token", a.has_token ? "A token is saved. Leave empty to keep it." : "Only for a private repository: a GitHub fine-grained token with read access to its contents", { type: "password", autocomplete: "off" }),
        input("base_dir", "Folder", "Only when the app is not at the top of the repository"),
        input("dockerfile", "Dockerfile", "Leave empty to detect: Dockerfile, Node.js or static site"),
      ] : input("image", "Docker image", null, { required: true, placeholder: "nginx:alpine" }))),
    h("section", { class: "card" }, h("h2", null, "Address and start-up"), h("div", { class: "fields" },
      input("domains", "Domains", "Separate with commas. HTTPS certificates are automatic once DNS points here. Leave empty to keep it private.", { placeholder: "crm.example.com" }),
      input("port", "Port", "The port the app listens on, also given to it as PORT", { required: true, type: "number", min: 1, max: 65535 }),
      input("health_path", "Health check path", "Must answer with a status below 400. Empty: only checks that the port is open."),
      input("health_seconds", "Start-up time (seconds)", "A new version that is not healthy by then is not used", { type: "number", min: 5, max: 1800, value: a.health_seconds ?? 90 }),
      input("memory_mb", "Memory limit (MB)", "0 means no limit", { type: "number", min: 0, value: a.memory_mb ?? 0 }))),
    h("section", { class: "card" }, h("h2", null, "Data and variables"), h("div", { class: "fields" },
      area("mounts", "Persistent folders", "Full paths inside the app, one per line, like /app/data. They survive deployments. The old version is stopped before the new one starts, so there is a short pause.", 2),
      area("env", "Environment variables", "NAME=value, one per line. Stored encrypted. Used for the build and while running.", 8))),
  ];
}
const formData = (form) => ({ ...Object.fromEntries(new FormData(form)), auto_deploy: form.elements.auto_deploy?.checked, clear_token: form.elements.clear_token?.checked });

async function newApp() {
  const body = h("div");
  const pick = (key) => {
    const a = presets[key][1]();
    const uri = a.hint && h("code", { class: "mono" }, a.hint(a.name));
    const form = h("form", { onsubmit: act(async (e) => {
      const r = await api("/apps", { ...formData(e.target), type: a.type, deploy: true });
      go(`#/deployment/${r.deployment}`);
    }) }, fields(a, true), uri && h("section", { class: "card" }, h("h2", null, "Connection address"), h("p", { class: "dim small" }, "For your other apps on this server. It is not reachable from the internet."), uri),
    h("div", null, h("button", { class: "primary" }, "Create and deploy")));
    if (uri) form.elements.name.addEventListener("input", (e) => { uri.textContent = a.hint(e.target.value); });
    body.replaceChildren(form);
  };
  pick("git");
  return [h("h1", null, "New app"),
    h("label", null, "What do you want to run?", h("select", { onchange: (e) => pick(e.target.value) }, Object.entries(presets).map(([k, [name]]) => h("option", { value: k }, name)))), body];
}

async function appPage(id, tab) {
  const a = await api(`/apps/${id}`);
  const post = (path, message) => act(async () => {
    const r = await api(`/apps/${id}/${path}`, {});
    if (r.deployment) go(`#/deployment/${r.deployment}`); else { toast(message); show(); }
  });
  const tabs = { deployments: "Deployments", logs: "Logs", settings: "Settings", ...(a.type === "git" ? { webhook: "Auto deploy" } : {}) };
  const panes = { deployments: deployments, logs, settings, webhook };
  return [
    h("div", { class: "row spread" }, h("div", null, h("h1", null, a.name), h("div", { class: "row small" }, status(appStatus(a)), links(a.domains).map((u) => h("a", { href: u, target: "_blank", rel: "noopener noreferrer" }, u.replace("https://", ""))))),
      h("div", { class: "row" }, h("button", { class: "primary", onclick: post("deploy") }, "Deploy"),
        a.container && h("button", { onclick: post("restart"), title: "Same version, with the current settings and variables" }, a.stopped ? "Start" : "Restart"),
        a.container && !a.stopped && h("button", { onclick: post("stop", "Stopped") }, "Stop"))),
    h("nav", { class: "tabs" }, Object.entries(tabs).map(([k, name]) => h("a", { href: `#/app/${id}/${k}`, "aria-current": k === tab ? "page" : null }, name))),
    await (panes[tab] ?? deployments)(a),
  ];
}

async function deployments(a) {
  if (a.busy) every(3000, async () => { if (!(await api(`/apps/${a.id}`)).busy) show(); });
  if (!a.deployments.length) return h("p", { class: "dim" }, "No deployments yet.");
  const newest = a.deployments.find((d) => d.status === "live")?.id;
  return h("section", { class: "card scroll" }, h("table", null, h("thead", null, h("tr", null, ["Status", "Version", "When", ""].map((t) => h("th", null, t)))),
    h("tbody", null, a.deployments.map((d) => h("tr", null, h("td", null, status(label[d.status])),
      h("td", null, d.commit_sha && [h("span", { class: "mono" }, d.commit_sha.slice(0, 7)), " ", d.commit_message, h("br")], h("span", { class: "dim small" }, d.reason, d.error && `: ${d.error}`)),
      h("td", { class: "dim" }, ago(d.created)),
      h("td", null, h("div", { class: "row" }, h("a", { class: "button small", href: `#/deployment/${d.id}` }, "Log"),
        d.can_rollback && d.id !== newest ? h("button", { class: "small", onclick: act(async () => { const r = await api(`/apps/${a.id}/rollback`, { deployment: d.id }); go(`#/deployment/${r.deployment}`); }) }, "Roll back to this") : null)))))));
}

async function logs(a) {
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
  every(3000, fill);
  return pre;
}

function settings(a) {
  return [
    h("form", { onsubmit: act(async (e) => { await api(`/apps/${a.id}`, formData(e.target)); toast("Saved. Restart to use new variables; deploy if the build needs them."); show(); }) },
      fields(a, false),
      a.type === "git" && h("section", { class: "card row" }, h("label", { class: "check" }, h("input", { type: "checkbox", name: "auto_deploy", checked: !!a.auto_deploy }), "Deploy when GitHub reports a push"),
        a.has_token && h("label", { class: "check" }, h("input", { type: "checkbox", name: "clear_token" }), "Remove the saved access token")),
      h("div", null, h("button", { class: "primary" }, "Save"))),
    h("section", { class: "card" }, h("h2", null, "Delete this app"), h("form", { onsubmit: act(async (e) => {
      await api(`/apps/${a.id}/delete`, { confirm: e.target.elements.confirm.value, with_data: !!e.target.elements.with_data?.checked });
      toast(`${a.name} deleted`); go("#/");
    }) }, h("label", null, `Type ${a.name} to confirm`, h("input", { name: "confirm", required: true, autocomplete: "off" })),
    a.mounts && h("label", { class: "check" }, h("input", { type: "checkbox", name: "with_data" }), "Also delete its persistent data. This cannot be undone."),
    h("div", null, h("button", { class: "danger" }, "Delete app")))),
  ];
}

async function webhook(a) {
  const { panelDomain } = await api("/overview");
  const base = panelDomain ? (panelDomain.startsWith("http") ? panelDomain : `https://${panelDomain}`) : null;
  const copy = (text) => h("button", { type: "button", onclick: act(async () => { await navigator.clipboard.writeText(text); toast("Copied"); }) }, "Copy");
  const row = (name, value) => h("div", null, h("b", null, name), h("div", { class: "row" }, h("code", { class: "mono" }, value), copy(value)));
  if (!base) return h("p", { class: "card" }, "GitHub needs a public address for the panel. Set PANEL_DOMAIN in .env and run install.sh again.");
  return h("section", { class: "card fields" }, h("p", { class: "wide" }, "In GitHub open the repository's Settings > Webhooks > Add webhook, choose content type application/json, and enter:"),
    row("Payload URL", `${base}/hooks/github/${a.id}`), row("Secret", a.hook_secret),
    h("p", { class: "wide dim" }, `Every push to ${a.branch} is then deployed. Put [skip deploy] in a commit message to leave it out.`));
}

async function deploymentPage(id) {
  let d = await api(`/deployments/${id}`);
  const a = await api(`/apps/${d.app_id}`);
  const pre = h("pre", { tabindex: "0", "aria-label": "Deployment log" }, d.log), state = h("span"), stop = h("button", { onclick: act(async () => { await api(`/deployments/${id}/cancel`, {}); }) }, "Cancel");
  const active = () => ["queued", "running"].includes(d.status);
  const paint = () => { state.replaceChildren(status(label[d.status])); stop.hidden = !active(); };
  paint();
  const poll = async () => {
    if (!active()) return;
    const n = await api(`/deployments/${id}?from=${d.next}`);
    const atEnd = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 40;
    if (n.log) { pre.append(n.log); if (atEnd) pre.scrollTop = pre.scrollHeight; }
    d = n;
    paint();
  };
  if (active()) every(1200, poll);
  requestAnimationFrame(() => { pre.scrollTop = pre.scrollHeight; });
  return [h("div", { class: "row spread" }, h("div", null, h("a", { href: `#/app/${a.id}` }, a.name), h("h1", null, `Deployment #${id}`), state), stop), pre];
}

show();

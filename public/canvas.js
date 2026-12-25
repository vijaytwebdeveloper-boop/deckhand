// The apps as cards that can be dragged, one area per server. Loaded only when this view is chosen.
// All of the work happens in the browser; the panel only stores where a card was dropped.
const called = (a) => a.title || a.name;
const W = 260, H = 84, GAP = 40, STEP = 20, TOP = 44, PAD = 24, MAX = 10_000;
const snap = (n) => Math.min(MAX, Math.max(0, Math.round(n / STEP) * STEP));
const hits = (a, b) => Math.abs(a[0] - b[0]) < W + STEP && Math.abs(a[1] - b[1]) < H + STEP;

/** The free place closest to where the card was dropped, so that no card hides another. */
export function freeSpot(want, others) {
  const [x, y] = want.map(snap), free = (p) => !others.some((o) => hits(p, o));
  if (free([x, y])) return [x, y];
  for (let r = 1; ; r++) {
    let best = null, far = Infinity;
    for (let i = -r; i <= r; i++) for (const [dx, dy] of [[i, -r], [i, r], [-r, i], [r, i]]) {
      const p = [x + dx * STEP, y + dy * STEP], d = Math.hypot(dx, dy);
      if (p[0] >= 0 && p[1] >= 0 && d < far && free(p)) { best = p; far = d; }
    }
    if (best) return best;
  }
}

/** Saved places first; every other app gets the next free place in rows of `columns`. */
export function arrange(apps, saved, columns = 3) {
  const at = new Map();
  for (const a of apps) if (saved[a.id]) at.set(a.id, freeSpot(saved[a.id], [...at.values()]));
  let n = 0;
  for (const a of apps) {
    if (at.has(a.id)) continue;
    let p;
    do { p = [(n % columns) * (W + GAP), Math.floor(n / columns) * (H + GAP)]; n++; } while ([...at.values()].some((o) => hits(p, o)));
    at.set(a.id, p);
  }
  return at;
}

export function canvas({ h, icon, status, appStatus, links, api, toast, mayMove, servers }) {
  const cards = new Map(), zones = new Map(); // app id -> card, server id -> area
  let apps = [], saved = {}, query = "", scale = 1, chosen = null, drag = null, saving = 0;
  const world = h("div", { class: "world" }), sizer = h("div", { class: "sizer" }, world), view = h("div", { class: "view", tabindex: "-1" }, sizer);
  const panel = h("aside", { class: "info", "aria-label": "Selected app", hidden: true }), percent = h("span", { class: "small percent" });
  const button = (text, title, onclick) => h("button", { type: "button", class: "small", title, "aria-label": title, onclick }, text);
  const bar = h("div", { class: "bar" }, button("−", "Zoom out", () => zoom(scale - 0.1)), percent, button("+", "Zoom in", () => zoom(scale + 0.1)), button("Fit", "Show all apps", () => fit()),
    mayMove && button("Tidy up", "Put all cards back in rows", async () => {
      if (!confirm("Put all cards back in rows? Your own arrangement is lost.")) return;
      await save({ reset: true }, () => { saved = {}; });
    }));
  const el = h("div", { class: "canvas" }, view, bar, panel);

  async function save(body, change) {
    const before = saved;
    change(); place(); saving++;
    try { await api("/canvas", body); } catch (e) { saved = before; toast(e.message, true); } finally { saving--; }
    place();
  }

  // ---- drawing ----
  let width = 0, height = 0;
  const spots = () => new Map([...zones.keys()].flatMap((id) => [...arrange(apps.filter((a) => (a.server_id ?? 0) === id), saved)]));
  let at = new Map();
  function place() {
    if (drag?.moved) return;
    at = spots();
    let top = 0; width = 0;
    for (const [id, zone] of zones) {
      const mine = apps.filter((a) => (a.server_id ?? 0) === id).map((a) => at.get(a.id));
      const w = Math.max(3 * W + 2 * GAP, ...mine.map((p) => p[0] + W)) + 2 * PAD, high = TOP + Math.max(...mine.map((p) => p[1] + H)) + PAD;
      Object.assign(zone.style, { top: `${top}px`, width: `${w}px`, height: `${high}px` });
      top += high + PAD; width = Math.max(width, w);
    }
    height = top - PAD;
    for (const [id, card] of cards) put(card, at.get(id));
    size();
  }
  const put = (card, [x, y]) => { card.style.transform = `translate(${x + PAD}px, ${y + TOP}px)`; };
  function size() {
    world.style.transform = `scale(${scale})`;
    Object.assign(sizer.style, { width: `${width * scale}px`, height: `${height * scale}px` });
    percent.textContent = `${Math.round(scale * 100)}%`;
  }
  /** Keeps the point (x, y) of the window under the pointer. */
  function zoom(to, x = view.clientWidth / 2, y = view.clientHeight / 2) {
    const next = Math.min(1.5, Math.max(0.3, Math.round(to * 100) / 100)), f = next / scale, left = (view.scrollLeft + x) * f - x, top = (view.scrollTop + y) * f - y;
    scale = next; size(); view.scrollTo(left, top);
  }
  function fit() { const room = 2 * PAD; zoom(Math.min(1, (view.clientWidth - room) / width, (view.clientHeight - room) / height)); view.scrollTo(0, 0); }

  function show(id) {
    chosen = id;
    for (const [i, c] of cards) c.classList.toggle("chosen", i === id);
    const a = apps.find((x) => x.id === id);
    panel.hidden = !a;
    if (!a) return;
    const fact = (name, ...value) => h("div", null, h("b", { class: "small" }, name), h("div", { class: "dim small" }, value));
    panel.replaceChildren(h("div", { class: "row spread" }, h("h2", { class: "cut" }, called(a)), button("×", "Close", () => { show(null); cards.get(id)?.focus(); })), status(appStatus(a, a.runtime)),
      fact("Source", a.image || a.repo.replace(/^https:\/\/[^/]+\//, ""), a.type === "image" ? "" : ` · ${a.branch}`), fact("Server", serverName(a.server_id ?? 0)),
      fact("Addresses", a.domains ? links(a.domains).map((u) => h("a", { href: u, target: "_blank", rel: "noreferrer" }, u.replace("https://", ""))) : "Private"),
      mayMove && h("a", { class: "button", href: `#/app/${a.id}/domains` }, "Manage domains"), h("a", { class: "button primary", href: `#/app/${a.id}` }, "Open"));
  }
  const serverName = (id) => servers.find((s) => s.id === id)?.name ?? "This server";

  // ---- moving ----
  function start(e, a, card) {
    if (e.button !== 0 || drag) return;
    drag = { id: a, card, pointer: e.pointerId, x: e.clientX, y: e.clientY, left: view.scrollLeft, top: view.scrollTop, from: at.get(a), moved: false };
    card.setPointerCapture(e.pointerId);
  }
  function move(e) {
    if (e.pointerId !== drag?.pointer) return;
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
    if (!mayMove || (!drag.moved && Math.hypot(dx, dy) < 5)) return;
    drag.moved = true; drag.card.classList.add("moving");
    const box = view.getBoundingClientRect(), edge = (p, a, b) => (p < a + 30 ? -12 : p > b - 30 ? 12 : 0);
    view.scrollBy(edge(e.clientX, box.left, box.right), edge(e.clientY, box.top, box.bottom));
    drag.to = [Math.max(0, drag.from[0] + (dx + view.scrollLeft - drag.left) / scale), Math.max(0, drag.from[1] + (dy + view.scrollTop - drag.top) / scale)];
    put(drag.card, drag.to);
  }
  function end(e, keep) {
    if (e.pointerId !== drag?.pointer) return;
    const { id, card, moved, to } = drag;
    drag = null; card.classList.remove("moving");
    if (!moved) { if (keep) show(id); } else if (keep) drop(id, to); else place();
  }
  function drop(id, to) {
    const server = (i) => apps.find((a) => a.id === i)?.server_id ?? 0;
    if (!apps.some((a) => a.id === id)) return place();
    const near = [...at].filter(([i]) => i !== id && server(i) === server(id));
    // The others are saved too: a card without a place of its own would move up into the gap.
    const moves = { ...Object.fromEntries(near), [id]: freeSpot(to, near.map(([, p]) => p)) };
    save({ moves }, () => { saved = { ...saved, ...moves }; });
  }
  const arrows = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
  function key(e, id) {
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); show(id); }
    const d = arrows[e.key];
    if (!d || !mayMove || drag) return;
    e.preventDefault();
    const [x, y] = at.get(id), far = [W + GAP, H + GAP], near = e.shiftKey ? far : [STEP, STEP], to = [x + d[0] * near[0], y + d[1] * near[1]];
    // Blocked by a neighbour: stay, instead of jumping around it.
    if (to[0] < 0 || to[1] < 0 || [...at].some(([i, p]) => i !== id && (apps.find((a) => a.id === i).server_id ?? 0) === (apps.find((a) => a.id === id).server_id ?? 0) && hits(to, p))) return;
    drop(id, to);
  }

  // The empty area moves the view with the mouse; fingers scroll it by themselves.
  view.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || e.pointerType !== "mouse" || e.target.closest(".node")) return;
    const box = view.getBoundingClientRect();
    if (e.clientX - box.left > view.clientWidth || e.clientY - box.top > view.clientHeight) return; // the scrollbars
    const from = [e.clientX + view.scrollLeft, e.clientY + view.scrollTop];
    view.setPointerCapture(e.pointerId); view.classList.add("panning");
    const pan = (m) => view.scrollTo(from[0] - m.clientX, from[1] - m.clientY);
    const stop = () => { view.removeEventListener("pointermove", pan); view.classList.remove("panning"); };
    view.addEventListener("pointermove", pan);
    view.addEventListener("lostpointercapture", stop, { once: true });
  });
  view.addEventListener("wheel", (e) => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    const box = view.getBoundingClientRect();
    zoom(scale * (e.deltaY < 0 ? 1.1 : 1 / 1.1), e.clientX - box.left, e.clientY - box.top);
  }, { passive: false });

  // ---- data ----
  function make(a) {
    const parts = { icon: h("span", { class: `badge ${a.type}` }, icon(a.type)), name: h("b", { class: "cut" }, called(a)), line: h("span", { class: "dim small cut" }), state: h("span", { class: "state" }) };
    const card = h("div", { class: "node", role: "button", tabindex: "0", onpointerdown: (e) => start(e, a.id, card), onpointermove: move, onpointerup: (e) => end(e, true), onpointercancel: (e) => end(e, false), onkeydown: (e) => key(e, a.id), ondblclick: () => { location.hash = `#/app/${a.id}`; } },
      parts.icon, h("span", { class: "what" }, parts.name, parts.line, parts.state));
    card.parts = parts;
    return card;
  }
  function filter() { for (const a of apps) cards.get(a.id).classList.toggle("faded", !`${called(a)} ${a.domains} ${a.image || a.repo}`.toLowerCase().includes(query)); }

  return {
    el, fit,
    find(text) { query = text.trim().toLowerCase(); filter(); },
    update(list, layout) {
      apps = list;
      if (!saving) saved = layout;
      const wanted = [...new Set(apps.map((a) => a.server_id ?? 0))].sort((a, b) => a - b);
      if (wanted.join() !== [...zones.keys()].join()) {
        // A server came or went: the areas are built again, with their cards.
        drag = null; zones.clear(); cards.clear();
        for (const id of wanted) zones.set(id, h("section", { class: "zone", "aria-label": serverName(id) }, h("h3", null, icon("servers"), serverName(id))));
        world.replaceChildren(...zones.values());
      }
      for (const [id, card] of cards) if (!apps.some((a) => a.id === id)) { if (drag?.id === id) drag = null; card.remove(); cards.delete(id); }
      for (const a of apps) {
        let card = cards.get(a.id);
        if (!card) { card = make(a); cards.set(a.id, card); zones.get(a.server_id ?? 0).append(card); }
        card.parts.line.textContent = a.domains.replaceAll("http://", "") || "Private";
        card.parts.state.replaceChildren(status(appStatus(a, a.runtime)));
      }
      place(); filter();
      if (chosen && !panel.contains(document.activeElement)) show(chosen);
    },
  };
}

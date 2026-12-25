// One line over time, with a crosshair. Loaded only by the monitoring page.
const NS = "http://www.w3.org/2000/svg";
const s = (tag, props, ...children) => { const el = document.createElementNS(NS, tag); for (const [k, v] of Object.entries(props)) el.setAttribute(k, v); el.append(...children); return el; };
const MIN = 60_000, STEPS = [5, 10, 15, 30, 60, 120, 180, 240, 360, 720, 1440, 2880, 4320, 7200, 10080].map((m) => m * MIN);
const H = 190, TOP = 10, BOTTOM = 24, LEFT = 44, RIGHT = 10;

/** value: point -> number or null. detail: a second line for the readout. */
export function chart(title, { value, format, detail }) {
  const box = document.createElement("div"), tip = document.createElement("div");
  box.className = "plot"; tip.className = "tip"; tip.hidden = true;
  let data = null, at = null;
  const draw = () => {
    const w = box.clientWidth;
    if (!data || !w) return;
    const { from, to, step, max } = data, points = data.points.filter((p) => value(p) != null);
    const x = (t) => LEFT + ((t - from) / (to - from)) * (w - LEFT - RIGHT), y = (v) => TOP + (1 - Math.min(v, max) / max) * (H - TOP - BOTTOM);
    const svg = s("svg", { width: w, height: H, viewBox: `0 0 ${w} ${H}`, tabindex: 0, role: "img", "aria-label": `${title}. Arrow keys read the values; they are also in the table below.` });
    for (const f of [0, 0.5, 1]) svg.append(s("line", { class: "grid", x1: LEFT, x2: w - RIGHT, y1: y(f * max), y2: y(f * max) }), s("text", { x: LEFT - 8, y: y(f * max) + 4, "text-anchor": "end" }, format(f * max, true)));
    const every = STEPS.find((n) => (to - from) / n <= Math.max(2, (w - LEFT) / 95)) ?? STEPS.at(-1), zone = new Date(to).getTimezoneOffset() * MIN;
    for (let t = Math.ceil((from - zone) / every) * every + zone; t <= to; t += every) {
      const d = new Date(t), text = every >= 1440 * MIN ? d.toLocaleDateString(undefined, { day: "numeric", month: "short" }) : d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
      if (x(t) > LEFT + 18 && x(t) < w - RIGHT - 24) svg.append(s("text", { x: x(t), y: H - 6, "text-anchor": "middle" }, text));
    }
    // A stretch without readings stays open.
    const parts = [];
    points.forEach((p, i) => { if (!i || p.at - points[i - 1].at > step * 2.5) parts.push([]); parts.at(-1).push(p); });
    for (const part of parts) {
      const line = part.map((p) => `${x(p.at).toFixed(1)},${y(value(p)).toFixed(1)}`).join("L");
      if (part.length > 1) svg.append(s("path", { class: "area", d: `M${x(part[0].at)},${y(0)}L${line}L${x(part.at(-1).at)},${y(0)}Z` }), s("path", { class: "line", d: `M${line}` }));
      else svg.append(s("circle", { class: "dot", r: 4, cx: x(part[0].at), cy: y(value(part[0])) }));
    }
    const hair = s("line", { class: "hair", y1: TOP, y2: H - BOTTOM }), dot = s("circle", { class: "dot", r: 5 });
    svg.append(hair, dot);
    const point = (i) => {
      const p = i == null ? null : points[Math.max(0, Math.min(points.length - 1, i))];
      at = p ? points.indexOf(p) : null;
      for (const el of [hair, dot]) el.style.display = p ? "" : "none";
      tip.hidden = !p;
      if (!p) return;
      const px = x(p.at);
      hair.setAttribute("x1", px); hair.setAttribute("x2", px); dot.setAttribute("cx", px); dot.setAttribute("cy", y(value(p)));
      const strong = document.createElement("b"), more = detail?.(p);
      strong.textContent = format(value(p));
      tip.replaceChildren(strong, ...(more ? [more, document.createElement("br")] : [document.createElement("br")]), new Date(p.at).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }));
      tip.style.left = `${Math.max(0, Math.min(w - tip.offsetWidth, px + (px > w / 2 ? -tip.offsetWidth - 10 : 10)))}px`;
    };
    svg.addEventListener("pointermove", (e) => {
      if (!points.length) return;
      const t = from + ((e.clientX - svg.getBoundingClientRect().left - LEFT) / (w - LEFT - RIGHT)) * (to - from);
      point(points.reduce((best, p, i) => (Math.abs(p.at - t) < Math.abs(points[best].at - t) ? i : best), 0));
    });
    svg.addEventListener("pointerleave", () => point(null));
    svg.addEventListener("focus", () => { if (at == null && points.length) point(points.length - 1); });
    svg.addEventListener("blur", () => point(null));
    svg.addEventListener("keydown", (e) => { const d = { ArrowLeft: -1, ArrowRight: 1 }[e.key]; if (d && points.length) { e.preventDefault(); point((at ?? points.length) + d); } });
    const focused = box.contains(document.activeElement), keep = at;
    if (!points.length) svg.append(s("text", { x: LEFT + (w - LEFT) / 2, y: H / 2 - 12, "text-anchor": "middle" }, "The first readings appear within two minutes"));
    box.replaceChildren(svg, tip);
    if (focused) svg.focus({ preventScroll: true });
    point(keep);
  };
  new ResizeObserver(draw).observe(box);
  return { el: box, set: (d) => { data = d; draw(); } };
}

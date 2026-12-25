// Puts the cards of a list in another order: with the mouse on the whole card, with a finger or the arrow keys on its handle.
// While a card is dragged only transforms change; the list itself is put in order when the card is dropped.

/** The list with the item at `from` moved to `to`. */
export function moved(list, from, to) {
  const next = [...list];
  next.splice(to, 0, ...next.splice(from, 1));
  return next;
}

/** ul: its children carry data-id. allowed() says whether cards may move now. drop(ids) gets the new order, settle() is called when the press ended without a move. */
export function sortable(ul, { allowed, drop, settle }) {
  let drag = null;
  const cards = () => [...ul.children];
  const place = (e) => ({ x: e.left + scrollX, y: e.top + scrollY, w: e.width, h: e.height });

  function start(e) {
    const card = e.target.closest("li"), grip = e.target.closest(".grip");
    // A finger on the card itself scrolls the page.
    if (e.button !== 0 || drag || !card || !allowed() || (!grip && (e.pointerType !== "mouse" || e.target.closest(".visit")))) return;
    const list = cards(), slots = list.map((c) => place(c.getBoundingClientRect())), from = list.indexOf(card);
    drag = { pointer: e.pointerId, list, slots, from, to: from, x: e.clientX + scrollX, y: e.clientY + scrollY, at: [e.clientX, e.clientY], on: false };
    addEventListener("pointermove", move); addEventListener("pointerup", up); addEventListener("pointercancel", cancel); addEventListener("keydown", escape, true); addEventListener("scroll", paint, { passive: true });
  }
  function move(e) {
    if (e.pointerId !== drag.pointer) return;
    drag.at = [e.clientX, e.clientY];
    if (!drag.on) {
      if (Math.hypot(e.clientX + scrollX - drag.x, e.clientY + scrollY - drag.y) < 6) return;
      drag.on = true; ul.classList.add("sorting"); drag.list[drag.from].classList.add("moving");
      drag.timer = setInterval(() => { const y = drag.at[1], by = y < 60 ? -14 : y > innerHeight - 60 ? 14 : 0; if (by) scrollBy(0, by); }, 16);
    }
    paint();
  }
  function paint() {
    if (!drag?.on) return;
    const { list, slots, from } = drag, dx = drag.at[0] + scrollX - drag.x, dy = drag.at[1] + scrollY - drag.y, me = slots[from];
    const far = (s) => Math.hypot(s.x + s.w / 2 - (me.x + dx + me.w / 2), s.y + s.h / 2 - (me.y + dy + me.h / 2));
    drag.to = slots.reduce((best, s, i) => (far(s) < far(slots[best]) ? i : best), drag.to);
    moved(list, from, drag.to).forEach((c, i) => {
      const own = slots[list.indexOf(c)];
      c.style.transform = c === list[from] ? `translate(${dx}px, ${dy}px)` : `translate(${slots[i].x - own.x}px, ${slots[i].y - own.y}px)`;
    });
  }
  function end(keep) {
    const { list, from, to, on, timer } = drag;
    drag = null; clearInterval(timer);
    removeEventListener("pointermove", move); removeEventListener("pointerup", up); removeEventListener("pointercancel", cancel); removeEventListener("keydown", escape, true); removeEventListener("scroll", paint);
    if (!on) return settle();
    ul.classList.remove("sorting");
    for (const c of list) { c.classList.remove("moving"); c.style.transform = ""; }
    // The click that follows a drop must not open the app.
    const stop = (e) => { e.preventDefault(); e.stopPropagation(); };
    addEventListener("click", stop, { capture: true, once: true }); setTimeout(() => removeEventListener("click", stop, true), 50);
    if (keep && to !== from) { const next = moved(list, from, to); ul.replaceChildren(...next); drop(next.map((c) => Number(c.dataset.id))); } else settle();
  }
  const up = (e) => { if (e.pointerId === drag.pointer) end(true); }, cancel = (e) => { if (e.pointerId === drag.pointer) end(false); };
  const escape = (e) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); end(false); } };

  function key(e) {
    if (!e.target.closest(".grip") || drag || !allowed()) return;
    const list = cards(), from = list.indexOf(e.target.closest("li")), top = (c) => c.getBoundingClientRect().top, columns = list.filter((c) => top(c) === top(list[0])).length;
    const by = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -columns, ArrowDown: columns }[e.key];
    if (!by) return;
    e.preventDefault();
    const to = Math.min(list.length - 1, Math.max(0, from + by));
    if (to === from) return;
    const next = moved(list, from, to);
    ul.replaceChildren(...next); next[to].querySelector(".grip").focus(); drop(next.map((c) => Number(c.dataset.id)));
  }
  ul.addEventListener("pointerdown", start); ul.addEventListener("keydown", key);
  ul.addEventListener("dragstart", (e) => e.preventDefault());
  return { busy: () => !!drag };
}

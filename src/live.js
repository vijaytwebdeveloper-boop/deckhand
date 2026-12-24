// Tells open pages at once that something changed. They fetch what they show themselves, so nothing gets lost or stale.
const clients = new Map(); // response -> still allowed?

export function subscribe(res, allowed) {
  // no-transform: the proxy must not collect the stream to compress it.
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store, no-transform" });
  res.write("retry: 1500\n\nevent: hello\ndata: {}\n\n");
  clients.set(res, allowed);
  res.on("close", () => clients.delete(res));
}

function send(event, data) {
  for (const res of clients.keys()) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}
// Also notices a session that ended, and pages that are gone.
setInterval(() => { for (const [res, allowed] of clients) if (allowed()) res.write(": ping\n\n"); else res.end(); }, 15_000).unref();

/** Many changes in a moment become one message. */
const waiting = new Map();
function soon(key, event, data, ms) {
  if (waiting.has(key)) return;
  waiting.set(key, setTimeout(() => { waiting.delete(key); send(event, data); }, ms));
}
export const changed = () => soon("change", "change", {}, 40);
export const logged = (id) => soon(`log${id}`, "log", { id }, 120);
/** Shown as a message on every page. */
export const notice = (data) => { send("notice", data); for (const f of listeners) f(data); };
const listeners = [];
export const onNotice = (f) => listeners.push(f);

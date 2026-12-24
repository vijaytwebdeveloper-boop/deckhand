// Follows Docker's own events, so an app that dies shows up at once.
import readline from "node:readline";
import { get } from "./db.js";
import { busy } from "./deploy.js";
import { changed, notice } from "./live.js";
import { locked } from "./lock.js";
import { dockerGet } from "./socket.js";

const filters = encodeURIComponent(JSON.stringify({ type: ["container"], label: ["deckhand.app"], event: ["start", "die"] }));
let down = false;

export async function watch() {
  try {
    const events = await dockerGet(`/events?filters=${filters}`, { timeout: 0 });
    if (down) { down = false; notice({ kind: "ok", text: "Docker is running again" }); changed(); }
    for await (const line of readline.createInterface({ input: events })) if (line) report(JSON.parse(line));
  } catch { /* handled like an end of the stream */ }
  if (!down) notice({ kind: "bad", text: "Docker stopped. Apps may be unreachable." });
  down = true;
  changed();
  setTimeout(watch, 2000).unref();
}

function report(e) {
  changed();
  const { name, exitCode } = e.Actor?.Attributes ?? {};
  const app = get("SELECT * FROM app WHERE container = ?", name ?? "");
  // Stopping on purpose and replacing a version are not news.
  if (e.Action === "die" && app && !app.stopped && !busy(app.id) && !locked(app.id)) {
    notice({ kind: "bad", text: `${app.name} stopped by itself (exit code ${exitCode ?? "?"}). Docker starts it again.`, link: `#/app/${app.id}/logs` });
  }
}

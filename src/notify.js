// Sends what the pages show as a message to Discord, Slack, Telegram, e-mail or any address.
import { all, get, insert, run, update } from "./db.js";
import { onNotice } from "./live.js";
import { panelDomain } from "./proxy.js";
import { UserError, seal, unseal } from "./util.js";

const https = (v, host) => { let u; try { u = new URL(v); } catch { /* below */ } if (u?.protocol !== "https:" || (host && !host.test(u.hostname))) throw new UserError("Enter the complete https:// address of the webhook"); };
const kinds = {
  discord: { fields: ["url"], check: (c) => https(c.url, /(^|\.)discord(app)?\.com$/), make: (c, text) => [c.url, { content: text.slice(0, 1900), allowed_mentions: { parse: [] } }] },
  slack: { fields: ["url"], check: (c) => https(c.url), make: (c, text) => [c.url, { text: text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;") }] },
  telegram: { fields: ["token", "chat"], check: (c) => { if (!/^\d+:[\w-]+$/.test(c.token) || !/^(-?\d+|@\w+)$/.test(c.chat)) throw new UserError("Enter the bot token and the chat ID"); }, make: (c, text) => [`https://api.telegram.org/bot${c.token}/sendMessage`, { chat_id: c.chat, text }] },
  email: { fields: ["key", "from", "to"], check: (c) => { if (!c.key || !/@/.test(c.from) || !/@/.test(c.to)) throw new UserError("Enter the Resend API key, the sender and the recipient"); }, make: (c, text) => ["https://api.resend.com/emails", { from: c.from, to: c.to.split(/[\s,]+/).filter(Boolean), subject: text.split("\n")[0].slice(0, 150), text }, { authorization: `Bearer ${c.key}` }] },
  webhook: { fields: ["url"], check: (c) => https(c.url), make: (c, text, n) => [c.url, { text, kind: n.kind, link: n.link }] },
};

async function deliver(channel, n) {
  const c = JSON.parse(unseal(channel.config)), panel = panelDomain();
  const link = panel && n.link ? `${panel.startsWith("http") ? panel : `https://${panel}`}/${n.link}` : "";
  const [url, body, headers] = kinds[channel.kind].make(c, `${n.kind === "bad" ? "❌" : "✅"} ${n.text}${link ? `\n${link}` : ""}`, { ...n, link });
  let res;
  // The address can hold a secret, so it stays out of the message.
  try { res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(10_000) }); } catch { throw new UserError("The service was not reachable"); }
  await res.body?.cancel();
  if (!res.ok) throw new UserError(`The service refused the message (status ${res.status})`);
}

async function send(channel, n) {
  for (let attempt = 1; ; attempt++) {
    try { await deliver(channel, n); update("channel", channel.id, { error: "" }); return; } catch (e) {
      if (attempt === 3) { update("channel", channel.id, { error: e.message }); return; }
      await new Promise((r) => setTimeout(r, attempt * 2000));
    }
  }
}
onNotice((n) => { for (const c of all("SELECT * FROM channel WHERE enabled = 1")) if (n.kind === "bad" || c.success) send(c, n).catch((e) => console.error("Notification:", e.message)); });

export const listChannels = () => all("SELECT id, name, kind, success, enabled, error FROM channel ORDER BY name");
/** A test message is part of saving: a channel that does not work is not saved. */
export async function saveChannel(body) {
  const kind = String(body.kind ?? ""), name = String(body.name ?? "").trim();
  if (!Object.hasOwn(kinds, kind)) throw new UserError("Choose where the messages go");
  if (!name || name.length > 60) throw new UserError("Give it a name of up to 60 characters");
  if (get("SELECT 1 FROM channel WHERE name = ?", name)) throw new UserError("This name exists");
  const config = Object.fromEntries(kinds[kind].fields.map((f) => [f, String(body[f] ?? "").trim()]));
  kinds[kind].check(config);
  const channel = { name, kind, config: seal(JSON.stringify(config)), success: body.success ? 1 : 0, enabled: 1, error: "" };
  await deliver(channel, { kind: "ok", text: "Deckhand can send messages here" });
  return insert("channel", channel);
}
export const deleteChannel = (id) => run("DELETE FROM channel WHERE id = ?", id);
export const testChannel = async (id) => { const c = get("SELECT * FROM channel WHERE id = ?", id); if (!c) throw new UserError("Not found"); await deliver(c, { kind: "ok", text: "Test message from Deckhand" }); update("channel", id, { error: "" }); };

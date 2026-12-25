// Who is asking? Sign-in attempts are counted per visitor, so nobody may choose what this says.
import dns from "node:dns/promises";
import fs from "node:fs";
import { BlockList, isIP } from "node:net";

const nearby = new BlockList();
for (const [net, bits] of [["10.0.0.0", 8], ["172.16.0.0", 12], ["192.168.0.0", 16], ["127.0.0.0", 8]]) nearby.addSubnet(net, bits);
nearby.addSubnet("fc00::", 7, "ipv6"); nearby.addAddress("::1", "ipv6");
const isNear = (a) => { const v = isIP(a); return v > 0 && nearby.check(a, v === 6 ? "ipv6" : "ipv4"); };
const plain = (a) => String(a ?? "").trim().replace(/^::ffff:(?=\d+\.)/i, "");

/** One customer gets a whole /64 of IPv6 addresses, so these count as one visitor. */
function group(a) {
  if (isIP(a) !== 6) return a;
  const [head, tail] = a.split("::").map((s) => s.split(":").filter(Boolean));
  const all = tail ? [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill("0"), ...tail] : head;
  return `${all.slice(0, 4).map((x) => Number.parseInt(x, 16).toString(16)).join(":")}::/64`;
}

/** Only our proxy is believed. It adds the address it was called from at the end; another proxy in front of it, on a private network, is passed over. */
export function visitorOf(peer, header, trusted) {
  const hops = trusted && header ? String(header).split(",").map(plain).filter(Boolean) : [];
  return group((hops.findLast((a) => !isNear(a)) ?? hops.at(-1) ?? plain(peer)).slice(0, 80));
}

let proxy = { at: 0, addresses: [] };
async function isProxy(peer) {
  if (/^127\.|^::1$/.test(peer)) return true;
  // A restarted proxy may have another address.
  if (!proxy.addresses.includes(peer) && Date.now() - proxy.at > 2000) {
    proxy = { at: Date.now(), addresses: [...await dns.lookup("deckhand-proxy", { all: true }).then((l) => l.map((x) => plain(x.address)), () => []), ...gateway()] };
  }
  return proxy.addresses.includes(peer);
}
/** The server itself, for a web server on it that passes requests to 127.0.0.1:8000. Apps have other addresses. */
function gateway() {
  try {
    const hex = /^\S+\t00000000\t([0-9A-F]{8})\t/m.exec(fs.readFileSync("/proc/net/route", "utf8"))[1];
    return [hex.match(/../g).reverse().map((h) => Number.parseInt(h, 16)).join(".")];
  } catch { return []; }
}
export const visitor = async (req) => { const peer = plain(req.socket.remoteAddress); return visitorOf(peer, req.headers["x-forwarded-for"], await isProxy(peer)); };

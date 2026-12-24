// Backups on S3 or a compatible service (R2, B2, MinIO), signed with AWS Signature Version 4.
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import { pipeline } from "node:stream/promises";
import { UserError } from "./util.js";

const hmac = (key, s) => crypto.createHmac("sha256", key).update(s).digest();
const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

export function sign({ method, host, path, headers = {}, region, key, secret, payload = "UNSIGNED-PAYLOAD", now = new Date() }) {
  const stamp = now.toISOString().replace(/[-:]|\.\d+/g, ""), day = stamp.slice(0, 8);
  const all = { ...headers, host, "x-amz-content-sha256": payload, "x-amz-date": stamp };
  const names = Object.keys(all).sort();
  const request = [method, path, "", ...names.map((n) => `${n}:${all[n]}`), "", names.join(";"), payload].join("\n");
  const scope = `${day}/${region}/s3/aws4_request`;
  const text = ["AWS4-HMAC-SHA256", stamp, scope, crypto.createHash("sha256").update(request).digest("hex")].join("\n");
  const signature = hmac(hmac(hmac(hmac(hmac(`AWS4${secret}`, day), region), "s3"), "aws4_request"), text).toString("hex");
  return { ...all, authorization: `AWS4-HMAC-SHA256 Credential=${key}/${scope},SignedHeaders=${names.join(";")},Signature=${signature}` };
}

export function cleanStorage(b) {
  const s = Object.fromEntries(["endpoint", "bucket", "region", "key", "secret"].map((k) => [k, String(b[k] ?? "").trim()]));
  let url;
  try { url = new URL(s.endpoint); } catch { throw new UserError("Enter the address of the storage, for example https://s3.eu-central-1.amazonaws.com"); }
  // Without encryption only inside this server or the local network, for example a MinIO app: http://minio:9000
  const local = !url.hostname.includes(".") || /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) throw new UserError("The address must start with https://");
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(s.bucket)) throw new UserError("The bucket name is not valid");
  if (!s.key || !s.secret) throw new UserError("Enter the access key and the secret key");
  return { ...s, endpoint: url.origin, region: s.region || "us-east-1" };
}

function request(storage, method, name, { length, headers } = {}) {
  const url = new URL(storage.endpoint), path = `/${storage.bucket}/${name.split("/").map(enc).join("/")}`;
  const signed = sign({ method, host: url.host, path, region: storage.region, key: storage.key, secret: storage.secret });
  return (url.protocol === "https:" ? https : http).request({ method, host: url.hostname, port: url.port, path, timeout: 60_000, headers: { ...signed, ...headers, ...(length === undefined ? {} : { "content-length": length }) } });
}
async function answer(req) {
  const res = await new Promise((resolve, reject) => { req.on("response", resolve).on("error", reject).on("timeout", () => req.destroy(new Error("The storage does not answer"))); });
  if (res.statusCode < 300) return res;
  let text = "";
  for await (const part of res) if (text.length < 5000) text += part;
  throw new Error(`The storage refused it: ${/<Message>([^<]+)/.exec(text)?.[1] ?? `status ${res.statusCode}`}`);
}

export async function upload(storage, name, file) {
  const { size } = await fs.promises.stat(file);
  if (size > 5e9) throw new Error("Backups over 5 GB cannot be uploaded");
  const req = request(storage, "PUT", name, { length: size }), done = answer(req);
  const [result] = await Promise.allSettled([done, pipeline(fs.createReadStream(file), req)]);
  if (result.status === "rejected") throw result.reason;
  result.value.resume();
}
export async function download(storage, name, file) {
  const req = request(storage, "GET", name);
  req.end();
  await pipeline(await answer(req), fs.createWriteStream(file, { mode: 0o600 }));
}
export async function remove(storage, name) {
  const req = request(storage, "DELETE", name);
  req.end();
  (await answer(req)).resume();
}

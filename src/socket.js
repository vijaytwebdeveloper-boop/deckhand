// Reads from Docker directly. Unlike the docker program this starts no process, so it costs no memory and almost no time.
import http from "node:http";

const socketPath = process.env.DOCKER_SOCKET || "/var/run/docker.sock";

export function dockerGet(path, { timeout = 10_000 } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get({ socketPath, path, timeout, headers: { host: "docker" } }, (res) => {
      if (res.statusCode === 200) return resolve(res);
      res.resume();
      reject(new Error(`Docker answered with status ${res.statusCode}`));
    });
    req.on("timeout", () => req.destroy(new Error("Docker does not answer"))).on("error", reject);
  });
}

/** name -> { state, status } of every app container. */
export async function containerStates() {
  const res = await dockerGet(`/containers/json?all=1&filters=${encodeURIComponent('{"label":["deckhand.app"]}')}`);
  let text = "";
  for await (const part of res.setEncoding("utf8")) text += part;
  return Object.fromEntries(JSON.parse(text).map((c) => [c.Names[0].replace(/^\//, ""), { state: c.State, status: c.Status }]));
}

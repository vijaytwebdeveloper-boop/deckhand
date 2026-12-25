// Which server a piece of work is for. Everything inside onServer() that calls docker reaches that server, over SSH when it is not this one.
import { AsyncLocalStorage } from "node:async_hooks";
import { get } from "./db.js";

const store = new AsyncLocalStorage();
/** id: 0 or null is the server the panel runs on. */
export const onServer = (id, work) => store.run(Number(id) || 0, work);
export const serverHere = () => store.getStore() ?? 0;
export function dockerEnv() {
  const id = serverHere();
  if (!id) return {};
  const s = get("SELECT * FROM server WHERE id = ?", id);
  if (!s) throw new Error("This server was removed");
  return { DOCKER_HOST: `ssh://${s.user}@${s.host}:${s.port}` };
}

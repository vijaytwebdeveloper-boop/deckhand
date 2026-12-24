// One thing at a time per app: a deployment must not replace a container that is being copied.
const queues = new Map();

export function withApp(id, work) {
  const mine = (queues.get(id) ?? Promise.resolve()).then(work);
  const settled = mine.then(() => {}, () => {});
  queues.set(id, settled);
  settled.then(() => { if (queues.get(id) === settled) queues.delete(id); });
  return mine;
}
export const locked = (id) => queues.has(id);

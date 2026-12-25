// Looks for new commits, so that a push is deployed without a webhook. Only for repositories the panel has a login for:
// a public repository of somebody else must not decide when new code runs here.
import { all, get, run, update } from "./db.js";
import { branchTip, busy, enqueue, givesWay } from "./deploy.js";

const checks = new Map(); // app id -> { at, error }
export const watched = (a) => a.type !== "image" && !!a.auto_deploy && !!(a.source_id || a.git_token);
export const lastCheck = (a) => (watched(a) ? checks.get(a.id) ?? { at: null, error: null } : null);

let looking = false;
export async function lookForPushes() {
  if (looking) return;
  looking = true;
  try {
    for (const a of all("SELECT * FROM app WHERE type <> 'image' AND auto_deploy = 1 AND stopped = 0")) if (watched(a)) await look(a);
  } finally { looking = false; }
}
async function look(a) {
  let tip;
  try { tip = await branchTip(a); } catch (e) { checks.set(a.id, { at: Date.now(), error: e.message.slice(0, 300) }); return; }
  checks.set(a.id, { at: Date.now(), error: tip ? null : `The branch ${a.branch} was not found` });
  // Settings may have changed, or a deployment may have begun, while Git answered.
  const now = get("SELECT * FROM app WHERE id = ?", a.id);
  if (!tip || !now || !watched(now) || now.stopped || now.repo !== a.repo || now.branch !== a.branch || (busy(a.id) && !givesWay(a.id)) || now.seen_sha === tip) return;
  // The first look only remembers where the branch is.
  update("app", a.id, { seen_sha: tip });
  if (now.seen_sha) enqueue(a.id, "New commit");
}
/** After a change of branch or repository, or when it is switched on: start from what is there now. */
export const forgetSeen = (id) => { checks.delete(id); run("UPDATE app SET seen_sha = '' WHERE id = ?", id); };

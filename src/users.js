// People who may sign in. admin: everything. member: works with apps. viewer: looks only, without secrets.
import { all, get, insert, run, setSetting, setting, update } from "./db.js";
import { UserError, checkPassword, hashPassword } from "./util.js";

export const ROLES = ["admin", "member", "viewer"];
// Before there were users, the panel had one password.
if (setting("password")) {
  if (!get("SELECT 1 FROM user")) insert("user", { name: "admin", role: "admin", password: setting("password"), created: Date.now() });
  run("DELETE FROM setting WHERE key = 'password'");
}

export const needsSetup = () => !get("SELECT 1 FROM user WHERE role = 'admin' AND password <> ''");
const cleanName = (s) => { const n = String(s ?? "").trim().toLowerCase(); if (!/^[a-z0-9][a-z0-9._@+-]{0,79}$/.test(n)) throw new UserError("User name: use small letters, digits and . _ @ + -"); return n; };
const cleanPassword = (s) => { const p = String(s ?? ""); if (p.length < 12 || p.length > 1000) throw new UserError("Use a password of at least 12 characters"); return hashPassword(p); };
const cleanRole = (r) => (ROLES.includes(r) ? r : (() => { throw new UserError("Choose a role"); })());

export function setUp(name, password) {
  const n = cleanName(name || "admin"), hash = cleanPassword(password), old = get("SELECT id FROM user WHERE name = ?", n);
  if (old) { update("user", old.id, { password: hash, role: "admin" }); return old.id; }
  return insert("user", { name: n, role: "admin", password: hash, created: Date.now() });
}

const NOBODY = hashPassword("nobody");
/** Takes equally long for a name that does not exist. */
export function signInAs(name, password) {
  const u = get("SELECT * FROM user WHERE name = ?", String(name || "admin").trim().toLowerCase());
  const right = checkPassword(String(password ?? "").slice(0, 1000), u?.password || NOBODY);
  return right && u?.password ? u : null;
}

export const listUsers = () => all("SELECT id, name, role, created, seen FROM user ORDER BY name");
export function addUser(b) {
  const name = cleanName(b.name);
  if (get("SELECT 1 FROM user WHERE name = ?", name)) throw new UserError("A user with this name exists");
  return insert("user", { name, role: cleanRole(b.role), password: cleanPassword(b.password), created: Date.now() });
}
const userOr = (id) => get("SELECT * FROM user WHERE id = ?", Number(id)) ?? (() => { throw new UserError("User not found"); })();
const lastAdmin = (u) => u.role === "admin" && !get("SELECT 1 FROM user WHERE role = 'admin' AND password <> '' AND id <> ?", u.id);
export function changeUser(id, b) {
  const u = userOr(id), values = {};
  if (b.role !== undefined) { values.role = cleanRole(b.role); if (values.role !== "admin" && lastAdmin(u)) throw new UserError("At least one admin must remain"); }
  if (b.password) values.password = cleanPassword(b.password);
  if (!Object.keys(values).length) return;
  update("user", u.id, values);
  // A new password or role counts at once, everywhere.
  run("DELETE FROM session WHERE user_id = ?", u.id);
}
export function deleteUser(id) {
  const u = userOr(id);
  if (lastAdmin(u)) throw new UserError("At least one admin must remain");
  run("DELETE FROM session WHERE user_id = ?", u.id);
  run("DELETE FROM user WHERE id = ?", u.id);
}
export function changeOwnPassword(user, b, keepSession) {
  if (!checkPassword(String(b.old ?? "").slice(0, 1000), user.password)) throw new UserError("The present password is not right");
  update("user", user.id, { password: cleanPassword(b.password) });
  run("DELETE FROM session WHERE user_id = ? AND id <> ?", user.id, keepSession);
}
/** From the command line, when nobody can sign in any more. */
export function resetAdmins() { run("UPDATE user SET password = '' WHERE role = 'admin'"); run("DELETE FROM session"); setSetting("reset", String(Date.now())); }

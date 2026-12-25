// Turns a failed deployment into: what went wrong, what to do, and the lines of the log that show it.
const ENV_NAME = "([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)";

/** [pattern, title, advice, page that fixes it]. The first match wins, so the specific ones come first. $1 is what the pattern caught. */
const inError = [
  [/Remote branch (\S+) not found/, "Branch $1 does not exist", "Check the branch name in Settings.", "settings"],
  [/Authentication failed|could not read Username|Repository not found|returned error: 40[134]/i, "No access to the repository", "Check the address. A private repository needs an access token that is still valid and may read its contents.", "settings"],
  [/Could not resolve host|unable to access/i, "The Git server was not reachable", "Usually temporary: deploy again. Otherwise check the repository address and the server's internet connection."],
  [/The app is not at the top of the repository\. (.+)/, "The app is in a folder of the repository", "$1", "settings"],
  [/Could not tell how to build this: (.+)/, "The kind of project was not recognised", "This panel found $1", "settings"],
  [/The proxy did not accept/, "The proxy refused the new address", "Check the Domains page of the app, and its own proxy rules in Settings.", "settings"],
  [/HTTP status (\d+) at/, "The app answers with an error (status $1)", "The app runs, but its health check page fails. The app output usually says why. If the page is not meant to answer, change the health check path.", "settings"],
  [/Health check did not pass: (?:ECONNREFUSED|no answer)/, "Nothing answers on the app's port", "The app must listen on 0.0.0.0 and on the port from Settings (it gets it as PORT). If it only starts slowly, raise the start-up time.", "settings"],
  [/pull access denied|manifest unknown|manifest for .* not found/i, "The Docker image was not found", "Check the name and tag of the image. Private images are not supported.", "settings"],
  [/toomanyrequests/i, "Docker Hub's download limit is reached", "Wait an hour, then deploy again."],
  [/Cannot connect to the Docker daemon|docker is not installed/i, "Docker is not running", "On the server run: sudo systemctl restart docker"],
  [/The panel restarted/, "The panel restarted during this deployment", "Nothing is wrong with the app. Deploy again."],
];
const inLog = [
  [/no space left on device|ENOSPC/i, "The server's disk is full", "Free some space. On the server, docker system df shows what Docker uses."],
  [/heap out of memory|ran out of memory|exit code:? 137|\bOOMKilled\b/i, "Not enough memory", "Raise the app's memory limit if it has one. If the build ran out, the server needs more memory or swap.", "settings"],
  [/npm ci. can only install|package-lock\.json.*(?:not )?in sync|ERR_PNPM_OUTDATED_LOCKFILE|lockfile would have been modified/i, "The lock file does not match package.json", "On your computer run the install command (npm install), commit the lock file and push."],
  [/ERR! 404.*?'([^']+)'|No matching version found for (\S+?)\.?$/m, "Package $1 was not found", "Check its name and version in package.json. A private package needs a token as a variable.", "env"],
  [new RegExp(`(?:Environment variable not found:|(?:[Mm]issing|[Cc]annot find|[Cc]ould not find|[Rr]equired|[Uu]ndefined|[Nn]o)\\b[^\\n]{0,40}?)\\s*["'\`]?${ENV_NAME}\\b`), "Variable $1 is missing", "Add it under Variables, then deploy again.", "env"],
  [new RegExp(`\\b${ENV_NAME}\\b["'\`]?[^\\n]{0,20}?(?:is not set|not set|is required|is missing|must be set|is undefined|is not defined|not provided)`), "Variable $1 is missing", "Add it under Variables, then deploy again.", "env"],
  [/Module not found: (?:Error: )?Can't resolve '([^']+)'|Cannot find (?:module|package) '([^']+)'/, "The code imports $1, which is not there", "Add the package to package.json, or correct the path. Linux treats capital and small letters in file names as different."],
  [/^.*(?:Type error:|error TS\d+:)\s*(.{0,140})/m, "TypeScript error", "$1"],
  [/Syntax ?Error:?\s*(.{0,140})/, "Syntax error in the code", "$1"],
  [/Missing script: "?([\w:-]+)/, "package.json has no \"$1\" script", "Add it, commit and push."],
  [/password authentication failed|Access denied for user|Authentication failed against database/i, "The database refused the password", "Check the user and password in the database address.", "env"],
  [/(?:ENOTFOUND|EAI_AGAIN)\s+([\w.-]+)/, "The app cannot find the host $1", "Check the address in the variables. Another app on this server is reached by its name in this panel.", "env"],
  [/ECONNREFUSED\s*([\w.:[\]]*)/, "The app cannot reach a service ($1)", "Often the database. Inside a container, localhost is the app itself: use the database's name in this panel as the host.", "env"],
  [/EACCES: permission denied[^\n]*?'([^']+)'/, "The app may not write to $1", "Add the folder under Persistent folders, or make it writable in the Dockerfile.", "settings"],
  [/EADDRINUSE/, "The port is used twice inside the app", "Two processes in the app listen on the same port."],
];

const clean = (s) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/\r(?!\n)/g, "\n").replace(/\r/g, "");

export function diagnose(error, log = "") {
  const message = clean(String(error ?? ""));
  const text = clean(log.slice(-200_000));
  for (const [rules, source] of [[inError, message], [inLog, text.includes(message) ? text : `${text}\n${message}`]]) {
    for (const [pattern, title, advice, page = null] of rules) {
      const m = pattern.exec(source);
      if (!m) continue;
      const caught = (m[1] ?? m[2] ?? "").trim();
      const fill = (s) => s.replace("$1", () => caught).replace(" ()", "");
      return {
        title: fill(title), advice: fill(advice), page,
        variable: title.startsWith("Variable") ? caught : null,
        lines: source === message ? tail(text) : around(source, m.index + m[0].length - 1),
      };
    }
  }
  return { title: message.split("\n")[0].slice(0, 160) || "The deployment failed", advice: "The end of the log usually shows the reason.", page: null, variable: null, lines: tail(text) };
}

function around(text, index) {
  const own = (l) => !l.startsWith("==>");
  const before = text.slice(0, index).split("\n");
  const lines = text.split("\n").filter(own);
  const at = before.filter((l, i) => i === before.length - 1 || own(l)).length - 1;
  return lines.slice(Math.max(0, at - 3), at + 7).map((l) => l.slice(0, 300)).join("\n").trim();
}
/** What the program itself said last, without this panel's own "==>" lines. */
const tail = (text) => text.split("\n").filter((l) => l.trim() && !l.startsWith("==>")).slice(-12).map((l) => l.slice(0, 300)).join("\n");

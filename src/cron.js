import { UserError } from "./util.js";

const NAMED = { "@hourly": "0 * * * *", "@daily": "0 0 * * *", "@weekly": "0 0 * * 0", "@monthly": "0 0 1 * *" };
const RANGES = [["minute", 0, 59], ["hour", 0, 23], ["day", 1, 31], ["month", 1, 12], ["weekday", 0, 7]];

/** "15 3 * * 1-5" -> five sets of numbers. */
export function parseCron(text) {
  const source = NAMED[String(text).trim()] ?? String(text).trim();
  const parts = source.split(/\s+/);
  const bad = () => { throw new UserError(`"${text}" is not a valid schedule. Example: 0 3 * * * is every day at 3:00`); };
  if (parts.length !== 5) bad();
  const sets = parts.map((part, i) => {
    const [, min, max] = RANGES[i], set = new Set();
    for (const piece of part.split(",")) {
      const m = /^(?:\*|(\d{1,2})(?:-(\d{1,2}))?)(?:\/(\d{1,2}))?$/.exec(piece);
      if (!m) bad();
      const from = m[1] === undefined ? min : Number(m[1]), step = Number(m[3] ?? 1);
      const to = m[2] !== undefined ? Number(m[2]) : m[1] === undefined || m[3] ? max : from;
      if (from < min || to > max || from > to || step < 1) bad();
      for (let n = from; n <= to; n += step) set.add(i === 4 ? n % 7 : n);
    }
    return set;
  });
  return Object.assign(sets, { source, anyDay: parts[2].startsWith("*"), anyWeekday: parts[4].startsWith("*") });
}

export function checkZone(zone) {
  try { return new Intl.DateTimeFormat("en", { timeZone: zone }).resolvedOptions().timeZone; } catch { throw new UserError(`"${zone}" is not a time zone`); }
}

const formats = new Map();
export function due(cron, date, zone) {
  if (!formats.has(zone)) formats.set(zone, new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", minute: "numeric", hour: "numeric", day: "numeric", month: "numeric", weekday: "short" }));
  const p = Object.fromEntries(formats.get(zone).formatToParts(date).map((x) => [x.type, x.value]));
  const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(p.weekday);
  const [minute, hour, day, month, week] = cron;
  if (!minute.has(+p.minute) || !hour.has(+p.hour) || !month.has(+p.month)) return false;
  // Like cron itself: when both days are given, one of them is enough.
  return cron.anyDay || cron.anyWeekday ? day.has(+p.day) && week.has(weekday) : day.has(+p.day) || week.has(weekday);
}

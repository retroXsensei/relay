/** Recognises "you are out of quota" in what `claude` and `agy` print when they fail, and works out when it ends. */

const LIMIT = [
  /\b(?:usage|session|weekly|5-hour|five[- ]hour|rate|request|token|opus|sonnet|fable) limit (?:was |has been )?(?:reached|exceeded|hit)/i,
  /\b(?:hit|reached|exceeded) your (?:[\w-]+ ){0,3}(?:limit|quota)\b/i,
  /\brate[_ -]?limit(?:ed|_error|_exceeded)\b/i,
  /\bRESOURCE_EXHAUSTED\b/,
  /\bquota (?:reached|exceeded|exhausted|will reset)\b/i,
  /\bexhausted your (?:capacity|quota)\b/i,
  /\b(?:API Error:?|HTTP|status(?: code)?:?|error:?) ?429\b/i,
  /\b429 Too Many Requests\b/i,
];
const MAX_WAIT = 8 * 24 * 3600_000; // weekly windows are the longest there are
const UNIT = { d: 86_400_000, h: 3600_000, m: 60_000, s: 1000 };
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** Milliseconds a time zone is ahead of UTC at `at`. */
function offset(at, timeZone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }).formatToParts(at).map((p) => [p.type, Number(p.value)]));
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second) - Math.floor(at / 1000) * 1000;
}

const validZone = (zone) => {
  try {
    return zone && new Intl.DateTimeFormat('en', { timeZone: zone }) ? zone : undefined;
  } catch {
    return undefined;
  }
};

/** "3:45pm", "Dec 28 at 3pm", "15:45", with an optional "(Asia/Karachi)", as the next such moment after `now`. */
function clockTime(text, now) {
  const m = text.match(/\bresets?\b[:\s]*(?:at |on )?(?:(?<month>[a-z]{3})[a-z]* (?<day>\d{1,2})(?:,| at)* )?(?<hour>\d{1,2})(?::(?<minute>\d{2}))? ?(?<half>[ap]m)?\b(?: ?\((?<zone>[\w/+-]+)\))?/i)?.groups;
  if (!m || (!m.half && !m.minute)) return null;
  const month = m.month && MONTHS.indexOf(m.month.toLowerCase());
  if (month === -1 || Number(m.hour) > 23 || Number(m.minute ?? 0) > 59) return null;
  const hour = m.half ? (Number(m.hour) % 12) + (/p/i.test(m.half) ? 12 : 0) : Number(m.hour);
  const timeZone = validZone(m.zone) ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const local = new Date(now + offset(now, timeZone)); // its UTC fields read as the wall clock in that zone
  const at = (year, mon, day) => {
    const wall = Date.UTC(year, mon, day, hour, Number(m.minute ?? 0));
    return wall - offset(wall - offset(wall, timeZone), timeZone);
  };
  const year = local.getUTCFullYear();
  if (month === undefined) {
    const today = at(year, local.getUTCMonth(), local.getUTCDate());
    return today > now ? today : at(year, local.getUTCMonth(), local.getUTCDate() + 1);
  }
  const date = at(year, month, Number(m.day));
  return date > now ? date : at(year + 1, month, Number(m.day));
}

/** "2h15m3s", "45 minutes", `retryDelay: "34s"` after a word that says it is a wait. */
function span(text, now) {
  const m = text.match(/(?:\bresets? (?:in|after)|\b(?:retry|try again)(?: again)? (?:in|after)|retry-?after|retryDelay)["':=\s]*((?:\d+(?:\.\d+)? ?(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)[ ,]*(?:and )?)+)/i);
  if (!m) return null;
  let total = 0;
  for (const [, n, unit] of m[1].matchAll(/(\d+(?:\.\d+)?) ?([dhms])/gi)) total += Number(n) * UNIT[unit.toLowerCase()];
  return total ? now + total : null;
}

/** @returns {number | null} epoch milliseconds, never in the past or implausibly far away */
export function parseReset(text, now = Date.now()) {
  const epoch = text.match(/\|(\d{10})(\d{3})?\b/);
  const at = epoch ? Number(epoch[1]) * 1000 : span(text, now) ?? clockTime(text, now);
  return at && at > now && at - now <= MAX_WAIT ? at : null;
}

/**
 * @param {string} text the error and stderr of a run that FAILED; an agent merely talking about limits must not reach this
 * @param {{ resetAt?: number | null } | null} reported what the CLI said in its own structured output
 * @returns {{ resetAt: number | null } | null} null when this was some other failure
 */
export function detectLimit(text, reported = null, now = Date.now()) {
  if (!reported && !LIMIT.some((pattern) => pattern.test(text))) return null;
  return { resetAt: reported?.resetAt > now ? reported.resetAt : parseReset(text, now) };
}

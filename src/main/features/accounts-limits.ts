import type { AccountAgent } from '@shared/features/accounts'

/**
 * Usage-limit messages of the agent CLIs, taken from the installed bundles rather than guessed:
 *
 * Claude Code 2.1.x (claude.exe):
 *   `You've hit your ${limit}${suffix}` where limit is "session limit", "weekly limit",
 *   "Opus limit", "Sonnet limit", "Fable limit", "usage limit", "limit", "monthly spend limit",
 *   "team's shared budget"…, and suffix e.g. " · resets 3pm (Asia/Saigon)" or
 *   " · resets Oct 16, 3:30pm (Europe/London)" (time is toLocaleString en-US, am/pm lowercased).
 *   Also "Usage limit reached · continuing automatically…", "Goal paused · usage limit reached…",
 *   "Paused · usage limit resets 3pm" and, from older versions, "Claude AI usage limit reached|<epoch>"
 *   and "5-hour limit reached ∙ resets 3pm".
 *   Not a limit: "You've hit your fast limit" (fast mode cools down by itself) and the
 *   "You've used 90% of your session limit" warnings.
 *
 * Codex 0.162 (codex.exe):
 *   "You’ve hit your usage limit. Upgrade to Plus to continue using Codex (…), or try again at 3:42 PM."
 *   "You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits
 *    or try again at Oct 15th, 2026 3:42 PM."   (chrono "%-I:%M %p" / "%b %-d{th}, %Y %-I:%M %p")
 *   "You’ve hit your usage limit for <model>. Switch to another model now, …"
 *   "Usage limit reached. You've reached your usage limit. …", "Your workspace is out of credits. …"
 */

// A message is only taken when it starts a terminal line (after the glyphs the TUIs put in
// front of notices), so code, diffs or prose that merely mention these words don't count.
const LINE_START = String.raw`(?:^|\n)[^\S\n]*(?:[│┃|⎿●■•✗✘⚠·▪◦!][^\S\n]*)*`
const APOS = `['’]`

const PATTERNS: Record<AccountAgent, RegExp[]> = {
  claude: [
    new RegExp(`${LINE_START}(You${APOS}ve hit your (?!fast limit)[^\\n]{0,60}?(?:limit|budget)\\b)`, 'i'),
    new RegExp(`${LINE_START}(You${APOS}ve reached your [^\\n]{0,30}?limit\\b)`, 'i'),
    new RegExp(`${LINE_START}((?:Goal paused · |Claude(?: AI)? )?usage limit reached\\b)`, 'i'),
    new RegExp(`${LINE_START}(Paused · usage limit\\b)`, 'i'),
    new RegExp(`${LINE_START}((?:\\d+-hour|weekly|opus|sonnet) limit reached\\b)`, 'i')
  ],
  codex: [
    new RegExp(`${LINE_START}(You${APOS}ve hit your usage limit\\b)`, 'i'),
    new RegExp(`${LINE_START}(Usage limit reached\\.)`, 'i'),
    new RegExp(`${LINE_START}(Your workspace is out of credits\\.)`, 'i')
  ],
  // Antigravity has no account support here, so its limits aren't watched.
  antigravity: []
}

// Cursor moves split a TUI's screen into lines; everything else of an escape sequence is noise.
// eslint-disable-next-line no-control-regex
const CURSOR_MOVE = /\x1b\[[0-9;?]*[HfABdEF]/g
// eslint-disable-next-line no-control-regex
const CURSOR_RIGHT = /\x1b\[[0-9;]*[CG]/g
// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[@-Z\\-_]/g

/** Terminal output as plain text, with cursor jumps turned into line breaks. */
export function terminalText(data: string): string {
  return data
    .replace(CURSOR_MOVE, '\n')
    .replace(CURSOR_RIGHT, ' ')
    .replace(ANSI, '')
    .replace(/\r\n?/g, '\n')
}

export interface LimitMatch {
  /** The message, from its first word, whitespace collapsed (may run into the next lines). */
  message: string
  resetsAt?: number
}

/** Ignore historical errors rendered above the most recent native resume prompt. */
export function codexContinuationOutput(lines: string[]): string {
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^\s*›\s+continue\s*$/.test(lines[i])) return lines.slice(i + 1).join('\n')
  }
  return ''
}

/** Finds a usage-limit message of `agent` in plain terminal text. */
export function detectLimit(agent: AccountAgent, text: string, now = Date.now()): LimitMatch | null {
  for (const pattern of PATTERNS[agent]) {
    const m = pattern.exec(text)
    if (!m) continue
    const start = m.index + m[0].length - m[1].length
    // Long messages wrap, and the reset time can sit on the following lines.
    const message = text.slice(start, start + 320).replace(/\s+/g, ' ').trim()
    return { message, resetsAt: parseResetTime(agent, message, now) }
  }
  return null
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']

/** When the limit in `message` resets (ms since epoch), if it says. */
export function parseResetTime(agent: AccountAgent, message: string, now = Date.now()): number | undefined {
  const epoch = /usage limit reached\|(\d{10})/i.exec(message)
  if (epoch) return Number(epoch[1]) * 1000

  const re =
    agent === 'codex'
      ? /(?:try again|resets) at\s+(?:([a-z]{3})[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s*(?:(\d{4}),?\s*)?(?:at\s+)?)?(\d{1,2}):(\d{2})\s*([ap]\.?m\.?)?/i
      : /resets\s+(?:at\s+)?(?:([a-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s*(?:(\d{4}),?\s*)?(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*([ap]\.?m\.?)(?:\s*\(([^)]+)\))?/i
  const m = re.exec(message)
  if (!m) return undefined
  const [, mon, day, year, hourText, minuteText, ampm, zone] = m
  let hour = Number(hourText)
  const minute = minuteText ? Number(minuteText) : 0
  if (ampm && (hour < 1 || hour > 12)) return undefined
  if (ampm) {
    const pm = ampm[0].toLowerCase() === 'p'
    if (hour === 12) hour = pm ? 12 : 0
    else if (pm) hour += 12
  }
  if (hour > 23 || minute > 59) return undefined
  const month = mon ? MONTHS.indexOf(mon.toLowerCase()) : -1
  if (mon && month < 0) return undefined
  const tz = validZone(zone?.trim())
  if (zone && !tz) return undefined

  const today = wallDate(now, tz)
  if (month >= 0) {
    let y = year ? Number(year) : today.year
    if (Number(day) < 1 || Number(day) > new Date(Date.UTC(y, month + 1, 0)).getUTCDate()) return undefined
    let t = zonedTime(y, month, Number(day), hour, minute, tz)
    // "Jan 2" seen in late December is next year.
    if (!year && t < now - 86_400_000) t = zonedTime(++y, month, Number(day), hour, minute, tz)
    return t
  }
  // A bare time is the next time the clock shows it.
  let t = zonedTime(today.year, today.month, today.day, hour, minute, tz)
  if (t < now - 60_000) t = zonedTime(today.year, today.month, today.day + 1, hour, minute, tz)
  return t
}

function validZone(zone: string | undefined): string | undefined {
  if (!zone) return undefined
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone })
    return zone
  } catch {
    return undefined
  }
}

interface Wall {
  year: number
  month: number
  day: number
  hour: number
  minute: number
}

/** Calendar date and clock time at instant `t` in `tz` (local time when absent). */
function wallDate(t: number, tz: string | undefined): Wall {
  if (!tz) {
    const d = new Date(t)
    return { year: d.getFullYear(), month: d.getMonth(), day: d.getDate(), hour: d.getHours(), minute: d.getMinutes() }
  }
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric'
  }).formatToParts(new Date(t))
  const get = (type: string): number => Number(parts.find((p) => p.type === type)?.value)
  return { year: get('year'), month: get('month') - 1, day: get('day'), hour: get('hour') % 24, minute: get('minute') }
}

/** Instant at which the clock in `tz` (local time when absent) shows the given date and time. */
function zonedTime(year: number, month: number, day: number, hour: number, minute: number, tz: string | undefined): number {
  if (!tz) return new Date(year, month, day, hour, minute).getTime()
  const asUtc = Date.UTC(year, month, day, hour, minute)
  const offsetAt = (t: number): number => {
    const w = wallDate(t, tz)
    return Date.UTC(w.year, w.month, w.day, w.hour, w.minute) - Math.floor(t / 60_000) * 60_000
  }
  let t = asUtc - offsetAt(asUtc)
  // Near a DST change the offset at the guess differs from the offset at the answer.
  const second = asUtc - offsetAt(t)
  if (second !== t) t = second
  return t
}

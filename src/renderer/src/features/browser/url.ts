/** Hosts a server prints when it listens on every interface; a browser cannot open them as-is. */
const WILDCARD_HOSTS = new Set(['0.0.0.0', '[::]', '[0:0:0:0:0:0:0:0]'])

/** Turns 0.0.0.0 / [::] into localhost so the address is actually reachable. */
function reachable(url: URL): URL {
  if (WILDCARD_HOSTS.has(url.hostname)) url.hostname = 'localhost'
  return url
}

/**
 * What the user typed in the address field, as a URL to load; null when it is not allowed
 * (only http, https and about:blank are). A bare `localhost:3000` or `5173` gets http://.
 */
export function normalizeInput(input: string): string | null {
  const s = input.trim()
  if (!s) return null
  if (/^about:blank$/i.test(s)) return 'about:blank'
  let candidate: string
  if (/^https?:\/\//i.test(s)) candidate = s
  else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s) || /^(javascript|data|file|about|chrome):/i.test(s)) return null
  else if (/^\d{2,5}$/.test(s)) candidate = `http://localhost:${s}`
  else if (/^(localhost|127\.|0\.0\.0\.0|\[)/i.test(s) || /^[\w.-]+\.localhost(?=[:/?#]|$)/i.test(s))
    candidate = `http://${s}`
  else if (!/\s/.test(s) && /^[\w-]+(\.[\w-]+)*\.[a-z]{2,}(?=[:/?#]|$)/i.test(s)) candidate = `https://${s}`
  else if (/^[\w.-]+:\d{1,5}(?=[/?#]|$)/.test(s)) candidate = `http://${s}`
  else return `https://www.google.com/search?q=${encodeURIComponent(s)}`
  try {
    return reachable(new URL(candidate)).href
  } catch {
    return null
  }
}

/** Address as shown in chips and tab titles: no scheme, no lone trailing slash. */
export function displayUrl(url: string): string {
  return url.replace(/^https?:\/\//, '').replace(/^([^/?#]+)\/$/, '$1')
}

export function isWebUrl(url: string): boolean {
  return /^https?:\/\//i.test(url)
}

/** Loopback hosts are interchangeable for dedupe: a server printing 127.0.0.1 and localhost is one server. */
export function serverKey(url: string): string {
  try {
    const u = new URL(url)
    return `${u.port || (u.protocol === 'https:' ? '443' : '80')}${u.pathname}${u.search}`
  } catch {
    return url
  }
}

export function portOf(url: string): string {
  try {
    const u = new URL(url)
    return u.port || (u.protocol === 'https:' ? '443' : '80')
  } catch {
    return ''
  }
}

/* ---------- dev-server URL detection in terminal output ---------- */

// Cursor moves stand for line breaks (ConPTY repaints with them instead of \r\n), and a cursor
// forward is how ConPTY writes runs of spaces; everything else is styling and is dropped.
// eslint-disable-next-line no-control-regex
const OSC = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g
// eslint-disable-next-line no-control-regex
const CSI = /\x1b\[[0-?]*[ -/]*([@-~])/g
// eslint-disable-next-line no-control-regex
const OTHER_ESC = /\x1b[@-Z\\-_]/g
// eslint-disable-next-line no-control-regex
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f]/g

export function toPlainText(raw: string): string {
  return raw
    .replace(OSC, '')
    .replace(CSI, (_m, final: string) => (final === 'C' ? ' ' : /[HfABEFd]/.test(final) ? '\n' : ''))
    .replace(OTHER_ESC, '')
    .replace(/\r/g, '\n')
    .replace(CONTROL, '')
}

// eslint-disable-next-line no-control-regex
export const UNFINISHED_ESCAPE = /\x1b(?:\[[0-?]*[ -/]*|\][^\x07\x1b]*|)$/

/** Local addresses dev servers print: localhost, 127.x, 0.0.0.0, [::1], *.localhost. */
export const LOCAL_URL =
  /https?:\/\/(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[(?:::1?|0:0:0:0:0:0:0:[01])\]|[a-z0-9-]+\.localhost)(?::\d{1,5})?(?:[/?#][\w\-.~/?#@!$&*+,;=%:]*)?/gi

/** A matched URL cleaned up for opening (sentence punctuation dropped, wildcard host made reachable). */
export function cleanDetected(match: string): string | null {
  try {
    return reachable(new URL(match.replace(/[.,;:!?]+$/, ''))).href
  } catch {
    return null
  }
}

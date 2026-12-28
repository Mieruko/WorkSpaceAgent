import type { ChangeSet } from '@shared/features/tasks'
import { freshnessLabel, MISSING_TEXT, shortId, sourceText, totals, type Against, type Freshness } from './evidence'

export interface HandoffReport {
  title: string
  goal: string
  status: string
  against?: Against
  /** Project folder; its absolute path is removed from the report. */
  root: string
  changes?: ChangeSet
  scope?: 'all' | 'files'
  criteria: { text: string; met: boolean; evidence?: string }[]
  checks: { command: string; passed: boolean }[]
  checksFreshness: Freshness
  checksError?: string
  /** Only shown when the task can have an independent review. */
  review?: { by?: string; verdict: string; freshness: Freshness }
  decision?: { by: string; at: number; reason: string; gitCommit?: string }
  limitations: string[]
  next: string[]
}

const SECRET = '[secret removed]'
const PATH = '[local path]'
const ACCOUNT = '[account]'

const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const SECRET_NAME = '(?:(?:api|access|account|shared|master|subscription|private|secret|signing|encryption|license|ssh)[ _-]?key|token|secret|passw(?:or)?d|passwd|pwd|passphrase|credentials?|auth|mật khẩu|kh(?:óa|oá) (?:api|bí mật|truy cập))'
const KNOWN_KEYS = [
  /\b(?:sk|pk|rk|whsec|gsk|hf|npm|r8|figd|lin_api|dop_v1|shp(?:at|ca|pa|ss)|gh[pousr]|github_pat|GOCSPX|pypi|ATATT3|tvly)[-_][\w-]{10,}/g,
  /\bgl(?:pat|dt|rt|ptt|oas)-[\w-]{10,}/g, /\bxox[abeoprs]-[\w-]{10,}/g, /\bA[KS]IA[0-9A-Z]{16}\b/g, /\bAIza[\w-]{30,}/g,
  /\bya29\.[\w-]{10,}/g, /\bSG\.[\w-]{10,}\.[\w-]{10,}/g, /(?<![\w-])eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*/g,
  // Random-looking text: long, with both letter cases and several digits. Hashes and UUIDs are lower case.
  /(?<![\w-])(?=[\w-]*[a-z])(?=[\w-]*[A-Z])(?=(?:[\w-]*\d){3})[\w-]{32,}/g
]
const raw = String.raw
/** Escaped quotes stay inside the value. The second forms are for a last backslash that belongs to a Windows folder. */
const STRING = raw`"(?:[^"\\\n]|\\.)*"|"[^"\n]*"|'(?:[^'\\\n]|\\.|'')*'|'[^'\n]*'|\`[^\`\n]*\``
/** A quoted value, or the indented lines after `key: |` in YAML. */
const QUOTED = raw`${STRING}|[|>][-+\d]*[ \t]*(?:#[^\n]*)?(?:\n[ \t]*(?=\n)|\n[ \t]+\S[^\n]*)+`
/** Marks around a name, for example in JSON or in `**Token:** x`. */
const MARKS = raw`["'\x60*]{0,3}[ \t]*`

/** Folders below a personal folder start with a person's name, which may contain spaces. */
const HOME = raw`(?:Users|home|Volumes|media|Documents and Settings)[\\/]+[^\\/:*?"<>|\r\n\`]+[\\/]`
/** Folders at the top of a disk whose next folder is often a person. Inside a project the names are ordinary. */
const SHARED = raw`(?:data|srv|export|scratch|nfs|workspaces?)/[^\\/:*?"<>|\r\n\`]+/`
const UNIX = '(?:Users|home|root|tmp|var|private|opt|etc|mnt|media|Volumes|usr|data|srv|export|scratch|nfs|workspaces?|Applications)'
/** First folders of a path or address inside a project, as in "/src/app.ts" or "/assets/logo.png". */
const INSIDE = '(?:src|tests?|scripts|docs|lib|app|packages|public|site|static|assets|images?|api|dist|out|build|node_modules)/'
const END = raw`[^\s"'\`<>|),;]*`
// Names further down may contain spaces and "(1)" too. The path ends at a word with a dot, as in `/home/a/b.ts to src/c.ts`,
// and before "to src/c.ts" or "and src/c.ts".
const NEXT = raw`(?:(?:to|into|from|then|as|sang|vào|từ|tới|đến|thành|rồi) [^\s\\/]*[\\/.]|(?:and|or|with|in|và|hoặc|với|trong) (?:\.{1,2}|src|tests?|scripts|docs|lib|app|packages|public|site)[\\/])`
const PART = raw`(?:[^\s.\\/:*?"<>|\`,;()]|\([^()\n\\/]*\))`
/** The dot in "Memo.2026 plan.md" or "Memo.v2 plan.md" does not start a file type: those are short, or in this list. */
const STEM = raw`(?:\.(?!(?!v\d)(?:[a-z][a-z0-9]{0,3}|swift|scala|ipynb|gradle|properties|markdown|sqlite|astro|svelte|jsonc|jsonl)(?![\w-]))[\w-]+)*`
const WORD = raw`(?:(?!${NEXT})${PART}+${STEM} )`
const FOLDERS = raw`(?:${WORD}{0,4}(?:[^\s\\/:*?"<>|\`,;()]|\([^()\n\\/]*\))+[\\/]+)*`
/** A long file name goes on, but only with words that a sentence around it would hardly have. */
const MORE = raw`(?:(?!(?:an?|the|and|or|but|then|so|not|to|of|in|on|at|for|with|from|by|as|when|that|which|is|are|was|were|it|và|hoặc|rồi|nhưng|là|của|cho|trong|với|từ|để|khi|được|thì) )${WORD})`
const SPACED_FILE = raw`${WORD}{1,4}${MORE}{0,6}${PART}*\.[a-z0-9]{1,6}(?!\w)`
const FILE = `(?:${SPACED_FILE}|${END})`
const WINDOWS_FILE = raw`(?:${SPACED_FILE}|[^\s\\/:*?"<>|\`),;]*)`
const BACKSLASHED = raw`(?:(?:(?! ${NEXT})[^\\/:*?"<>|\r\n\`])+\\+)*`
const LOCAL_PATHS = [
  // A quoted path may contain spaces anywhere.
  raw`(["'\`])(?:[a-z]:[\\/]|\\\\|//wsl|~[\\/]|file:|/${UNIX}/)[^"'\`\n]*\1`,
  raw`(["'\`])/(?!${INSIDE})(?:[^"'\`\n/]+/){2,}[^"'\`\n/]*\.[a-z]\w{0,11}\1`,
  raw`\bfile:/+(?:[a-z]:/+)?(?:(?:${HOME}|${SHARED})${FOLDERS}${FILE}|${END})`,
  raw`(?<![a-z])[a-z]:[\\/]+${HOME}${BACKSLASHED}${FOLDERS}${FILE}`,
  raw`(?<![a-z])[a-z]:\\+${BACKSLASHED}${WINDOWS_FILE}`,
  raw`(?<![a-z])[a-z]:/+(?![/\s])${FOLDERS}${FILE}`,
  raw`(?<!\\)\\\\+[\w.$-]+\\+${BACKSLASHED}${WINDOWS_FILE}`,
  raw`(?<![\w:/])//wsl(?:\.localhost|\$)/[^/\s]+/+(?:(?:${HOME}|${SHARED})${FOLDERS}${FILE}|${END})`,
  raw`(?<![\w.:/<>-])/(?:[\w.-]+/)*${HOME}${FOLDERS}${FILE}`,
  raw`(?<![\w.:/<>-])/${SHARED}${FOLDERS}${FILE}`,
  raw`(?<![\w.:/<>-])(?:~|/mnt)[\\/]+${FOLDERS}${FILE}`,
  raw`(?<![\w.:/<>-])/${UNIX}/${END}`,
  // Any other folder, when the path names a file.
  raw`(?<![\w.:/<>@+-])/(?!${INSIDE})(?:[\w.@+-]+/){2,}[\w.@+-]*\.[a-z]\w{0,11}(?!\w)`
].map((pattern) => new RegExp(pattern, 'gi'))

const CREDENTIALS = [
  new RegExp(raw`(?<![\w-])(--?[\w-]*${SECRET_NAME})(\s+|=)(${QUOTED}|["'\`]?[^\s"'\`]*[^\s"'\`,;])`, 'gi'),
  new RegExp(raw`((?:passphrase|(?:seed|recovery) phrase)${MARKS}[=:]\**[ \t]*)()[^\n]+`, 'gi'),
  new RegExp(raw`(?<![\w-])([\w-]*${SECRET_NAME})(${MARKS}[=:]\**\s*)(${QUOTED}|["'\`]?[^\s"'\`]*[^\s"'\`,;])`, 'gi')
]
/** "Primary key: use the id" is a sentence, so other keys are told by their value: padded, a long hex number, or mixed letters with a digit. */
const OTHER_KEY = new RegExp(raw`((?<![\w-])[\w-]*key${MARKS}[=:]\**\s*["'\`]?)([\w+/-]{8,}={0,2})(?![\w.(])`, 'gi')
/** In a link, also when it is part of JSON (`\u0026`, `\u002B`, `\/`) or HTML (`&amp;`), and as a JSON field of its own. */
const SIGNATURES = [
  /((?:^|[?&;=\s]|\\u0026)(?:[\w-]*-)?sig(?:nature)?=)(?:[^\s&"'`<>;\\]|\\(?:\/|u(?!0026)[\da-f]{4}))+/gi,
  /("sig(?:nature)?"\s*:\s*)"(?:[^"\\\n]|\\.)*"/gi
]

function hideKey(all: string, name: string, value: string, at: number, text: string): string {
  if (/\w\s*=\s*$/.test(name) && /\b(?:const|let|var) $/.test(text.slice(Math.max(0, at - 8), at))) return all
  const random = value.endsWith('=') || /^[\da-f]{32,}$/i.test(value) ||
    (value.length >= 12 && /[a-z]/.test(value) && /[A-Z]/.test(value) && /\d/.test(value))
  return random ? name + SECRET : all
}
const HEADER = new RegExp(raw`((?:^|\s)(?:-H|--header)(?:\s+|=))(?:${STRING}|\S+)`, 'g')
/** A file of the project after a colon, as in "Project login: src/login.ts". */
const PROJECT_FILE = /^(?:\.{1,2}\/)*(?:src|tests?|scripts|docs|lib|app|packages|public|site)\/[\w@./-]*\.[a-z]{1,5}[.:]?$/i
/** "Fix auth: keep the button" is a sentence. Only these words, because any other one could be the value. */
const SENTENCE = /^(?:add|allow|check|do|fix|handle|hide|keep|make|move|no|not|remove|show|support|the|update|use|when)$/i

const hideSecret = (all: string, name: string, sign: string, value: string): string =>
  PROJECT_FILE.test(value) || (/^auth$/i.test(name) && / $/.test(sign) && SENTENCE.test(value)) ? all : `${name}${sign}${SECRET}`

const ACCOUNT_NAME = '(?:account|user(?:[ _-]?name)?|login|e-?mail|org(?:ani[sz]ation)?|profile|tài khoản|tên đăng nhập)'
const ACCOUNT_FLAG = new RegExp(raw`((?:^|\s)--?${ACCOUNT_NAME}(?:[-_](?:id|name|email))?(?:\s+|=))(?![-[])(?:${QUOTED}|[^\s"',;\`]+)`, 'gi')
/** `name: value` or `name = value`. The value is quoted, up to ten words with nothing after them, or one word of a longer text. */
const ACCOUNT_FIELD = new RegExp(raw`(?<![\w-])((?:\w[\w-]*)?(${ACCOUNT_NAME})([ _-]?(?:id|name|email|address))?${MARKS}([=:])(?![=>])\**)([ \t]*)`
  + raw`(?:(${QUOTED})|([^\s"',;\`(=:]+(?: [^\s"',;\`(=:]+){0,9})(?=[ \t]*(?:$|[,;|·•*])|[ \t]+(?:\(|[-–—] ))|([^\s"',;\`]+))`, 'gim')
/** Compounds that start a sentence, as in "Login: sign-in with a key" or "Profile: read-only mode is wrong". */
const COMPOUND = /^(?:sign|log|auto|multi|non|pre|re|two|single|double|read|write|first|last|full|high|low|long|short|up|out|in|on|off|built|per|cross|end|left|right|top|drop|side|well|self|all|opt|follow|set|drag|copy|key|real|client|server|user)-|-(?:only|based|in|out|up|level|side|wide|free|time)$/i
const NOT_A_NAME = /^(?:null|undefined|true|false|none|string|number|boolean|unknown|any|void|[\w.]*\(.*)$/i

/** Tells an account name from code and from prose such as "The user: can sign in". */
function hideAccount(all: string, label: string, name: string, kind: string | undefined, sign: string, gap: string, quoted: string | undefined, words: string | undefined, word: string | undefined, at: number, text: string): string {
  const line = text.slice(text.lastIndexOf('\n', at - 1) + 1, at)
  // A field of its own, as in "- Account: Studio". "User: can sign in" is more often a story.
  const field = !!kind || !/^(?:user|org)/i.test(name) || /name$/i.test(name)
  const alone = field && /(?:^|: )[\s>*_#-]*$/.test(line)
  // Only an unmarked "user: "…"" can be a quoted sentence. JSON keys, YAML blocks and fields hold a value of any length.
  if (quoted) return sign === ':' && !alone && !/["'\x60*]/.test(label) && /^["'\x60]/.test(quoted) && !kind && quoted.split(' ').length > 4
    ? all : `${label}${gap}${ACCOUNT}`
  const value = (words ?? word)!.split(' ')
  if (PROJECT_FILE.test(value[0])) return all
  if (NOT_A_NAME.test(value[0]) || (sign === '=' && /\b(?:const|let|var) $/.test(line))) return all
  const named = value.every((part) => /^[\p{Lu}\d]/u.test(part))
  // A longer value is a name when most words are capitals. "Account: the page shows the wrong name" is a sentence.
  const capitals = value.filter((part) => /^[\p{Lu}\d]/u.test(part)).length
  if (words && (value.length === 1 || named || (sign === ':' && alone && !COMPOUND.test(value[0]) && (value.length < 5 || capitals * 2 > value.length)))) return `${label}${gap}${ACCOUNT}`
  const id = value[0].length > 3 && /\p{L}/u.test(value[0]) && (/[\d_@]/.test(value[0]) ||
    (alone && /\p{L}-\p{L}/u.test(value[0]) && !COMPOUND.test(value[0])))
  return sign === '=' || kind || !gap || id ? [`${label}${gap}${ACCOUNT}`, ...value.slice(1)].join(' ') : all
}

/** Removes credentials, account names and this computer's paths from text people paste elsewhere. */
export function redact(text: string, root = ''): string {
  let out = text.replace(/\r\n?/g, '\n')
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, SECRET)
    .replace(/:\/\/[^\s/@:]*:[^\s/@]+@/g, `://${SECRET}@`)
    .replace(/:\/\/(?!git@)[^\s/@:"'`]+@/g, `://${ACCOUNT}@`)
    .replace(HEADER, `$1${SECRET}`)
    .replace(/\b((?:set-)?cookie|(?:proxy-)?authorization)(["']?\s*:\s*)[^\n]+/gi, `$1$2${SECRET}`)
    .replace(CREDENTIALS[0], `$1$2${SECRET}`)
    .replace(/(\s(?:-u|--user|--proxy-user)(?:\s+|=))["']?[^\s"':]+:[^\s"']+["']?/g, `$1${SECRET}`)
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9+/._~=-]{8,}/gi, `$1 ${SECRET}`)
    .replace(CREDENTIALS[1], `$1$2${SECRET}`)
    .replace(CREDENTIALS[2], hideSecret)
    .replace(OTHER_KEY, hideKey)
    .replace(SIGNATURES[0], `$1${SECRET}`)
    .replace(SIGNATURES[1], `$1${SECRET}`)
    .replace(ACCOUNT_FLAG, `$1${ACCOUNT}`)
    .replace(ACCOUNT_FIELD, hideAccount)
  for (const key of KNOWN_KEYS) out = out.replace(key, SECRET)
  out = out.replace(/(?<![\w.+-]|:\/\/(?=git@))(?!git@[\w.-]+:[\w/])[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, ACCOUNT)
  const trimmed = root.replace(/[\\/]+$/, '')
  if (trimmed) {
    const pattern = trimmed.split(/[\\/]+/).map(escaped).join('[\\\\/]+')
    out = out.replace(new RegExp(`${pattern}(?=$|[\\\\/\\s"'\`),;:.])`, /^[a-z]:/i.test(trimmed) ? 'gi' : 'g'), '<project>')
  }
  for (const path of LOCAL_PATHS) out = out.replace(path, PATH)
  return out
}

// Names that say what a check does and cannot hold a value someone typed.
const SAFE_WORD = /^(?:run|run-script|test|tests|build|check|checks|lint|typecheck|type-check|types|format|fmt|clippy|vet|diff|exec|verify|ci|e2e|unit|integration|coverage|validate|compile|tsc|tsx|eslint|prettier|vitest|jest|mocha|playwright|cypress|pytest|ruff|mypy|electron-builder)(?::[a-z-]{1,20}){0,2}$/i

// Any other first word could be a value that ended up there, for example after a line continuation.
const PROGRAMS = /^(?:npm|npx|pnpm|yarn|bun|node|deno|git|tsc|tsx|eslint|prettier|vitest|jest|mocha|playwright|cypress|python3?|py|pytest|tox|ruff|mypy|cargo|go|dotnet|make|cmake|ctest|mvn|gradlew?|composer|phpunit|bundle|rake|rspec|swift|xcodebuild|docker|pwsh|powershell|bash|sh|cmd)(?:\.(?:exe|cmd|bat|ps1))?$/i

/** Which check ran, without its arguments: those can hold tokens, account names and paths in any form. */
export function checkLabel(command: string): string {
  const parts: string[][] = [[]]
  for (const token of command.match(/&&|\|\||[;|\n]|"[^"]*"|'[^']*'|[^\s"';|&]+|&/g) ?? []) {
    if (/^(?:&&|\|\||[;|\n])$/.test(token)) parts.push([])
    else parts.at(-1)!.push(token)
  }
  const labels = parts.filter((words) => words.length).map((words) => {
    const program = PROGRAMS.test(words[0]) ? words[0] : 'custom command'
    const end = words.findIndex((word, i) => i > 0 && !SAFE_WORD.test(word))
    return [program, ...words.slice(1, end < 0 ? undefined : end), ...(end < 0 ? [] : ['…'])].join(' ')
  })
  return labels.join(' && ') || 'check'
}

/** Every text of the report on its own, while its line ends still show where a value stops. */
function cleaned<T>(value: T, root: string): T {
  if (typeof value === 'string') return redact(value, root) as T
  if (Array.isArray(value)) return value.map((item) => cleaned(item, root)) as T
  return value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cleaned(item, root)])) as T : value
}

const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim()
/** A code span that survives backticks in file names and commands. */
function code(text: string): string {
  const value = oneLine(text)
  const fence = '`'.repeat(Math.max(0, ...(value.match(/`+/g) ?? []).map((run) => run.length)) + 1)
  return fence.length > 1 ? `${fence} ${value} ${fence}` : `\`${value}\``
}
const list = (items: string[], empty: string): string => items.length ? items.map((item) => `- ${oneLine(item)}`).join('\n') : empty

/** Markdown for the person or agent taking over. Built from recorded facts: no terminal output, transcripts or accounts. */
export function handoffMarkdown(input: HandoffReport): string {
  const report = cleaned(input, input.root)
  const { changes, criteria } = report
  const { checks } = input
  const sum = changes && totals(changes)
  const listed = changes?.files.slice(0, 200) ?? []
  const count = changes ? changes.files.length + changes.omitted : 0
  const missing = criteria.filter((item) => !item.met).length
  const sections = [
    `# ${oneLine(report.title)}`,
    `**Status:** ${oneLine(report.status)}`,
    `## Goal\n\n${report.goal.trim() || 'No goal recorded.'}`,
    `## Changes\n\n${!changes ? 'Changes were not read for this report.' : changes.missing ? MISSING_TEXT[changes.missing] : [
      sourceText(changes, report.scope),
      '',
      `- Compared with Git commit ${code(shortId(changes.base))}`,
      ...(changes.revision ? [`- File snapshot ${code(shortId(changes.revision))} (fingerprint of the files, not a Git commit)`] : []),
      `- ${count} file${count === 1 ? '' : 's'}, ${changes.omitted ? 'at least ' : ''}+${sum!.added} −${sum!.removed}${sum!.uncounted ? ` (${sum!.uncounted} without a line count)` : ''}`,
      ...(listed.length ? ['', ...listed.map((file) =>
        `- ${code(file.path)} · ${file.status}${file.from ? ` from ${code(file.from)}` : ''}${file.outside ? ' · linked from outside the project, not reviewed' : file.binary ? ' · binary' : file.added === undefined ? '' : ` · +${file.added} −${file.removed}`}`)] : []),
      ...(count > listed.length ? [`- …and ${count - listed.length} more files not listed here`] : [])
    ].join('\n')}`,
    `## Acceptance criteria\n\n${criteria.length ? `${missing ? `${missing} of ${criteria.length} still need evidence.` : 'Every criterion has recorded evidence.'}\n\n${criteria.map((item) =>
      `- [${item.met ? 'x' : ' '}] ${oneLine(item.text)}${item.evidence ? `\n  - Evidence: ${oneLine(item.evidence)}` : ''}`).join('\n')}` : 'No criteria recorded.'}`,
    `## Checks\n\n${checks.length ? `${freshnessLabel(report.checksFreshness, report.against)}\n\n${checks.map((check) => `- ${check.passed ? 'Passed' : 'Failed'} · ${code(checkLabel(check.command))}`).join('\n')}` : 'No automatic check results.'}${report.checksError ? `\n\n${oneLine(report.checksError)}` : ''}`,
    ...(report.review ? [`## Independent review\n\n${oneLine(report.review.verdict)}${report.review.by ? ` by ${oneLine(report.review.by)}` : ''} · ${freshnessLabel(report.review.freshness, report.against)}`] : []),
    ...(report.decision ? [`## Lead decision\n\n${oneLine(report.decision.reason)}\n\n- By ${oneLine(report.decision.by)}, ${new Date(report.decision.at).toISOString()}${report.decision.gitCommit ? `\n- Merged as Git commit ${code(shortId(report.decision.gitCommit))}` : ''}`] : []),
    `## Known limits\n\n${list(report.limitations, 'None recorded.')}`,
    `## Next steps\n\n${list(report.next, 'None recorded.')}`
  ]
  return `${sections.join('\n\n')}\n`
}

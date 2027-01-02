import { isModelAgent, type ModelAgent } from '../../shared/types'
import type { AgentKind, AgentStatus } from '@shared/types'
import type { ComposerState } from './prompt-evidence'
import type { Terminal } from '@xterm/headless'

/**
 * ready: the CLI shows its input box, so a pasted prompt lands there.
 * dialog: it is asking something first (e.g. whether to trust the folder); Enter would answer it,
 *         and for Claude Code the default answer is "No, exit".
 * loading: anything else, e.g. the shell banner while the CLI starts.
 */
export type ScreenState = 'ready' | 'dialog' | 'loading'

// Captured from claude 2.1.x, codex 0.162 and agy 1.3.5 (see delegate-ready.test.ts).
// Codex's update prompt ("1. Update now … enter continue · esc skip") swallows a pasted task just like folder trust.
const DIALOG = [/trust this folder/i, /do you trust/i, /enter to confirm/i, /enter confirm/i, /enter continue/i, /skip until next version/i]

// Approval prompts of Claude Code, Codex and Antigravity, plus generic shell confirmations.
// Kept specific: TUIs repaint their whole screen, so loose words like "permission" show up
// in banners and status lines all the time.
export const WAITING_PATTERNS = [
  /do you want to (proceed|make|create|run|allow)/i,
  /would you like to (run|proceed|make|apply)/i,
  /yes, (proceed|allow)/i,
  /allow (execution|once|always|this)/i,
  /❯\s*1\.\s*yes/i,
  /\(y\/n\)|\[y\/n\]/i,
  /press enter to (continue|confirm)/i
]

const READY: Record<ModelAgent, RegExp> = {
  // The input row sits right under a horizontal rule; the trust dialog's "❯ No, exit" does not.
  claude: /^─{10,}\s*\n❯(?:[ \u00a0]|$)/m,
  // Codex hides the shortcuts hint in narrow panes and may show only the model footer.
  codex: /^› (?:Ask Codex to do anything[ \t]*$|.*[\s\S]*\? for shortcuts)/m,
  antigravity: /^─{10,}\s*\n> ?.*\n─{10,}[\s\S]*\? for shortcuts/m
}

/**
 * A long paste collapses into a placeholder in the CLI's input box until it is submitted:
 * "[Pasted Content 5847 chars]" in Codex, "[Pasted text #1 +40 lines]" in Claude Code. Once submitted the
 * history shows the full text instead, so a placeholder near the bottom of the screen means the Enter was lost.
 */
export function pasteUnsent(screen: string): boolean {
  const tail = screen.split('\n').filter((l) => l.trim()).slice(-8).join('\n')
  return /\[Pasted (Content \d+ chars|text #\d+[^\]]*)\]/.test(tail)
}

/** Lines that start a CLI's input box: Codex "›", Claude Code "❯", Antigravity ">". History entries use the same marker, so the last one is the input. */
const INPUT_ROW = /^[›❯>](\s|$)/

/**
 * Whether `text` still sits unsent in the CLI's input box. Besides the collapsed-paste placeholder, a paste short
 * enough to be shown inline (or typed in key by key, as Codex does on Windows) leaves its own last characters
 * below the last input marker. Whitespace and box borders are ignored so wrapping does not matter.
 */
export function inputUnsent(screen: string, text: string): boolean {
  if (pasteUnsent(screen)) return true
  const squash = (s: string): string => s.replace(/[\s│┃|]+/g, '')
  const tail = squash(text).slice(-24)
  if (!tail) return false
  const lines = screen.split('\n')
  let start = -1
  for (let i = lines.length - 1; i >= 0; i--) {
    if (INPUT_ROW.test(lines[i])) {
      start = i
      break
    }
  }
  if (start < 0) return false
  return squash(lines.slice(start).join('\n').replace(/^[›❯>]/, '')).includes(tail)
}

const MARKER = { codex: '›', claude: '❯', antigravity: '>' }
const DIVIDER = /^─{10,}$/
/** Claude and Codex draw their own rules from the first column and indent every further line of a draft, so a rule typed into one differs. */
const isRule = (agent: ModelAgent, line = ''): boolean => DIVIDER.test(agent === 'antigravity' ? line.trim() : line.trimEnd())
const CODEX_MODEL = /^gpt-[\w.-]+(?: [a-z]+)? (?:none|minimal|low|medium|high|xhigh|max)(?: fast)? · (?:[a-z]:\S|\\\\|\/|~(?:[\\/]|$)|\.{1,2}[\\/])/i
const SHORTCUTS = /^(?:← for agents(?: · )?)?\? for shortcuts(?:\s{2,}.*| · .*)?$|^← for agents$/i
const CODEX_STATUS = /^(?:(?:\d+% context left|⚠ \d+ warnings?)(?: · .*)?|⚠ (?:5h|weekly) limit: (?:100|\d?\d)% left)$/i

type DimRange = (start: number, end: number, skipMarker?: boolean) => boolean

/** A draft may itself contain dividers, status lines and model names. Strip only a contiguous footer. */
function composerEnd(agent: ModelAgent, lines: string[], start: number, dim?: DimRange): number {
  if (agent === 'claude' || agent === 'antigravity') {
    // The status line below the input box is user-configurable.
    for (let i = lines.length - 1; i > start; i--) {
      if (isRule(agent, lines[i])) return i
    }
  }
  if (agent === 'codex') {
    // Since 0.180 the input stands between two rules. Whatever is below the second one is the footer of that version.
    const rule = lines.findIndex((line, i) => i > start && isRule(agent, line))
    if (rule >= 0) return rule
  }
  let end = lines.length
  while (end > start + 1) {
    const line = lines[end - 1].trim()
    if (!line || DIVIDER.test(line) || SHORTCUTS.test(line) ||
      (agent === 'codex' && (CODEX_MODEL.test(line) || CODEX_STATUS.test(line)))) {
      end--
      continue
    }
    // An unfamiliar faint status block needs a blank separator from the draft.
    let first = end
    while (first > start + 1 && lines[first - 1].trim() && dim?.(first - 1, first)) first--
    if (first === end || first <= start + 1 || lines[first - 1].trim()) break
    end = first - 1
  }
  return end
}
const PASTE_LABEL = /^\[Pasted (?:Content \d+ chars|text #\d+[^[\]]*)\]$/i

export function asksForApproval(text: string): boolean {
  return showsDialog(text) || WAITING_PATTERNS.some(pattern => pattern.test(text))
}

/**
 * A Codex menu that is no approval, e.g. "Usage limit reached · Request increase? · 1. Yes (y)": Enter would ask the
 * workspace owner for more credits. Nothing may be pasted, but the pane is not 'waiting' either: automatic account
 * switching, which takes the pane out of it, leaves a waiting pane alone.
 */
export function plainMenu(agent: AgentKind, screen: string): boolean {
  return agent === 'codex' && /(?:^|\n)[ \t]*enter select · esc back\s*$/i.test(screen)
}

const OPTION = /^\s*(?:[›❯>]\s+)?\d+\.\s+/
/** Without an account a prompt is lost: the CLI answers that somebody has to log in. */
const SIGN_IN = /\b(?:run \/login|not logged in|select login method|paste code here)\b/i

/** The last line below an input box that is in use. The user's own status line stands above it and can hold anything. */
export const CLAUDE_FOOTER = /^\s*(?:⏵⏵|\? for shortcuts|shift\+tab|plan mode on)/i

/** Claude asks something below an input box it drew earlier. Its footers have neither a login request nor numbered choices. */
const asksBelow = (lines: string[]): boolean => lines.some(line => SIGN_IN.test(line)) ||
  (lines.filter(line => OPTION.test(line)).length > 1 && !CLAUDE_FOOTER.test(lines.filter(line => line.trim()).at(-1) ?? ''))

/** Claude normally indents the rest of a draft, an answer or a to-do list. */
const belongsAbove = (line: string): boolean => !line.trim() || line.startsWith('  ')

/**
 * A pasted terminal frame can have unindented text between two markers. Check where that block begins before
 * treating its last marker as a real input. Keep the nearest standalone row for the running turn's spinner.
 * A reply or a new welcome banner separates the input from a previous frame still in scrollback.
 */
function lineAbove(lines: string[], start: number, above: () => string[]) {
  const inspect = (rows: string[], end: number) => {
    let line = end
    while (line >= 0 && belongsAbove(rows[line])) line--
    let first = line
    while (first >= 0) {
      const row = rows[first]
      if (!row.trim() || row.startsWith(MARKER.claude) || isRule('claude', row)) break
      if (/^[●•⎿](?:\s|$)|^\s*Claude Code v\d/.test(row)) break
      first--
    }
    return { rows, line, first }
  }
  const visible = inspect(lines, start - 2)
  if (visible.first > 0) return visible
  const kept = above()
  return kept.length ? inspect([...kept, ...lines], kept.length + start - 2) : visible
}

/** Two distinct input boxes never share one rule. The second marker could be part of the first draft. */
function insideDraft({ rows, first }: ReturnType<typeof lineAbove>): boolean {
  return first >= 0 && rows[first].startsWith(MARKER.claude) && (first === 0 || isRule('claude', rows[first - 1]))
}

const INTERRUPT = /\besc\s+to\s+interrupt\b/i
const SPINNER = /^ ?[·✢✳✶✻✽*]\s+\S.*(?:…|\.{3}|\besc\s+to\s+interrupt\b)/i

/**
 * Claude keeps the line of a running turn right above the input box, with nothing but indented tips and to-dos between,
 * and erases it when the turn ends. A line that no longer moves is still one. An answer that quotes it is indented.
 */
function claudeWorks({ rows, line }: ReturnType<typeof lineAbove>, below: string[]): boolean {
  return (line >= 0 && SPINNER.test(rows[line])) || below.some(text => INTERRUPT.test(text))
}

/** Moving the selection leaves some of the choices above the marker. Only inspect its contiguous block. */
function menuAt(lines: string[], marker: number, boxed: boolean): boolean {
  const numbered = OPTION.test(lines[marker])
  if (!numbered) {
    // Unnumbered trust menus have another indented choice right beside the selected one.
    if (boxed || ![lines[marker - 1], lines[marker + 1]].some(line => /^\s{2,}\S/.test(line ?? ''))) return false
  }
  let from = marker
  let to = marker + 1
  while (from > 0 && lines[from - 1].trim()) from--
  while (to < lines.length && lines[to].trim()) to++
  const block = lines.slice(from, to)
  if (!numbered) return asksForApproval(block.join('\n'))
  // A numbered list inside an input box can be a draft. Require an actual yes/no option there.
  const options = block.filter(line => OPTION.test(line))
  return options.length > 1 && (!boxed || options.some(line => /^(?:yes|no)\b/i.test(line.replace(OPTION, ''))))
}

/** A transcript entry may have the same marker. Only the last input and its own footer count. */
function readComposer(agent: ModelAgent, lines: string[], dim?: DimRange, above: () => string[] = () => []): ComposerState {
  const recent = lines.filter(line => line.trim()).slice(-15).join('\n')
  if (/^PS(?: [^\n]*)?>\s*$/i.test(recent.split('\n').at(-1) ?? '')) return { kind: 'unknown' }
  if (plainMenu(agent, recent)) return { kind: 'dialog' }
  let start = lines.length - 1
  while (start >= 0 && !(lines[start].startsWith(MARKER[agent]) && INPUT_ROW.test(lines[start]))) {
    // Claude indents menu markers one column. The input itself starts at column zero and the rest of a draft at two, so
    // this is a menu whatever is drawn around it.
    if (agent === 'claude' && /^ ❯[ \u00a0]/.test(lines[start]) && menuAt(lines, start, false)) return { kind: 'dialog' }
    start--
  }
  if (start < 0) return { kind: asksForApproval(recent) ? 'dialog' : 'unknown' }
  // Claude Code on Windows also uses a non-breaking space between ❯ and the draft.
  const parts = [lines[start].slice(1).replace(/^[ \u00a0]/, '')]
  const end = composerEnd(agent, lines, start, dim)
  // Questions above the input belong to history. A complete input can quote a dialog verbatim.
  const boxed = agent === 'codex' ? lines.slice(end).some(line => line.trim())
    : isRule(agent, lines[start - 1]) && isRule(agent, lines[end])
  // Claude's own rules are the only ones in the first column. Below a second one this box is not the last thing drawn.
  const closed = agent === 'claude' && boxed ? lines.findIndex((line, i) => i > start && isRule(agent, line)) : end
  const rest = lines.slice(boxed ? closed : start).filter(line => line.trim())
  // Whatever still stands below a closed box is on the screen now, however much follows it. Without a box it can be a draft.
  const possibleDialog = (boxed ? rest : rest.slice(-15)).join('\n')
  if (asksForApproval(possibleDialog) || menuAt(lines, start, boxed)) return { kind: 'dialog' }
  let working: { busy?: true } = {}
  if (agent === 'claude') {
    if (boxed) {
      const below = lines.slice(closed + 1)
      if (asksBelow(below)) return { kind: 'dialog' }
      const over = lineAbove(lines, start, above)
      if (insideDraft(over)) return { kind: 'unknown' }
      if (claudeWorks(over, below)) working = { busy: true }
    }
    // Half a frame says nothing about the rest of the input: more of a draft can still be on its way.
    if (!boxed) {
      const text = [parts[0], ...lines.slice(start + 1).map(line => line.replace(/^  /, ''))].join('\n').trimEnd()
      return text ? { kind: 'draft', text } : { kind: 'unknown' }
    }
  }
  // The CLI draws only its own suggestion faintly, so whatever stands below it is not a draft: footers change with
  // each version and with warnings such as "⚠ weekly limit: 18% left".
  const suggested = closed === end && parts[0].trim() && !isPasteLabel(parts[0]) &&
    (dim ? dim(start, start + 1, true) : agent === 'codex' && parts[0].trimEnd() === 'Ask Codex to do anything')
  if (suggested) return { kind: 'empty', ...working }
  for (let i = start + 1; i < end; i++) parts.push(lines[i].replace(/^  /, ''))
  const text = parts.join('\n').trimEnd()
  if (!text) return { kind: 'empty', ...working }
  // A collapsed paste can itself be rendered faintly. It still represents a draft.
  const suggestion = dim ? dim(start, end, true) :
    (agent === 'codex' && text === 'Ask Codex to do anything') ||
    (agent === 'claude' && /^Try ".*"$/.test(text))
  return suggestion && !isPasteLabel(text.split('\n', 1)[0]) ? { kind: 'empty', ...working } : { kind: 'draft', text, ...working }
}

/** Text-only callers cannot see faint cells. Recognize only known CLI suggestions. */
export function composerState(agent: AgentKind, screen: string): ComposerState {
  return isModelAgent(agent) ? readComposer(agent, screen.split(/\r?\n/)) : { kind: 'unknown' }
}

/**
 * Whether a row that xterm marks as wrapped is a row of its own. ConPTY does not end a full-width row, so what the CLI
 * draws below a rule, or below a row that it padded with spaces, looks like the rest of that row.
 */
function ownRow(agent: ModelAgent, above: string, row: string): boolean {
  if (agent === 'claude') return DIVIDER.test(above)
  return agent === 'codex' && (isRule(agent, above) || isRule(agent, row) || (/\s$/.test(above) && /^(?: {2}|\s*$)/.test(row)))
}

/** Join soft wraps before parsing so a long or wide character draft can be compared in full. */
export function terminalComposer(agent: ModelAgent, screen: Terminal): ComposerState {
  const buffer = screen.buffer.active
  const edge = screen.cols - 1
  const read = (from: number, to: number): { lines: string[]; rows: number[]; scrolled: number } => {
    const lines: string[] = []
    const rows: number[] = []
    let scrolled = -1
    let arrowAbove = false
    for (let y = from; y < to; y++) {
      const line = buffer.getLine(y)
      const last = agent === 'codex' ? line?.getCell(edge) : undefined
      // Codex keeps the last column free and puts a faint arrow there when more of the input is out of sight.
      const arrow = !!last?.isDim() && /^[↑↓]$/.test(last.getChars())
      const text = (arrow ? line?.translateToString(true, 0, edge).trimEnd() : line?.translateToString(true)) ?? ''
      const above = lines.at(-1)
      // Preserve the CLI's own rows while joining genuine continuations of a draft.
      if (line?.isWrapped && above !== undefined && !arrowAbove && !ownRow(agent, above, text)) {
        lines[lines.length - 1] += text
      } else {
        // The padding of a row is no part of the draft.
        if (agent === 'codex' && above && buffer.getLine(y - 1)?.getCell(edge)?.getChars() === ' ') lines[lines.length - 1] = above.trimEnd()
        rows.push(y)
        lines.push(text)
      }
      arrowAbove = arrow
      if (arrow) scrolled = lines.length - 1
    }
    return { lines, rows, scrolled }
  }
  const { lines, rows, scrolled } = read(buffer.baseY, buffer.length)
  const input = readComposer(agent, lines, (start, end, skipMarker) => {
    for (let y = rows[start]; y < (rows[end] ?? buffer.length); y++) {
      const line = buffer.getLine(y)
      if (!line) continue
      for (let x = skipMarker && y === rows[start] ? 2 : 0; x < line.length; x++) {
        const cell = line.getCell(x)
        if (!cell?.getChars().trim()) continue
        if (!cell.isDim() && !(cell.isFgPalette() && cell.getFgColor() === 8)) return false
      }
    }
    return true
  }, () => read(0, buffer.baseY).lines)
  // Only blank rows of a longer draft are in sight.
  if (input.kind === 'empty' && scrolled >= 0 && lines.slice(scrolled + 1).every(line => !line.startsWith(MARKER[agent]))) return { kind: 'unknown' }
  return input
}

export const isPasteLabel = (text = ''): boolean => PASTE_LABEL.test(text)

function matchesPasteLabel(input: ComposerState | undefined, prompt: string, pasteNumber?: string): boolean | undefined {
  if (input?.kind !== 'draft' || !input.text) return
  const chars = /^\[Pasted Content (\d+) chars\]$/i.exec(input.text)
  if (chars) return Number(chars[1]) === Array.from(prompt.replace(/\r\n?/g, '\n')).length
  const lines = /^\[Pasted text #(\d+) \+(\d+) lines?\]$/i.exec(input.text)
  if (lines) {
    if (pasteNumber && lines[1] !== pasteNumber) return false
    const count = prompt.split(/\r\n?|\n/).length
    // Claude counts line breaks. Other versions display the total number of lines.
    return Number(lines[2]) === count - 1 || Number(lines[2]) === count
  }
}

/** Accept a clipped suffix only when the caller knows no other key could have changed the paste. */
export function matchesPrompt(input: ComposerState, prompt: string, allowScrolled = false, pasteNumber?: string): boolean {
  if (input.kind !== 'draft' || !input.text) return false
  const text = prompt.replace(/\r\n?/g, '\n')
  if (input.text === text) return true
  const label = matchesPasteLabel(input, text, pasteNumber)
  if (label !== undefined) return label
  if (!allowScrolled) return false
  const tail = bare(input.text)
  return Array.from(tail).length >= 24 && bare(text).endsWith(tail)
}

/**
 * The end of `prompt`, or all of it, on a screen without an input marker: a long input in a small pane pushes the
 * beginning out of sight. All above the end is the prompt as well then, up to a blank line or the rule of the input box.
 */
export function promptEnd(lines: string[], prompt: string): string | undefined {
  const own = bare(prompt)
  let shown = ''
  for (const [i, line] of lines.entries()) {
    shown += bare(line)
    if (lines[i + 1]?.trim() && !DIVIDER.test(lines[i + 1].trim())) continue
    if (own.endsWith(shown) && Array.from(shown).length >= 24) {
      return shown === own ? prompt : lines.slice(0, i + 1).join('\n').trim()
    }
  }
}

// Without spaces, as a narrow pane breaks a label over two lines.
const LABELS = new RegExp(PASTE_LABEL.source.slice(1, -1).replaceAll(' ', ''), 'gi')
const bare = (text: string): string => text.replace(/\s/g, '')

/** Steps of one comparison with a prompt. The labels that a CLI really draws need a few of them. */
const MAX_STEPS = 1000

/**
 * Tells whether text and labels of Codex, without spaces, give exactly this prompt. Codex can take a paste in key by key:
 * parts of it stand beside its label, or it becomes several labels. Each one tells how many characters it stands for.
 */
function rebuilder(prompt: string, hint: boolean): (shown: string) => boolean {
  const chars = Array.from(prompt.replace(/\r\n?/g, '\n')), own = bare(prompt)
  /** How much of `own` stands before each character. */
  const before = [0]
  for (const char of chars) before.push(before[before.length - 1] + bare(char).length)
  /** The first character from each place on that is no space. */
  const next = before.map((_, at) => at)
  for (let at = chars.length - 1; at >= 0; at--) if (!bare(chars[at])) next[at] = next[at + 1]
  let steps = 0
  /** The place in the prompt behind this text, which begins at `at` or after the spaces there. */
  const behind = (text: string, at: number): number => {
    for (const char of text) {
      at = next[at]
      if (chars[at++] !== char) return -1
    }
    return at
  }
  return shown => {
    // A label that the prompt quotes can be read in two ways, and many of them lead to the same place again and again.
    const failed = new Set<string>()
    const fits = (rest: string, at: number, seen: string[]): boolean => {
      const state = `${rest.length} ${at} ${seen.join('')}`
      // What is not compared to the end is not known to be the prompt.
      if (failed.has(state) || ++steps > MAX_STEPS) return false
      failed.add(state)
      const [label] = rest.matchAll(LABELS)
      if (!label) {
        const left = own.slice(before[at])
        return rest === left || (hint && rest.startsWith(left) && (!!left || !own.endsWith(rest)))
      }
      const [text] = label, start = behind(rest.slice(0, label.index), at), after = rest.slice(label.index + text.length)
      if (start < 0) return false
      // The prompt can quote a label.
      const quoted = behind(text, start)
      if (quoted >= 0 && fits(after, quoted, seen)) return true
      // Codex numbers the labels of the same size.
      const labels = [...seen, text], same = labels.filter(label => label === text).length, number = same > 1 ? '#' + same : ''
      const count = Number(/Content(\d+)/i.exec(text)?.[1])
      for (let from = start; from + count <= chars.length && steps <= MAX_STEPS; from++) {
        if (fits(after, from + count, labels) || (number && after.startsWith(number) && fits(after.slice(number.length), from + count, labels))) return true
        // `shown` does not tell how many spaces stand before the label.
        if (bare(chars[from] ?? '.')) break
      }
      return false
    }
    return fits(shown, 0, [])
  }
}

/**
 * Whether other text stands beside this prompt in the input: before it, or as a paste of its own. The CLI can draw late
 * what was typed, or put back an older draft, and then an Enter would send both. Words behind it can be a hint of the CLI,
 * unless the user has `typed` a key that no Enter followed: it may have put the cursor before a draft. Then a hint that is
 * not known costs the user one Enter.
 */
export function holdsMore(input: ComposerState | undefined, prompt: string, typed = false): boolean {
  if (input?.kind !== 'draft' || !input.text) return false
  const lines = input.text.split('\n'), rows = lines.map(bare)
  const own = bare(prompt), shown = rows.join(''), at = shown.indexOf(own)
  const upTo = (row: number): string => rows.slice(0, row).join('')
  // A footer of the CLI keeps a blank line between, so the input can end at each of them.
  const ends = [...rows.flatMap((row, i) => row ? [] : [upTo(i)]), shown].filter(Boolean)
  const breaks = prompt.split(/\r\n?|\n/).length - 1, size = Array.from(prompt.replace(/\r\n?/g, '\n')).length
  const labels = [...shown.matchAll(LABELS)].map(({ 0: text, index }) => {
    const chars = /^\[PastedContent(\d+)/i.exec(text)?.[1], count = Number(/\+(\d+)line/i.exec(text)?.[1])
    return { text, index, quoted: own.includes(text),
      whole: chars ? Number(chars) === size : count === breaks || count === breaks + 1 }
  })
  if (at >= 0) {
    // An older draft can begin like the prompt behind it.
    if (at > 0 || ends.some(text => text.length > own.length && text.endsWith(own)) || labels.some(label => label.index >= own.length)) return true
    // Codex lists the commands that begin like the one in its input below it: the name, a gap and what the command does.
    const listed = prompt.startsWith('/') && lines.some((line, i) => upTo(i) === own && line.trimStart().startsWith(prompt) &&
      /^\s{2}/.test(line.trimStart().slice(prompt.length)))
    return typed && !listed && !ends.includes(own)
  }
  // Of a long prompt drawn as text the input shows the end, and that part can quote a label. Labels alone are pastes, and
  // so is one that stands first, when it is for all of the prompt or the user typed something.
  const alone = !shown.replace(LABELS, ''), [first] = labels
  const pasted = first?.index === 0 && (typed || alone || first.whole)
  if (!pasted && (ends.some(text => own.endsWith(text)) || (own.includes(shown) && !labels.some(label => label.whole)))) return false
  const pastes = alone ? labels : labels.filter(label => !label.quoted || label.whole)
  if (first && (typed ? ends : [shown]).some(rebuilder(prompt, !typed))) return false
  // Other text: the CLI wrote the prompt in its own way, or it is not there at all.
  if (!pastes.length) return typed
  // One label alone is this paste, whatever the CLI counts: an older one would stand there as well.
  return labels.length > 1 || first.index > 0 || (typed && !ends.includes(first.text))
}

/** Whether the CLI is asking something before it can be used, such as whether to trust the folder. */
export function showsDialog(screen: string): boolean {
  return DIALOG.some((p) => p.test(screen))
}

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[@-Z\\-_]/g

export function stripAnsi(text: string): string {
  return text.replace(ANSI, '')
}

/**
 * Whether the latest output of a pane (ANSI already stripped) ends in a dialog such as folder trust.
 * Antigravity pads the screen below its dialog with dozens of blank lines, so only the last non-blank lines count.
 */
export function tailShowsDialog(plainTail: string): boolean {
  return showsDialog(plainTail.split(/\r?\n/).filter((l) => l.trim()).slice(-15).join('\n'))
}

/**
 * The welcome screen of a Claude Code that has nothing to do. Its snow repaints for as long as nobody types, with the
 * same characters as the spinner of a running turn, so everything else on the screen has to say that none runs.
 */
export function claudeWelcome(screen: string): boolean {
  return screen.includes('Claude Code v') && screenState('claude', screen) === 'ready' && !composerState('claude', screen).busy
}

/** What the screen of a child agent's terminal shows right now. */
export function screenState(agent: ModelAgent, screen: string): ScreenState {
  const recent = screen.split('\n').filter((line) => line.trim()).slice(-15).join('\n')
  const input = composerState(agent, screen)
  if (input.kind === 'dialog' || (input.kind === 'unknown' && showsDialog(recent))) return 'dialog'
  // A wrapper shell remains open after the CLI exits. Earlier welcome text is stale.
  if (/^PS(?: [^\n]*)?>\s*$/i.test(recent.split('\n').at(-1) ?? '')) return 'loading'
  return READY[agent].test(screen) ? 'ready' : 'loading'
}

/** Release startup mirrors after two minutes so unknown CLI screens can settle normally. */
export function bootScreenStatus(session: {
  agent: AgentKind; bootScreen: Terminal | null; startedAt: number; lastOutput: number
}, now: number, quietMs: number): AgentStatus | 'pending' | undefined {
  const term = session.bootScreen
  if (!term || !isModelAgent(session.agent)) return undefined
  const buffer = term.buffer.active
  const lines: string[] = []
  for (let i = Math.max(0, buffer.length - 60); i < buffer.length; i++) lines.push(buffer.getLine(i)?.translateToString(true) ?? '')
  const text = lines.join('\n')
  const state = plainMenu(session.agent, text) ? 'ready' : screenState(session.agent, text)
  if (state === 'ready' && now - session.lastOutput > quietMs) {
    term.dispose()
    session.bootScreen = null
    return 'idle'
  }
  if (now - session.startedAt >= 120_000) {
    term.dispose()
    session.bootScreen = null
    return state === 'dialog' ? 'waiting' : undefined
  }
  return state === 'dialog' ? 'waiting' : 'pending'
}

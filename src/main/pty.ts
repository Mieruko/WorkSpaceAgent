import { spawn, type IPty } from '@lydell/node-pty'
import type { AgentKind, AgentStatus, ModelPreferences, PtyCreateOptions } from '@shared/types'
import { leanArgs } from './lean'
import { launchArgsFor, launchEnvFor, modelArgsFor, shellCommandFor } from './agents'
import { AGENT_PRESETS, isModelAgent } from '@shared/types'
import { agentEnv } from './env'
import { Terminal } from '@xterm/headless'
import type { ComposerState, OnSubmit, PromptOptions, PromptOutcome } from './features/prompt-evidence'
import { asksForApproval, bootScreenStatus, CLAUDE_FOOTER, claudeWelcome, holdsMore, isPasteLabel, matchesPrompt, plainMenu, promptEnd, terminalComposer, WAITING_PATTERNS, screenState, stripAnsi, tailShowsDialog } from './features/delegate-ready'

/** Output quieter than this means the agent has stopped working. */
const QUIET_MS = 1500
/** Output this soon after a keystroke is treated as the terminal echoing it, not agent work. */
const ECHO_MS = 150
/**
 * Unprompted output must keep flowing this long to count as work. Agents redraw their UI on
 * their own (rotating tips, update checks); a real turn streams a spinner for seconds.
 */
const SUSTAINED_MS = 1000
// Single-dot Braille cells and stars on Claude Code's animated welcome screen. It erases parts of lines, never the screen.
const CLAUDE_SNOW = /^[\s*✻⠁⠂⠄⠈⠐⠠⡀⢀]*$/
// eslint-disable-next-line no-control-regex
const CLEARS_SCREEN = /\x1b\[[0-3]?J|\x1bc/
const isSnow = (data: string, plain: string): boolean => CLAUDE_SNOW.test(plain) && data.includes('\x1b[') && !CLEARS_SCREEN.test(data)
/** Output this soon after the user submits something is the agent responding to it. */
const SUBMIT_MS = 3000
// Mirror the renderer's observation windows. Late unrelated output must not inherit a task.
const TASK_ACTIVITY_MS = 30_000
const TASK_QUIET_MS = 3000
/** A resize makes TUIs repaint the whole screen; that repaint is not work either. */
const RESIZE_MS = 800
const TAIL_LIMIT = 4000
/** A pasted prompt is submitted once the CLI has printed nothing for this long. */
const PASTE_QUIET_MS = 700
/** ...but no later than this after the paste, even if it keeps redrawing (e.g. a spinner). */
const PASTE_MAX_WAIT_MS = 60_000
/** Looks at the input box this long after each Enter. A broadcast presses it again while the prompt still sits there. */
const ENTER_CHECK_MS = 1000
const MAX_ENTER_RETRIES = 3
const INPUT_SETTLE_MS = 500
const SILENT_KEY_MS = 5000
const EMPTY_SETTLE_MS = 300
/** Claude's welcome screen is not higher than this. */
const WELCOME_ROWS = 20

/** xterm 5 emits these through onData just like keystrokes. Match one complete reply. */
function terminalReply(data: string): boolean {
  /* eslint-disable no-control-regex */
  return /^\x1b\[(?:[?>]?[\d;]*[cR]|0n|\??\d+;\d+\$y|[468];\d+;\d+t|[IO])$/.test(data) ||
    /^\x1bP(?:0\$r|1\$r[\d; "]*[qprm])\x1b\\$/.test(data) ||
    /^\x1b\](?:10|11|12|4;\d+);rgb:[\da-f/]+(?:\x07|\x1b\\)$/i.test(data)
  /* eslint-enable no-control-regex */
}

/** The mouse moves or its wheel turns over a CLI that asked for mouse reports. That changes no input. A click can: it may choose from a menu. */
function pointerMove(data: string): boolean {
  // eslint-disable-next-line no-control-regex
  const button = Number(/^\x1b\[<(\d+);\d+;\d+[Mm]$/.exec(data)?.[1] ?? 0)
  return (button & 0b11100011) === 0b00100011 || (button & 0b11000000) === 0b01000000
}

/** Whether the agent's latest output ends in a dialog such as folder trust. CLIs pad the screen below it with blank lines. */
function dialogShown(s: { agent: AgentKind; tail: string }): boolean {
  if (s.agent === 'shell') return false
  return tailShowsDialog(s.tail)
}

// Only the current composer and its own footer are evidence. The transcript can
// still show a perfectly good welcome screen above a shell, menu or login prompt.
function continuationInput(agent: AgentKind, lines: string[], pasted: boolean, automatic = true): boolean {
  // During a turn the CLI can still render its normal composer and footer.
  if (automatic && lines.some((line) => /esc\s+to\s+interrupt|^\s*(?:[•·✻✶✳✢✽*⠁-⣿]\s*)?working(?:\s*\(|…|\.{3}|$)/i.test(line))) return false
  // Claude Code 2.1.358 draws a non-breaking space after its marker.
  const rows = lines.filter((line) => line.trim()).map((line) => line.replace(/^❯\u00a0/, '❯ '))
  const rule = /^─{10,}$/
  const marker = agent === 'codex' ? '›' : '❯'
  let index = rows.length - 1
  while (index >= 0 && !rows[index].startsWith(marker)) index--
  if (index < 0) return false
  // For the user's own click the exact text is enough, whatever the footer says: never paste it twice.
  if (pasted && !automatic) return rows[index].trimEnd() === marker + ' continue'
  if (agent === 'codex') {
    // Codex 0.180 pads its rows with spaces and draws the input between two rules.
    const input = rows[index].trimEnd()
    const boxed = rule.test(rows[index - 1]?.trimEnd() ?? '') && rule.test(rows[index + 1]?.trimEnd() ?? '')
    const footer = rows.slice(index + (boxed ? 2 : 1))
    if (pasted ? input !== '› continue' : input !== '› Ask Codex to do anything' &&
        !(input === '›' && footer.some((line) => line.includes('? for shortcuts')))) return false
    return footer.length <= 3 && footer.every((line) =>
      /^\s*(?:GPT-[\w.-]+(?:\s|$)|← for agents|\? for shortcuts|[\d%]+ context left)/i.test(line) ||
      (boxed && /^\s*⚠ \d+ warnings? · f2 to view\s*$/i.test(line)))
  }
  if (agent === 'claude') {
    return index > 0 && rule.test(rows[index - 1]) && rule.test(rows[index + 1]) &&
      (pasted ? rows[index] === '❯ continue' : /^❯(?: (?:Try ".*")?)?$/.test(rows[index])) &&
      // The user's own status line stands above Claude's. A shell prompt or a question would be the last line.
      (rows.length === index + 2 || CLAUDE_FOOTER.test(rows[rows.length - 1]))
  }
  return false
}

/** One receipt per queued send. Keep the owner after in_input until there is conclusive evidence. */
class PendingPrompt {
  pasted = false
  autoEnter?: number
  private inInput = false
  sawDraft = false
  private unrenderedEdit?: { key: number; before?: string }
  private nonEnterKey = false
  private pasteNumber?: string
  private empty?: { since: number; keystrokes: number }
  private emptyTimer?: NodeJS.Timeout
  /** How much of the end of this prompt stood on the screen before the paste. */
  stood?: number
  /** What the user pressed while the screen showed a question or an input that cannot be read, until the prompt shows again. */
  private unreadKey?: 'enter' | 'other'

  constructor(private session: Session, public text: string, readonly callback?: OnSubmit) {
    session.pendingPrompts ??= new Set()
    session.pendingPrompts.add(this)
  }

  report(outcome: PromptOutcome): void {
    if (!this.session.pendingPrompts?.has(this)) return
    if (this.inInput && (outcome === 'in_input' || outcome === 'not_pasted')) return
    if (outcome === 'in_input') this.inInput = true
    else {
      clearTimeout(this.emptyTimer)
      this.session.pendingPrompts.delete(this)
      if (this.session.activePrompt === this) this.session.activePrompt = undefined
    }
    // One failing listener must not stop the caller, which may be closing every terminal.
    try { this.callback?.(outcome === 'entered' || outcome === 'manual', outcome) } catch (error) { console.error('[pty] prompt receipt failed', error) }
  }

  /** What the input holds. A small pane shows only the end of a long one, without the marker: that end is the input then. */
  read(input: ComposerState | undefined, lines: string[] = []): ComposerState | undefined {
    if (input?.kind !== 'unknown' || this.stood === undefined) return input
    const text = promptEnd(lines, this.text)
    return text && bare(text).length > this.stood ? { kind: 'draft', text } : input
  }

  /** Only a change to the input interrupts an empty interval. A spinner can redraw indefinitely. */
  observe(keystrokes: number, read: () => ComposerState | undefined): void {
    const input = read()
    if (input?.kind !== 'empty') {
      clearTimeout(this.emptyTimer)
      this.emptyTimer = undefined
      this.empty = undefined
      if (input?.kind === 'draft') {
        this.sawDraft = true
        this.unreadKey = undefined
        this.pasteNumber ??= claudePasteNumber(input)
        const edit = this.unrenderedEdit
        if (edit && keystrokes >= edit.key && input.text !== edit.before) this.unrenderedEdit = undefined
      }
      return
    }
    // The CLI took in the paste before a key that came after it, also when it never showed the prompt.
    if (!this.sawDraft && !this.unreadKey) return
    this.empty ??= { since: Date.now(), keystrokes }
    // If the timer fires during a pending write, its parser callback completes this check.
    if (this.session.pendingOutput) return
    const remaining = EMPTY_SETTLE_MS - (Date.now() - this.empty.since)
    if (remaining <= 0) {
      // After an Enter, of the app or on a screen that did not show the prompt, nothing tells that it was not sent.
      this.report(this.autoEnter === this.empty.keystrokes ? 'entered'
        : this.autoEnter !== undefined || this.unreadKey === 'enter' ? 'edited' : 'cleared')
    } else if (!this.emptyTimer) {
      this.emptyTimer = setTimeout(() => {
        this.emptyTimer = undefined
        if (this.session.activePrompt === this && !this.session.pendingOutput) this.observe(this.session.keystrokes, read)
      }, remaining)
    }
  }

  beforeKey(input: ComposerState | undefined, key: number, enter: boolean, edit: boolean): void {
    if (!enter) this.nonEnterKey = true
    if (input?.kind === 'draft') {
      this.sawDraft = true
      this.unreadKey = undefined
    } else if (input && input.kind !== 'empty') this.unreadKey = enter ? 'enter' : this.unreadKey ?? 'other'
    if (edit) this.unrenderedEdit = { key, before: input?.text }
  }

  matches(input: ComposerState): boolean {
    return matchesPrompt(input, this.text, !this.nonEnterKey, this.pasteNumber)
  }

  /**
   * Whether the input certainly still shows this prompt, so that the Enter may be pressed again: all of it, or its end
   * when the input is small. Lines under it that no footer rule knows could be new text, unless they stood there before.
   */
  stillThere(input: ComposerState, before?: ComposerState): boolean {
    if (this.matches(input)) return true
    if (this.nonEnterKey || input.kind !== 'draft' || !input.text) return false
    // CLIs count characters in their own way: the label from before the Enter is this prompt whatever it says.
    const label = pasteLabel(input)
    if (label && label === pasteLabel(before)) return input.text === label || input.text === before?.text
    if (bare(input.text) === bare(this.text)) return true
    const lines = input.text.split('\n')
    return input.text === before?.text && lines.some((_, i) => {
      const text = lines.slice(0, i + 1).join('\n')
      return bare(text) === bare(this.text) || this.matches({ kind: 'draft', text })
    })
  }

  /**
   * The input settled on text without any part of the prompt or of what stood there before the Enter. Anything less
   * certain stays unresolved until the input is empty or the transcript tells.
   */
  replaced(now: ComposerState | undefined, earlier: ComposerState, before: ComposerState | undefined): boolean {
    if (now?.kind !== 'draft' || !now.text || now.text !== earlier.text || now.text.includes('[Pasted ')) return false
    if (before?.kind !== 'draft' || !before.text) return false
    const own = bare(this.text)
    // What stood under the end of the prompt was the CLI's own and may stay there. That end is certain only when all
    // above it is the prompt word for word and comes once, in the prompt and on screen: the CLI can write a part in its
    // own way (<file>), so that an earlier line looks like the end. Without a certain end every line counts.
    const label = pasteLabel(before)
    const all = bare(before.text)
    let stood = before.text
    let above = ''
    for (const line of before.text.split('\n')) {
      above += line + '\n'
      const text = bare(above)
      const end = text.length <= own.length && own.endsWith(text) &&
        own.indexOf(text) === own.length - text.length && all.lastIndexOf(text) === 0
      if (text && (line === label || end)) stood = above
    }
    const old = bare(stood)
    if (now.text.split('\n').map(bare).some(line => line && (own.includes(line) || old.includes(line)))) return false
    // An ignored Enter leaves the end of the same drawn text, more or less of it, with other line breaks, which can fall
    // within a word, and with other lines under it.
    const tops = (text: string): string[] => text.split('\n').map((_, i, all) => bare(all.slice(0, i + 1).join(''))).filter(Boolean)
    const drawn = tops(stood)
    if (tops(now.text).some(text => drawn.some(top => text.endsWith(top) || top.endsWith(text)))) return false
    // Once a label or the whole prompt stood there word for word, a line of it stays a line of it. Otherwise a line can
    // mix words of the prompt with what the CLI wrote.
    if (label || old === own) return true
    const words = new Set((this.text + '\n' + stood).split(/\s+/))
    return now.text.trim().split(/\s+/).every(word => !words.has(word))
  }

  manual(input: ComposerState | undefined, key: number): void {
    if (input?.kind !== 'draft') return
    const shown = input.text?.includes('[Pasted ') || bare(input.text ?? '').includes(bare(this.text))
    if (shown && !this.nonEnterKey) this.session.sentBy = key
    this.report(!this.unrenderedEdit && this.matches(input) ? 'manual' : 'edited')
  }
}

const bare = (text: string): string => text.replace(/\s/g, '')

/** The first line of an input that shows a collapsed paste. */
function pasteLabel(input: ComposerState | undefined): string | undefined {
  const line = input?.text?.split('\n', 1)[0]
  return isPasteLabel(line) ? line : undefined
}

function claudePasteNumber(input: ComposerState): string | undefined {
  return /^\[Pasted text #(\d+) /i.exec(input.text ?? '')?.[1]
}

function releasePrompts(session: Session): void {
  for (const pending of session.pendingPrompts ?? []) {
    pending.report(pending.pasted ? 'process_gone' : 'not_pasted')
  }
}

interface Session extends ModelPreferences {
  /** An automatic paste may have been interrupted before its Enter. */
  continuePasted?: boolean
  inputVersion: number
  turn: number
  /** Prompts submitted by the app or by hand, without the answers given to a question on screen. */
  prompts: number
  pty: IPty
  /** Last requested size. ConPTY can defer updating pty.cols/rows until it connects. */
  cols: number
  rows: number
  agent: AgentKind
  accountId?: string
  model?: string
  cwd: string
  status: AgentStatus
  lastOutput: number
  /** Any output at all, including echoes and resize repaints (lastOutput skips those). */
  lastData: number
  /** The same without the snow of Claude Code's welcome screen, which falls for as long as nobody types. */
  lastText: number
  lastInput: number
  /** The CLI may repaint while the mouse is over it. */
  lastPointer: number
  lastSubmit: number
  /** Only real user input since entering the current waiting state. */
  waitingInput?: 'key' | 'submit'
  lastResize: number
  /** Start of the current run of output not (yet) classified as work. */
  burstStart: number | null
  /** Plain text of the current output burst, used to tell "idle" from "waiting". */
  tail: string
  /** When this pane's current process was started (ms since epoch). */
  startedAt: number
  resumed: boolean
  env: Record<string, string>
  extraArgs: string[]
  bootScreen: Terminal | null
  waitForReady: boolean
  promptQueue?: Promise<void>
  pendingPrompts?: Set<PendingPrompt>
  activePrompt?: PendingPrompt
  pendingOutput: number
  keystrokes: number
  renderedKeystrokes: number
  echoedKeystrokes: number
  /** The user pressed a key here, so the input can hold text that is not drawn yet, until it is known to be gone. */
  typed?: boolean
  /** The Enter of the user that sent a visible prompt of the app, and with it all that stood in the input. */
  sentBy?: number
  pastingTask?: boolean
  /** Owned by this process only, from a successful task Enter through its last output burst. */
  taskAttempt?: { id: string; outputSince?: number; confirmed: boolean; expires: number }
  cancelTask?: () => void
  promptStarted?: boolean
  /** Live viewport, retained from startup so incremental TUI redraws preserve input/footer context. */
  submitScreen?: Terminal
}

export interface PtyEvents {
  data: (id: string, data: string) => void
  exit: (id: string, code: number) => void
  /** `attemptId` names the submitted task attempt this activity belongs to, when that is certain. */
  status: (id: string, status: AgentStatus, attemptId?: string) => void
}

export type ResumeProvider = (options: PtyCreateOptions, env: Record<string, string>) => { args: string[]; resumed: boolean }
type AccountProvider = (options: PtyCreateOptions) => { id: string; env: Record<string, string> } | undefined

export class PtyManager {
  private sessions = new Map<string, Session>()
  private outputListeners = new Set<(id: string, data: string) => void>()
  private startListeners = new Set<(id: string) => void>()
  private statusListeners = new Set<(id: string, status: AgentStatus) => void>()
  private resizeListeners = new Set<(id: string, cols: number, rows: number) => void>()
  /** Extra agent CLI arguments for the next create() of a pane id (set by respawn). */
  private pendingArgs = new Map<string, string[]>()
  private resumeProvider?: ResumeProvider
  private accountProvider?: AccountProvider
  private sessionCleanup?: (id: string) => void
  private promptListeners = new Set<(id: string, text: string) => void>()
  private timer: NodeJS.Timeout

  constructor(private events: PtyEvents, private preparePrompt?: (id: string, text: string, firstTask: boolean) => Promise<string>) {
    this.timer = setInterval(() => this.settle(), 300)
  }

  setResumeProvider(provider: ResumeProvider): void {
    this.resumeProvider = provider
  }

  setSessionCleanup(cleanup: (id: string) => void): void {
    this.sessionCleanup = cleanup
  }

  setAccountProvider(provider: AccountProvider): void {
    this.accountProvider = provider
  }

  create(options: PtyCreateOptions, initialPrompt?: string): void {
    const { id, cwd, agent, model, reasoningEffort, speed, waitForReady = false } = options
    // A hidden renderer sends 0x0 until its first fit. Keep a live session's
    // size and lastResize intact. Only a new PTY needs xterm's default size.
    const measured = options.cols > 0 && options.rows > 0
    if (this.sessions.has(id)) {
      if (measured) this.resize(id, options.cols, options.rows)
      return
    }
    const cols = measured ? options.cols : 80
    const rows = measured ? options.rows : 24
    const account = this.accountProvider?.(options)
    const env: Record<string, string> = { ...agentEnv(agent, account?.env, account?.id), TERM: 'xterm-256color', COLORTERM: 'truecolor' }
    // Even an empty pendingArgs entry means respawn owns this launch (account switching).
    const restore = this.pendingArgs.has(id) ? undefined : this.resumeProvider?.(options, env)
    const extraArgs = this.pendingArgs.get(id) ?? restore?.args ?? []
    this.pendingArgs.delete(id)
    let pty: ReturnType<typeof spawn>
    try {
      Object.assign(env, launchEnvFor(agent, id))
      // Interactive panes keep colors even when the parent or an adapter suppresses them.
      for (const key of Object.keys(env)) if (key.toUpperCase() === 'NO_COLOR') delete env[key]
      const { file, args } = shellCommandFor(agent, [...launchArgsFor(agent, id), ...leanArgs(agent, id, speed), ...extraArgs, ...modelArgsFor(agent, model, options), ...(initialPrompt ? [initialPrompt] : [])])
      pty = spawn(file, args, { name: 'xterm-256color', cols, rows, cwd, env })
    } catch (error) {
      this.sessionCleanup?.(id)
      throw error
    }
    const session: Session = {
      pty,
      cols,
      rows,
      agent,
      accountId: account?.id,
      model,
      reasoningEffort,
      speed,
      cwd,
      status: 'starting',
      lastOutput: Date.now(),
      lastData: Date.now(),
      lastText: Date.now(),
      inputVersion: 0,
      pendingOutput: 0,
      keystrokes: 0,
      renderedKeystrokes: 0,
      echoedKeystrokes: 0,
      turn: 0,
      prompts: 0,
      lastInput: 0,
      lastPointer: 0,
      lastSubmit: 0,
      lastResize: 0,
      burstStart: null,
      tail: '',
      startedAt: Date.now(),
      resumed: restore?.resumed ?? false,
      env,
      extraArgs,
      bootScreen: waitForReady && isModelAgent(agent) ? new Terminal({ cols, rows, allowProposedApi: true, scrollback: 100 }) : null,
      // Shell confirmations need the rendered viewport too, but no history.
      submitScreen: new Terminal({ cols, rows, allowProposedApi: true, scrollback: agent === 'shell' ? 0 : 200 }),
      promptStarted: !!initialPrompt,
      waitForReady
    }
    this.sessions.set(id, session)
    for (const listener of this.startListeners) listener(id)
    if (initialPrompt) for (const listener of this.promptListeners) listener(id, initialPrompt)
    this.events.status(id, 'starting')
    if (session.resumed) this.events.data(id, `\r\n\x1b[2m── Resumed previous ${AGENT_PRESETS[agent].label} session ──\x1b[0m\r\n`)

    // A killed pane's process can still flush output after a new one took its id.
    const current = (): boolean => this.sessions.get(id) === session
    const readComposer = (): ComposerState | undefined => this.promptInput(id, session)
    // Whether the snow falls on an idle welcome screen; unknown again after any other output.
    let welcome: boolean | undefined
    pty.onData((data) => {
      if (!current()) return
      session.lastData = Date.now()
      const plain = stripAnsi(data)
      const snow = agent === 'claude' && isSnow(data, plain)
      if (!snow) {
        welcome = undefined
        session.lastText = session.lastData
      }
      const keystrokes = session.keystrokes
      const prompt = session.activePrompt
      this.events.data(id, data)
      session.bootScreen?.write(data)
      session.pendingOutput++
      session.submitScreen?.write(data, () => {
        session.pendingOutput--
        session.renderedKeystrokes = keystrokes
        // The welcome animation is no echo of a key.
        if (!snow) session.echoedKeystrokes = keystrokes
        if (!current() || !prompt || session.activePrompt !== prompt) return
        prompt.observe(keystrokes, readComposer)
      })
      for (const listener of this.outputListeners) listener(id, data)
      if (!current()) return // A listener can replace the process under the same pane id.
      const now = Date.now()
      if (now - session.lastInput < ECHO_MS && data.length < 64) return
      if (now - session.lastResize < RESIZE_MS) return
      // The welcome animation can repaint every 150 ms indefinitely. Keep rendering it,
      // but do not extend the initial busy period or mark an unused pane as working.
      // Count prompts, not Enter keys: the user may have answered a startup dialog.
      if (snow && !session.promptStarted && !session.prompts && !session.taskAttempt) {
        // What came before this chunk may still wait for xterm. Then the screen does not show it yet.
        if (welcome === undefined && session.pendingOutput === 1) {
          // A low pane has pushed the top of the welcome screen out of sight.
          const lines = this.screenLines(id, true)?.slice(-session.rows - WELCOME_ROWS) ?? []
          welcome = !this.composer(id)?.busy && claudeWelcome(lines.join('\n'))
        }
        if (welcome) return
      }
      // A repaint under a moving mouse is no work. One second of other output still is.
      const hovered = now - session.lastPointer < ECHO_MS
      const attempt = session.taskAttempt
      if (attempt && now >= attempt.expires) session.taskAttempt = undefined
      else if (attempt && !attempt.confirmed) {
        // The fast post-Enter heuristic below also sees paste echoes and footer redraws.
        // Measure a fresh burst independently, even if the pane already says working.
        if (attempt.outputSince === undefined || hovered || now - session.lastOutput > QUIET_MS) attempt.outputSince = now
        if (now - attempt.outputSince >= SUSTAINED_MS) {
          attempt.confirmed = true
          attempt.expires = Infinity
          // Only the renderer needs a repeat. Other listeners observe actual transitions.
          if (session.status === 'working') this.events.status(id, 'working', attempt.id)
        }
      }
      if (session.status !== 'working' && session.status !== 'starting') {
        if (session.burstStart === null || now - session.lastOutput > QUIET_MS) {
          session.burstStart = now
          session.tail = ''
        } else if (hovered) session.burstStart = now
        // An Enter before the approval appeared must not turn a menu repaint into work.
        const responding = now - session.lastSubmit < SUBMIT_MS &&
          (session.status !== 'waiting' || session.waitingInput === 'submit')
        // Slow task pastes can redraw continuously for seconds before Enter.
        if (responding || (!session.pastingTask && now - session.burstStart >= SUSTAINED_MS)) {
          if (session.status === 'waiting' && session.waitingInput !== 'submit' && session.submitScreen) {
            // A partial menu repaint can stream for seconds. Inspect the viewport after
            // xterm parses this chunk, which may itself dismiss a single-key prompt.
            const burst = session.burstStart
            session.submitScreen.write('', () => {
              if (!current() || session.status !== 'waiting' || session.burstStart !== burst || this.approvalVisible(id)) return
              session.burstStart = null
              this.setStatus(id, session, 'working')
            })
          } else {
            session.burstStart = null
            this.setStatus(id, session, 'working')
          }
        }
      }
      session.lastOutput = now
      session.tail = (session.tail + plain).slice(-TAIL_LIMIT)
    })
    pty.onExit(({ exitCode }) => {
      if (!current()) return
      this.setStatus(id, session, 'exited')
      this.sessions.delete(id)
      this.sessionCleanup?.(id)
      releasePrompts(session)
      session.bootScreen?.dispose()
      session.submitScreen?.dispose()
      this.events.exit(id, exitCode)
    })
  }

  /** Lets a feature watch every pane's raw output (e.g. to spot usage-limit messages). */
  addOutputListener(listener: (id: string, data: string) => void): () => void {
    this.outputListeners.add(listener)
    return () => this.outputListeners.delete(listener)
  }

  /** Capture process metadata before output arrives or the active account changes. */
  addStartListener(listener: (id: string) => void): () => void {
    this.startListeners.add(listener)
    return () => this.startListeners.delete(listener)
  }

  /** Every status change of every pane, including 'exited' when its process ends on its own. */
  addStatusListener(listener: (id: string, status: AgentStatus) => void): () => void {
    this.statusListeners.add(listener)
    return () => this.statusListeners.delete(listener)
  }

  /** Terminal size changes of live panes (e.g. to keep a headless mirror of the screen in step). */
  addResizeListener(listener: (id: string, cols: number, rows: number) => void): () => void {
    this.resizeListeners.add(listener)
    return () => this.resizeListeners.delete(listener)
  }

  /** Current status of a live pane; undefined once it has exited or been killed. */
  status(id: string): AgentStatus | undefined {
    return this.sessions.get(id)?.status
  }

  /** What a pane is running, or undefined once it has exited. */
  info(id: string): { agent: AgentKind; cwd: string; startedAt: number; resumed: boolean } | undefined {
    const s = this.sessions.get(id)
    return s && { agent: s.agent, cwd: s.cwd, startedAt: s.startedAt, resumed: s.resumed }
  }

  accountId(id: string): string | undefined {
    return this.sessions.get(id)?.accountId
  }

  lastSubmission(id: string): number {
    return this.sessions.get(id)?.lastSubmit ?? 0
  }

  /** Local to the live process. Clock changes cannot hide a keystroke or submission. */
  inputVersion(id: string): number | undefined {
    return this.sessions.get(id)?.inputVersion
  }

  turn(id: string): number | undefined {
    return this.sessions.get(id)?.turn
  }

  prompts(id: string): number | undefined {
    return this.sessions.get(id)?.prompts
  }

  /**
   * The CLI's transcript holds the prompt that starts with `mark`, so its Enter arrived whatever the screen showed.
   * Without this a prompt the CLI never drew would keep the input for itself for good.
   */
  confirmPrompt(id: string, mark: string): void {
    const pending = this.sessions.get(id)?.activePrompt
    if (mark && pending?.text.startsWith(mark)) pending.report('entered')
  }

  /** The last time the user typed here or a message was submitted. */
  lastActivity(id: string): number {
    const s = this.sessions.get(id)
    return s ? Math.max(s.lastInput, s.lastSubmit) : 0
  }

  /** Launch metadata belongs to the process, even if the active account later changes. */
  launchInfo(id: string): { env: Record<string, string>; extraArgs: string[] } | undefined {
    const s = this.sessions.get(id)
    return s && { env: { ...s.env }, extraArgs: [...s.extraArgs] }
  }

  /** The actual prepared text being pasted, for matching a CLI's saved first user turn. */
  addPromptListener(listener: (id: string, text: string) => void): () => void {
    this.promptListeners.add(listener)
    return () => this.promptListeners.delete(listener)
  }

  /**
   * Latest parsed agent viewport at the pane's real size, with trailing spaces trimmed per line.
   * Pass true to include up to 200 scrollback lines (e.g. to recover a just-finished answer).
   * Output is parsed asynchronously by xterm; callers inspecting a finished turn should wait for output to settle.
   */
  screenLines(id: string, includeScrollback = false): string[] | undefined {
    if (this.sessions.get(id)?.agent === 'shell') return undefined
    return this.renderedLines(id, includeScrollback)
  }

  /** What the pane's input box holds now, read with the cell colours a plain screen text does not have. */
  composer(id: string): ComposerState | undefined {
    const session = this.sessions.get(id)
    if (!session?.submitScreen || !isModelAgent(session.agent)) return undefined
    return terminalComposer(session.agent, session.submitScreen)
  }

  /** The same as far as the prompt that was typed into it last can tell. */
  private promptInput(id: string, session: Session): ComposerState | undefined {
    const input = this.composer(id)
    return session.activePrompt && input?.kind === 'unknown' ? session.activePrompt.read(input, this.screenLines(id)) : input
  }

  private renderedLines(id: string, includeScrollback = false): string[] | undefined {
    const screen = this.sessions.get(id)?.submitScreen
    if (!screen) return undefined
    const buffer = screen.buffer.active
    const lines: string[] = []
    const start = includeScrollback ? 0 : buffer.baseY
    for (let row = start; row < buffer.length; row++) lines.push(buffer.getLine(row)?.translateToString(true) ?? '')
    return lines
  }

  /**
   * Restarts a pane's process under the same id, so the renderer's terminal stays attached while
   * the agent comes back with fresh environment (e.g. another account) and `extraArgs` (e.g. to
   * resume its session). `fallback` describes the pane when its process has already exited.
   */
  respawn(id: string, extraArgs: string[] = [], fallback?: Omit<PtyCreateOptions, 'id'>, accountId?: string, initialPrompt?: string): boolean {
    const s = this.sessions.get(id)
    const opts = s ? { cwd: s.cwd, agent: s.agent, model: s.model, reasoningEffort: s.reasoningEffort, speed: s.speed,
      cols: s.cols, rows: s.rows, waitForReady: s.waitForReady } : fallback
    if (!opts) return false
    // Replacing a process keeps the pane alive; only a permanent close emits exited.
    this.close(id, false)
    this.pendingArgs.set(id, extraArgs)
    this.create({ id, ...opts, accountId: accountId ?? s?.accountId ?? fallback?.accountId }, initialPrompt)
    return true
  }

  /** Resume an interrupted mission on an unused Codex welcome screen. Preserve active conversations and drafts. */
  startFreshLead(id: string, prompt: string): boolean {
    const s = this.sessions.get(id)
    if (!s || s.agent !== 'codex' || s.resumed || s.promptStarted || s.lastSubmit || s.status !== 'idle') return false
    const input = this.screenLines(id)?.filter((line) => line.startsWith('›')).at(-1)?.trim()
    if (input !== '› Ask Codex to do anything') return false
    return this.respawn(id, [], undefined, undefined, prompt)
  }

  write(id: string, data: string): void {
    const session = this.sessions.get(id)
    if (!session) return
    const pointer = pointerMove(data)
    if (pointer) session.lastPointer = Date.now()
    const userInput = data && !pointer && !terminalReply(data)
    if (userInput && data.includes('\r') && session.status !== 'waiting') {
      const typed = session.keystrokes
      // An Enter that answers a question or falls on an empty input starts no turn.
      const count = (): void => {
        const kind = this.composer(id)?.kind
        if (kind !== 'dialog' && !(data === '\r' && kind === 'empty' && session.renderedKeystrokes >= typed)) session.prompts++
      }
      // Read the screen the user saw: behind the output that waits, ahead of the CLI's response to this key.
      if (session.pendingOutput && session.submitScreen) session.submitScreen.write('', count)
      else count()
    }
    if (userInput) {
      session.cancelTask?.()
      if (!session.taskAttempt?.confirmed) session.taskAttempt = undefined
      session.inputVersion++
      session.keystrokes++
      session.lastInput = Date.now()
      // Any key can bring text into the input, such as an older message, or put the cursor before it. Enter can as well: in
      // a menu it restores a message, and in a draft it can begin a new line or pick a file name.
      session.typed = true
      if (session.status === 'waiting') {
        if (data.includes('\r')) session.waitingInput = 'submit'
        else session.waitingInput ??= 'key'
      }
    }
    const forward = (): void => {
      session.pty.write(data)
      if (data.includes('\r')) {
        session.continuePasted = false
        session.turn++
        session.lastSubmit = session.lastInput
      }
    }
    const prompt = session.activePrompt
    if (!prompt || !userInput) return forward()
    // Queue a snapshot behind any earlier redraw but ahead of the CLI's response to this key.
    const enter = data === '\r'
    const key = session.keystrokes
    // Cursor motion does not change the text. Other keys need a changed draft before a match is safe.
    // eslint-disable-next-line no-control-regex
    const edit = !enter && !/^\x1b\[[\d;]*[A-FH]$/.test(data)
    const inspect = (): ComposerState | undefined => {
      if (this.sessions.get(id) !== session || session.activePrompt !== prompt) return
      const input = this.promptInput(id, session)
      prompt.beforeKey(input, key, enter, edit)
      return input
    }
    let written = false
    let before: ComposerState | undefined
    if (session.pendingOutput && session.submitScreen) {
      session.submitScreen.write('', () => {
        before = inspect()
        if (written && enter) prompt.manual(before, key)
      })
    } else before = inspect()
    forward()
    written = true
    if (enter) prompt.manual(before, key)
  }

  /** Continue only an untouched, explicitly resumed CLI. Never submit through a login or approval. */
  async continueResumedPane(id: string, sessionId: string, valid?: () => boolean): Promise<boolean> {
    const s = this.sessions.get(id)
    if (!s || (s.agent !== 'codex' && s.agent !== 'claude') || s.extraArgs[1] !== sessionId ||
        s.extraArgs[0] !== (s.agent === 'codex' ? 'resume' : '--resume')) return false
    while (this.sessions.get(id) === s && Date.now() - s.startedAt < 30_000) {
      if (s.lastInput || s.promptStarted || s.promptQueue || s.status === 'waiting' || valid?.() === false) return false
      const visible = this.screenLines(id)?.join('\n') ?? ''
      const state = screenState(s.agent, visible)
      if (state === 'dialog' || WAITING_PATTERNS.some((pattern) => pattern.test(visible))) return false
      if (state === 'ready' && s.status === 'idle' && Date.now() - s.lastText >= QUIET_MS) {
        return this.continueIdle(id, s.accountId, valid)
      }
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
    return false
  }

  /** A task must never wait behind another prompt or follow a pane across a respawn. */
  async submitTask(id: string, text: string, attemptId: string, accountId?: string): Promise<{ attemptId: string; submitted: boolean }> {
    return { attemptId, submitted: await this.submitOnce(id, text, attemptId, accountId) }
  }

  /** Continues the turn a pane already has, with the same checks. Its work still belongs to the task it had. */
  continueIdle(id: string, accountId?: string, valid: () => boolean = () => true): Promise<boolean> {
    return this.submitOnce(id, 'continue', undefined, accountId, valid)
  }

  private async submitOnce(id: string, text: string, attemptId?: string, accountId?: string, continuing?: () => boolean): Promise<boolean> {
    const session = this.sessions.get(id)
    if (!session || session.promptQueue || session.status !== 'idle' ||
      (accountId !== undefined && session.accountId !== accountId)) return false

    if (attemptId !== undefined) session.inputVersion++
    const version = session.inputVersion
    if (attemptId !== undefined || !session.taskAttempt?.confirmed) session.taskAttempt = undefined
    let active = true
    const eligible = (): boolean => active && this.sessions.get(id) === session &&
      session.status === 'idle' && (!continuing || (version === session.inputVersion && continuing())) &&
      (accountId === undefined || session.accountId === accountId)

    let timer: NodeJS.Timeout | undefined
    const receipt = new Promise<boolean>((resolve, reject) => {
      session.cancelTask = () => {
        active = false
        resolve(false)
      }
      timer = setTimeout(() => {
        active = false
        reject(new Error('Task submission timed out'))
      }, PASTE_MAX_WAIT_MS)
      void Promise.resolve().then(async () => {
        if (!eligible()) return resolve(false)
        const prepared = attemptId === undefined ? text : await this.prepareFirstPrompt(id, session, text)
        if (!eligible()) return resolve(false)
        // Drain pending TUI redraws before inspecting a possibly stale idle screen.
        const screen = session.submitScreen
        if (screen) await new Promise<void>((done) => screen.write('', done))
        if (!eligible() || (session.agent !== 'shell' && this.approvalVisible(id))) return resolve(false)
        session.promptStarted = true
        await this.pastePrompt(id, session, prepared, (outcome) => {
          const submitted = outcome === 'entered'
          if (submitted && eligible()) {
            session.burstStart = null
            if (attemptId !== undefined) session.taskAttempt = { id: attemptId, confirmed: false, expires: Date.now() + TASK_ACTIVITY_MS }
          }
          resolve(submitted)
        }, { taskEligible: eligible, continuing: !!continuing })
      }).catch(reject)
    })
    const queue = receipt.then(() => {}, () => {})
    session.promptQueue = queue
    try {
      return await receipt
    } finally {
      active = false
      clearTimeout(timer)
      session.pastingTask = false
      session.cancelTask = undefined
      if (session.promptQueue === queue) session.promptQueue = undefined
    }
  }

  /** The status of a settled pane. A menu that is no approval keeps prompts out, but the pane is not waiting for the user. */
  private settledStatus(id: string, s: Session): AgentStatus {
    return this.approvalVisible(id, s) && !plainMenu(s.agent, this.screenLines(id)?.join('\n') ?? '') ? 'waiting' : 'idle'
  }

  private approvalVisible(id: string, settling?: Session): boolean {
    const input = this.composer(id)
    if (input && input.kind !== 'unknown') return input.kind === 'dialog'
    // For shells and unrecognized screens retain the burst checks used by settle.
    if (settling) {
      const lastLines = settling.tail.split(/\r?\n/).slice(-25).join('\n')
      return dialogShown(settling) || (settling.status === 'working' && WAITING_PATTERNS.some(p => p.test(lastLines)))
    }
    return asksForApproval(this.renderedLines(id)?.join('\n') ?? '')
  }

  private async prepareFirstPrompt(id: string, session: Session, text: string): Promise<string> {
    if (!session.promptStarted && this.preparePrompt) {
      try { return await this.preparePrompt(id, text, true) } catch { /* Deliver the original task. */ }
    }
    return text
  }

  /** Pastes text so multi-line prompts arrive as one message, then submits it. */
  sendPrompt(id: string, text: string, onSubmit?: OnSubmit, options?: PromptOptions): void {
    const session = this.sessions.get(id)
    if (!session) return onSubmit?.(false, 'not_pasted')
    session.inputVersion++
    const pending = new PendingPrompt(session, text, onSubmit)
    const keystrokes = session.keystrokes
    // Register before queueing: an unresolved preparation must not delay receipts on process exit.
    const queue = (session.promptQueue ?? Promise.resolve()).then(async () => {
      if (this.sessions.get(id) !== session) return pending.report('not_pasted')
      if (!session.taskAttempt?.confirmed) session.taskAttempt = undefined
      pending.text = await this.prepareFirstPrompt(id, session, text)
      if (this.sessions.get(id) !== session || (options?.requireEmptyInput && session.keystrokes !== keystrokes)) {
        return pending.report('not_pasted')
      }
      await this.pastePrompt(id, session, pending.text, outcome => pending.report(outcome), { pending, ...options })
    }).catch((error) => {
      if (this.sessions.get(id) === session) this.events.data(id, `\r\nCould not deliver prompt: ${error instanceof Error ? error.message : String(error)}\r\n`)
      pending.report(pending.pasted ? 'in_input' : 'not_pasted')
    })
    session.promptQueue = queue
    void queue.then(() => { if (session.promptQueue === queue) session.promptQueue = undefined })
  }

  private async pastePrompt(id: string, session: Session, text: string, report: (outcome: PromptOutcome) => void,
    options: PromptOptions & { taskEligible?: () => boolean; continuing?: boolean; pending?: PendingPrompt }): Promise<void> {
    const { taskEligible, continuing = false, pending, requireEmptyInput, isCurrent } = options
    const current = (): boolean => this.sessions.get(id) === session && (taskEligible?.() ?? true)
    const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
    const keystrokes = session.keystrokes
    const untouched = (): boolean => current() && session.keystrokes === keystrokes && (isCurrent?.() ?? true)
    const screen = session.submitScreen
    const drain = async (): Promise<void> => {
      while (screen && current() && session.pendingOutput) await new Promise<void>(done => screen.write('', done))
    }
    const retry = !requireEmptyInput && session.continuePasted && text === 'continue' && (continuing || !taskEligible)
    if (retry || pending || requireEmptyInput) await drain()
    if (!current()) return report('not_pasted')
    // A key during the drain must not suppress the refusal shown to a broadcast sender.
    const previous = session.activePrompt
    const refuse = (why: string): void => {
      if (pending && !pending.callback) this.events.data(id, `\r\nCould not deliver prompt: ${why}\r\n`)
      report('not_pasted')
    }
    // A menu takes pasted characters as key presses. The screen shows it before the status turns to waiting.
    if (pending && this.composer(id)?.kind === 'dialog') return refuse('the terminal is asking something. Answer it first.')
    if (previous && (session.pendingOutput || this.composer(id)?.kind !== 'empty')) {
      return refuse('the input still holds an earlier prompt. Send or clear it first.')
    }
    if (!untouched()) return report('not_pasted')
    const lines = continuing || retry ? this.screenLines(id) ?? [] : []
    const reuse = retry && continuationInput(session.agent, lines, true, continuing)
    // Claude's own suggestion differs from the same words typed by the user only in its colour.
    if (continuing && !reuse && (!continuationInput(session.agent, lines, false) ||
      (session.agent === 'claude' && this.composer(id)?.kind !== 'empty'))) return report('not_pasted')
    // The CLI can stop drawing in the middle of a turn. Silence is no end of it.
    const busy = (): boolean => (!!requireEmptyInput || !!taskEligible) && !!this.composer(id)?.busy
    const pastedAt = Date.now()
    if (!reuse) {
      if (busy()) return report('not_pasted')
      // Even a harmless arrow key can produce no echo. Bound this guard, never the composer check.
      const settleMs = session.echoedKeystrokes === keystrokes ? INPUT_SETTLE_MS : SILENT_KEY_MS
      if (requireEmptyInput && (session.activePrompt || session.status === 'waiting' ||
        (keystrokes > 0 && pastedAt - session.lastInput < settleMs) ||
        this.composer(id)?.kind !== 'empty')) return report('not_pasted')
      for (const listener of this.promptListeners) listener(id, text)
      if (!untouched() || ((requireEmptyInput || previous) && session.pendingOutput)) return report('not_pasted')
      if (previous) {
        previous.report('cleared')
        if (!untouched() || session.pendingOutput) return report('not_pasted')
      }
      // The CLI showed the last prompt, so it had taken in every key before it. After the Enter came no key, and now the
      // input is empty: nothing is left in it.
      if (requireEmptyInput && session.sentBy === keystrokes) session.typed = false
      if (taskEligible) session.pastingTask = true
      session.promptStarted = true
    }
    if (pending) {
      pending.pasted = true
      if (requireEmptyInput) pending.stood = bare(promptEnd(this.screenLines(id) ?? [], text) ?? '').length
      session.activePrompt = pending
    }
    if (!reuse) {
      session.pty.write(`\x1b[200~${text}\x1b[201~`)
      session.continuePasted = continuing
    }
    // Codex on Windows takes a paste in key by key (~300 chars/s). An early Enter becomes a newline.
    await wait(Math.min(5000, 500 + Math.ceil(text.length / 4)))
    const blocked = (): boolean => session.agent !== 'shell' && (session.status === 'waiting' || this.approvalVisible(id))
    const look = (): ComposerState | undefined => requireEmptyInput ? this.promptInput(id, session) : this.composer(id)
    // An input that is still empty, or cannot be read, does not show the paste yet: a question can be on its way as well.
    const unseen = (): boolean => !!requireEmptyInput && look()?.kind !== 'draft'
    // Nothing tells what stands above the end of the prompt in a small pane. It can be a draft if the user pressed a key.
    const cutOff = (): boolean => !!session.typed && this.composer(id)?.kind !== 'draft'
    do {
      if (!(await this.quiet(session, pastedAt, untouched))) return report('in_input')
      await drain()
      if (!unseen() || blocked()) break
      await wait(100)
    } while (Date.now() - pastedAt < PASTE_MAX_WAIT_MS)
    if (pending && session.activePrompt !== pending) return
    if (!untouched() || blocked() || busy()) return report('in_input')
    if ((continuing || reuse) && !continuationInput(session.agent, this.screenLines(id) ?? [], true, continuing)) return report('in_input')
    if (unseen() || (requireEmptyInput && (cutOff() || holdsMore(look(), text, session.typed)))) return report('in_input')
    if (taskEligible) session.pastingTask = false
    session.continuePasted = false
    // A partial menu repaint may leave a collapsed paste visible. A new approval question
    // after Enter should stop retries, while a quote already in history must not block them.
    const questions = (): string[] => this.screenLines(id)?.filter(asksForApproval) ?? []
    let before = pending && look()
    for (let attempt = 0; ; attempt++) {
      // Take the snapshot before writing: the CLI may erase the label in its first response.
      const priorQuestions = before?.text?.startsWith('[Pasted ') ? questions() : undefined
      // A guarded send has one Enter and then only looks. A prompt that still stands there can be an old picture: the CLI
      // may have taken it and be about to ask something, which a second Enter would answer.
      if (!attempt || !requireEmptyInput) {
        session.pty.write('\r')
        // What was drawn is this prompt and nothing else.
        if (requireEmptyInput) session.typed = false
        session.turn++
        if (!attempt) session.prompts++
        session.lastSubmit = Date.now()
        if (pending) pending.autoEnter = keystrokes
      }
      // Tasks have a single-Enter receipt. Broadcasts can retry only while this exact prompt remains.
      if (taskEligible || reuse || !screen || !isModelAgent(session.agent)) return report('entered')
      await wait(ENTER_CHECK_MS)
      await drain()
      if (!current()) return report('process_gone')
      if (pending && session.activePrompt !== pending) return
      let input = look()
      // A retry can land in the middle of an erase/repaint. Let the observer finish
      // its stable-empty check before reporting an unresolved paste.
      if (input?.kind === 'empty' && (pending?.sawDraft || Date.now() - session.lastData < EMPTY_SETTLE_MS)) {
        await wait(EMPTY_SETTLE_MS)
        await drain()
        if (!current()) return report('process_gone')
        if (pending && session.activePrompt !== pending) return
        input = look()
      }
      // Legacy broadcasts can run without an echo. Guarded sends require a parsed draft first.
      if (!requireEmptyInput && !pending?.sawDraft && input?.kind === 'empty' && untouched() &&
        !session.pendingOutput && Date.now() - session.lastData >= EMPTY_SETTLE_MS) return report('entered')
      if (input?.kind !== 'draft') return report('in_input')
      // A running turn may be the one this Enter began, with the input not drawn again yet.
      if (!untouched() || blocked() || input.busy || attempt >= MAX_ENTER_RETRIES ||
        (priorQuestions && questions().some(line => !priorQuestions.includes(line))) ||
        // CLIs count characters in their own way: the label that was there before this Enter is still this prompt.
        !(pending ? pending.stillThere(input, before) : matchesPrompt(input, text))) {
        // Nobody typed, so only the CLI can have replaced the prompt with other text: it took it. Read it twice, a
        // repaint can leave half of the prompt for a moment.
        if (pending && untouched() && !blocked() && !pending.stillThere(input, before)) {
          await wait(EMPTY_SETTLE_MS)
          await drain()
          if (!current()) return report('process_gone')
          if (session.activePrompt !== pending) return
          if (untouched() && !blocked() && pending.replaced(look(), input, before)) return report('entered')
        }
        return report('in_input')
      }
      before = input
    }
  }

  /**
   * Waits until the pane has printed nothing for PASTE_QUIET_MS (the CLI has taken in what was typed), at most
   * PASTE_MAX_WAIT_MS after `since`. False when the process was replaced or the user typed meanwhile.
   */
  private async quiet(session: Session, since: number, untouched: () => boolean): Promise<boolean> {
    while (untouched() && Date.now() - session.lastText < PASTE_QUIET_MS && Date.now() - since < PASTE_MAX_WAIT_MS) {
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    return untouched()
  }

  resize(id: string, cols: number, rows: number): void {
    const session = this.sessions.get(id)
    cols = Math.max(cols, 2)
    rows = Math.max(rows, 1)
    // Only a real resize can trigger a repaint. A duplicate must not mask task activity.
    if (!session || (session.cols === cols && session.rows === rows)) return
    try {
      session.pty.resize(cols, rows)
      session.lastResize = Date.now()
      session.bootScreen?.resize(cols, rows)
      session.submitScreen?.resize(cols, rows)
    } catch {
      // The process may have exited between the renderer's resize and this call.
      return
    }
    session.cols = cols
    session.rows = rows
    for (const listener of this.resizeListeners) listener(id, cols, rows)
  }

  kill(id: string): void {
    this.close(id, true)
  }

  private close(id: string, reportExit: boolean): void {
    const session = this.sessions.get(id)
    if (!session) return
    session.cancelTask?.()
    session.taskAttempt = undefined
    this.sessions.delete(id)
    this.sessionCleanup?.(id)
    releasePrompts(session)
    session.bootScreen?.dispose()
    session.submitScreen?.dispose()
    try {
      session.pty.kill()
    } finally {
      if (reportExit) {
        this.setStatus(id, session, 'exited')
        this.events.exit(id, 0)
      }
    }
  }

  closeAll(): void {
    for (const id of [...this.sessions.keys()]) this.kill(id)
  }

  /** ConPTY enumerates the process tree asynchronously. Keep Electron alive until it can detach. */
  async drainWindowsPanes(): Promise<void> {
    if (process.platform !== 'win32' || !this.sessions.size) return
    const exits = [...this.sessions.values()].map(({ pty }) =>
      new Promise<void>((resolve) => pty.onExit(() => resolve())))
    for (const id of [...this.sessions.keys()]) this.close(id, false)
    let timer: NodeJS.Timeout | undefined
    await Promise.race([
      Promise.all(exits),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, 1200) })
    ])
    clearTimeout(timer)
  }

  dispose(): void {
    clearInterval(this.timer)
    this.closeAll()
  }

  private settle(): void {
    const now = Date.now()
    for (const [id, s] of this.sessions) {
      if (s.taskAttempt && now >= s.taskAttempt.expires) s.taskAttempt = undefined
      const bootStatus = bootScreenStatus(s, now, QUIET_MS)
      if (bootStatus !== undefined) {
        if (bootStatus !== 'pending') this.setStatus(id, s, bootStatus)
        continue
      }
      if ((s.status === 'working' || s.status === 'starting') && now - s.lastOutput > QUIET_MS) {
        this.setStatus(id, s, this.settledStatus(id, s))
      } else if (s.status === 'waiting' && !s.pendingOutput && now - s.lastText > QUIET_MS &&
        (s.waitingInput ? !this.approvalVisible(id) : this.composer(id)?.kind === 'empty')) {
        // Escape may only repaint the input box. Even a short echo updates lastText and the viewport.
        s.burstStart = null
        this.setStatus(id, s, 'idle')
      } else if (s.status === 'idle' && s.burstStart !== null && now - s.lastOutput > QUIET_MS) {
        // A short burst that never counted as work, e.g. a slow CLI drawing its trust dialog after the shell went quiet.
        s.burstStart = null
        this.setStatus(id, s, this.settledStatus(id, s))
      }
    }
  }

  private setStatus(id: string, session: Session, status: AgentStatus): void {
    if (session.status === status) return
    if (status !== 'idle') session.cancelTask?.()
    session.waitingInput = undefined
    session.status = status
    const attempt = session.taskAttempt
    if (attempt) {
      if (status === 'exited' || status === 'starting' || Date.now() >= attempt.expires) {
        session.taskAttempt = undefined
      } else if (attempt.confirmed) {
        // Retain ownership through the renderer's quiet period in case work resumes.
        attempt.expires = status === 'idle' ? Date.now() + TASK_QUIET_MS : Infinity
      }
    }
    this.events.status(id, status, session.taskAttempt?.confirmed ? session.taskAttempt.id : undefined)
    for (const listener of this.statusListeners) listener(id, status)
  }
}

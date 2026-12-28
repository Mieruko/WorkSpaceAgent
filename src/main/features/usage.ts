import type { TurnRecord } from './prompt-evidence'
import { open } from 'fs/promises'
import { StringDecoder } from 'string_decoder'
import { copiedCodexBytes, copiedRolloutPrefix } from './accounts-sessions'
import { emptyTotals, type PaneUsage, type QuotaWindow, type UsageTotals } from '../../shared/features/usage'

/**
 * Token usage of a pane's CLI session, read from the transcript the CLI writes itself, so it costs no tokens:
 *  - Claude Code: <config>/projects/<cwd>/<session>.jsonl. Each assistant message carries `usage`, repeated on
 *    every content block of the message, so a message counts once (the largest values win).
 *  - Codex: <CODEX_HOME>/sessions/…/rollout-…-<id>.jsonl. `token_count` events carry the cumulative
 *    `total_token_usage`, the latest call's `last_token_usage`, the context window and the plan's rate limits.
 * Files are read incrementally: each refresh only parses what was appended since the last one.
 */

interface ClaudeMessage { input: number; cacheWrite: number; cacheWrite1h: number; cacheRead: number; output: number; thinking: number }

/** Parser state for one transcript; `usage` is the result so far. */
export interface UsageState {
  usage: PaneUsage
  answer?: { text: string; at: number }
  turn?: TurnRecord
  turnId?: string
  /** Codex records task_started before it writes the prompt. */
  previousLimit?: TurnRecord['continuationOf']
  finalText?: string
  legacyAnswer?: boolean
  /** Claude: largest usage seen per message id. */
  messages: Map<string, ClaudeMessage>
  /** Codex: last cumulative total, to count calls. */
  lastTotal: number
  /** Last-only calls already counted since the latest cumulative report. */
  pendingTokens: number
  /** Counters before the current Codex cumulative series (e.g. after a reset). */
  seriesBase: UsageTotals
  /** Approval rejections happen in Codex before WSA receives a request. Track their transcript evidence. */
  mcpCalls: Map<string, string[]>
  toolApprovalIssue?: { at: number; tools: string[] }
}

export const newUsageState = (agent: 'claude' | 'codex'): UsageState => ({
  usage: { agent, context: 0, contextAt: 0, totals: emptyTotals() },
  messages: new Map(),
  lastTotal: -1,
  pendingTokens: 0,
  seriesBase: emptyTotals(),
  mcpCalls: new Map()
})

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)

function rememberAnswer(state: UsageState, text: string, timestamp: unknown): void {
  const at = Date.parse(String(timestamp ?? '')) || 0
  if (text.trim() && at >= (state.answer?.at ?? 0)) state.answer = { text: text.trim(), at }
}

function beginTurn(state: UsageState, prompt: string, at: number, id?: string): void {
  const prior = state.turn
  state.previousLimit = prior?.limit
    ? prior.continuationOf ?? { startedAt: prior.startedAt, prompt: prior.prompt }
    : null
  state.turn = { startedAt: at, prompt, open: true,
    ...(prompt === 'continue' ? { continuationOf: state.previousLimit } : {}) }
  state.turnId = id
  state.answer = undefined
  state.finalText = undefined
  state.legacyAnswer = false
}

function endTurn(state: UsageState, at: number, text?: string, aborted = false, limit = false): void {
  if (!state.turn?.open || at < state.turn.startedAt) return
  const answer = text?.trim()
  state.turn = { ...state.turn, open: false, endedAt: at,
    ...(aborted ? { aborted: true } : answer ? { answer } : {}), ...(limit ? { limit: true } : {}) }
  state.answer = answer && !aborted ? { text: answer, at } : undefined
  state.finalText = undefined
}

type Block = { type: string; text?: string }
function messageText(content: string | Block[] | undefined, type: string): string {
  if (typeof content === 'string') return content
  return (content ?? []).filter(b => b.type === type).map(b => b.text ?? '').join('\n')
}

/** Applies one parsed transcript line. */
export function applyLine(state: UsageState, row: Record<string, unknown>): void {
  if (state.usage.agent === 'claude') applyClaude(state, row)
  else applyCodex(state, row)
}

function applyClaude(state: UsageState, row: Record<string, unknown>): void {
  const msg = row.message as { id?: string; model?: string; usage?: Record<string, unknown>; stop_reason?: string | null; content?: string | Block[] } | undefined
  const at = Date.parse(String(row.timestamp ?? '')) || 0
  if (!row.isSidechain && !row.isMeta && !row.isCompactSummary && !row.isVisibleInTranscriptOnly) {
    const text = messageText(msg?.content, 'text')
    const interrupted = row.isApiErrorMessage || (row.type === 'assistant' && row.error) ||
      (row.type === 'user' && /^\[Request interrupted by user(?: for tool use)?\]$/.test(text))
    const assistant = row.type === 'assistant' && msg && msg.model !== '<synthetic>'
    // Legacy text is provisional. The next assistant block may be a tool call or a newer answer.
    if (state.legacyAnswer && state.turn && at >= (state.turn.endedAt ?? 0) && (assistant || interrupted)) {
      beginTurn(state, state.turn.prompt, state.turn.startedAt)
    }
    if (interrupted) {
      endTurn(state, at, undefined, true, row.error === 'rate_limit')
    } else if (row.type === 'user' && text && !(Array.isArray(msg?.content) && msg.content.some(b => b.type === 'tool_result'))) {
      beginTurn(state, text, at)
    } else if (assistant) {
      // One assistant message can span multiple rows with the same stop_reason, thinking first.
      const blocks = Array.isArray(msg.content) ? msg.content : []
      const thinkingOnly = blocks.length > 0 && blocks.every(b => b.type === 'thinking' || b.type === 'redacted_thinking')
      const legacyText = !('stop_reason' in msg) && !!text && !blocks.some(b => b.type === 'tool_use')
      if (((msg.stop_reason === 'end_turn' || msg.stop_reason === 'stop_sequence') && !thinkingOnly) || legacyText) {
        if (!state.turn) rememberAnswer(state, text, row.timestamp)
        else if (state.turn.open) {
          endTurn(state, at, text)
          state.legacyAnswer = legacyText
        }
      } else if (msg.stop_reason === 'max_tokens' || msg.stop_reason === 'refusal') {
        endTurn(state, at, undefined, true)
      }
    }
  }
  if (row.type !== 'assistant' || !msg?.usage || msg.model === '<synthetic>') return
  const u = msg.usage
  const next: ClaudeMessage = {
    input: num(u.input_tokens),
    cacheWrite: num(u.cache_creation_input_tokens),
    cacheWrite1h: num((u.cache_creation as Record<string, unknown> | undefined)?.ephemeral_1h_input_tokens),
    cacheRead: num(u.cache_read_input_tokens),
    output: num(u.output_tokens),
    thinking: num((u.output_tokens_details as Record<string, unknown> | undefined)?.thinking_tokens)
  }
  const key = String(msg.id ?? row.requestId ?? row.uuid ?? '')
  const prev = state.messages.get(key)
  const t = state.usage.totals
  const merged = { ...next }
  for (const k of Object.keys(next) as Array<keyof ClaudeMessage>) {
    merged[k] = Math.max(next[k], prev?.[k] ?? 0)
    const delta = merged[k] - (prev?.[k] ?? 0)
    if (k === 'input') t.input += delta
    else if (k === 'cacheWrite') { t.cacheWrite += delta; t.input += delta }
    else if (k === 'cacheRead') { t.cacheRead += delta; t.input += delta }
    else t[k] += delta
  }
  if (!prev) t.requests++
  state.messages.set(key, merged)
  if (msg.model) state.usage.model = msg.model
  if (at >= state.usage.contextAt) {
    state.usage.context = merged.input + merged.cacheWrite + merged.cacheRead
    state.usage.contextAt = at
  }
}

function quotaWindow(v: unknown): QuotaWindow | undefined {
  const w = v as { used_percent?: unknown; window_minutes?: unknown; resets_at?: unknown } | null | undefined
  if (!w || typeof w.used_percent !== 'number') return undefined
  return {
    usedPercent: w.used_percent,
    ...(typeof w.window_minutes === 'number' ? { windowMinutes: w.window_minutes } : {}),
    ...(typeof w.resets_at === 'number' ? { resetsAt: w.resets_at * 1000 } : {})
  }
}

function readCodexTurn(state: UsageState, row: Record<string, unknown>, payload: Record<string, unknown>): void {
  const event = row.type === 'event_msg'
  const message = row.type === 'response_item' && payload.type === 'message'
  if (!event && !message) return
  const at = Date.parse(String(row.timestamp ?? '')) || 0
  const id = typeof payload.turn_id === 'string' ? payload.turn_id : undefined
  if (event && payload.type === 'task_started') {
    beginTurn(state, '', at, id)
    return
  }
  if (id && state.turnId && state.turnId !== id) return
  if (event && payload.type === 'turn_aborted') {
    endTurn(state, at, undefined, true)
  } else if (event && payload.type === 'task_complete') {
    const last = typeof payload.last_agent_message === 'string' ? payload.last_agent_message : undefined
    const error = payload.error as { codex_error_info?: string } | undefined
    endTurn(state, at, last || state.finalText, !!error, error?.codex_error_info === 'usage_limit_exceeded')
  } else if (((message && payload.role === 'user') || (event && payload.type === 'user_message')) &&
      state.turn?.open && !state.turn.prompt) {
    // Codex also writes AGENTS.md and environment_context as user messages at session startup.
    const text = event ? (typeof payload.message === 'string' ? payload.message : '') : messageText(payload.content as Block[], 'input_text')
    if (text && !/^(?:# AGENTS\.md instructions for |<environment_context>|<turn_aborted>)/.test(text)) {
      state.turn = { ...state.turn, startedAt: at, prompt: text,
        ...(text === 'continue' ? { continuationOf: state.previousLimit } : {}) }
    }
  } else if ((message && payload.role === 'assistant') || (event && payload.type === 'agent_message')) {
    const text = message ? messageText(payload.content as Block[], 'output_text') :
      typeof payload.message === 'string' ? payload.message : ''
    if (payload.phase === 'commentary') return
    if (state.turn?.open && payload.phase === 'final_answer') state.finalText = text
    // Legacy rollouts have no task boundaries. Keep accepting their unphased output.
    if (!state.turn) rememberAnswer(state, text, row.timestamp)
  }
}

function applyCodex(state: UsageState, row: Record<string, unknown>): void {
  const payload = row.payload as Record<string, unknown> | undefined
  if (!payload) return
  rememberApprovalIssue(state, row, payload)
  readCodexTurn(state, row, payload)
  if (row.type === 'turn_context' && typeof payload.model === 'string') state.usage.model = payload.model
  if (row.type !== 'event_msg' || payload.type !== 'token_count') return
  const at = Date.parse(String(row.timestamp ?? '')) || 0
  const limits = payload.rate_limits as Record<string, unknown> | null | undefined
  // Codex interleaves limit buckets; some (e.g. "premium") carry no windows and must not erase the known ones.
  const primary = quotaWindow(limits?.primary)
  const secondary = quotaWindow(limits?.secondary)
  if (limits && (primary || secondary)) {
    state.usage.quota = {
      ...(typeof limits.plan_type === 'string' ? { plan: limits.plan_type } : {}),
      primary: primary && !primary.resetsAt && state.usage.quota?.primary?.resetsAt
        ? { ...primary, resetsAt: state.usage.quota.primary.resetsAt }
        : primary ?? state.usage.quota?.primary,
      secondary: secondary ?? state.usage.quota?.secondary,
      at
    }
  }
  const info = payload.info as Record<string, unknown> | null | undefined
  const total = info?.total_token_usage as Record<string, unknown> | undefined
  if (!info) return
  const last = info.last_token_usage as Record<string, unknown> | undefined
  const usage = total ?? last
  if (!usage) return
  const current = {
    ...emptyTotals(),
    input: num(usage.input_tokens),
    cacheRead: num(usage.cached_input_tokens),
    cacheWrite: num(usage.cache_write_input_tokens),
    output: num(usage.output_tokens),
    thinking: num(usage.reasoning_output_tokens)
  }
  const count = num(usage.total_tokens) || current.input + current.output
  const previous = state.usage.totals
  // Repeated cumulative events are idle reports. A smaller counter starts a fresh series.
  // A last-only record is a single call, even if two calls happen to have the same size.
  if (!total) {
    state.pendingTokens += count
    current.requests = count > 0 ? 1 : 0
    state.usage.totals = sumTotals(previous, current)
  } else {
    const reset = count < state.lastTotal
    const accounted = Math.max(0, state.lastTotal) + state.pendingTokens
    // A cumulative report can lag behind or simply confirm the last-only calls.
    if (reset || count >= accounted) {
      if (reset) state.seriesBase = previous
      state.usage.totals = sumTotals(state.seriesBase, current)
      state.usage.totals.requests = previous.requests + (count > 0 && (reset || count > accounted) ? 1 : 0)
      state.lastTotal = count
      state.pendingTokens = 0
    }
  }
  if (last) {
    state.usage.context = num(last.input_tokens)
    state.usage.contextAt = at
  }
  if (typeof info.model_context_window === 'number') state.usage.contextWindow = info.model_context_window
}

const COORDINATION_WRITES = new Set(['create_tasks', 'send_message', 'resolve_messages', 'update_quality', 'decide_task', 'cancel_tasks', 'retry_task'])
const APPROVAL_REJECTION = 'MCP tool call requires approval, but approval policy is never'

function rememberApprovalIssue(state: UsageState, row: Record<string, unknown>, payload: Record<string, unknown>): void {
  if (row.type !== 'response_item' || typeof payload.call_id !== 'string') return
  if (payload.type === 'function_call' || payload.type === 'custom_tool_call') {
    const names = typeof payload.name === 'string' && payload.name.startsWith('mcp__workspace_agent__')
      ? [payload.name.slice('mcp__workspace_agent__'.length)]
      : typeof payload.input === 'string'
        ? [...payload.input.matchAll(/\btools\.mcp__workspace_agent__(\w+)\s*\(/g)].map((m) => m[1]) : []
    const writes = [...new Set(names.filter((name) => COORDINATION_WRITES.has(name)))]
    if (writes.length) state.mcpCalls.set(payload.call_id, writes)
    // Missing/cancelled outputs must not grow the tracker for the lifetime of a long session.
    if (state.mcpCalls.size > 64) state.mcpCalls.delete(state.mcpCalls.keys().next().value!)
    return
  }
  if (payload.type !== 'function_call_output' && payload.type !== 'custom_tool_call_output') return
  const tools = state.mcpCalls.get(payload.call_id)
  state.mcpCalls.delete(payload.call_id)
  if (!tools) return
  const output = typeof payload.output === 'string' ? payload.output : JSON.stringify(payload.output ?? '')
  // Account for nested JSON text blocks returned by functions.exec without scanning arbitrary user text.
  if (!output.includes(APPROVAL_REJECTION) || !/isError[\\"\s:]{1,12}true/.test(output)) return
  const at = Date.parse(String(row.timestamp ?? '')) || 0
  if (at >= (state.toolApprovalIssue?.at ?? 0)) state.toolApprovalIssue = { at, tools }
}

/** Where a pane's transcript is now; undefined while it is not known yet. */
export type TranscriptLocator = (paneId: string, force?: boolean) => Promise<{ agent: 'claude' | 'codex'; file: string } | undefined>

let paneLocator: TranscriptLocator | undefined
/** Installed by the pane session registry (sessions.ts), which knows each pane's session and config folder. */
export function setPaneTranscriptLocator(locate: TranscriptLocator): void {
  paneLocator = locate
}
/** Finds a grid pane's transcript through the installed locator. */
export const locatePaneTranscript: TranscriptLocator = async (paneId, force) => paneLocator?.(paneId, force)

/** Points a pane at the session it continued in after its conversation was cleared; true once found. */
export type SessionRebinder = (paneId: string, marker: string, since: number) => Promise<boolean>
let rebinder: SessionRebinder | undefined
/** Installed by the pane session registry (sessions.ts). */
export function setSessionRebinder(r: SessionRebinder): void {
  rebinder = r
}
/**
 * After /clear or /new, keeps looking (every few seconds, for up to three minutes) for the new session whose first
 * prompts contain `marker`, so the pane's usage and its resume after a restart follow the new conversation.
 */
export function rebindPaneSession(paneId: string, marker: string, since = Date.now()): void {
  const r = rebinder
  if (!r) return
  const started = Date.now()
  const attempt = (): void => {
    void r(paneId, marker, since).then((found) => {
      if (!found && Date.now() - started < 180_000) setTimeout(attempt, 5_000).unref?.()
    }, () => undefined)
  }
  setTimeout(attempt, 3_000).unref?.()
}

/** `decoder` keeps a multi-byte character split across two reads intact; `carried` is what earlier sessions of the pane used. */
interface Tail {
  file: string
  offset: number
  partial: string
  decoder: StringDecoder
  state: UsageState
  carried: UsageTotals
  quotaStart?: number
  modified?: number
  /** The usage when the file was last read to its end. In between, the totals are only a part of it. */
  shown?: PaneUsage
}

const newTail = (file: string, agent: 'claude' | 'codex', carried = emptyTotals()): Tail =>
  ({ file, offset: 0, partial: '', decoder: new StringDecoder('utf8'), state: newUsageState(agent), carried, quotaStart: undefined })

const sumTotals = (a: UsageTotals, b: UsageTotals): UsageTotals =>
  Object.fromEntries(Object.keys(a).map((k) => [k, a[k as keyof UsageTotals] + b[k as keyof UsageTotals]])) as unknown as UsageTotals

/** Live usage per pane; `refresh` reads what the CLI appended, `get` answers from the cache. */
export class UsageTracker {
  private tails = new Map<string, Tail>()
  private running = new Map<string, Promise<PaneUsage | undefined>>()
  /** Counts forget() per pane: a read that started before it belongs to the CLI that ended. */
  private ended = new Map<string, number>()

  constructor(private locate: TranscriptLocator, private maxChunk = 32 * 1024 * 1024) {}

  /** Answers belong to the current session; a previous session's answer must not become a new task's result. */
  lastAnswer(paneId: string, since = 0): { text: string; at: number } | undefined {
    const answer = this.tails.get(paneId)?.state.answer
    return answer && answer.at >= since ? answer : undefined
  }

  /** The newest turn of the pane's current session; undefined while its transcript is not known. */
  turn(paneId: string): TurnRecord | undefined {
    return this.tails.get(paneId)?.state.turn
  }

  lastToolApprovalIssue(paneId: string): { at: number; tools: string[] } | undefined {
    return this.tails.get(paneId)?.state.toolApprovalIssue
  }

  /** The pane's usage; totals include sessions it used before its conversation was cleared. */
  get(paneId: string): PaneUsage | undefined {
    return this.tails.get(paneId)?.shown
  }

  forget(paneId: string): void {
    this.tails.delete(paneId)
    this.ended.set(paneId, (this.ended.get(paneId) ?? 0) + 1)
  }

  /** One read at a time per pane; a refresh asked for meanwhile shares it. */
  refresh(paneId: string, force = false): Promise<PaneUsage | undefined> {
    const busy = this.running.get(paneId)
    if (busy) return force ? busy.then(() => this.refresh(paneId, true)) : busy
    const job = this.read(paneId, force).finally(() => this.running.delete(paneId))
    this.running.set(paneId, job)
    return job
  }

  private async read(paneId: string, force: boolean): Promise<PaneUsage | undefined> {
    const ended = this.ended.get(paneId)
    const where = await this.locate(paneId, force).catch(() => undefined)
    if (!where) return this.get(paneId)
    let tail = this.tails.get(paneId)
    // A copied rollout already contains this session. Reuse the parser (including a
    // partial UTF-8 line) up to the checkpoint, never add the copied history to itself.
    if (!tail || tail.file !== where.file || tail.state.usage.agent !== where.agent) {
      const prefix = tail?.state.usage.agent === 'codex' && where.agent === 'codex'
        ? await copiedRolloutPrefix(tail.file, where.file) : 0
      if (tail && prefix) {
        if (tail.offset <= prefix) tail.file = where.file
        else tail = newTail(where.file, where.agent, tail.carried)
        tail.quotaStart = prefix
        delete tail.state.usage.quota
      } else {
        // Drain the final turn of a genuinely different conversation.
        if (tail) await this.readTail(tail)
        const carried = tail && tail.state.usage.agent === where.agent ? sumTotals(tail.carried, tail.state.usage.totals) : emptyTotals()
        tail = newTail(where.file, where.agent, carried)
      }
      if (this.ended.get(paneId) !== ended) return undefined
      this.tails.set(paneId, tail)
    }
    await this.readTail(tail)
    return this.get(paneId)
  }

  private async readTail(tail: Tail): Promise<void> {
    let handle
    try {
      handle = await open(tail.file, 'r')
    } catch {
      return
    }
    try {
      const { size, mtimeMs } = await handle.stat()
      if (size < tail.offset) {
        Object.assign(tail, newTail(tail.file, tail.state.usage.agent, tail.carried))
      }
      // Usage belongs to the conversation, rate limits only to its current account.
      // A → B → A can replace this file between polls without changing its path.
      if (tail.quotaStart === undefined || tail.modified !== mtimeMs || tail.offset !== size) {
        const prefix = tail.state.usage.agent === 'codex' ? await copiedCodexBytes(tail.file, size) : 0
        if (prefix && prefix !== tail.quotaStart) delete tail.state.usage.quota
        tail.quotaStart = prefix
        tail.modified = mtimeMs
      }
      while (tail.offset < size) {
        const history = tail.offset < tail.quotaStart
        const length = Math.min((history ? tail.quotaStart : size) - tail.offset, this.maxChunk)
        const buf = Buffer.alloc(length)
        const { bytesRead } = await handle.read(buf, 0, length, tail.offset)
        if (bytesRead <= 0) break
        tail.offset += bytesRead
        const lines = (tail.partial + tail.decoder.write(buf.subarray(0, bytesRead))).split('\n')
        tail.partial = lines.pop() ?? ''
        for (const line of lines) {
          if (!line.trim()) continue
          try { applyLine(tail.state, JSON.parse(line)) } catch { /* not JSON: skip */ }
        }
        if (history) delete tail.state.usage.quota
      }
      tail.shown = { ...tail.state.usage, totals: sumTotals(tail.carried, tail.state.usage.totals) }
    } finally {
      await handle.close()
    }
  }
}

/**
 * Keeps prompts back while the transcript may know better: after a turn ended, and before the first prompt of a
 * process, whose last turn a usage limit may have cut before the app was reopened. A failed reading proves nothing,
 * so it holds nobody up.
 */
export class TurnReads {
  private running = new Map<string, Promise<void>>()
  /** The process of each pane whose transcript was read at least once. */
  private known = new Map<string, number>()

  constructor(private read: (paneId: string) => Promise<unknown>, private ready: (paneId: string) => void) {}

  start(paneId: string, process: number): void {
    const read: Promise<void> = this.read(paneId).then(() => undefined, () => undefined).then(() => {
      if (this.running.get(paneId) !== read) return
      this.running.delete(paneId)
      this.known.set(paneId, process)
      this.ready(paneId)
    })
    this.running.set(paneId, read)
  }

  pending(paneId: string, process: number | undefined): boolean {
    if (process === undefined) return false
    if (!this.running.has(paneId) && this.known.get(paneId) !== process) this.start(paneId, process)
    return this.running.has(paneId)
  }

  drop(paneId: string): void {
    this.running.delete(paneId)
  }
}

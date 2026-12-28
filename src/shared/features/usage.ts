/**
 * Token usage of one agent CLI session, read by the main process from the CLI's own transcript
 * (see src/main/features/usage.ts). Claude and Codex count cache differently; these fields are normalized:
 *  - input: every token the model read (Claude input + cache writes + cache reads; Codex input_tokens, cached included).
 *  - cacheRead / cacheWrite: the cached part of input (Codex has no cache-write figure).
 *  - output: generated tokens, thinking / reasoning included.
 */
export interface UsageTotals {
  /** Model calls. */
  requests: number
  input: number
  cacheRead: number
  cacheWrite: number
  /** Claude cache writes kept for an hour (billed 2x input instead of 1.25x). */
  cacheWrite1h: number
  output: number
  thinking: number
}

/** A rate-limit window of a subscription plan, as the CLI last reported it. */
export interface QuotaWindow {
  usedPercent: number
  windowMinutes?: number
  /** ms since epoch. */
  resetsAt?: number
}

export interface PaneUsage {
  agent: 'claude' | 'codex'
  /** Latest model seen in the transcript. */
  model?: string
  /** Tokens the model read on its latest call: how big the conversation is now. */
  context: number
  /** When that call was logged (ms since epoch); 0 before the first call. */
  contextAt: number
  /** The model's context window when the CLI reports it (Codex does). */
  contextWindow?: number
  totals: UsageTotals
  /** Codex only: the plan's 5-hour and weekly windows. */
  quota?: { plan?: string; primary?: QuotaWindow; secondary?: QuotaWindow; at: number }
}

export const emptyTotals = (): UsageTotals => ({ requests: 0, input: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, output: 0, thinking: 0 })

/**
 * API list prices in USD per million tokens, to estimate what a session would cost billed by the API
 * (a subscription is not billed this way). A model id matches the longest key it starts with.
 * Claude cache writes: 1.25x input for the 5-minute TTL, 2x for 1 hour (Claude Code writes 1 hour).
 */
export const MODEL_PRICES: Record<string, { input: number; output: number; cacheRead: number; cacheWrite?: number }> = {
  'claude-fable-5-1': { input: 10, output: 50, cacheRead: 0.25 },
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.2 },
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01 },
  'gpt-6.1-sol': { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 }
}

/** Estimated USD for `totals` at `model`'s list price; undefined for a model without a known price. */
export function costOf(model: string | undefined, t: UsageTotals): number | undefined {
  const id = model?.toLowerCase() ?? ''
  const key = Object.keys(MODEL_PRICES).filter((k) => id.startsWith(k)).sort((a, b) => b.length - a.length)[0]
  if (!key) return undefined
  const p = MODEL_PRICES[key]
  const fresh = Math.max(0, t.input - t.cacheRead - t.cacheWrite)
  const write1h = Math.min(t.cacheWrite1h, t.cacheWrite)
  const writes = p.cacheWrite !== undefined ? t.cacheWrite * p.cacheWrite : write1h * p.input * 2 + (t.cacheWrite - write1h) * p.input * 1.25
  return (fresh * p.input + t.cacheRead * p.cacheRead + writes + t.output * p.output) / 1e6
}

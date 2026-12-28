/** window.api.accounts — the renderer-facing API of the accounts feature, implemented in src/preload/features/accounts.ts. */

import type { ModelAgent } from '../types'
import type { CodexAccountQuota } from './quota'

/** Agent kinds that can have accounts (a plain shell has no login). */
export type AccountAgent = ModelAgent

export const ACCOUNT_AGENTS: AccountAgent[] = ['claude', 'codex', 'antigravity']

/** Id of the implicit account backed by the user's normal CLI config folder. */
export const DEFAULT_ACCOUNT_ID = 'default'

export interface Account {
  id: string
  agent: AccountAgent
  label: string
  /** Config folder the agent uses for this account (its login, sessions and settings). */
  dir: string
  isDefault: boolean
  /** Whether a new Codex pane can pick this account automatically. */
  inRotation?: boolean
  permissionWarning?: string
}

export interface FallbackPlan {
  order: string[]
  automatic: boolean
  spent?: string[]
  spentAt?: Record<string, number>
}

export function fallbackPlan(value: Partial<FallbackPlan> | undefined, accounts: Pick<Account, 'id'>[]): FallbackPlan {
  const valid = new Set(accounts.map((a) => a.id))
  const order = Array.isArray(value?.order) ? [...new Set(value.order.filter((id) => valid.has(id)))] : []
  const spent = Array.isArray(value?.spent) ? value.spent.filter((id) => order.includes(id)) : []
  const spentAt = Object.fromEntries(Object.entries(value?.spentAt ?? {}).filter(([id, at]) => spent.includes(id) && Number.isFinite(at)))
  return { order, automatic: order.length > 0 && value?.automatic === true, ...(spent.length ? { spent } : {}),
    ...(Object.keys(spentAt).length ? { spentAt } : {}) }
}

/** The list is a priority order. Its last entry may be the account the pane started on. */
export function nextFallback(plan: FallbackPlan, current: string, usedUp?: (id: string) => boolean): string | undefined {
  return plan.order.find((id) => id !== current && !plan.spent?.includes(id) && !usedUp?.(id))
}

export function markSpent(plan: FallbackPlan | undefined, id: string): FallbackPlan | undefined {
  if (!plan?.order.includes(id) || plan.spent?.includes(id)) return plan
  return { ...plan, spent: [...(plan.spent ?? []), id], spentAt: { ...plan.spentAt, [id]: Date.now() } }
}

/** Ignore cached readings and give new rejections time to propagate before retrying. */
export function recoverBackups(plan: FallbackPlan, readings: CodexAccountQuota[]): FallbackPlan {
  if (!plan.spent?.length) return plan
  const spent = plan.spent.filter((id) => {
    const r = readings.find((item) => item.account.id === id)
    if (!r || r.source !== 'codex-live' || r.stale || r.error || r.signedOut || r.rejected || !r.observedAt) return true
    if (r.observedAt < (plan.spentAt?.[id] ?? 0) + 300_000) return true
    const windows = [r.fiveHour, r.weekly].filter((w) => w !== null)
    return !windows.length || !windows.every((w) => w.usedPercent >= 0 && w.usedPercent < 100)
  })
  if (spent.length === plan.spent.length) return plan
  return fallbackPlan({ ...plan, spent }, plan.order.map((id) => ({ id })))
}

export interface AgentAccounts {
  agent: AccountAgent
  /** False when the CLI has no way to point it at another config folder. */
  supported: boolean
  /** Why accounts are unavailable, when they are. */
  unsupportedReason?: string
  /** Environment variable that selects the config folder, e.g. CLAUDE_CONFIG_DIR. */
  envVar?: string
  /** What to tell the user after opening a pane to sign in. */
  signInHint: string
  accounts: Account[]
  activeId: string
}

export type AccountsSnapshot = Record<AccountAgent, AgentAccounts>

/** An agent pane printed its CLI's usage-limit message. */
export interface LimitEvent {
  /** Issued by main for one limit in one process and turn. */
  waitId: string
  paneId: string
  agent: AccountAgent
  /** Account the pane's process was started with. */
  accountId: string
  /** When the limit resets (ms since epoch), if the message or the session log said. */
  resetsAt?: number
  /** The matched line, for display and debugging. */
  message: string
  /** When this limit was first reported. A repaint of the same message keeps it. */
  at: number
}

/** changed: another account, process or input since it was armed. busy: not idle right now. failed: it may not have arrived. */
export type ContinueResult = 'sent' | 'busy' | 'recheck' | 'changed' | 'unready' | 'failed'

export interface SwitchResult {
  ok: boolean
  /** True when the previous session was carried over and the agent restarted resuming it. */
  resumed: boolean
  sessionId?: string
  /** One sentence for the banner, e.g. why it fell back to a fresh start. */
  note: string
}

export interface AccountsApi {
  list: () => Promise<AccountsSnapshot>
  /** Creates an account with its own config folder. */
  add: (agent: AccountAgent, label: string) => Promise<Account>
  rename: (id: string, label: string) => Promise<void>
  /** Removes an added account and its config folder; the Default account can't be removed. */
  remove: (id: string) => Promise<void>
  /** Preferred account for new processes. Codex panes can share the other available accounts. */
  setActive: (agent: AccountAgent, id: string) => Promise<void>
  setInRotation: (id: string, enabled: boolean) => Promise<void>
  /**
   * Moves a pane to another account and restarts it with its session when available.
   */
  switchPane: (paneId: string, accountId: string, waitId?: string) => Promise<SwitchResult>
  /** Types "continue" once, only into the idle process on `accountId` that still owns this wait. */
  continuePane: (paneId: string, accountId: string, waitId: string, checkedEpoch?: number) => Promise<ContinueResult>
  /** The user handled a limit banner; a repaint of the same message shouldn't raise it again. */
  acknowledge: (paneId: string, waitId: string) => void
  onChange: (cb: (snapshot: AccountsSnapshot) => void) => () => void
  onLimit: (cb: (event: LimitEvent) => void) => () => void
}

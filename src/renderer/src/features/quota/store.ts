import { create } from 'zustand'
import {
  DEFAULT_QUOTA_SETTINGS,
  QUOTA_AGENTS,
  type AgentQuota,
  type QuotaAgent,
  type QuotaGroup,
  type QuotaReadings,
  type QuotaSettings
} from '@shared/features/quota'
import type { AgentAvailability } from '@shared/types'
import { recoverBackups, type LimitEvent } from '@shared/features/accounts'
import { selectActiveWorkspace, useStore } from '../../store'
import { useAccounts } from '../accounts/store'
import { recordSamples, type History } from './forecast'
import { effectiveUsed, isRejected, reportedUsed, type AgentInput } from './allocate'
import { accountReadings, groupUsage, quotaWindows, reportedGroupUsed, selectedQuotaGroup } from './groups'

/** How often readings refresh on their own while the view is open or auto-dispatch is on. */
const POLL_MS = 60_000
// Main runs providers in parallel. The slowest is Claude in main/features/quota.ts:
// 30s for SDK usage plus a 5s sign-in probe on failure. Allow extra time for IPC.
const READ_TIMEOUT_MS = 45_000
const BACKGROUND_POLL_MS = 5 * POLL_MS
/** A usage-limit message seen in a pane counts for this long unless a newer reading says otherwise. */
const LIMIT_HIT_MS = 60 * 60_000

export interface LogEntry {
  at: number
  text: string
}

export interface ResetWait {
  agent: QuotaAgent
  accountId?: string
  label?: string
  groupId?: string
  resetAt: number
  /** Only an explicit Run plan may accept this specific unreadable reset. */
  permit?: string
  windows: string[]
  reason: string
  retryAt: number
  delay: number
}

interface Retry {
  started: number
  delay: number
  retryAt: number
}

export interface QuotaState {
  resetWaits: ResetWait[]
  // Main round-trips this object in quota.json, including when auto-dispatch saves it.
  settings: QuotaSettings & { quotaSamples?: History }
  settingsLoaded: boolean
  readings: QuotaReadings | null
  loading: boolean
  checkedAt: number | null
  readError?: string
  failedRead?: Retry
  providerRetries?: Partial<Record<QuotaAgent, Retry>>
  /** Exhausted windows shared by every pane of this provider and account. */
  blocked?: Record<string, Blockers>
  /** Sequence of the request that supplied readings. A hit during it needs a later request. */
  readingRevision?: Partial<Record<QuotaAgent, number>>
  paneHits?: Record<string, { at: number; revision: number; epoch?: number; cleared?: boolean }>
  availability: AgentAvailability | null
  /** When a pane last printed a usage-limit message, per agent. */
  limitHits: Partial<Record<QuotaAgent, number>>
  /** Set only if the pane event itself supplied an id. */
  limitHitAccounts?: Partial<Record<QuotaAgent, string>>
  codexLimitHits: Partial<Record<string, number>>
  /** The view is mounted (polls faster, see poll()). */
  viewOpen: boolean
  log: LogEntry[]
}

export const useQuota = create<QuotaState>(() => ({
  resetWaits: [],
  settings: DEFAULT_QUOTA_SETTINGS,
  settingsLoaded: false,
  readings: null,
  loading: false,
  checkedAt: null,
  readError: undefined,
  availability: null,
  limitHits: {},
  codexLimitHits: {},
  viewOpen: false,
  log: []
}))

/** Fills in nested records a settings file from an older version may lack. */
function withDefaults(s: Partial<QuotaSettings>): QuotaSettings {
  const d = DEFAULT_QUOTA_SETTINGS
  return {
    ...d,
    ...s,
    capacity: { ...d.capacity, ...s.capacity },
    included: { ...d.included, ...s.included },
    manual: { ...d.manual, ...s.manual },
    autoDispatch: { ...s.autoDispatch },
    taskSizes: { ...s.taskSizes },
    overrides: { ...s.overrides }
  }
}

// Revalidate stored samples against the first provider snapshot before using or saving them.
let restored: History | undefined

export function updateSettings(patch: Partial<QuotaSettings>): void {
  const state = useQuota.getState()
  const settings = { ...state.settings, ...patch }
  if (patch.manual) {
    restored = undefined
    settings.quotaSamples = recordSamples(settings.quotaSamples ?? {}, state.readings, settings.manual, Date.now())
  }
  useQuota.setState({ settings })
  window.api.quota.saveSettings(settings)
}

export function addLog(text: string): void {
  useQuota.setState((s) => ({ log: [{ at: Date.now(), text }, ...s.log].slice(0, 40) }))
}

/** Only settings persist across app starts. A failed first check also ends the startup wait. */
export function waitingForFirstRead(state: QuotaState): boolean {
  return state.readings === null && state.readError === undefined
}

let refreshing: Promise<void> | null = null
let readRevision = 0

function clearSamples(): void {
  const pending = restored
  restored = undefined
  const { settings, settingsLoaded } = useQuota.getState()
  if (!pending && !Object.keys(settings.quotaSamples ?? {}).length) return
  const cleared = { ...settings, quotaSamples: {} }
  useQuota.setState({ settings: cleared })
  if (settingsLoaded) window.api.quota.saveSettings(cleared)
}

// Keep the original boundary even if a failed live read returns a cached
// snapshot with the old window removed. A request can span sleep and wake.
function expiredReset(r: AgentQuota, state: QuotaState, now: number): ResetWait | undefined {
  const groupId = selectedQuotaGroup(r, state.settings.antigravityQuotaGroup)?.id
  const expired = quotaWindows(r).filter((w) => w.groupId === groupId &&
    w.window?.resetsAt != null && w.window.resetsAt <= now)
  const rejected = !r.groups?.length && r.rejected && r.rejectedUntil && r.rejectedUntil <= now ? r.rejectedUntil : 0
  if (!expired.length && !rejected) return
  return {
    agent: r.agent, accountId: r.account?.id, label: r.account?.label, groupId,
    resetAt: Math.max(rejected, ...expired.map((w) => w.window!.resetsAt!)),
    windows: expired.map((w) => w.id), reason: 'Waiting for fresh limits after reset', retryAt: 0, delay: 0
  }
}

function sameAccount(wait: ResetWait, agent: QuotaAgent, id?: string): boolean {
  return wait.agent === agent && wait.accountId === id
}

function resetWait(state: QuotaState, agent: QuotaAgent, now: number, id?: string): ResetWait | undefined {
  const r = agent === 'codex' ? codexReading(state, id) : state.readings?.[agent]
  const group = selectedQuotaGroup(r ?? null, state.settings.antigravityQuotaGroup)?.id
  const wait = state.resetWaits.find((w) => sameAccount(w, agent, agent === 'codex' ? id : r?.account?.id) &&
    (!r?.groups?.length || w.groupId === group))
  const due = r && expiredReset(r, state, now)
  return due && (!wait || due.resetAt > wait.resetAt) ? due : wait
}

export function runPermit(state: QuotaState, agent: QuotaAgent, now: number): string | undefined {
  return agent === 'codex' ? undefined : resetWait(state, agent, now)?.permit
}

export function waitingForReset(state: QuotaState, agent: QuotaAgent, now: number, id?: string, permit?: string | true): boolean {
  const wait = resetWait(state, agent, now, id)
  return !!wait && !(wait.permit && (permit === true || permit === wait.permit))
}

function pendingResets(state: QuotaState, now: number): ResetWait[] {
  const waits = [...state.resetWaits]
  for (const r of accountReadings(state.readings)) {
    if (!r) continue // Older snapshots can omit unavailable agents.
    const due = expiredReset(r, state, now)
    if (!due) continue
    const i = waits.findIndex((w) => sameAccount(w, r.agent, r.account?.id) && w.groupId === due.groupId)
    if (i < 0) waits.push(due)
    else if (due.resetAt > waits[i].resetAt) {
      due.windows = [...new Set([...waits[i].windows, ...due.windows])]
      waits[i] = due
    }
  }
  return waits
}

/** Windows measured by the provider since `since`; null when this reading proves nothing about that time. */
function measuredSince(r: AgentQuota, groupId: string | undefined, since: number, now: number): ReturnType<typeof quotaWindows> | null {
  const windows = quotaWindows(r).filter((w) => w.groupId === groupId && w.window)
  return (r.readStartedAt == null || (r.readStartedAt >= since && r.readStartedAt <= now)) &&
    !r.stale && !r.error && !r.signedOut && r.source !== 'manual' && r.source !== 'unknown' &&
    r.observedAt != null && r.observedAt >= since && r.observedAt <= now && windows.length > 0 &&
    windows.every(({ window: w }) => Number.isFinite(w!.usedPercent) && w!.usedPercent >= 0 && (w!.resetsAt == null || w!.resetsAt > now))
    ? windows : null
}

function refusing(r: AgentQuota, groupId: string | undefined, now: number): boolean {
  return r.groups?.length ? groupUsage(r.groups.find((g) => g.id === groupId) ?? null, now).rejected : isRejected(r, now)
}

function accountReading(state: QuotaState, agent: QuotaAgent, id: string): AgentQuota | undefined {
  const r = agent === 'codex' ? codexReading(state, id) : state.readings?.[agent]
  return r?.account?.id === id ? r : undefined
}

const hitKey = (agent: QuotaAgent, id?: string): string => JSON.stringify([agent, id])

/** An unassigned hit invalidates evidence for the agent, without marking every backup as spent. */
function recentHit(state: QuotaState, agent: QuotaAgent, id: string, r: AgentQuota | null, now: number, resuming = false): boolean {
  const hit = agent === 'codex' ? state.codexLimitHits[id] : state.limitHitAccounts?.[agent] === id ? state.limitHits[agent] : undefined
  if (hit !== undefined && hit <= now && recentLimitHit(hit, r, now) !== null) return true
  return (resuming ? [id, undefined] : [id]).some((account) => {
    const event = state.paneHits?.[hitKey(agent, account)]
    if (!event || (!resuming && (event.cleared || now - event.at >= LIMIT_HIT_MS))) return false
    return !r || event.revision >= (state.readingRevision?.[agent] ?? 0) ||
      (event.at <= now && event.at > Math.min(r.observedAt ?? 0, r.readStartedAt ?? Infinity))
  })
}

export function hitEpoch(agent: QuotaAgent, id: string): number | undefined {
  return useQuota.getState().paneHits?.[hitKey(agent, id)]?.epoch
}

export function requireFresh(agent: QuotaAgent, id: string, epoch = hitEpoch(agent, id)): void {
  useQuota.setState((s) => ({ paneHits: {
    ...s.paneHits, [hitKey(agent, id)]: { at: Date.now(), revision: readRevision, epoch }
  } }))
}

// A partial answer can release individual windows. It cannot erase the others.
type Blockers = Record<string, { resetAt: number; seenAt: number; undated?: boolean }>

function block(windows: Blockers, id: string, reset: number | null | undefined, seenAt: number): void {
  const prior = windows[id]
  const resetAt = Math.max(reset ?? 0, prior?.resetAt > seenAt ? prior.resetAt : 0)
  // Without a time of its own it also counts for a while after an older reset time.
  windows[id] = { resetAt, seenAt, undated: !reset }
}

function blockingWindows(state: QuotaState, readings: QuotaReadings, started: number, skip: QuotaAgent[]): QuotaState['blocked'] {
  const blocked = { ...state.blocked }
  const now = Date.now()
  for (const r of accountReadings(readings)) {
    if (!r?.account || r.agent === 'antigravity' || skip.includes(r.agent)) continue
    const key = hitKey(r.agent, r.account.id)
    const windows = { ...blocked[key] }
    for (const { id, window } of quotaWindows(r)) {
      if (!window) continue
      if (window.usedPercent >= 100) {
        if (window.resetsAt || (!r.stale && !r.error && r.observedAt != null)) {
          block(windows, id, window.resetsAt, r.observedAt ?? started)
        }
      } else if (windows[id] && state.paneHits?.[key]?.revision !== readRevision) {
        const { resetAt, seenAt } = windows[id]
        const since = Math.max(resetAt, seenAt <= now ? seenAt : 0)
        if (started >= since && measuredSince(r, undefined, since, now)) delete windows[id]
      }
    }
    if (Object.keys(windows).length) blocked[key] = windows
    else delete blocked[key]
  }
  return blocked
}

const standardWindows = ['five-hour', 'weekly']

function namedWindow(message: string): string | undefined {
  const model = /\busage limit for ([\w.-]+)/i.exec(message)?.[1]?.replace(/\.$/, '')
  if (model) return model
  if (/\bworkspace is out of credits/i.test(message)) return 'workspace credits'
  const text = message.replace(/^You['’]ve (?:hit|reached) your /i, '')
  if (/^(?:limit\b|(?:Goal paused · |Paused · |Claude(?: AI)? )?usage limit\b)/i.test(text)) return
  const name = /^(.+?) (?:limit|budget)\b/i.exec(text)?.[1]
  if (!name) return
  if (/^weekly$/i.test(name)) return 'weekly'
  if (/^(?:5[- ]hour|five[- ]hour|session)$/i.test(name)) return 'five-hour'
  return name
}

export function recordLimit({ agent, accountId, message, resetsAt, at }: LimitEvent): void {
  const state = useQuota.getState()
  const key = hitKey(agent, accountId)
  const windows = { ...state.blocked?.[key] }
  const name = namedWindow(message)
  const r = accountReading(state, agent, accountId)
  const known = r ? quotaWindows(r).filter((w) => w.window) : []
  const full = known.filter((w) => w.window!.usedPercent >= 100)
  const ids = (full.length ? full : known).map((w) => w.id)
  for (const id of name ? [name] : ids.length ? ids : standardWindows) block(windows, id, resetsAt, at)
  useQuota.setState({ blocked: { ...state.blocked, [key]: windows } })
}

export function unreadableLimit(state: QuotaState, agent: QuotaAgent, id: string): string | undefined {
  const name = Object.keys(state.blocked?.[hitKey(agent, id)] ?? {}).find((w) => !standardWindows.includes(w))
  if (name) return 'The ' + name + ' limit cannot be read. Use Continue now to resume by hand.'
}

/** Only a fresh measurement of the pane's account can release it. Dispatch reserve is separate. */
export function limitsSince(state: QuotaState, agent: QuotaAgent, id: string, since: number, now: number):
  { state: 'free' | 'used' | 'unread'; resetsAt?: number; missing?: string } {
  const r = accountReading(state, agent, id)
  const groupId = selectedQuotaGroup(r ?? null, state.settings.antigravityQuotaGroup)?.id
  const blocked = state.blocked?.[hitKey(agent, id)] ?? {}
  const end = Math.max(0, ...Object.values(blocked).map((w) => w.resetAt))
  if (end > now) return { state: 'used', resetsAt: end }
  const boundary = Math.max(since, end)
  const windows = r && measuredSince(r, groupId, boundary, now)
  if (!r || state.checkedAt == null || state.checkedAt < boundary || state.checkedAt > now ||
      state.readError || recentHit(state, agent, id, r, now, true)) return { state: 'unread' }
  const missing = Object.keys(blocked).find((id) => !windows?.some((w) => w.id === id))
  if (missing || !windows) return { state: 'unread', missing }
  if (windows.some((w) => w.window!.usedPercent >= 100) || refusing(r, groupId, now)) {
    return { state: 'used', resetsAt: r.rejectedUntil ?? undefined }
  }
  return Object.keys(blocked).length ? { state: 'unread' } : { state: 'free' }
}

/** Known to be used up now. A full window stays full until it ends, however old the reading is. */
export function accountUsedUp(state: QuotaState, agent: QuotaAgent, id: string, now: number): boolean {
  const r = accountReading(state, agent, id)
  if (recentHit(state, agent, id, r ?? null, now)) return true
  if (Object.values(state.blocked?.[hitKey(agent, id)] ?? {}).some(({ resetAt, seenAt, undated }) =>
    resetAt > now || (undated && seenAt <= now && now - seenAt < LIMIT_HIT_MS))) return true
  if (!r) return false
  const groupId = selectedQuotaGroup(r, state.settings.antigravityQuotaGroup)?.id
  const fresh = !r.stale && !r.error && r.observedAt != null && r.observedAt <= now && now - r.observedAt < LIMIT_HIT_MS
  return quotaWindows(r).some(({ groupId: g, window: w }) => g === groupId && !!w && w.usedPercent >= 100 &&
    (w.resetsAt != null ? w.resetsAt > now : fresh)) ||
    (!r.stale && (r.rejectedUntil != null ? r.rejectedUntil > now : fresh) && refusing(r, groupId, now))
}

function afterRead(state: QuotaState, started: number, readings?: QuotaReadings, skip: QuotaAgent[] = []): ResetWait[] {
  const now = Date.now()
  const previous = pendingResets(state, now)
  const waits = readings ? pendingResets({ ...state, readings, resetWaits: previous }, now) : previous
  const rows = accountReadings(readings ?? null)
  return waits.flatMap((wait) => {
    if (skip.includes(wait.agent) || started < wait.resetAt) return [wait]
    const r = rows.find((row) => row && sameAccount(wait, row.agent, row.account?.id))
    const windows = (r && measuredSince(r, wait.groupId, wait.resetAt, now)) ?? []
    const fresh = windows.length > 0 && wait.windows.every((id) => windows.some((w) => w.id === id))
    const used = Math.max(...windows.map((w) => w.window!.usedPercent))
    const rejected = !!r && refusing(r, wait.groupId, now)
    const reason = !readings ? 'Limit read failed after reset' : !fresh ? 'No fresh limits after reset'
      : rejected || used >= 100 ? 'Still exhausted after reset'
      : 100 - used < state.settings.reservePercent ? 'Still below reserve after reset' : null
    if (!reason) return []
    const delay = Math.min(300_000, wait.delay ? wait.delay * 2 : 10_000)
    const permit = !fresh && wait.agent !== 'codex' && !r?.signedOut
      ? JSON.stringify([wait.agent, wait.accountId, wait.groupId, wait.resetAt]) : undefined
    return [{ ...wait, reason, permit, delay, retryAt: now + delay }]
  })
}

/** The dispatch timer and the view poll share a single request and retry deadline. */
export function checkResets(now: number, onRead?: () => void): boolean {
  const state = useQuota.getState()
  const waits = pendingResets(state, now)
  if (!waits.length) return false
  // A new reset can be discovered in the same millisecond as a different
  // failure. Only a wait that has already been checked inherits backoff.
  const due = waits.some((w) => w.resetAt <= now && (w.retryAt === 0 ||
    ((w.retryAt <= now || w.retryAt - now > BACKGROUND_POLL_MS) && !failedRetry(state, now, w.resetAt, w.agent))))
  if (!refreshing && due && selectActiveWorkspace(useStore.getState())) {
    useQuota.setState({ resetWaits: waits })
    void refresh(true, true).then(onRead)
  }
  return true
}

export function failedRetry(state: QuotaState, now: number, since = 0, agent?: QuotaAgent): Retry | undefined {
  const retry = state.readError ? state.failedRead : agent && state.providerRetries?.[agent]
  if (!retry || retry.started < since || retry.started > now || retry.retryAt <= now) return
  // A replacement snapshot must not inherit a previous provider error.
  if (!state.readError && !accountReadings(state.readings).some((r) => r?.agent === agent && r.error)) return
  return retry
}

function nextRetry(started: number, previous?: Retry): Retry {
  const delay = Math.min(BACKGROUND_POLL_MS, previous ? previous.delay * 2 : 10_000)
  return { started, delay, retryAt: Date.now() + delay }
}

/** Manual Refresh bypasses backoff. Automatic reads omit only providers still backing off. */
export function refresh(force = false, automatic = false): Promise<void> {
  if (refreshing) return refreshing
  const workspace = selectActiveWorkspace(useStore.getState())
  if (!workspace) return Promise.resolve()
  // A request started before sleep must not look like a fresh check when its reply arrives on wake.
  const checkedAt = Date.now()
  const state = useQuota.getState()
  const skip = automatic ? QUOTA_AGENTS.filter((agent) => {
    const retry = failedRetry(state, checkedAt, 0, agent)
    if (!retry) return false
    const crossed = (reset = 0): boolean => retry.started < reset && reset <= checkedAt
    return !state.resetWaits.some((w) => w.agent === agent && (w.retryAt === 0 || crossed(w.resetAt))) &&
      !useAccounts.getState().banners.some((b) => b.agent === agent && b.phase === 'armed' && crossed(b.resetsAt))
  }) : []
  if (skip.length === QUOTA_AGENTS.length) return Promise.resolve()
  const revision = ++readRevision
  const snapshot = useAccounts.getState().snapshot
  useQuota.setState({ loading: true })
  const read = window.api.quota
    .read({ force, cwd: workspace?.path, ...(skip.length ? { skip } : {}) })
    .then((readings) => {
      // IPC cannot be cancelled. A late result is useful only until another read or account change.
      if (revision !== readRevision) return
      const q = useQuota.getState()
      const providerRetries = { ...q.providerRetries }
      const readingRevision = { ...q.readingRevision }
      const rows = accountReadings(readings)
      for (const agent of QUOTA_AGENTS) {
        if (skip.includes(agent)) {
          if (q.readings) readings = { ...readings, [agent]: q.readings[agent],
            ...(agent === 'codex' ? { codexAccounts: q.readings.codexAccounts } : {}) }
          continue
        }
        readingRevision[agent] = revision
        if (rows.some((r) => r?.agent === agent && r.error)) {
          providerRetries[agent] = nextRetry(checkedAt, providerRetries[agent])
        } else delete providerRetries[agent]
      }
      // Codex already reports IDs. Only attribute the other providers to a known active profile.
      for (const agent of ['claude', 'antigravity'] as const) {
        const entry = snapshot?.[agent]
        const active = entry?.accounts.find((a) => a.id === entry.activeId)
        let reading = readings[agent]
        if (!reading) continue
        if (active && !reading.account) reading = { ...reading, account: { id: active.id, label: active.label } }
        // A failed CLI can return an empty row instead of its cached snapshot.
        // Retain the last limits (including weekly reserve) only for the same profile.
        const previous = q.readings?.[agent]
        if (reading.source === 'unknown' && reading.error && !reading.signedOut && previous &&
            previous.account?.id === reading.account?.id && resetWait(q, agent, Date.now())) {
          reading = { ...previous, stale: true, error: reading.error }
        }
        readings = { ...readings, [agent]: reading }
      }
      const quotaSamples = recordSamples(restored ?? q.settings.quotaSamples ?? {}, readings, q.settings.manual, Date.now())
      restored = undefined
      const settings = { ...q.settings, quotaSamples }
      useQuota.setState({
        checkedAt, readingRevision, readError: undefined, failedRead: undefined, providerRetries,
        readings, settings, blocked: blockingWindows(q, readings, checkedAt, skip), resetWaits: afterRead(q, checkedAt, readings, skip)
      })
      if (q.settingsLoaded) window.api.quota.saveSettings(settings)
      if (!readings.codexAccounts?.length) return
      const state = useStore.getState()
      for (const workspace of state.workspaces) {
        for (const pane of workspace.panes) {
          if (pane.agent !== 'codex' || !pane.fallback?.spent?.length) continue
          const plan = recoverBackups(pane.fallback, readings.codexAccounts)
          if (plan !== pane.fallback) state.setPaneFallback(workspace.id, pane.id, plan)
        }
      }
    })
  let timer: ReturnType<typeof setTimeout>
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Usage request timed out after ${READ_TIMEOUT_MS / 1000} seconds`)), READ_TIMEOUT_MS)
  })
  const run = Promise.race([read, timeout])
    .catch((e: unknown) => {
      if (revision !== readRevision) return
      const readError = (e instanceof Error ? e.message : String(e)) || 'Request failed'
      useQuota.setState((s) => {
        return { readError, failedRead: nextRetry(checkedAt, s.failedRead), resetWaits: afterRead(s, checkedAt, undefined, skip) }
      })
      clearSamples()
      addLog(`Could not read usage: ${readError}`)
    })
    .finally(() => {
      clearTimeout(timer)
      useQuota.setState({ loading: false })
      if (refreshing === run) {
        refreshing = null
        const waits = useQuota.getState().resetWaits
        const now = Date.now()
        const crossed = (at?: number): boolean => at !== undefined && checkedAt < at && at <= now
        if (waits.some((w) => crossed(w.resetAt)) ||
            useAccounts.getState().banners.some((b) => b.phase === 'armed' && crossed(b.resetsAt)) ||
            (!force && !waits.length && now - checkedAt >= POLL_MS)) return refresh(true, true)
      }
    })
  refreshing = run
  return run
}

export const AGENT_NAMES: Record<QuotaAgent, string> = { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity' }

/** What the allocation should believe about an agent: manual estimate, else the reading. */
export interface Effective {
  agent: QuotaAgent
  reading: AgentQuota | null
  quotaGroup?: QuotaGroup | null
  manual: number | null
  fiveHourUsed: number | null
  weeklyUsed: number | null
  rejected: boolean
  /** A pane printed a usage-limit message after the last reading. */
  limitHitAt: number | null
  limitHitAccountId?: string
}

export function recentLimitHit(hit: number | undefined, reading: AgentQuota | null, now: number): number | null {
  return hit !== undefined && now - hit < LIMIT_HIT_MS && hit > (reading?.observedAt ?? 0) ? hit : null
}

export function codexLimitHit(state: QuotaState, reading: AgentQuota, now: number): number | null {
  return reading.account ? recentLimitHit(state.codexLimitHits[reading.account.id], reading, now) : null
}

/** Provider displays exclude manual estimates and unmeasured reset windows. */
export function providerUsage(state: QuotaState, agent: QuotaAgent, now: number): Effective {
  const e = effective(state, agent, now, null)
  return e.quotaGroup ? { ...e, fiveHourUsed: reportedGroupUsed(e.quotaGroup, now) } : e
}

export function effective(state: QuotaState, agent: QuotaAgent, now: number, manual = state.settings.manual[agent]): Effective {
  const reading = state.readings?.[agent] ?? null
  const limitHitAt = agent === 'codex' && reading?.account
    ? codexLimitHit(state, reading, now)
    : recentLimitHit(state.limitHits[agent], reading, now)
  const limitHitAccountId = limitHitAt === null ? undefined
    : agent === 'codex' ? reading?.account?.id : state.limitHitAccounts?.[agent]
  const grouped = agent === 'antigravity' && !!reading?.groups?.length
  const quotaGroup = grouped ? selectedQuotaGroup(reading, state.settings.antigravityQuotaGroup) : undefined
  const usage = groupUsage(quotaGroup ?? null, now)
  const rejected = (grouped ? usage.rejected : isRejected(reading, now)) || limitHitAt !== null
  if (manual !== null && manual !== undefined) {
    return { agent, reading, quotaGroup, manual, fiveHourUsed: manual, weeklyUsed: null, rejected, limitHitAt, limitHitAccountId }
  }
  if (grouped) return { agent, reading, quotaGroup, manual: null, fiveHourUsed: usage.used, weeklyUsed: null, rejected, limitHitAt, limitHitAccountId }
  return {
    agent,
    reading,
    manual: null,
    fiveHourUsed: reportedUsed(reading?.fiveHour ?? null, now),
    weeklyUsed: reportedUsed(reading?.weekly ?? null, now),
    rejected: isRejected(reading, now) || limitHitAt !== null,
    limitHitAt, limitHitAccountId
  }
}

// The preferred reading must never stand in for a different pinned account.
function codexReading(state: QuotaState, accountId?: string): AgentQuota | undefined {
  const preferred = state.readings?.codex
  return state.readings?.codexAccounts?.find((r) => r.account.id === accountId) ??
    (preferred?.account?.id === accountId ? preferred : undefined)
}

export function codexInput(state: QuotaState, now: number, accountId?: string): AgentInput {
  const preferred = state.readings?.codex
  const accounts = state.readings?.codexAccounts
  const reading = codexReading(state, accountId)
  const missing = !reading && !!(accountId || accounts?.length || preferred?.account)
  const manual = state.settings.manual.codex
  const hit = accountId ? state.codexLimitHits[accountId] : state.limitHits.codex
  const unavailable = missing || reading?.stale || reading?.signedOut || waitingForReset(state, 'codex', now, accountId)
  const five = effectiveUsed(reading?.fiveHour ?? null, now)
  const weekly = effectiveUsed(reading?.weekly ?? null, now)
  return {
    agent: 'codex',
    installed: !!state.availability?.codex,
    included: state.settings.included.codex,
    capacity: state.settings.capacity.codex,
    fiveHourUsed: unavailable ? null : manual == null ? five : Math.max(manual, five ?? 0),
    weeklyUsed: unavailable ? null : weekly,
    rejected: isRejected(reading ?? null, now) || recentLimitHit(hit, reading ?? null, now) !== null
  }
}

export function agentInputs(state: QuotaState, now: number, permit?: string | true): AgentInput[] {
  return QUOTA_AGENTS.map((agent) => {
    const e = effective(state, agent, now)
    return {
      agent,
      // Only an explicit Run plan may estimate a reset window when the read failed.
      fiveHourUsed: e.fiveHourUsed ?? (permit && runPermit(state, agent, now) ? 0 : null),
      weeklyUsed: e.weeklyUsed,
      capacity: state.settings.capacity[agent],
      installed: state.availability?.[agent] ?? false,
      included: state.settings.included[agent],
      rejected: e.rejected || waitingForReset(state, agent, now, e.reading?.account?.id, permit)
    }
  })
}

export function clearLimitHit(agent: QuotaAgent, accountId?: string): void {
  useQuota.setState((s) => {
    const paneHits = { ...s.paneHits }
    // Clearing a dispatch flag cannot authorize an old automatic continuation.
    const key = hitKey(agent, accountId ?? s.limitHitAccounts?.[agent])
    if (paneHits[key]) paneHits[key] = { ...paneHits[key], cleared: true }
    return agent === 'codex' && accountId
      ? { paneHits, codexLimitHits: { ...s.codexLimitHits, [accountId]: undefined } }
      : { paneHits, limitHits: { ...s.limitHits, [agent]: undefined }, limitHitAccounts: { ...s.limitHitAccounts, [agent]: undefined } }
  })
}

// ---------- module-level wiring: runs once, whether or not the view is open ----------

let started = false

export function startQuota(): void {
  if (started) return
  started = true
  window.api.quota.loadSettings()
    .then((s: Partial<QuotaState['settings']>) => {
      const { quotaSamples, ...saved } = s
      const settings = withDefaults(saved)
      const { readings, settings: previous } = useQuota.getState()
      if (!readings) restored = quotaSamples
      const samples = recordSamples(quotaSamples ?? previous.quotaSamples ?? {}, readings, settings.manual, Date.now())
      useQuota.setState({ settings: { ...settings, quotaSamples: samples }, settingsLoaded: true })
    })
    .catch(() => {
      useQuota.setState({ settingsLoaded: true })
      addLog('Could not load quota settings; using defaults')
    })
  // App shares startup detection and manual refreshes with the Code launcher.
  useStore.subscribe((s, prev) => {
    if (s.loaded !== prev.loaded || s.activeWorkspaceId !== prev.activeWorkspaceId) void refresh()
  })
  window.api.accounts.onChange(() => {
    readRevision++
    clearSamples()
    void (refreshing ?? Promise.resolve()).then(() => refresh())
  })
  window.api.quota.onLimitHit((agent, accountId, epoch) => {
    const now = Date.now()
    const paneHits = { ...useQuota.getState().paneHits, [hitKey(agent, accountId)]: { at: now, revision: readRevision, epoch } }
    if (agent === 'codex' && accountId) {
      useQuota.setState((s) => ({ paneHits, codexLimitHits: { ...s.codexLimitHits, [accountId]: now } }))
      const label = useQuota.getState().readings?.codexAccounts?.find((r) => r.account.id === accountId)?.account.label
      addLog(`Codex${label ? ` · ${label}` : ''} reported a usage limit`)
    } else {
      useQuota.setState((s) => ({ paneHits, limitHits: { ...s.limitHits, [agent]: now },
        limitHitAccounts: { ...s.limitHitAccounts, [agent]: accountId } }))
      addLog(`${AGENT_NAMES[agent]} reported a usage limit and is paused for new work`)
    }
  })
  const poll = (focused = false): void => {
    const { viewOpen, settings, checkedAt } = useQuota.getState()
    const auto = Object.values(settings.autoDispatch).some(Boolean)
    const now = Date.now()
    checkResets(now)
    if (refreshing || failedRetry(useQuota.getState(), now)) return
    const interval = focused || viewOpen || auto ? POLL_MS : BACKGROUND_POLL_MS
    if (!checkedAt || now < checkedAt || now - checkedAt >= interval) void refresh(true, true)
  }
  setInterval(() => poll(), 5_000)
  window.addEventListener('focus', () => poll(true))
  document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(true) })
  void refresh()
}

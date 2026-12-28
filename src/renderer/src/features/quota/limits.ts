import type { AgentQuota, QuotaAgent } from '@shared/features/quota'
import { DEFAULT_ACCOUNT_ID, type Account } from '@shared/features/accounts'
import type { AgentStatus, Task, Workspace } from '@shared/types'
import { computeShares, hasLaunchRoom, isRejected, reportedUsed } from './allocate'
import type { useDispatch } from './dispatch'
import { estimateReserve } from './forecast'
import { taskPaneBusy } from '../tasks/execution'
import { ago, deliveryLabels, forecastText, pct, readingSourceLine, reasonText } from './format'
import { accountReadings, quotaWindows } from './groups'
import { AGENT_NAMES, agentInputs, codexInput, codexLimitHit, effective, recentLimitHit, type QuotaState } from './store'

export interface NotableLimit {
  id: string
  agent: QuotaAgent
  accountId?: string
  accountLabel?: string
  window: string
  kind: 'exhausted' | 'rejected' | 'reserve' | 'forecast'
  recordedAt: number | null
  resetsAt: number | null
  message: string
}

export interface AccountFacts {
  agent: QuotaAgent
  accountId?: string
  accountLabel?: string
  exclusion: string | null
  notice?: string
  forecasts: string[]
}

export interface Reservation {
  agent: QuotaAgent
  accountId?: string
  starting: boolean
  paneId?: string
}

/** A task can briefly appear in both the queue and a launch during a dispatch pass. */
export function dispatchReservations(workspaceId: string, dispatch: ReturnType<typeof useDispatch.getState>): Map<string, Reservation> {
  const reservations = new Map<string, Reservation>()
  for (const item of dispatch.queue) {
    if (item.workspaceId === workspaceId) reservations.set(item.taskId, { ...item, starting: false })
  }
  for (const item of Object.values(dispatch.preparing)) {
    if (item.workspaceId === workspaceId) reservations.set(item.taskId, { ...item, starting: true, paneId: item.targetPaneId })
  }
  for (const [paneId, item] of Object.entries(dispatch.launching)) {
    if (item.workspaceId === workspaceId) reservations.set(item.taskId, { ...item, starting: true, paneId })
  }
  return reservations
}

type PlanContext = (Workspace | { tasks: Task[]; panes?: never }) & {
  providers?: Map<string, QuotaAgent | null>
  planned?: Map<string, string>
  /** Default account of a sent card at the time of sending; it may have changed since. */
  defaults?: Map<string, string>
  reservations?: Map<string, Reservation>
  statuses?: Record<string, AgentStatus>
  profiles?: Pick<Account, 'agent' | 'id' | 'label'>[]
}

type Labels = Map<string, Map<QuotaAgent, string>>

function accountLabels(state: QuotaState, plan?: PlanContext): Labels {
  const labels: Labels = new Map()
  const register = (agent: QuotaAgent, id: string, label: string): void => {
    if (!labels.has(id)) labels.set(id, new Map())
    labels.get(id)!.set(agent, label)
  }
  for (const r of accountReadings(state.readings)) if (r.account) register(r.agent, r.account.id, r.account.label)
  for (const p of plan?.profiles ?? []) register(p.agent, p.id, p.label)
  return labels
}

export interface Assignment {
  taskId: string
  agent?: QuotaAgent
  accountId?: string
  state: 'reserved' | 'sending' | 'running' | 'planned'
  /** A receipt can differ from the account originally selected for the same provider. */
  plannedAccountId?: string
}

function receiptFor(delivery: NonNullable<Task['delivery']>, plan: PlanContext, labels: Labels) {
  // A closed pane leaves no provider on the receipt. "default" belongs to every provider.
  const id = delivery.accountId
  const owners = id ? labels.get(id) : undefined
  const pane = plan.panes?.find((p) => p.id === delivery.paneId)
  const provider = pane?.agent ?? (id !== DEFAULT_ACCOUNT_ID && owners?.size === 1 ? [...owners.keys()][0] : undefined)
  const agent: QuotaAgent | undefined = provider === 'claude' || provider === 'antigravity' || provider === 'codex'
    ? provider : undefined
  return { agent, accountId: agent && owners?.has(agent) ? id : undefined }
}

/** Resolve each active card once. A finished card's receipt is history, never a new assignment. */
function assignCards(plan: PlanContext | undefined, labels: Labels): Map<string, Assignment> {
  const assignments = new Map<string, Assignment>()
  if (!plan) return assignments
  for (const task of plan.tasks) {
    if (task.status !== 'todo' && task.status !== 'in_progress') continue
    const taskId = task.id
    const reserved = plan.reservations?.get(taskId)
    const planned = plan.planned?.get(taskId)
    // Only Codex gets account ids from planFor. A queue handoff retains the old
    // id, whereas preparing and launching capture a new provider-bound id.
    const agent = reserved?.agent ?? (plan.providers ? plan.providers.get(taskId) : planned ? 'codex' : undefined)
    const id = reserved ? (reserved.starting || agent === 'codex' ? reserved.accountId : undefined)
      : agent === 'codex' ? planned : undefined
    const accountId = id && agent && labels.get(id)?.has(agent) ? id : undefined
    const delivery = task.delivery
    if (delivery && delivery.state !== 'failed') {
      const receipt = receiptFor(delivery, plan, labels)
      const state = delivery.state === 'running' || delivery.state === 'submitted' ? 'running' : 'sending'
      assignments.set(taskId, { taskId, state, ...receipt,
        plannedAccountId: receipt.accountId && receipt.agent === agent ? id : undefined })
    } else if (agent) {
      assignments.set(taskId, { taskId, agent, accountId, state: reserved ? 'reserved' : 'planned' })
    }
  }
  return assignments
}

function accountRoutes(state: QuotaState, plan: PlanContext | undefined, assignments: Map<string, Assignment>, labels: Labels, idle: Map<string, boolean>, canLaunchDefault: boolean) {
  const routes = new Map<string, string[]>()
  if (!plan) return routes
  for (const task of plan.tasks) {
    const entry = assignments.get(task.id)
    const delivery = task.delivery?.state === 'failed' ? undefined : task.delivery
    const target = entry ?? (delivery && receiptFor(delivery, plan, labels))
    if (!target) continue
    const { agent, accountId } = target
    const status = !delivery ? 'Planned account' : delivery.state === 'submitted' || delivery.state === 'running'
      ? 'Sent to' : deliveryLabels[delivery.state]
    if (!agent || !accountId) {
      routes.set(task.id, [status + ' · account not known'])
      continue
    }
    const preferred = (delivery && plan.defaults?.get(task.id)) || state.readings?.[agent]?.account?.id
    const planned = entry?.plannedAccountId
    const plannedCodex = agent === 'codex' && !delivery
    if (!plannedCodex && preferred === accountId && (!planned || planned === preferred)) continue
    const lines: string[] = []
    const defaultLabel = preferred && labels.get(preferred)?.get(agent)
    if (defaultLabel && (preferred !== accountId || planned)) lines.push('Default account · ' + defaultLabel)
    if (planned) lines.push('Planned account · ' + (labels.get(planned)?.get(agent) ?? planned.slice(0, 8) + ' (removed account)'))
    lines.push(status + ' · ' + labels.get(accountId)?.get(agent))
    if (plannedCodex && !idle.get(accountId) && !plan.reservations?.get(task.id)?.starting) {
      if (accountId === preferred && canLaunchDefault) lines.push('Opens a new pane')
      else if (idle.has(accountId)) lines.push('Waiting for an idle pane on this account')
    }
    routes.set(task.id, lines)
  }
  return routes
}

/** A busy account still participates in the split. */
function codexPanes(plan?: PlanContext): Map<string, boolean> {
  const idle = new Map<string, boolean>()
  if (!plan?.panes) return idle
  const reserved = new Set(Array.from(plan.reservations?.values() ?? [], (item) => item.paneId))
  for (const p of plan.panes) {
    if (p.agent !== 'codex' || !p.accountId || p.swarmId || plan.statuses?.[p.id] === 'exited') continue
    const free = (!plan.statuses || plan.statuses[p.id] === 'idle') && !reserved.has(p.id) && !taskPaneBusy(plan, p.id)
    idle.set(p.accountId, free || !!idle.get(p.accountId))
  }
  return idle
}

function codexLaunchRoom(state: QuotaState, plan?: PlanContext): boolean {
  if (!plan?.panes) return false
  const pending = Array.from(plan.reservations?.values() ?? []).filter((r) => r.starting && !r.paneId)
  return hasLaunchRoom(plan.panes, plan.statuses, pending.map((r) => r.agent), 'codex', state.settings.maxParallel)
}

function paneReason(r: AgentQuota, state: QuotaState, idle: Map<string, boolean>, room: boolean, plan?: PlanContext): string | null {
  if (!plan?.panes || r.agent !== 'codex' || !r.account || idle.has(r.account.id)) return null
  if (r.account.id !== state.readings?.codex.account?.id) return 'No workspace pane for this account. New panes use the default'
  return room ? null : 'No pane, and no room to start one'
}

function localReset(at: number | null | undefined): string {
  return at == null ? 'reset unknown' : 'reset ' + new Date(at).toLocaleString() + ' local time'
}

/** Read only the supplied snapshot. Forecasts never change the allocation or eligibility. */
export function explainQuota(state: QuotaState, now: number, plan?: PlanContext): {
  accounts: AccountFacts[]; assignments: Map<string, Assignment>; routes: Map<string, string[]>; limits: NotableLimit[]
  /** The Codex account a new pane can be opened on now. Its tasks do not wait for a pane. */
  launchable?: string
} {
  const accounts: AccountFacts[] = []
  const limits: NotableLimit[] = []
  const { reservePercent: reserve, manual } = state.settings
  // A provider-wide pause affects dispatch but is not evidence against the default
  // account. Evaluate each reading independently, then append unpaired pane events.
  const snapshot = { ...state, limitHits: {} }
  const inputs = agentInputs(snapshot, now)
  const readings = accountReadings(state.readings)
  const labels = accountLabels(state, plan)
  const assignments = assignCards(plan, labels)
  const idle = codexPanes(plan)
  const room = codexLaunchRoom(state, plan)
  const defaultId = state.readings?.codex.account?.id
  const canLaunchDefault = room && !computeShares([codexInput(state, now, defaultId)], reserve)[0].reason
  const recipients = new Map<QuotaAgent, Set<string>>()
  for (const { agent, accountId, plannedAccountId } of assignments.values()) {
    if (!agent) continue
    if (!recipients.has(agent)) recipients.set(agent, new Set())
    if (accountId) recipients.get(agent)!.add(accountId)
    if (plannedAccountId) recipients.get(agent)!.add(plannedAccountId)
  }
  const excluded = (agent: QuotaAgent, id?: string): boolean =>
    assignments.size > 0 && !(id && recipients.get(agent)?.has(id))
  const allProvidersKnown = [...assignments.values()].every((entry) => entry.agent)
  const destinations = [...recipients.keys()].map((agent) => AGENT_NAMES[agent]).join(', ')
  for (const r of readings) {
    const agent = r.agent
    const accountId = r.account?.id
    const e = effective(state, agent, now)
    const hit = agent === 'codex' ? codexLimitHit(state, r, now)
      : accountId && accountId === e.limitHitAccountId ? e.limitHitAt : null
    const input = agent === 'codex' ? codexInput(snapshot, now, accountId) : inputs.find((i) => i.agent === agent)!
    const [share] = computeShares([{ ...input, rejected: input.rejected || hit !== null }], reserve)
    const windows = quotaWindows(r).map((entry) => ({ ...entry, used: reportedUsed(entry.window, now) }))
    const forecasts: string[] = []
    const source = r.source === 'unknown' ? 'source unknown · freshness unknown'
      : readingSourceLine(r, now) + (r.observedAt == null ? ' · freshness unknown' : '')
    const add = (id: string, window: string, kind: NotableLimit['kind'], resetsAt: number | null,
      message: string, recordedAt = r.observedAt): void => {
      limits.push({ id: JSON.stringify([agent, accountId, id]), agent, accountId, accountLabel: r.account?.label,
        window, kind, recordedAt, resetsAt, message })
    }
    let exhaustedForPlan = false
    for (const { id, label, window: w, groupId, used } of windows) {
      if (!w || used === null) continue
      const left = 100 - used
      if (left <= 0 || left < reserve) {
        exhaustedForPlan ||= left <= 0 && groupId === e.quotaGroup?.id
        const detail = left <= 0 ? 'Exhausted' : `${pct(left)} left, under the ${reserve}% reserve`
        add(id, label, left <= 0 ? 'exhausted' : 'reserve', w.resetsAt, `${detail} · ${localReset(w.resetsAt)} · ${source}`)
      } else if (manual[agent] == null && !input.rejected && hit === null && (agent === 'codex' || e.limitHitAt === null)) {
        const forecast = estimateReserve(state.settings.quotaSamples ?? {}, r, id, w, reserve, now)
        if (!forecast) continue
        const message = forecastText(forecast, reserve)
        forecasts.push(label + ' · ' + message)
        if (forecast.at !== null) add(id, label, 'forecast', w.resetsAt, message)
      }
    }
    // A pane event is newer than the snapshot and has no known window or reset.
    // Dispatch also blocks on a reset wait. That isn't a provider rejection.
    const resetOnly = agent !== 'codex' && input.rejected && !effective(snapshot, agent, now).rejected
    const showRejection = hit !== null || (input.rejected && !resetOnly && !exhaustedForPlan)
    const rejectedUntil = hit === null && isRejected(r, now) ? r.rejectedUntil ?? null : null
    if (showRejection) {
      const message = hit !== null ? 'Pane reported a limit · ' + ago(hit, now) : 'Provider rejected requests · ' + source
      add(hit === null ? 'rejection' : 'pane', 'Window unknown', 'rejected', rejectedUntil, message + ' · ' + localReset(rejectedUntil), hit ?? r.observedAt)
    }

    let reason = share.reason ? reasonText(share.reason, reserve, share.headroom)
      : !recipients.has(agent) && allProvidersKnown ? 'Cards in this plan go to ' + destinations
      : paneReason(r, state, idle, room, plan) ?? (recipients.get(agent)?.size
        ? 'No cards assigned to this account in this plan' : 'Receiving account not known')
    if (share.reason === 'rejected' && resetOnly && hit === null) reason = 'Waiting for fresh limits after reset'
    else if (share.reason === 'unknown' && r.signedOut) reason = 'Signed out'
    else if (share.reason === 'unknown' && r.stale) reason = 'Stale reading. Refresh usage'
    else if (share.reason === 'unknown' && agent === 'codex' && accountId) reason = 'Usage unknown. Refresh usage'
    let exclusion: string | null = null
    if (excluded(agent, accountId)) {
      const relevant = windows.filter((w) => !r.groups?.length || w.groupId === e.quotaGroup?.id)
      const limiting = relevant.filter(({ used }) => used !== null && (used >= 100 || 100 - used < reserve))
      const details = (limiting.length ? limiting : relevant).map(({ label, window: w, used }) =>
        [label, used !== null ? pct(100 - used) + ' left' : w && 'not read since reset', localReset(w?.resetsAt)].filter(Boolean).join(' · '))
      if (!details.length) details.push('Model group unavailable · reset unknown')
      if (showRejection) details.unshift('Window unknown · ' + localReset(rejectedUntil))
      if (hit !== null) details.push('Pane limit · ' + ago(hit, now))
      if (manual[agent] != null) details.push('Manual estimate · ' + pct(manual[agent]) + ' used')
      exclusion = [reason, ...details, source, reserve + '% reserve'].join(' · ')
    }
    accounts.push({ agent, accountId, accountLabel: r.account?.label, exclusion, forecasts })
  }
  if (state.readings) {
    for (const { agent, accountId } of plan?.panes ?? []) {
      if (agent !== 'codex' || !accountId || accounts.some((a) => a.agent === agent && a.accountId === accountId)) continue
      const accountLabel = plan?.profiles?.find((p) => p.agent === agent && p.id === accountId)?.label
      accounts.push({ agent, accountId, accountLabel, forecasts: [],
        exclusion: excluded(agent, accountId)
          ? `Account unavailable · 5-hour and weekly reset unknown · source and freshness unknown · ${reserve}% reserve` : null })
    }
  }
  // No matching reading, including events before the first poll or after a switch.
  const unmatchedHit = (agent: QuotaAgent, at: number | undefined, accountId?: string): void => {
    if (at == null || (accountId && readings.some((r) => r.agent === agent && r.account?.id === accountId))) return
    const hit = recentLimitHit(at, accountId ? null : state.readings?.[agent] ?? null, now)
    if (hit === null) return
    const message = ['Pane reported a limit', !accountId && 'account not known', ago(hit, now), 'reset unknown'].filter(Boolean).join(' · ')
    limits.push({ id: JSON.stringify([agent, accountId, 'pane']), agent, accountId, kind: 'rejected',
      window: 'Window unknown', resetsAt: null, recordedAt: hit, message })
    const notice = message + ' · Window unknown · ' + reserve + '% reserve'
    let row = accounts.find((a) => a.agent === agent && a.accountId === accountId)
    if (!row) {
      row = { agent, accountId, exclusion: null, forecasts: [] }
      accounts.push(row)
    }
    if (excluded(agent, accountId)) row.exclusion = [row.exclusion, notice].filter(Boolean).join(' · ')
    else row.notice = notice
  }
  for (const { agent } of inputs) unmatchedHit(agent, state.limitHits[agent], state.limitHitAccounts?.[agent])
  for (const [id, at] of Object.entries(state.codexLimitHits)) unmatchedHit('codex', at, id)
  return { accounts, assignments, routes: accountRoutes(state, plan, assignments, labels, idle, canLaunchDefault), limits,
    launchable: canLaunchDefault ? defaultId : undefined }
}

export function selectNotableLimits(state: QuotaState, now: number): NotableLimit[] {
  return explainQuota(state, now).limits
}

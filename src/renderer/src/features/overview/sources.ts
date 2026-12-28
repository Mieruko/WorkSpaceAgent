import { useMemo } from 'react'
import { useShallow } from 'zustand/react/shallow'
import type { Workspace } from '@shared/types'
import type { AccountsSnapshot } from '@shared/features/accounts'
import { useStore } from '../../store'
import { openTarget } from '../../navigate'
import { useAccounts } from '../accounts/store'
import { useQuota, codexLimitHit, effective } from '../quota/store'
import { selectUnresolvedResults, useRoutines } from '../routines/store'
import { useNow } from '../routines/util'
import { useSwarms } from '../swarm/store'
import { overview, type Entry, type Snapshot } from './attention'

type App = ReturnType<typeof useStore.getState>
type RoutineState = ReturnType<typeof useRoutines.getState>
const appInputs = (s: App) => ({
  workspaces: s.workspaces, statuses: s.statuses, activeWorkspaceId: s.activeWorkspaceId ?? undefined, filedRuns: s.filedRuns
})
const runInputs = (s: RoutineState) => ({ runs: s.runs, routines: s.routines, loaded: s.loaded, filingErrors: s.filingErrors })

type QuotaState = ReturnType<typeof useQuota.getState>

function quotaRows(state: QuotaState, accounts: AccountsSnapshot | null, now: number): Snapshot['quotas'] {
  const { readings } = state
  if (!readings || !accounts) return []
  const codex = readings.codexAccounts?.length ? readings.codexAccounts : [readings.codex]
  const rows: Snapshot['quotas'] = []
  for (const q of [...codex, readings.claude, readings.antigravity]) {
    if (!q) continue
    const entry = accounts[q.agent]
    const account = entry?.accounts.find(a => a.id === (q.account?.id ?? entry.activeId))
    if (!account || !entry.supported) continue
    const usage = effective(state, q.agent, now)
    rows.push({
      ...q, account: { id: account.id, label: account.label },
      limitHitAt: q.agent === 'codex' ? codexLimitHit(state, q, now) : usage.limitHitAt,
      groupRejected: !!usage.quotaGroup && usage.rejected
    })
  }
  return rows
}

function build(app: ReturnType<typeof appInputs>, swarm: Snapshot['swarm'],
  state: ReturnType<typeof runInputs>, quota: QuotaState, accounts: AccountsSnapshot | null, now: number) {
  const schedules = new Map(state.routines.map(r => [r.id, r]))
  const results: Snapshot['results'] = []
  for (const run of state.runs) {
    const routine = schedules.get(run.routineId)
    if (routine) results.push({ run, routine })
  }
  return overview({
    ...app, swarm, now, results,
    unresolved: selectUnresolvedResults(state, app.workspaces, app.filedRuns),
    quotas: quotaRows(quota, accounts, now)
  })
}

export function useOverview() {
  const app = useStore(useShallow(appInputs))
  const swarm = useSwarms()
  const runs = useRoutines(useShallow(runInputs))
  const quota = useQuota()
  const accounts = useAccounts(s => s.snapshot)
  const now = useNow(30_000)
  const data = useMemo(() => build(app, swarm, runs, quota, accounts, now), [app, swarm, runs, quota, accounts, now])
  return { ...data, ...app, now, loading: !swarm.ready || !runs.loaded }
}

/** Re-resolve the event as well as its target. A removed account, run or swarm must not open a default selection. */
export function visit(entry: Entry): boolean {
  const { items, ongoing } = build(appInputs(useStore.getState()), useSwarms.getState(),
    runInputs(useRoutines.getState()), useQuota.getState(), useAccounts.getState().snapshot, Date.now())
  const current = [...items, ...ongoing].find(i => i.id === entry.id && i.kind === entry.kind)
  return !!current?.target && JSON.stringify(current.target) === JSON.stringify(entry.target) && openTarget(current.target)
}

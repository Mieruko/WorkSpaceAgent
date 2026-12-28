import { useEffect, useMemo } from 'react'
import { Clock3, Gauge, RefreshCw } from 'lucide-react'
import { QUOTA_AGENTS } from '@shared/features/quota'
import { swarmSpend } from '@shared/features/swarm'
import { useSwarms } from '../swarm/store'
import { useAccounts } from '../accounts/store'
import { fmtUsd } from '../swarm/usage-format'
import type { Workspace } from '@shared/types'
import { computeShares } from './allocate'
import { AgentCard } from './AgentCard'
import { Distribution } from './Distribution'
import { assignedAgent, planFor, useDispatch } from './dispatch'
import { useStore } from '../../store'
import { pct, resetsIn, summary, useNow } from './format'
import { upcomingResets } from './groups'
import { agentInputs, AGENT_NAMES, providerUsage, refresh, useQuota } from './store'
import { dispatchReservations, explainQuota } from './limits'

/** Task usage is already included in member totals. Never add it again. */
function SwarmUsage({ workspaceId }: { workspaceId: string }): JSX.Element | null {
  const swarms = useSwarms((s) => s.swarms)
  const members = useSwarms((s) => s.members)
  const running = swarms.filter((s) => s.workspaceId === workspaceId && s.status === 'running')
  if (!running.length) return null
  return <>{running.map((s) => {
    if (!members.some((m) => m.swarmId === s.id && m.usage)) return null
    const spend = swarmSpend(members, s.id)
    const cost = spend.unpriced && !spend.usd ? 'Unknown' : (spend.unpriced ? '≥ ' : '') + fmtUsd(spend.usd)
    return <p key={s.id}>Swarm {s.id.slice(0, 8)} · Internal tokens {spend.tokens.toLocaleString()} · Estimated API cost {cost}</p>
  })}</>
}

/** Quota view: remaining plan usage per agent and the task split it suggests. */
export function QuotaView({ workspace }: { workspace: Workspace }): JSX.Element {
  const now = useNow(10_000)
  const state = useQuota()
  const dispatch = useDispatch()
  const { dispatched } = dispatch
  const reservations = dispatchReservations(workspace.id, dispatch)
  // Pane availability changes the readiness shown next to each account.
  const statuses = useStore((s) => s.statuses)
  const snapshot = useAccounts((s) => s.snapshot)
  const plan = planFor(workspace, now, true)
  const planned = new Map(plan.accountIds)
  const defaults = new Map<string, string>()
  const providers = new Map([...plan.assignments.keys()].map((id) => [id, assignedAgent(plan, id)]))
  for (const task of workspace.tasks) {
    const key = workspace.id + ':' + task.id
    const sentWith = dispatch.defaults?.[key]
    if (sentWith && sentWith.attemptId === task.delivery?.attemptId) defaults.set(task.id, sentWith.accountId)
    const route = dispatch.targets?.[key]
    if (!route?.attemptId || route.attemptId !== task.delivery?.attemptId || task.delivery.state === 'failed') continue
    planned.set(task.id, route.expectedId)
    providers.set(task.id, 'codex')
  }
  const { accounts, assignments, routes, launchable } = explainQuota(state, now, {
    ...workspace, statuses, planned, defaults, reservations, providers,
    profiles: QUOTA_AGENTS.flatMap((agent) => snapshot?.[agent]?.accounts ?? [])
  })

  const labels = new Map(accounts.flatMap((a) => a.agent === 'codex' && a.accountId && a.accountLabel
    ? [[a.accountId, a.accountLabel] as const] : []))
  // A completed card keeps its receipt in history, outside the current split.
  for (const { id, delivery } of workspace.tasks) {
    const expected = planned.get(id)
    if (!expected || assignments.has(id) || !delivery?.accountId ||
        (delivery.state !== 'submitted' && delivery.state !== 'running')) continue
    const preferred = defaults.get(id)
    const name = (account: string): string => labels.get(account) ?? account.slice(0, 8) + ' (removed account)'
    routes.set(id, [...(preferred ? ['Default account · ' + name(preferred)] : []), 'Planned account · ' + name(expected),
      'Sent to · ' + (labels.get(delivery.accountId) ?? delivery.accountId)])
  }
  useEffect(() => {
    useQuota.setState({ viewOpen: true })
    void refresh()
    return () => {
      useQuota.setState({ viewOpen: false })
    }
  }, [])

  const rows = useMemo(() => {
    const shares = computeShares(agentInputs(state, now), state.settings.reservePercent)
    return QUOTA_AGENTS.map((agent, i) => ({ e: providerUsage(state, agent, now), share: shares[i] }))
  }, [state, now])

  const sent = QUOTA_AGENTS.filter((a) => dispatched[workspace.id]?.[a])
    .map((a) => `${AGENT_NAMES[a]} ${dispatched[workspace.id]?.[a]}`)
    .join(' · ')
  const resets = upcomingResets(QUOTA_AGENTS
    .filter((a) => state.availability?.[a] ?? true)
    .flatMap((a) => a === 'codex' && state.readings?.codexAccounts
      ? state.readings.codexAccounts : [state.readings?.[a]]), now).slice(0, 4)

  return (
    <section className="qt-view">
      <header className="qt-head">
        <Gauge size={18} className="qt-head__icon" />
        <div className="qt-head__text">
          <h1>Quota</h1>
          <p>Provider quota · {state.readError && !state.readings ? 'Read failed' : summary(rows, now)}</p>
          <SwarmUsage workspaceId={workspace.id} />
          <p>Auto-refresh every minute unless retrying{!state.readError && state.checkedAt && ` · Last check ${new Date(state.checkedAt).toLocaleTimeString()}`}</p>
        </div>
        <button
          className="btn qt-btn"
          disabled={state.loading}
          onClick={() => void refresh(true)}
          title="Read all agents' usage again now (live reads are otherwise cached for a minute)"
        >
          <RefreshCw size={14} className={state.loading ? 'qt-spin' : ''} />
          {state.loading ? 'Reading…' : 'Refresh'}
        </button>
      </header>
      {state.readError && <div className="qt-notice" role="alert">
        <strong>Could not read limits</strong> · {state.readError}
        {state.readings && state.checkedAt != null &&
          <> · Showing old values · Last successful read {new Date(state.checkedAt).toLocaleTimeString()}</>}
      </div>}

      <div className="qt-cards">
        {rows.map(({ e }, i) => (
          <AgentCard
            key={e.agent}
            e={e}
            accounts={accounts}
            share={plan.shares[i]}
            now={now}
            installed={state.availability ? state.availability[e.agent] : true}
          />
        ))}
      </div>

      {resets.length > 0 && <section className="qt-resets" aria-labelledby="qt-resets-title">
        <h2 id="qt-resets-title"><Clock3 size={15} /> Upcoming resets</h2>
        <p>The next quota windows to reset. Times are shown in your local timezone.</p>
        <ul>{resets.map((r) => <li key={r.id}>
          <div className="qt-resets__label"><strong>{AGENT_NAMES[r.agent]}{r.accountLabel && ` · ${r.accountLabel}`}</strong><span>{r.label}</span></div>
          <span className="qt-dim">{pct(r.used)} used{r.stale ? ' · Last known' : ''}</span>
          <div className="qt-resets__time"><strong>{resetsIn(r.resetsAt, now)}</strong>
            <time dateTime={new Date(r.resetsAt).toISOString()}>{new Date(r.resetsAt).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</time>
          </div>
        </li>)}</ul>
      </section>}

      <Distribution labels={labels} launchable={launchable} workspace={workspace} plan={plan} assignments={assignments} routes={routes} reservations={reservations} />

      {(state.log.length > 0 || sent) && (
        <section className="qt-log">
          <h2>Activity{sent && <span className="qt-dim"> · dispatched so far: {sent}</span>}</h2>
          <ul>
            {state.log.slice(0, 8).map((l) => (
              <li key={`${l.at}-${l.text}`}>
                <time>{new Date(l.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</time>
                {l.text}
              </li>
            ))}
          </ul>
        </section>
      )}
    </section>
  )
}

import { SIZE_UNITS, type Plan } from './allocate'
import { ListTodo, Loader2, Play, Square, Zap } from 'lucide-react'
import { QUOTA_AGENTS, type QuotaAgent, type TaskSize } from '@shared/features/quota'
import type { Workspace } from '@shared/types'
import { useStore } from '../../store'
import { cancelQueue, readyTasks, runPlan, setAutoDispatch, todoTasks } from './dispatch'
import type { Assignment, Reservation } from './limits'
import { deliveryLabels } from './format'
import { AGENT_NAMES, runPermit, updateSettings, useQuota, waitingForFirstRead } from './store'
import { blockedReason } from '@shared/task-policy'

const SIZES: TaskSize[] = ['S', 'M', 'L']

function Setting({
  label,
  title,
  value,
  min,
  max,
  onChange
}: {
  label: string
  title: string
  value: number
  min: number
  max: number
  onChange: (v: number) => void
}): JSX.Element {
  return (
    <label className="qt-field" title={title}>
      <span>{label}</span>
      <input
        className="qt-input"
        type="number"
        min={min}
        max={max}
        value={value}
        onChange={(e) => {
          const n = Number(e.target.value)
          if (Number.isFinite(n)) onChange(Math.min(max, Math.max(min, Math.round(n))))
        }}
      />
    </label>
  )
}

export function Distribution({ workspace, plan, assignments, routes, reservations, labels, launchable }: {
  labels?: Map<string, string>
  /** The Codex account a new pane can be opened on now. */
  launchable?: string
  assignments: Map<string, Assignment>
  workspace: Workspace; plan: Plan; routes: Map<string, string[]>; reservations: Map<string, Reservation>
}): JSX.Element {
  const settings = useQuota((s) => s.settings)
  const waits = useQuota((s) => s.resetWaits)
  const firstRead = useQuota(waitingForFirstRead)
  const setView = useStore((s) => s.setView)
  const todo = todoTasks(workspace)
  const sent = workspace.tasks.filter((t) => t.status !== 'todo' && routes.has(t.id))
  const ready = readyTasks(workspace).filter((t) => !t.delivery || t.delivery.state === 'failed')

  const finalCounts = new Map<QuotaAgent, number>()
  const totals = new Map<string, { count: number; units: number }>()
  for (const account of plan.codexAccounts ?? []) {
    if (account.id) totals.set(account.id, { count: 0, units: 0 })
  }
  let unassigned = 0
  for (const t of ready) {
    const assignment = assignments.get(t.id)
    const a = assignment?.agent
    if (a === 'codex' && assignment?.accountId) {
      const id = assignment.accountId
      const row = totals.get(id) ?? { count: 0, units: 0 }
      row.count++
      row.units += settings.useSizes ? SIZE_UNITS[settings.taskSizes[t.id] ?? 'M'] : 1
      totals.set(id, row)
    }
    if (a) finalCounts.set(a, (finalCounts.get(a) ?? 0) + 1)
    else unassigned++
  }
  const split = QUOTA_AGENTS.filter((a) => finalCounts.get(a))
    .map((a) => `${AGENT_NAMES[a]} ${finalCounts.get(a)}`)
    .join(' · ')

  const auto = !!settings.autoDispatch[workspace.id]
  const runnable = ready.some((t) => {
    const entry = assignments.get(t.id)
    return entry?.state === 'planned' || (entry?.state === 'reserved' && entry.agent &&
      runPermit(useQuota.getState(), entry.agent, Date.now()))
  })

  const setOverride = (taskId: string, agent: string): void => {
    const overrides = { ...settings.overrides }
    if (agent) overrides[taskId] = agent as QuotaAgent
    else delete overrides[taskId]
    updateSettings({ overrides })
  }
  const setSize = (taskId: string, size: TaskSize): void =>
    updateSettings({ taskSizes: { ...settings.taskSizes, [taskId]: size } })

  return (
    <section className="qt-dist">
      <header className="qt-dist__head">
        <div>
          <h2>Distribution</h2>
          <p className="qt-dim">
            {todo.length === 0
              ? 'No To do tasks in this workspace.'
              : `${todo.length} To do task${todo.length === 1 ? '' : 's'}: ${split || 'no agent has quota for them'}${
                  unassigned && split ? ` · ${unassigned} waiting for quota` : ''
                }${todo.length - ready.length ? ` · ${todo.length - ready.length} blocked` : ''}`}
          </p>
        </div>
        <div className="qt-dist__settings">
          <Setting
            label="Reserve %"
            title="Agents with less than this much left get no new work"
            value={settings.reservePercent}
            min={0}
            max={50}
            onChange={(reservePercent) => updateSettings({ reservePercent })}
          />
          <Setting
            label="Max per agent"
            title="Most panes per agent that Run plan and auto-dispatch keep busy at once"
            value={settings.maxParallel}
            min={1}
            max={16}
            onChange={(maxParallel) => updateSettings({ maxParallel })}
          />
          <label className="qt-switch" title="Weigh tasks S/M/L = 1/2/4 units">
            <input type="checkbox" checked={settings.useSizes} onChange={(e) => updateSettings({ useSizes: e.target.checked })} />
            <span className="qt-switch__track" />
            <span className="qt-switch__label">Task sizes</span>
          </label>
        </div>
      </header>

      {auto && firstRead && <div className="qt-notice" role="status">Auto-dispatch is waiting for the first quota check.</div>}
      {waits.length > 0 && <div className="qt-notice" role="status">
        {waits.map((wait) => <div key={JSON.stringify([wait.agent, wait.accountId, wait.groupId])}>
          {AGENT_NAMES[wait.agent]}{wait.label && ' · ' + wait.label} · {wait.reason}
          {wait.permit && ' · Limits could not be read. Auto-dispatch waits. Run plan proceeds with the last available limits.'}
          {wait.retryAt > 0 && ' · Retry at ' + new Date(wait.retryAt).toLocaleTimeString()}
        </div>)}
      </div>}
      {!!finalCounts.get('codex') && totals.size > 0 && <div className="qt-account-split">
        {plan.codexAccounts?.[0]?.id && <span className="qt-dim">
          Codex share uses {labels?.get(plan.codexAccounts[0].id) ?? plan.codexAccounts[0].id} (most headroom).
          Tasks are split by remaining quota and size.
        </span>}
        <ul>{[...totals].map(([id, { count, units }]) => {
          const account = plan.codexAccounts?.find((a) => a.id === id)
          return <li key={id}>
            {`${labels?.get(id) ?? id} · ${count} task${count === 1 ? '' : 's'} · ${units} unit${units === 1 ? '' : 's'}`}
            {!account?.idle && id !== launchable && ' · Waiting for a pane or quota'}
          </li>
        })}</ul>
      </div>}
      {todo.length === 0 ? (
        <div className="qt-empty">
          <ListTodo size={20} />
          <span>Add tasks on the board, then come back to split them.</span>
          <button className="btn" onClick={() => setView('kanban')}>
            Open task board
          </button>
        </div>
      ) : (
        <ul className="qt-tasks">
          {todo.map((t) => {
            const reservation = reservations.get(t.id)
            const assignment = assignments.get(t.id)
            const proposed = assignment?.agent
            const override = settings.overrides[t.id] ?? ''
            const blocked = blockedReason(workspace, t) ?? t.runError
            const delivery = t.delivery
            const locked = !!delivery && delivery.state !== 'failed'
            const state = delivery ? deliveryLabels[delivery.state] : blocked ? 'Blocked'
              : reservation?.starting ? 'Starting pane' : reservation ? 'Queued'
                : !assignment ? 'Waiting for quota' : null
            return (
              <li key={t.id} className="qt-task">
                <div className="qt-task__text">
                  <span className="qt-task__title">{t.title}</span>
                  {t.description && <span className="qt-task__desc">{t.description}</span>}
                  {routes.get(t.id)?.map((line) => <span className="qt-route" key={line}>{line}</span>)}
                  {delivery?.state === 'unknown' && <button className="qt-link" onClick={() => setView('kanban')}>Check delivery on the task board</button>}
                  {blocked && <span className="qt-task__desc">{blocked}</span>}
                </div>
                {state && (
                  <span className="qt-chip qt-chip--state">
                    {state === 'Starting pane' && <Loader2 size={11} className="qt-spin" />}
                    {state}
                  </span>
                )}
                {settings.useSizes && (
                  <div className="qt-seg" role="group" aria-label="Size">
                    {SIZES.map((size) => (
                      <button
                        disabled={locked}
                        key={size}
                        className={`qt-seg__btn${(settings.taskSizes[t.id] ?? 'M') === size ? ' qt-seg__btn--on' : ''}`}
                        onClick={() => setSize(t.id, size)}
                      >
                        {size}
                      </button>
                    ))}
                  </div>
                )}
                <select
                  className={`qt-select${override ? ' qt-select--override' : ''}`}
                  disabled={locked}
                  value={override}
                  onChange={(e) => setOverride(t.id, e.target.value)}
                  aria-label={`Agent for ${t.title}`}
                >
                  <option value="">{proposed ? `Auto · ${AGENT_NAMES[proposed]}` : 'Auto · waiting'}</option>
                  {QUOTA_AGENTS.map((a) => (
                    <option key={a} value={a} disabled={plan.shares.some((s) => s.agent === a && !!s.reason)}>
                      {AGENT_NAMES[a]}
                    </option>
                  ))}
                </select>
              </li>
            )
          })}
        </ul>
      )}

      {sent.length > 0 && <details className="qt-deliveries" open>
        <summary>Card delivery details ({sent.length})</summary>
        {sent.map((t) => <p className="qt-route" key={t.id}><strong>{t.title}</strong> · {routes.get(t.id)?.join(' · ')}</p>)}
      </details>}

      <footer className="qt-dist__foot">
        <button className="btn btn--primary qt-btn" disabled={!runnable} onClick={() => runPlan(workspace)}>
          <Play size={14} />
          Run plan
        </button>
        {reservations.size > 0 && (
          <button className="btn qt-btn" onClick={() => cancelQueue(workspace.id)}>
            <Square size={13} />
            Cancel queue ({reservations.size})
          </button>
        )}
        <label className="qt-switch qt-switch--lg" title="While on, free panes get the next To do task, keeping each agent at its share">
          <input type="checkbox" checked={auto} onChange={(e) => setAutoDispatch(workspace.id, e.target.checked)} />
          <span className="qt-switch__track" />
          <span className="qt-switch__label">
            <Zap size={13} /> Auto-dispatch
          </span>
        </label>
        <span className="qt-dim qt-dist__hint">
          {auto
            ? 'Free panes get the next To do task; the agent furthest below its share goes first.'
            : 'Run plan sends each task to an idle pane of its agent, starting panes as needed.'}
        </span>
      </footer>
    </section>
  )
}

import { useEffect, useRef, useState } from 'react'
import type { Swarm, SwarmRecovery } from '@shared/features/swarm'
import type { Workspace } from '@shared/types'
import { swarmPaneIndex } from './presentation'
import { openTarget } from '../../navigate'
import { recoveryOverview, type Inspections } from './recovery'
import { useSwarms } from './store'

export function Recovery({ swarm, workspace, budget }: { swarm: Swarm; workspace: Workspace; budget: () => void }): JSX.Element {
  const snapshot = useSwarms()
  const [plan, setPlan] = useState<SwarmRecovery>()
  const [evidence, setEvidence] = useState<Inspections>({})
  const [error, setError] = useState('')
  const [refresh, setRefresh] = useState(0)
  const [pending, setPending] = useState('')
  const busy = useRef(false)
  /** The evidence check in flight. A newer view of the sessions drops it, so its late answer changes nothing. */
  const checking = useRef<object>()
  const { id, workspaceId } = swarm
  useEffect(() => {
    let valid = true
    setPlan(undefined)
    setEvidence({})
    setError('')
    window.api.swarm.recovery(id).then(p => {
      if (!valid || p.swarmId !== id) return
      busy.current = false
      setPlan(p)
    }, e => { if (valid) setError(String(e)) })
    return () => {
      valid = false
      if (!checking.current) return
      checking.current = undefined
      setPending('')
    }
  }, [id, swarm.interrupted, refresh])

  const rows = recoveryOverview(snapshot, id, plan, evidence)
  const groups = [
    ['Check delivery', rows.checks], ['Sessions', rows.sessions], ['Waiting', rows.waiting], ['Recorded evidence', rows.evidence]
  ] as const
  const count = plan?.sessions.reduce((sum, p) => sum + p.messageIds.length, 0) ?? 0
  const joining = plan?.sessions.filter(p => p.attach).length ?? 0
  const inspect = async (taskId: string): Promise<void> => {
    if (checking.current || busy.current) return
    const mine = checking.current = {}
    setPending(taskId)
    setError('')
    setEvidence(previous => {
      const next = { ...previous }
      delete next[taskId]
      return next
    })
    try {
      const { evidence: e } = await window.api.swarm.inspectTask(id, taskId)
      if (checking.current !== mine) return
      if (e.task?.id !== taskId || e.task.swarmId !== id || e.version === undefined) throw Error('Task changed. Inspect again.')
      setEvidence(prev => ({ ...prev, [taskId]: { revision: e.revision, version: e.version! } }))
    } catch (e) { if (checking.current === mine) setError(String(e)) }
    finally {
      if (checking.current === mine) {
        checking.current = undefined
        setPending('')
      }
    }
  }

  const resume = async (): Promise<void> => {
    if (!plan || busy.current) return
    busy.current = true
    setPending('resume')
    try {
      await window.api.swarm.resume(id, plan)
      setRefresh(n => n + 1)
    } catch (e) {
      busy.current = false
      setPlan(undefined)
      setError(String(e))
    } finally { setPending('') }
  }
  return <section className="sw-recovery" aria-label="Recovery">
    <header>
      <div><h2>{swarm.interrupted ? 'Check before resuming' : 'Recovery'}</h2>
        {!plan && !error && <p role="status">Checking terminal sessions…</p>}
        {plan && <p>{swarm.interrupted ? `Resume connects ${joining} of ${plan.sessions.length} members${count ? ` and types ${count} waiting ${count === 1 ? 'message' : 'messages'}` : ''}. `
            : joining > 0 && `${joining} more ${joining === 1 ? 'member' : 'members'} can be connected now. `}
          {plan.leadTasks.length > 0 && `Lead decides on ${plan.leadTasks.length} open ${plan.leadTasks.length === 1 ? 'task' : 'tasks'}. `}
          {plan.unlinked > 0 && `${plan.unlinked} old ${plan.unlinked === 1 ? 'message has' : 'messages have'} no known terminal and will not be typed.`}
        </p>}
      </div>
      <button className="btn" disabled={!!pending} onClick={() => setRefresh(n => n + 1)}>Check again</button>
      {(swarm.interrupted || joining > 0) && <button className="btn btn--primary" disabled={!!pending || !joining}
        onClick={() => void resume()}>{swarm.interrupted ? pending === 'resume' ? 'Resuming…' : 'Resume swarm' : pending === 'resume' ? 'Connecting…' : 'Connect members'}</button>}
    </header>
    {error && <p className="sw-error" role="alert">{error}</p>}
    {groups.map(([title, group]) => group === rows.checks && !group.length ? null : <section key={title}>
      <h3>{title} · {group.length}</h3>
      {group === rows.checks && <p>These messages will not be resent automatically. Open each terminal to check which messages arrived.</p>}
      {!group.length && <p>None recorded</p>}
      {group.map(row => <article key={row.id}>
        <div><strong>{row.title}</strong><p>{row.owner}{row.since != null && ' · since ' + new Date(row.since).toLocaleString()}</p></div>
        <div>{row.reason}</div>
        <div>
          {row.actions.map(action => <button className="btn" key={action} disabled={!!pending || (action === 'Open terminal' && swarmPaneIndex(workspace, id, row.paneId) < 0)} onClick={() => {
            if (action === 'Check evidence' && row.taskId) void inspect(row.taskId)
            else if (action === 'Check again') setRefresh(n => n + 1)
            else if (action === 'Open terminal' && row.paneId) {
              if (!openTarget({ kind: 'pane', workspaceId, swarmId: id, paneId: row.paneId })) setError('Terminal unavailable. Check again.')
            } else if (row.taskId || row.messageId) openTarget({ kind: 'swarm', workspaceId, swarmId: id, taskId: row.taskId, messageId: row.messageId })
            else budget()
          }}>{action === 'Check evidence' && pending === row.taskId ? 'Checking…' : action}</button>)}
        </div>
      </article>)}
    </section>)}
  </section>
}

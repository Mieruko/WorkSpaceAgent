import { History, Plus } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { AgentAvailability, Workspace } from '@shared/types'
import type { Swarm } from '@shared/features/swarm'
import { AgentIcon, AgentPalette } from '../../components/AgentIcon'
import { useArrival } from '../../navigate'
import { ago } from '../memory/time'
import { LaunchPanel } from './LaunchPanel'
import { RunningSwarm } from './RunningSwarm'
import { useSwarms } from './store'
import './swarm.css'

function PastSwarms({ swarms, current, onOpen }: { swarms: Swarm[]; current?: string; onOpen: (id: string) => void }): JSX.Element {
  return (
    <section className="sw-past" aria-label="Past swarms">
      <h2 className="sw-label">Past swarms</h2>
      <ul>
        {swarms.map((s) => (
          <li key={s.id}>
            <button type="button" className={`sw-past__row${current === s.id ? ' sw-past__row--on' : ''}`} onClick={() => onOpen(s.id)}>
              <span className="sw-past__avatars" aria-hidden="true">
                {s.members.slice(0, 5).map((m) => (
                  <AgentIcon key={m.paneId} kind={m.agent} size="sm" />
                ))}
              </span>
              <span className="sw-past__mission">{s.mission}</span>
              <span className="sw-past__meta">{s.unsaved ? 'Stop not saved · ' : ''}{ago(s.createdAt)}</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  )
}

/** Every running swarm of the workspace (plus a stopped one being looked at), so the user can switch between them. */
function SwarmTabs({ swarms, current, onOpen }: { swarms: Swarm[]; current: string; onOpen: (id: string) => void }): JSX.Element {
  const members = useSwarms((s) => s.members)
  return (
    <nav className="sw-tabs" role="tablist" aria-label="Swarms in this workspace">
      {swarms.map((s) => {
        const working = members.filter((m) => m.swarmId === s.id && m.activity === 'working').length
        const approval = members.some((m) => m.swarmId === s.id && m.activity === 'approval')
        return (
          <button
            key={s.id}
            type="button"
            role="tab"
            aria-selected={s.id === current}
            className={`sw-tab${s.id === current ? ' sw-tab--on' : ''}`}
            title={s.mission}
            onClick={() => onOpen(s.id)}
          >
            <span className={`sw-tab__dot sw-tab__dot--${s.status}`} aria-hidden="true" />
            <span className="sw-past__avatars" aria-hidden="true">
              {s.members.slice(0, 4).map((m) => (
                <AgentIcon key={m.paneId} kind={m.agent} size="sm" />
              ))}
            </span>
            <span className="sw-tab__mission">{s.mission}</span>
            <span className="sw-tab__meta">
              {s.unsaved ? 'stop not saved' : s.interrupted ? 'interrupted' : s.status === 'stopped' ? 'stopped' : approval ? 'needs approval' : working ? `${working} working` : 'idle'}
            </span>
          </button>
        )
      })}
    </nav>
  )
}

/** The swarm last opened in each workspace, kept while the app runs so leaving the Swarm view does not lose it. */
const lastViewed = new Map<string, string>()

export function SwarmView({ workspace, availability }: { workspace: Workspace; availability: AgentAvailability | null }): JSX.Element {
  const all = useSwarms((s) => s.swarms)
  const ready = useSwarms((s) => s.ready)
  const [viewing, setViewingState] = useState<string | null>(() => lastViewed.get(workspace.id) ?? null)
  const [creating, setCreating] = useState(false)
  const setViewing = (id: string | null): void => {
    if (id) lastViewed.set(workspace.id, id)
    else lastViewed.delete(workspace.id)
    setViewingState(id)
  }

  useEffect(() => useSwarms.getState().connect(), [])
  useEffect(() => {
    setViewingState(lastViewed.get(workspace.id) ?? null)
    setCreating(false)
  }, [workspace.id])

  useArrival('swarm', ({ swarmId, taskId, messageId, recovery }) => {
    const found = all.some((s) => s.id === swarmId)
    if (found) {
      setViewing(swarmId)
      setCreating(false)
    }
    // The room opens the task, message or sessions; a swarm that is gone has nothing to wait for.
    return ready && !(found && (taskId || messageId || recovery))
  })

  const mine = all.filter((s) => s.workspaceId === workspace.id).sort((a, b) => b.createdAt - a.createdAt)
  const running = mine.filter((s) => s.status === 'running')
  const past = mine.filter((s) => s.status === 'stopped')
  const shown = creating ? undefined : (mine.find((s) => s.id === viewing) ?? past.find(s => s.unsaved) ?? running[0] ?? past[0])
  const launching = !shown && ready
  // Oldest first, so a tab keeps its place when another swarm starts; a stopped swarm being viewed sits at the end.
  const tabs = [...running].reverse()
  if (shown?.status === 'stopped') tabs.push(shown)
  const showTabs = !!shown && tabs.length > 1

  const nav = shown && (
    <>
      {past.length > (shown.status === 'stopped' ? 1 : 0) && (
        <details className="sw-history">
          <summary className="btn">
            <History size={14} aria-hidden="true" /> History
          </summary>
          <PastSwarms swarms={past} current={shown.id} onOpen={(id) => setViewing(id)} />
        </details>
      )}
      <button type="button" className="btn" onClick={() => (setViewing(null), setCreating(true))}>
        <Plus size={14} aria-hidden="true" /> New swarm
      </button>
    </>
  )

  return (
    <AgentPalette.Provider value="swarm">
      <div className="sw-view">
        {shown && showTabs && <SwarmTabs swarms={tabs} current={shown.id} onOpen={(id) => setViewing(id)} />}
        {shown ? (
          <RunningSwarm key={shown.id} swarm={shown} workspace={workspace} onRemoved={() => setViewing(null)} nav={nav} />
        ) : launching ? (
          <div className="sw-scroll">
            <LaunchPanel
              key={workspace.id}
              workspace={workspace}
              availability={availability}
              onLaunched={(id) => {
                setCreating(false)
                setViewing(id)
              }}
              onCancel={creating && (running.length || past.length) ? () => setCreating(false) : undefined}
            />
            {past.length > 0 && <PastSwarms swarms={past} onOpen={(id) => (setCreating(false), setViewing(id))} />}
          </div>
        ) : null}
      </div>
    </AgentPalette.Provider>
  )
}

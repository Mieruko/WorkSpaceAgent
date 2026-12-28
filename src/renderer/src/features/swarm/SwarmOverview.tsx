import { ArrowUpRight, CheckCheck, ChevronRight, ClipboardList, MessagesSquare, Users } from 'lucide-react'
import { useMemo, type ReactNode } from 'react'
import type { Swarm, SwarmMessage } from '@shared/features/swarm'
import { ago } from '../memory/time'
import type { RoomPage } from './RunningSwarm'
import { useSwarms } from './store'
import { taskView } from './task-monitor'

function Quality({ swarm }: { swarm: Swarm }): JSX.Element {
  const quality = swarm.quality
  return <section className="sw-quality sw-panel" aria-label="Product quality">
    <header className="sw-panel-heading">
      <h3><CheckCheck size={16} aria-hidden="true" /> Product quality</h3>
      <span className={`sw-quality__state${quality?.status === 'complete' ? ' sw-quality__state--complete' : ''}`}>
        {quality?.status === 'complete' ? 'Lead accepted' : quality?.status === 'stale' ? 'Verification needed' : 'Lead assessing'}
      </span>
    </header>
    {!quality ? <p className="sw-empty-copy">Lead is defining requirements and verification from your mission.</p> : <>
      <div className="sw-quality__counts">
        {(['verified', 'unverified', 'failing', 'deferred'] as const).map((status) => <span key={status} data-status={status}>
          <strong>{quality.criteria.filter((criterion) => criterion.status === status).length}</strong>{status}
        </span>)}
      </div>
      <p className="sw-quality__note">Verification refers to the recorded code revision.</p>
      <details className="sw-quality__details">
        <summary>Requirements & evidence <ChevronRight size={13} aria-hidden="true" /></summary>
        <p>{quality.by}: {quality.reason}</p>
        <ul>{quality.criteria.map((criterion) => <li key={criterion.id}>
          <span className="sw-quality__criterion" data-status={criterion.status}>{criterion.status}</span>
          <div>{criterion.requirement}{criterion.evidence && <p className="sw-muted">{criterion.evidence}</p>}{criterion.reason && <p className="sw-muted">{criterion.reason}</p>}</div>
        </li>)}</ul>
        {quality.assessment && <div className="sw-quality__assessment">
          <p><strong>Integration / user flows:</strong> {quality.assessment.integration.join('; ') || 'not verified'}</p>
          <p><strong>Unverified / missing:</strong> {quality.assessment.remaining.join('; ') || 'none reported'}</p>
          <p>{quality.assessment.report}</p>
        </div>}
      </details>
    </>}
  </section>
}

export function SwarmOverview({ swarm, messages, onOpen, team, spend }: {
  swarm: Swarm
  messages: SwarmMessage[]
  onOpen: (page: RoomPage) => void
  team: ReactNode
  spend: ReactNode
}): JSX.Element {
  const allTasks = useSwarms((state) => state.tasks)
  const members = useSwarms((state) => state.members)
  const tasks = useMemo(() => allTasks.filter((task) => task.swarmId === swarm.id), [allTasks, swarm.id])
  const context = { swarm, tasks, members, messages, missionInHeader: true }
  const views = tasks.map((task) => ({ task, view: taskView(task, context) }))
  const accepted = views.filter(({ view }) => view.group === 'done').length
  const active = views.filter(({ view }) => view.group === 'active').length
  const attention = views.filter(({ view }) => ['lead', 'blocked', 'failed'].includes(view.group)).length
  const liveTasks = tasks.filter((task) => task.status !== 'cancelled').length
  const recent = [...views].sort((a, b) => b.task.updatedAt - a.task.updatedAt).slice(0, 5)
  const lead = swarm.members.find((member) => member.role === 'coordinator')
  const stats: Array<{ label: string; value: string | number; detail: string; tone?: string; target: RoomPage }> = [
    { label: 'Lead accepted', value: `${accepted} / ${liveTasks}`, detail: 'Tasks accepted & integrated', tone: 'done', target: 'tasks' },
    { label: 'In progress', value: active, detail: 'Execution, checks & review', tone: 'active', target: 'tasks' },
    { label: 'Needs attention', value: attention, detail: 'Lead decisions, blocks & failures', tone: attention ? 'attention' : '', target: 'tasks' },
    { label: 'Messages', value: messages.length, detail: 'Conversations across the team', target: 'messages' }
  ]

  return <div className="sw-overview">
    <div className="sw-overview__intro">
      <div><p className="sw-eyebrow">OVERVIEW</p><h2>Mission overview</h2><p className="sw-muted">Progress, quality and team at a glance.</p></div>
      <button type="button" className="btn btn--primary" onClick={() => onOpen('messages')}>
        <MessagesSquare size={14} aria-hidden="true" /> {swarm.status === 'running' ? 'Open messages' : 'View messages'} <ArrowUpRight size={13} aria-hidden="true" />
      </button>
    </div>
    <div className="sw-overview-stats">
      {stats.map((stat) => <button key={stat.label} type="button" className={`sw-overview-stat${stat.tone ? ` sw-overview-stat--${stat.tone}` : ''}`} onClick={() => onOpen(stat.target)}>
        <span>{stat.label}<ArrowUpRight size={13} aria-hidden="true" /></span><strong>{stat.value}</strong><small>{stat.detail}</small>
      </button>)}
    </div>
    <div className="sw-overview__columns">
      <div className="sw-overview__main">
        <section className="sw-panel sw-mission-panel" aria-label="Mission">
          <header className="sw-panel-heading"><h3><ClipboardList size={16} aria-hidden="true" /> Mission</h3><button type="button" onClick={() => onOpen('board')}>Open board <ArrowUpRight size={13} aria-hidden="true" /></button></header>
          <p>{swarm.mission}</p>
          <div className="sw-mission-panel__meta"><span>Coordinator <strong>{lead?.name ?? 'Unassigned'}</strong></span><span title={swarm.root}>{swarm.root}</span></div>
        </section>
        <Quality swarm={swarm} />
        <section className="sw-panel" aria-label="Recent tasks">
          <header className="sw-panel-heading"><h3><ClipboardList size={16} aria-hidden="true" /> Recent tasks</h3><button type="button" onClick={() => onOpen('tasks')}>All tasks <ArrowUpRight size={13} aria-hidden="true" /></button></header>
          {!recent.length ? <p className="sw-empty-copy">Tasks appear here when Lead assigns work.</p> : <ul className="sw-recent-tasks">
            {recent.map(({ task, view }) => <li key={task.id}><button type="button" onClick={() => onOpen('tasks')}>
              <span className={`sw-recent-tasks__dot sw-recent-tasks__dot--${view.group}`} aria-hidden="true" />
              <span className="sw-recent-tasks__title">{task.title}<small>{view.owner} · updated {ago(task.updatedAt)}</small></span>
              <span className={`sw-recent-tasks__phase sw-recent-tasks__phase--${view.group}`}>{view.phase}</span><ChevronRight size={13} aria-hidden="true" />
            </button></li>)}
          </ul>}
        </section>
      </div>
      <aside className="sw-overview__side">
        <section className="sw-panel sw-team-preview" aria-label="Team summary">
          <header className="sw-panel-heading"><h3><Users size={16} aria-hidden="true" /> Team <span className="sw-room-nav__count">{swarm.members.length}</span></h3><button type="button" onClick={() => onOpen('team')}>View team <ArrowUpRight size={13} aria-hidden="true" /></button></header>
          {team}
        </section>
        {spend}
      </aside>
    </div>
  </div>
}

import { BookOpen, Gauge, PanelLeft, PanelRight, SquareKanban } from 'lucide-react'
import { type AgentStatus } from '@shared/types'
import { selectActiveWorkspace, useStore, type View } from '../store'
import { IconButton } from './IconButton'
import { modifier } from '../shortcuts'
import { AttentionBell } from '../features/overview/Overview'
import { STATUS_LABELS } from './StatusDot'
import { QuotaMeter } from '../features/quota'

const MODES: { view: View; label: string; hint: string }[] = [
  { view: 'routines', label: 'Agent', hint: 'Routines: agents on a schedule' },
  { view: 'agents', label: 'Code', hint: 'Terminal grid' },
  { view: 'swarm', label: 'Swarm', hint: 'A team of agents working one mission together' }
]

/** Most bars the meter draws before collapsing the rest into "+N". */
const METER_MAX = 24

function ModeSwitch(): JSX.Element {
  const view = useStore((s) => s.view)
  const setView = useStore((s) => s.setView)
  const index = MODES.findIndex((m) => m.view === view)
  // One indicator slides between the buttons; it fades out when a non-mode view (Tasks, Quota…) is open.
  return (
    <nav
      className={`modes${index < 0 ? ' modes--none' : ''}`}
      aria-label="Mode"
      style={{ ['--modes-i' as string]: Math.max(0, index), ['--modes-n' as string]: MODES.length }}
    >
      {MODES.map((m) => (
        <button
          key={m.view}
          type="button"
          className={`modes__btn${view === m.view ? ' modes__btn--active' : ''}`}
          aria-current={view === m.view ? 'page' : undefined}
          title={m.hint}
          onClick={() => setView(m.view)}
        >
          {m.label}
        </button>
      ))}
    </nav>
  )
}

function TasksButton(): JSX.Element {
  const view = useStore((s) => s.view)
  const setView = useStore((s) => s.setView)
  const workspace = useStore(selectActiveWorkspace)
  const open = workspace?.tasks.filter((t) => t.status !== 'done').length ?? 0
  const active = view === 'kanban'
  return (
    <button
      type="button"
      className={`topbar__tasks${active ? ' topbar__tasks--active' : ''}`}
      aria-pressed={active}
      disabled={!workspace}
      title={`Task board (${modifier}+Shift+K)`}
      onClick={() => setView(active ? 'agents' : 'kanban')}
    >
      <SquareKanban size={15} />
      <span>Tasks</span>
      {open > 0 && (
        <span className="count" aria-label={`${open} open`}>
          {open}
        </span>
      )}
    </button>
  )
}

/** Quota: split tasks across agents by how much usage each has left. Sits with the task board it plans. */
function QuotaButton(): JSX.Element {
  const view = useStore((s) => s.view)
  const setView = useStore((s) => s.setView)
  const workspace = useStore(selectActiveWorkspace)
  const active = view === 'quota'
  return (
    <button
      type="button"
      className={`topbar__tasks${active ? ' topbar__tasks--active' : ''}`}
      aria-pressed={active}
      disabled={!workspace}
      title="Quota: split tasks across agents by remaining usage"
      onClick={() => setView(active ? 'agents' : 'quota')}
    >
      <Gauge size={15} />
      <span>Quota</span>
    </button>
  )
}

/** Memory: the notes every agent in this workspace reads and writes. */
function MemoryButton(): JSX.Element {
  const view = useStore((s) => s.view)
  const setView = useStore((s) => s.setView)
  const workspace = useStore(selectActiveWorkspace)
  const active = view === 'memory'
  return (
    <button
      type="button"
      className={`topbar__tasks${active ? ' topbar__tasks--active' : ''}`}
      aria-pressed={active}
      disabled={!workspace}
      title="Memory: notes every agent in this workspace shares"
      onClick={() => setView(active ? 'agents' : 'memory')}
    >
      <BookOpen size={15} />
      <span>Memory</span>
    </button>
  )
}

/**
 * One bar per running pane across every workspace, coloured by status: "who needs me" at a glance.
 * The bell opens the cross-project attention list.
 */
function FleetMeter(): JSX.Element {
  const workspaces = useStore((s) => s.workspaces)
  const statuses = useStore((s) => s.statuses)
  const fleet = workspaces.flatMap((w) =>
    w.panes.map((p, i) => ({ w, p, i, status: (statuses[p.id] ?? 'starting') as AgentStatus }))
  )
  const running = fleet.filter((x) => x.status !== 'exited').length
  const waiting = fleet.filter((x) => x.status === 'waiting')
  const working = fleet.filter((x) => x.status === 'working').length
  const summary = running
    ? `${running} running, ${working} working, ${waiting.length} need${waiting.length === 1 ? 's' : ''} input`
    : 'No agents running'
  return (
    <AttentionBell summary={summary} bars={fleet.length > 0 && (
        <span className="fleet__bars" aria-hidden="true">
          {fleet.slice(0, METER_MAX).map((x) => (
            <span key={x.p.id} className={`fleet__bar fleet__bar--${x.status}`} title={STATUS_LABELS[x.status]} />
          ))}
          {fleet.length > METER_MAX && <span className="fleet__more">+{fleet.length - METER_MAX}</span>}
        </span>
      )} />
  )
}

export function TopBar(): JSX.Element {
  const sidebarOpen = useStore((s) => s.sidebarOpen)
  const setSidebarOpen = useStore((s) => s.setSidebarOpen)
  const browserOpen = useStore((s) => s.browserOpen)
  const setBrowserOpen = useStore((s) => s.setBrowserOpen)
  const workspace = useStore(selectActiveWorkspace)

  return (
    <header className="topbar">
      <div className="topbar__left">
        <IconButton
          label={sidebarOpen ? 'Hide workspaces' : 'Show workspaces'}
          pressed={sidebarOpen}
          onClick={() => setSidebarOpen(!sidebarOpen)}
        >
          <PanelLeft size={16} />
        </IconButton>
        <span className="topbar__title" title={workspace && [workspace.name, workspace.path].join('\n')}>
          {workspace?.name ?? 'WorkSpaceAgent'}
        </span>
      </div>
      <ModeSwitch />
      <div className="topbar__right">
        <span className="topbar__group">
          <TasksButton />
          <QuotaButton />
          <MemoryButton />
          <QuotaMeter />
        </span>
        <FleetMeter />
        <IconButton
          label={browserOpen ? 'Hide browser preview' : 'Show browser preview'}
          pressed={browserOpen}
          disabled={!workspace}
          onClick={() => {
            setBrowserOpen(!browserOpen)
            if (!browserOpen) requestAnimationFrame(() => document.querySelector<HTMLInputElement>('.br-url__input')?.focus())
          }}
        >
          <PanelRight size={16} />
        </IconButton>
      </div>
    </header>
  )
}

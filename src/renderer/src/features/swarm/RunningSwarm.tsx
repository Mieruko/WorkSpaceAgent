import { ArrowUpRight, BookOpen, ClipboardList, Gauge, LayoutDashboard, MessagesSquare, MonitorDot, MoreHorizontal, RotateCcw, Square, Trash2, Users } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import type { Workspace } from '@shared/types'
import { budgetShare, swarmSpend, type Swarm, type SwarmBudget, type SwarmMessage } from '@shared/features/swarm'
import { isValidSlug, type MemoryNote } from '@shared/features/memory'
import { AgentIcon } from '../../components/AgentIcon'
import { swarmPaneIndex } from './presentation'
import { useStore } from '../../store'
import { openTarget, useArrival } from '../../navigate'
import { Markdown, type WikiLinks } from '../../components/Markdown'
import { useMemoryUi } from '../memory/store'
import { ago } from '../memory/time'
import { roleIcon, roleLabel } from './roles'
import { stopSwarm, useSwarms } from './store'
import { MemberStatus } from './MemberStatus'
import { ChatRoom } from './Chat'
import { memberColors } from './colors'
import { spendText } from './usage-format'
import { SwarmTasks } from './Tasks'
import { memberAssignment, missionSignal } from './task-monitor'
import { SwarmOverview } from './SwarmOverview'
import { Recovery } from './RecoveryPanel'
import './room-layout.css'

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e))

export type RoomPage = 'recovery' | 'overview' | 'tasks' | 'team' | 'messages' | 'board'
const sections = [
  { id: 'overview', label: 'Overview', icon: LayoutDashboard },
  { id: 'tasks', label: 'Tasks', icon: ClipboardList },
  { id: 'team', label: 'Team', icon: Users },
  { id: 'messages', label: 'Messages', icon: MessagesSquare },
  { id: 'board', label: 'Mission board', icon: BookOpen }
] as const
const lastPage = new Map<string, RoomPage>()

function openInMemory(root: string, slug: string): void {
  useMemoryUi.getState().select(root, slug)
  useStore.getState().setView('memory')
}

function useMessages(swarmId: string): SwarmMessage[] {
  const all = useSwarms((s) => s.messages)
  return useMemo(() => all.filter((m) => m.swarmId === swarmId), [all, swarmId])
}

/** Each member as a card: who, what role, what it is doing right now, and when it last spoke. */
function Team({ swarm, workspace, messages }: { swarm: Swarm; workspace: Workspace; messages: SwarmMessage[] }): JSX.Element {
  const members = useSwarms((s) => s.members)
  const allTasks = useSwarms((s) => s.tasks)
  const tasks = useMemo(() => allTasks.filter((t) => t.swarmId === swarm.id), [allTasks, swarm.id])
  const ready = useSwarms((s) => s.ready)
  const colors = useMemo(() => memberColors(swarm), [swarm])
  return (
    <ul className="sw-team" aria-label="Team">
      {swarm.members.map((m) => {
        const exists = swarmPaneIndex(workspace, swarm.id, m.paneId) >= 0
        const state = members.find((s) => s.swarmId === swarm.id && s.paneId === m.paneId)
        const RoleIcon = roleIcon(m.role)
        const last = [...messages].reverse().find((x) => x.from === m.name)
        const assignment = memberAssignment(m, { swarm, tasks, members, missionInHeader: true })
        const settings = [m.modelLabel || m.model || 'Agent default', m.reasoningEffort && `${m.reasoningEffort} effort`, m.speed && `${m.speed} speed`].filter(Boolean).join(' · ')
        return (
          <li key={m.paneId}>
            <button
              type="button"
              className={`sw-mate sw-mate--${state?.activity ?? 'loading'}`}
              data-agent={m.agent}
              style={{ '--agent-color': colors.get(m.name) } as React.CSSProperties}
              disabled={!exists}
              title={exists ? `Show ${m.name}'s terminal` : `${m.name}'s terminal is unavailable`}
              onClick={() => openTarget({ kind: 'pane', workspaceId: workspace.id, swarmId: swarm.id, paneId: m.paneId })}
            >
              <span className="sw-mate__top">
                <AgentIcon kind={m.agent} size="md" />
              </span>
              <span className="sw-mate__id">
                <span className="sw-mate__name">{m.name}</span>
                <span className="sw-mate__role">
                  <RoleIcon size={12} aria-hidden="true" /> {roleLabel(m.role)}
                </span>
              </span>
              <span className="sw-mate__meta" title={settings}>
                {settings} · {last ? `spoke ${ago(last.at)}` : 'no messages yet'}
              </span>
              <MemberStatus inRoom state={state} ready={ready} />
              {assignment && <span className="sw-mate__assignment" title={assignment}>{assignment}</span>}
              <span className="sw-mate__terminal">{exists ? <>Open terminal <ArrowUpRight size={12} aria-hidden="true" /></> : 'Terminal closed'}</span>
            </button>
          </li>
        )
      })}
    </ul>
  )
}

const SPEND_TITLE = "Estimated at API list prices from each member's CLI transcript. A subscription plan is not billed this way. Antigravity members are not counted."

/** A number field's value, or undefined when empty; NaN means it is not a positive number. */
function amount(text: string): number | undefined {
  if (!text.trim()) return undefined
  const value = Number(text)
  return Number.isFinite(value) && value > 0 ? value : NaN
}

/**
 * What the team has used and its budget. Past the budget the main process holds teammate messages (the
 * user's still go through) until the budget is raised here.
 */
function Spend({ swarm }: { swarm: Swarm }): JSX.Element | null {
  const members = useSwarms((s) => s.members)
  const spend = useMemo(() => swarmSpend(members, swarm.id), [members, swarm.id])
  const share = budgetShare(swarm.budget, spend)
  const [editing, setEditing] = useState(false)
  const [usd, setUsd] = useState('')
  const [tokensM, setTokensM] = useState('')
  const [error, setError] = useState('')
  if (swarm.status !== 'running' && spend.tokens === 0 && !swarm.budget) return null

  const open = (): void => {
    // Paused: offer half again what was spent, so one click continues.
    const suggest = (n: number | undefined, used: number): string => (n ? String(swarm.paused ? Math.ceil(Math.max(n, used) * 1.5) : n) : '')
    setUsd(suggest(swarm.budget?.usd, spend.usd))
    setTokensM(swarm.budget?.tokens ? suggest(swarm.budget.tokens / 1e6, spend.tokens / 1e6) : '')
    setError('')
    setEditing(true)
  }
  const save = async (budget: SwarmBudget | null): Promise<void> => {
    try {
      await window.api.swarm.setBudget(swarm.id, budget)
      setEditing(false)
      setError('')
    } catch (e) {
      setError(errorText(e))
    }
  }
  const submit = (e: React.FormEvent): void => {
    e.preventDefault()
    const dollars = amount(usd)
    const millions = amount(tokensM)
    if (Number.isNaN(dollars) || Number.isNaN(millions)) return setError('Enter positive numbers, or leave a field empty.')
    if (dollars === undefined && millions === undefined) return setError('Enter dollars, tokens or both; or remove the limit.')
    const tokens = millions === undefined ? undefined : Math.round(millions * 1e6)
    if (tokens !== undefined && (!Number.isSafeInteger(tokens) || tokens < 1)) return setError('Enter a valid limit of at least one token.')
    void save({ ...(dollars ? { usd: dollars } : {}), ...(tokens ? { tokens } : {}) })
  }

  const tone = swarm.paused ? ' sw-spend--paused' : share >= 0.8 ? ' sw-spend--warn' : ''
  return (
    <section className={`sw-spend${tone}`} aria-label="Spending">
      <div className="sw-spend__row">
        <Gauge size={14} aria-hidden="true" />
        <span className="sw-spend__label">{swarm.paused ? 'Paused: budget reached' : 'Spent'}</span>
        <span className="sw-spend__value" title={SPEND_TITLE}>
          {spendText(spend, swarm.budget)}
        </span>
        {swarm.budget && (
          <span className="sw-spend__bar" role="progressbar" aria-label="Budget used" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.min(100, Math.round(share * 100))}>
            <span style={{ width: `${Math.min(100, share * 100)}%` }} />
          </span>
        )}
        {!editing && (
          <button type="button" className={`btn${swarm.paused ? ' btn--primary' : ''}`} onClick={open}>
            {swarm.paused ? 'Raise budget' : swarm.budget ? 'Change budget' : 'Set budget'}
          </button>
        )}
      </div>
      {swarm.paused && (
        <p className="sw-spend__note">Teammate messages are held. Your own messages still go through and the terminals keep running. Raise the budget to continue.</p>
      )}
      {editing && (
        <form className="sw-spend__edit" onSubmit={submit}>
          <label>
            USD
            <input className="sw-input" inputMode="decimal" value={usd} onChange={(e) => setUsd(e.target.value)} placeholder="e.g. 30" aria-label="Budget in US dollars" />
          </label>
          <label>
            Million tokens
            <input className="sw-input" inputMode="decimal" value={tokensM} onChange={(e) => setTokensM(e.target.value)} placeholder="e.g. 50" aria-label="Budget in millions of tokens" />
          </label>
          <button type="submit" className="btn btn--primary">Save</button>
          {swarm.budget && (
            <button type="button" className="btn" onClick={() => void save(null)}>Remove limit</button>
          )}
          <button type="button" className="btn" onClick={() => setEditing(false)}>Cancel</button>
        </form>
      )}
      {error && <p className="sw-spend__error" role="alert">{error}</p>}
    </section>
  )
}

/** The mission board: the memory note the coordinator keeps, live as members update it. */
function Board({ swarm }: { swarm: Swarm }): JSX.Element {
  const [note, setNote] = useState<MemoryNote | null>(null)
  const [loaded, setLoaded] = useState(false)
  useEffect(() => {
    let live = true
    const load = (): void => {
      window.api.memory.read(swarm.root, swarm.boardSlug).then(
        (n) => live && (setNote(n), setLoaded(true)),
        () => live && setLoaded(true)
      )
    }
    load()
    const off = window.api.memory.onEvent((e) => {
      if (e.root === swarm.root && e.slugs.includes(swarm.boardSlug)) load()
    })
    return () => {
      live = false
      off()
    }
  }, [swarm.root, swarm.boardSlug])

  const wiki: WikiLinks = useMemo(() => ({ exists: isValidSlug, open: (slug) => openInMemory(swarm.root, slug) }), [swarm.root])

  return (
    <aside className="sw-board" aria-label="Mission board">
      <header className="sw-board__head">
        <div><h2 className="sw-label">Mission board</h2><p className="sw-board__subtitle">The team’s shared plan, decisions and working notes.</p></div>
        <button type="button" className="icon-btn" title="Open in Memory" aria-label="Open in Memory" onClick={() => openInMemory(swarm.root, swarm.boardSlug)}>
          <BookOpen size={14} aria-hidden="true" />
        </button>
      </header>
      <div className="sw-board__body">
        {note && note.body.trim() ? (
          <Markdown text={note.body} wiki={wiki} />
        ) : (
          <p className="sw-muted">{loaded ? "The coordinator hasn't written the plan yet. It appears here as soon as they do." : 'Loading…'}</p>
        )}
      </div>
    </aside>
  )
}

/** One notice for the whole room, including empty task lists and the Messages tab. */
function MissionNotice({ swarm, workspace }: { swarm: Swarm; workspace: Workspace }): JSX.Element | null {
  const lead = swarm.members.find(m => m.role === 'coordinator')
  const state = useSwarms(s => s.members.find(m => m.swarmId === swarm.id && m.paneId === lead?.paneId))
  if (!lead || !state?.mission) return null
  const { mission } = state
  const { phase, reason } = missionSignal(mission, state.hold?.kind)
  const index = swarmPaneIndex(workspace, swarm.id, lead.paneId)
  return <div className="sw-room-notice sw-dispatch" data-mission={mission.stage}>
    <div role="status" aria-atomic="true">
      <strong>{phase}</strong> · {lead.name} · {index < 0 ? 'Terminal unavailable' : 'Pane ' + (index + 1)}
      <p>{reason}</p>
    </div>
    {index >= 0 && <button type="button" className="btn" aria-label={'Open terminal for ' + lead.name}
      onClick={() => openTarget({ kind: 'pane', workspaceId: workspace.id, swarmId: swarm.id, paneId: lead.paneId })}>Open terminal <ArrowUpRight size={13} aria-hidden="true" /></button>}
  </div>
}

export function RunningSwarm({
  swarm,
  workspace,
  onRemoved,
  nav
}: {
  swarm: Swarm
  workspace: Workspace
  onRemoved: () => void
  /** Navigation the view puts in the header: back to the running swarm, history, new swarm. */
  nav?: React.ReactNode
}): JSX.Element {
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const recoverable = !swarm.unsaved && (swarm.interrupted || swarm.recovered)
  const roomPages = recoverable ? [{ id: 'recovery' as const, label: 'Recovery', icon: RotateCcw }, ...sections] : sections
  const prior = lastPage.get(swarm.id) ?? 'overview'
  const initial = recoverable && swarm.interrupted ? 'recovery' : !recoverable && prior === 'recovery' ? 'overview' : prior
  const [page, setPage] = useState<RoomPage>(initial)
  const [visited, setVisited] = useState(() => new Set<RoomPage>([initial]))
  const allTasks = useSwarms((s) => s.tasks)
  const tasks = useMemo(() => allTasks.filter((t) => t.swarmId === swarm.id), [allTasks, swarm.id])
  const messages = useMessages(swarm.id)
  const running = !swarm.unsaved && swarm.status === 'running'
  const openPage = (next: RoomPage): void => {
    setPage(next)
    setVisited((current) => current.has(next) ? current : new Set([...current, next]))
    lastPage.set(swarm.id, next)
  }
  useEffect(() => {
    if (!recoverable && page === 'recovery') openPage('overview')
  }, [page, recoverable])
  useArrival('swarm', (target) => {
    if (target.swarmId !== swarm.id) return false
    openPage(target.taskId ? 'tasks' : target.messageId ? 'messages' : recoverable && (swarm.interrupted || target.recovery) ? 'recovery' : 'overview')
    // The page itself looks for a task or message.
    return !!target.recovery && !target.taskId && !target.messageId
  })

  const act = async (fn: () => Promise<unknown>, after?: () => void): Promise<void> => {
    try {
      await fn()
      setError('')
      after?.()
    } catch (e) {
      setError(errorText(e))
    }
  }

  const stop = async (): Promise<void> => {
    setSaving(true)
    await act(() => stopSwarm(swarm))
    setSaving(false)
  }

  return (
    <div className="sw-room sw-room--organized" key={swarm.id}>
      <header className="sw-room__head">
        <div className="sw-room__titles">
          <p className="sw-room__kicker">
            <span className={`sw-state sw-state--${swarm.unsaved || swarm.interrupted ? 'interrupted' : swarm.status}`}>
              {swarm.unsaved ? 'Stop not saved' : running ? 'Running' : swarm.interrupted ? 'Interrupted by app restart' : 'Stopped'}
            </span>
            <span>
              {swarm.members.length} agents · started {ago(swarm.createdAt)}
            </span>
          </p>
          <h1 className="sw-title sw-room__mission" title={swarm.mission}>
            {swarm.mission}
          </h1>
        </div>
        <div className="sw-room__actions">
          {nav}
          <button type="button" className="btn" onClick={() => useStore.getState().setView('agents')}>
            <MonitorDot size={14} aria-hidden="true" /> Terminals
          </button>
          {!swarm.unsaved && (running || swarm.interrupted) && (
            <button type="button" className="btn" style={{ minWidth: '6.5em' }}
              title={running ? 'Stop swarm messaging; keep terminals open for manual control' : 'Give up on resuming; keep the history'}
              disabled={saving} onClick={() => void stop()}>
              {saving ? 'Saving…' : <><Square size={12} aria-hidden="true" /> Stop</>}
            </button>
          )}
          {!swarm.unsaved && !running && (
            <details className="sw-room-menu">
              <summary className="btn" aria-label="Swarm actions" title="Swarm actions"><MoreHorizontal size={16} aria-hidden="true" /></summary>
              <div className="sw-room-menu__items"><button type="button" className="btn sw-danger" onClick={() => void act(() => window.api.swarm.remove(swarm.id), onRemoved)}>
                <Trash2 size={13} aria-hidden="true" /> Remove swarm
              </button></div>
            </details>
          )}
        </div>
      </header>
      {running && <MissionNotice swarm={swarm} workspace={workspace} />}
      {swarm.unsaved && <div className="sw-room-notice sw-dispatch" data-stop="unsaved">
        <div role="alert">
          <strong>Messaging stopped for this session. The stop was not saved to disk.</strong>
          <p>{swarm.unsaved.text} If the app closes unexpectedly, this swarm may appear interrupted next time.</p>
        </div>
        <button type="button" className="btn" disabled={saving} onClick={() => void stop()}>
          {saving ? 'Saving…' : 'Retry save'}
        </button>
      </div>}
      {error && (
        <p className="sw-error" role="alert">
          {error}
        </p>
      )}
      {running && swarm.paused && page !== 'overview' && <p className="sw-room-notice">Budget reached. Teammate messages are on hold. <button type="button" onClick={() => openPage('overview')}>Manage budget <ArrowUpRight size={12} aria-hidden="true" /></button></p>}
      <nav className="sw-room-nav" role="tablist" aria-label="Swarm sections" onKeyDown={(event) => {
        const index = roomPages.findIndex((item) => item.id === page)
        const next = event.key === 'ArrowRight' ? (index + 1) % roomPages.length : event.key === 'ArrowLeft' ? (index + roomPages.length - 1) % roomPages.length : event.key === 'Home' ? 0 : event.key === 'End' ? roomPages.length - 1 : undefined
        if (next === undefined) return
        event.preventDefault()
        openPage(roomPages[next].id)
        event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus()
      }}>
        {roomPages.map(({ id, label, icon: Icon }) => <button key={id} id={`sw-${swarm.id}-${id}-tab`} type="button" role="tab" aria-selected={page === id} aria-controls={`sw-${swarm.id}-${id}-panel`} tabIndex={page === id ? 0 : -1} onClick={() => openPage(id)}>
          <Icon size={15} aria-hidden="true" /> {label}
          {id === 'tasks' && <span className="sw-room-nav__count">{tasks.length}</span>}
          {id === 'team' && <span className="sw-room-nav__count">{swarm.members.length}</span>}
          {id === 'messages' && <span className="sw-room-nav__count">{messages.length}</span>}
        </button>)}
      </nav>
      {roomPages.filter(({ id }) => visited.has(id)).map(({ id }) => <div key={id} id={`sw-${swarm.id}-${id}-panel`} role="tabpanel" aria-labelledby={`sw-${swarm.id}-${id}-tab`} tabIndex={0} hidden={page !== id} className={`sw-room-page sw-room-page--${id}`}>
        {id === 'recovery' && page === id && <Recovery swarm={swarm} workspace={workspace} budget={() => openPage('overview')} />}
        {id === 'overview' && <SwarmOverview swarm={swarm} messages={messages} onOpen={openPage} team={<Team swarm={swarm} workspace={workspace} messages={messages} />} spend={<Spend swarm={swarm} />} />}
        {id === 'tasks' && <>
          {!tasks.length && <div className="sw-page-heading"><div><h2>Tasks</h2><p>Assignments, execution and Lead acceptance.</p></div></div>}
          {tasks.length ? <SwarmTasks swarm={swarm} workspace={workspace} /> : <div className="sw-section-empty"><ClipboardList size={28} aria-hidden="true" /><h3>No tasks yet</h3><p>Lead can assign work and track its progress here.</p><button type="button" className="btn" onClick={() => openPage('messages')}>Go to messages <ArrowUpRight size={13} aria-hidden="true" /></button></div>}
        </>}
        {id === 'team' && <><div className="sw-page-heading"><div><h2>Team</h2><p>Each member’s role, current work and terminal.</p></div><span>{swarm.members.length} members</span></div><Team swarm={swarm} workspace={workspace} messages={messages} /></>}
        {id === 'messages' && <section className="sw-chat" aria-label="Messages"><ChatRoom swarm={swarm} messages={messages} active={page === 'messages'} /></section>}
        {id === 'board' && <Board swarm={swarm} />}
      </div>)}
    </div>
  )
}

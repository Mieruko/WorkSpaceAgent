import { ArrowLeft, ArrowUpRight, Check, ChevronRight, Circle, ClipboardList, Clock3, FileCode2, GitCommitHorizontal, ListChecks, RotateCcw, Search, ShieldCheck, SquareTerminal, X } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { ChangeSet } from '@shared/features/tasks'
import type { Workspace } from '@shared/types'
import type { Swarm, SwarmInspection, SwarmMemberState, SwarmTask } from '@shared/features/swarm'
import { taskNoteSlug } from '@shared/features/memory'
import { Markdown } from '../../components/Markdown'
import { repeatGuard, swarmPaneIndex } from './presentation'
import { openTarget, useArrival } from '../../navigate'
import { useStore } from '../../store'
import { useMemoryUi } from '../memory/store'
import { ago } from '../memory/time'
import { matchingInspection, reviewVerdict, swarmChanges, swarmCriteria, swarmFreshness, swarmReport } from '../review/build'
import { ChangeViewer } from '../review/ChangeViewer'
import { createLatest, shortId } from '../review/evidence'
import { FreshnessBadge, HandoffPanel } from '../review/HandoffPanel'
import { errorText, useChanges } from '../review/useChanges'
import { TaskDirection } from './TaskDirection'
import { useSwarms } from './store'
import { directionDelivery, TASK_GROUPS, taskControls, taskLabel, taskView, type DirectionReceipt, type TaskGroup, type TaskView } from './task-monitor'
import { fmtTokens, fmtUsd } from './usage-format'
import { SignalIcon } from './DeliverySignal'
import './task-monitor.css'

export { taskLabel } from './task-monitor'

const groupLabels: Record<TaskGroup, string> = {
  lead: 'Needs Lead', blocked: 'Blocked', active: 'In progress', queued: 'Queued', failed: 'Failed', done: 'Accepted', cancelled: 'Cancelled'
}

function Status({ view }: { view: TaskView }): JSX.Element {
  return <span className={`sw-task-status sw-task-status--${view.group}`} data-delivery-signal={view.signal}>
    {view.signal ? <SignalIcon signal={view.signal} /> : <span aria-hidden="true" />}
    {view.signal === 'approval' && view.phase === 'Needs input' ? 'Awaiting approval' : view.phase}
  </span>
}

const taskVersion = (task: SwarmTask): string => `${task.id}:${task.version ?? task.updatedAt}`

/** What changed, what was checked, what an independent reviewer said and what the Lead decided, kept apart. */
function Evidence({ task, root, status }: { task: SwarmTask; root: string; status: string }): JSX.Element {
  const key = `${taskVersion(task)}:${task.mergedCommit ?? ''}`
  const request = useMemo(() => swarmChanges(task), [key])
  const changes = useChanges(root, request, key)
  const latest = useRef(createLatest())
  const [result, setResult] = useState<{ of?: ChangeSet; inspection?: SwarmInspection['evidence']; error?: string }>()
  // The file list and the freshness flags must describe the same moment, so each list is inspected again.
  useEffect(() => {
    if (changes.loading) return
    const of = changes.set
    latest.current.run(window.api.swarm.inspectTask(task.swarmId, task.id),
      ({ evidence }) => setResult({ of, inspection: evidence }), (error) => setResult({ of, error: errorText(error) }))
    return latest.current.cancel
  }, [key, changes.loading, changes.set])

  const own = result && result.of === changes.set ? result : undefined
  const seen = changes.loading || changes.error ? undefined : own?.inspection
  const inspection = matchingInspection(task, changes.set, seen)
  const fresh = swarmFreshness(task, inspection)
  const criteria = swarmCriteria(task)
  const missing = criteria.filter((item) => item.state === 'missing').length
  const { accepted } = task
  const rows = [
    { label: 'Worker report', value: task.evidence ? task.evidence.complete ? 'Reported, not verified' : 'Incomplete report' : 'No report', fresh: fresh.worker },
    { label: 'Checks', value: task.checkResult ? task.checkResult.passed ? 'Passed' : 'Failed' : task.checks.length ? 'Not run' : 'None configured', fresh: fresh.checks, tone: task.checkResult ? task.checkResult.passed ? 'good' : 'bad' : 'muted' },
    { label: 'Independent review', value: reviewVerdict(task), fresh: fresh.review }
  ]
  return <>
    <section className="sw-task-section"><h3>Evidence & acceptance</h3>
      <dl className="sw-evidence-grid">
        {rows.map((row) => <div key={row.label}><dt>{row.label}</dt><dd data-tone={row.tone ?? 'muted'}>{row.value}</dd>{row.fresh !== 'missing' && <FreshnessBadge value={row.fresh} against={accepted ? 'accepted' : 'current'} />}</div>)}
        <div><dt>Lead decision</dt><dd data-tone={accepted ? 'good' : 'muted'}>{accepted ? `Accepted by ${accepted.by}` : 'Not accepted'}</dd></div>
      </dl>
      <p className="sw-task-help">Passed checks and advice never accept a task. Only the Lead’s decision does.</p>
    </section>
    <section className="sw-inspection" aria-busy={changes.loading}>
      <div><h4>Evidence freshness</h4><p>{own?.error && !changes.loading ? 'The current files could not be compared.' : seen && !inspection ? 'Files changed while they were being read. Inspect again.' : inspection ? <>Compared with file snapshot <code title="A fingerprint of the files on disk. It is not a Git commit.">{shortId(inspection.revision)}</code>. Inspect again after further changes.</> : 'Reading the current files…'}</p></div>
      <button type="button" className="btn" disabled={changes.loading} onClick={changes.refresh}><RotateCcw size={13} aria-hidden="true" />Inspect evidence version</button>
      {own?.error && !changes.loading && <p className="sw-error" role="alert">Inspection failed: {own.error}</p>}
    </section>
    <section className="sw-task-section"><h3><ListChecks size={15} aria-hidden="true" />Criteria with Lead evidence <span>{criteria.length - missing}/{criteria.length}</span></h3>
      {criteria.length ? <ul className="sw-task-criteria">{criteria.map((item, index) => <li key={index} data-state={item.state}>{item.state === 'met' ? <Check size={13} aria-hidden="true" /> : <Circle size={13} aria-hidden="true" />}<div><span>{item.text}</span>{item.evidence ? <Markdown text={item.evidence} /> : <p className="sw-task-help">No Lead evidence yet</p>}</div></li>)}</ul> : <p className="sw-task-help">No acceptance criteria recorded.</p>}
    </section>
    <section className="sw-task-section"><h3><FileCode2 size={15} aria-hidden="true" />Changes</h3>
      <ChangeViewer root={root} request={request} requestKey={key} changes={changes} />
    </section>
    {accepted && <section className="sw-task-section"><h3><ShieldCheck size={15} aria-hidden="true" />Lead decision</h3>
      <p>Accepted by <strong>{accepted.by}</strong> · {new Date(accepted.at).toLocaleString()}</p>
      <dl className="sw-task-revisions"><div><dt>Accepted file snapshot</dt><dd><code>{shortId(accepted.revision)}</code></dd></div><div><dt>Snapshot after integration</dt><dd><code>{shortId(accepted.integratedRevision)}</code></dd></div>{task.mergedCommit && <div><dt>Git commit</dt><dd><code>{shortId(task.mergedCommit)}</code></dd></div>}</dl>
      {!!accepted.limitations.length && <div className="sw-task-alert"><strong>Remaining limitations</strong><ul>{accepted.limitations.map((text, index) => <li key={index}>{text}</li>)}</ul></div>}
    </section>}
    {task.review && <section className="sw-task-section"><h3>Independent review by {task.reviewer ?? 'the reviewer'} <FreshnessBadge value={fresh.review} against={accepted ? 'accepted' : 'current'} /></h3><Markdown text={task.review.notes || 'No review notes recorded.'} /></section>}
    {task.unconfirmedReview && <section className="sw-task-section sw-task-alert"><h3>{task.review ? 'Later review' : 'Review'}, file version not confirmed</h3>
      <p className="sw-task-help">The files changed or could not be identified while this review was running. It is kept for the Lead to read and does not count as a verdict.</p>
      <Markdown text={task.unconfirmedReview.notes || 'No review notes recorded.'} /></section>}
    {task.checkResult && <section className="sw-task-section"><h3>{task.checkResult.passed ? 'Check results' : 'Last check failure'} <FreshnessBadge value={fresh.checks} against={accepted ? 'accepted' : 'current'} /></h3><pre className="sw-task-code">{task.checkResult.output || 'No check output recorded.'}</pre></section>}
    {(task.evidence || task.summary) && <section className="sw-task-section"><h3>{task.assignee ?? 'Worker'}’s report</h3><p className="sw-task-help">The worker’s own claims. Compare them with the changes and checks above.</p><Markdown text={task.evidence?.report ?? task.summary!} /></section>}
    <HandoffPanel key={task.id} ready={!changes.loading && (!!own || !!changes.error)} report={() => swarmReport(task, changes.set, root, status, inspection)} />
  </>
}

function Activity({ task }: { task: SwarmTask }): JSX.Element {
  return <>
    <section className="sw-task-section"><h3>Decision history</h3>
      {!task.decisions?.length && <p className="sw-task-help">No Lead decisions recorded.</p>}
      <ol className="sw-task-history">
        {[...(task.decisions ?? [])].reverse().map((decision, index) => <li key={index}><span className="sw-task-history__dot" /><div><header><strong>{decision.by} · {decision.action.replace(/_/g, ' ')}</strong><time dateTime={new Date(decision.at).toISOString()}>{new Date(decision.at).toLocaleString()}</time></header><Markdown text={decision.reason} />{decision.revision && <code>{decision.revision.slice(0, 12)}</code>}{decision.unconfirmedReview && <p className="sw-task-help">A later review without a confirmed file version was on record at this decision.</p>}</div></li>)}
        <li><span className="sw-task-history__dot" /><div><header><strong>Created by {task.createdBy}</strong><time dateTime={new Date(task.createdAt).toISOString()}>{new Date(task.createdAt).toLocaleString()}</time></header><p>Task assigned{task.assignee ? ` to ${task.assignee}` : ' for dispatch'}.</p></div></li>
      </ol>
    </section>
    {task.usage && <section className="sw-task-section"><h3>Usage</h3><dl className="sw-task-revisions"><div><dt>Model calls</dt><dd>{task.usage.requests}</dd></div><div><dt>Tokens read / written</dt><dd>{fmtTokens(task.usage.input)} / {fmtTokens(task.usage.output)}</dd></div>{task.usage.usd !== undefined && <div><dt>Estimated API cost</dt><dd>{fmtUsd(task.usage.usd)}</dd></div>}</dl><p className="sw-task-help">Included in the members’ totals. Cost is estimated at API list prices.</p></section>}
  </>
}

function TaskDetail({ task, view, label, swarm, workspace, members, busy, onSend, onAction, onBack }: {
  task: SwarmTask; view: TaskView; label: string; swarm: Swarm; workspace: Workspace; members: SwarmMemberState[]; busy: boolean
  onSend: (text: string) => Promise<boolean>
  onAction: (text: string, fn: () => Promise<void>) => void
  onBack: () => void
}): JSX.Element {
  const [tab, setTab] = useState('overview')
  const controls = taskControls(task, swarm)
  const pane = swarmPaneIndex(workspace, swarm.id, view.paneId) >= 0 ? view.paneId : undefined
  const tabs = [{ id: 'overview', label: 'Overview', icon: ClipboardList }, { id: 'evidence', label: 'Evidence', icon: ShieldCheck }, { id: 'activity', label: 'Activity', icon: Clock3 }]
  return <article className="sw-task-detail" aria-label={`Task details: ${task.title}`}>
    <header className="sw-task-detail__head">
      <div className="sw-task-detail__top"><button type="button" className="sw-task-back" onClick={onBack}><ArrowLeft size={14} aria-hidden="true" />Task list</button><span className="sw-task-id">{label}</span><Status view={view} /></div>
      <h2>{taskLabel(task, 0).title}</h2>
      <dl className="sw-task-metadata"><div><dt>Assigned to</dt><dd>{task.assignee ?? (task.execution === 'lead' ? task.createdBy : 'Unassigned')}</dd></div><div><dt>Current owner</dt><dd>{view.owner}</dd></div><div><dt>Updated</dt><dd title={new Date(task.updatedAt).toLocaleString()}>{ago(task.updatedAt)}</dd></div></dl>
      <div className="sw-task-detail__actions">
        <button type="button" className="btn" onClick={() => { useMemoryUi.getState().select(workspace.path, taskNoteSlug(task.id)); useStore.getState().setView('memory') }}><ArrowUpRight size={13} aria-hidden="true" />Task memory</button>
        {pane && <button type="button" className="btn" onClick={() => openTarget({ kind: 'pane', workspaceId: workspace.id, swarmId: swarm.id, paneId: pane })}><SquareTerminal size={13} aria-hidden="true" />Open terminal</button>}
        {controls.retry && <button type="button" className="btn" disabled={busy} onClick={() => onAction('Retry', () => window.api.swarm.retryTask(swarm.id, task.id))}><RotateCcw size={13} aria-hidden="true" />Retry task</button>}
        {controls.cancel && <button type="button" className="btn sw-task-cancel" disabled={busy} onClick={() => onAction('Cancellation', () => window.api.swarm.cancelTask(swarm.id, task.id))}><X size={13} aria-hidden="true" />Cancel task</button>}
      </div>
    </header>
    <nav className="sw-task-detail__tabs" role="tablist" aria-label="Task detail sections" onKeyDown={(event) => {
      const index = tabs.findIndex((item) => item.id === tab)
      const next = event.key === 'ArrowRight' ? (index + 1) % tabs.length : event.key === 'ArrowLeft' ? (index + tabs.length - 1) % tabs.length : event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : undefined
      if (next === undefined) return
      event.preventDefault(); setTab(tabs[next].id)
      event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus()
    }}>{tabs.map(({ id, label, icon: Icon }) => <button key={id} type="button" role="tab" id={`task-${task.id}-${id}`} aria-selected={tab === id} aria-controls={`task-${task.id}-${id}-content`} tabIndex={tab === id ? 0 : -1} onClick={() => setTab(id)}><Icon size={14} aria-hidden="true" />{label}</button>)}</nav>
    {tabs.map(({ id }) => <div className="sw-task-detail__body" key={id} hidden={tab !== id} id={`task-${task.id}-${id}-content`} role="tabpanel" tabIndex={0} aria-labelledby={`task-${task.id}-${id}`}>
      {id === 'overview' && <>
        <div className={`sw-task-callout sw-task-callout--${view.group}`}><strong>{view.phase}</strong><p>{view.reason}</p></div>
        {task.memoryError && <div className="sw-task-alert" role="alert"><strong>Memory handoff failed</strong><p>{task.memoryError}. Execution evidence remains available in the Evidence tab.</p></div>}
        <section className="sw-task-section"><h3><ClipboardList size={15} aria-hidden="true" />Assignment</h3><Markdown text={task.spec || 'No assignment description recorded.'} /></section>
        <section className="sw-task-section"><h3><ListChecks size={15} aria-hidden="true" />Acceptance criteria <span>{task.acceptance.length}</span></h3>{task.acceptance.length ? <ul className="sw-task-criteria">{task.acceptance.map((criterion, index) => <li key={index}><Circle size={13} aria-hidden="true" /><span>{criterion}</span></li>)}</ul> : <p className="sw-task-help">No acceptance criteria recorded.</p>}</section>
        {task.files.length > 0 && <section className="sw-task-section"><h3><FileCode2 size={15} aria-hidden="true" />Files in scope <span>{task.files.length}</span></h3><ul className="sw-task-files">{task.files.map((file) => <li key={file}><FileCode2 size={13} aria-hidden="true" /><code>{file}</code></li>)}</ul></section>}
        {task.checks.length > 0 && <section className="sw-task-section"><h3><SquareTerminal size={15} aria-hidden="true" />Required checks</h3>{task.checks.map((command, index) => <pre key={index} className="sw-task-code">{command}</pre>)}</section>}
        {task.note && task.note !== view.reason && <section className="sw-task-section"><h3>Latest note</h3><Markdown text={task.note} /></section>}
        {task.worktree && !task.mergedCommit && <section className="sw-task-section"><h3><GitCommitHorizontal size={15} aria-hidden="true" />Working branch</h3><p><code>{task.worktree.branch}</code></p><p className="sw-task-help">{task.worktree.path}</p></section>}
        <TaskDirection task={task} swarm={swarm} members={members} busy={busy} onSend={onSend} />
      </>}
      {id === 'evidence' && tab === id && <Evidence task={task} root={swarm.root} status={view.phase} />}
      {id === 'activity' && <Activity task={task} />}
    </div>)}
  </article>
}

interface Feedback { at: number; pending?: boolean; text: string; error?: boolean; request?: DirectionReceipt }

/** A stable task list and a separate reader; evidence never substitutes for Lead acceptance. */
export function SwarmTasks({ swarm, workspace }: { swarm: Swarm; workspace: Workspace }): JSX.Element | null {
  const all = useSwarms((state) => state.tasks)
  const members = useSwarms((state) => state.members)
  const messages = useSwarms((state) => state.messages)
  const tasks = useMemo(() => all.filter((task) => task.swarmId === swarm.id), [all, swarm.id])
  const context = { swarm, tasks, members, messages, missionInHeader: true }
  const [filter, setFilter] = useState<TaskGroup | 'all'>('all')
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState<string | null>(null)
  const [mobileDetail, setMobileDetail] = useState(false)
  const [feedback, setFeedback] = useState<Record<string, Feedback>>({})
  const pending = useRef(new Set<string>())
  const views = new Map(tasks.map((task) => [task.id, taskView(task, context)]))
  useArrival('swarm', ({ swarmId, taskId }) => {
    if (!taskId || swarmId !== swarm.id) return false
    if (tasks.some((task) => task.id === taskId)) {
      setFilter('all')
      setQuery('')
      setSelected(taskId)
      setMobileDetail(true)
    }
    return true
  })
  if (tasks.length === 0) return null

  const act = async (task: SwarmTask, text: string, fn: () => Promise<void | string>, request?: DirectionReceipt): Promise<boolean> => {
    if (pending.current.has(task.id)) return false
    pending.current.add(task.id)
    const at = Date.now()
    setFeedback((state) => ({ ...state, [task.id]: { pending: true, text, at } }))
    try {
      const messageId = await fn()
      if (request && typeof messageId === 'string') request = { ...request, messageId }
      setFeedback((state) => ({ ...state, [task.id]: { at, text: request ? 'Request saved.' : `${text} submitted. Current task state is shown in the list.`, request } }))
      return true
    } catch (error) {
      setFeedback((state) => ({ ...state, [task.id]: { at, text: `${text} failed: ${error instanceof Error ? error.message : String(error)}`, error: true } }))
      return false
    } finally { pending.current.delete(task.id) }
  }
  const sendDirection = (task: SwarmTask, text: string): Promise<boolean> => {
    const to = swarm.members.find((member) => member.role === 'coordinator')?.name
    if (!to) return Promise.resolve(false)
    if (repeatGuard(swarm, useSwarms.getState())({ to, text })) {
      return Promise.reject(new Error('This request is still pending. Check the original message.'))
    }
    return act(task, 'Sending request to Lead', () => window.api.swarm.send(swarm.id, to, text), { text, to, since: Date.now() })
  }
  const count = (group: TaskGroup): number => tasks.filter((task) => views.get(task.id)!.group === group).length
  const live = tasks.filter((task) => task.status !== 'cancelled').length
  const done = count('done')
  const search = query.trim().toLocaleLowerCase()
  const visible = tasks.filter((task) => (filter === 'all' || views.get(task.id)!.group === filter) && (!search || `${task.title} ${task.assignee ?? ''} ${task.spec} ${task.id}`.toLocaleLowerCase().includes(search)))
    .sort((a, b) => TASK_GROUPS.findIndex((group) => group.id === views.get(a.id)!.group) - TASK_GROUPS.findIndex((group) => group.id === views.get(b.id)!.group) || a.createdAt - b.createdAt)
  const current = visible.find((task) => task.id === selected) ?? visible[0]

  return <section className={`sw-task-workspace${mobileDetail && current ? ' sw-task-workspace--reading' : ''}`} aria-label="Task monitor">
    <header className="sw-task-toolbar"><div><h2>Tasks <span>{tasks.length}</span></h2><p>Assignments, progress and decisions.</p></div><div className="sw-task-completion"><span><Check size={14} aria-hidden="true" /><strong>{done} / {live}</strong> accepted</span><div role="progressbar" aria-label="Lead acceptance" aria-valuemin={0} aria-valuemax={Math.max(1, live)} aria-valuenow={done} aria-valuetext={`${done} of ${live} tasks accepted by Lead`}><span style={{ width: `${live ? done / live * 100 : 0}%` }} /></div></div></header>
    <div className="sw-task-tools"><div className="sw-task-search"><Search size={15} aria-hidden="true" /><input type="search" aria-label="Search tasks" placeholder="Search tasks or assignees…" value={query} onChange={(event) => { setQuery(event.target.value); setSelected(null); setMobileDetail(false) }} />{query && <button type="button" className="icon-btn" aria-label="Clear task search" onClick={() => { setQuery(''); setSelected(null) }}><X size={13} aria-hidden="true" /></button>}</div><nav className="sw-task-filterbar" aria-label="Filter tasks"><button type="button" aria-pressed={filter === 'all'} onClick={() => { setFilter('all'); setMobileDetail(false) }}>All <span>{tasks.length}</span></button>{TASK_GROUPS.filter((group) => count(group.id) || group.id === filter).map((group) => <button key={group.id} type="button" aria-pressed={filter === group.id} data-group={group.id} onClick={() => { setFilter(group.id); setMobileDetail(false) }}>{groupLabels[group.id]} <span>{count(group.id)}</span></button>)}</nav></div>
    <div className="sw-task-receipts">{Object.entries(feedback).sort(([, a], [, b]) => b.at - a.at).slice(0, 3).map(([id, result]) => <div key={id} className={`sw-task-feedback${result.error ? ' sw-task-feedback--error' : ''}`}><p role={result.error ? 'alert' : 'status'}><strong>{tasks.find((task) => task.id === id)?.title ?? 'Task'}</strong> · {result.pending ? `${result.text}…` : result.request ? directionDelivery(result.request, swarm, messages, members) : result.text}</p>{!result.pending && <button type="button" className="icon-btn" aria-label="Dismiss task feedback" onClick={() => setFeedback((state) => { const next = { ...state }; delete next[id]; return next })}><X size={12} aria-hidden="true" /></button>}</div>)}</div>
    <div className="sw-task-split">
      <div className="sw-task-listpane"><header><strong>Task list</strong><span>{visible.length} {search || filter !== 'all' ? 'matching' : 'total'}</span></header>
        <div className="sw-task-list" onKeyDown={(event) => {
          if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
          const index = visible.findIndex((task) => task.id === current?.id)
          const next = Math.max(0, Math.min(visible.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)))
          if (!visible[next]) return
          event.preventDefault(); setSelected(visible[next].id)
          event.currentTarget.querySelectorAll<HTMLButtonElement>('.sw-task-item')[next]?.focus()
        }}>
          {visible.map((task, index) => {
            const view = views.get(task.id)!
            const { label, title } = taskLabel(task, tasks.indexOf(task))
            const groupStart = index === 0 || view.group !== views.get(visible[index - 1].id)!.group
            return <div key={task.id}>{groupStart && <div className="sw-task-list__group"><span>{groupLabels[view.group]}</span><span>{visible.filter((item) => views.get(item.id)!.group === view.group).length}</span></div>}
              <button type="button" className="sw-task-item" aria-pressed={current?.id === task.id} onClick={() => { setSelected(task.id); setMobileDetail(true) }} title={task.title}>
                <span className="sw-task-item__top"><span className="sw-task-id">{label}</span><Status view={view} /></span>
                <span className="sw-task-item__title">{title}</span>
                <span className="sw-task-item__bottom"><span className="sw-task-assignee"><span>{(task.assignee ?? view.owner).slice(0, 1)}</span>{task.assignee ?? view.owner}</span><time dateTime={new Date(task.updatedAt).toISOString()}>{ago(task.updatedAt)}</time><ChevronRight size={13} aria-hidden="true" /></span>
              </button>
            </div>
          })}
          {!visible.length && <div className="sw-task-no-results"><Search size={22} aria-hidden="true" /><strong>No matching tasks</strong><p>Try another search or status.</p><button type="button" className="btn" onClick={() => { setQuery(''); setFilter('all') }}>Clear filters</button></div>}
        </div>
      </div>
      {current ? <TaskDetail key={current.id} task={current} label={taskLabel(current, tasks.indexOf(current)).label} view={views.get(current.id)!} swarm={swarm} workspace={workspace} members={members} busy={!!feedback[current.id]?.pending} onSend={(text) => sendDirection(current, text)} onAction={(text, fn) => void act(current, text, fn)} onBack={() => setMobileDetail(false)} /> : <div className="sw-task-no-selection"><ClipboardList size={30} aria-hidden="true" /><h3>Select a task to see its details</h3><p>Assignment, evidence and decision history appear here.</p></div>}
    </div>
  </section>
}

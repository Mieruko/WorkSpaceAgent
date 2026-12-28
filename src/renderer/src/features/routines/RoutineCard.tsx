import { Check, Pause, Pencil, Play, Square, Trash2 } from 'lucide-react'
import type { MouseEvent } from 'react'
import { describeSchedule, type Routine, type RoutineRun } from '@shared/features/routines'
import { AGENT_PRESETS } from '@shared/types'
import { activeRun, needsReview, runsOf, useRoutines } from './store'
import { openTarget } from '../../navigate'
import { useStore } from '../../store'
import { blankDraft, colorStyle, estimateProgress, formatWhen, localTime, catchUp } from './util'
import type { Workspace } from '@shared/types'

export function Avatar({ routine, size = 'md' }: { routine: Routine; size?: 'md' | 'lg' }): JSX.Element {
  return (
    <span className={`rt-avatar rt-avatar--${size}`} style={colorStyle(routine.color)} aria-hidden>
      {(routine.name.trim()[0] ?? '?').toUpperCase()}
    </span>
  )
}

/** Run now / cancel, pause / resume, edit and delete; shared by the card and the drawer. */
export function RoutineActions({ routine, workspace, running }: {
  routine: Routine
  workspace: Workspace
  running: RoutineRun | undefined
}): JSX.Element {
  const api = window.api.routines
  const stop = (fn: () => void) => (e: MouseEvent) => {
    e.stopPropagation()
    fn()
  }
  const runNow = async (): Promise<void> => {
    const result = await api.runNow(routine.id)
    if (!result.ok && result.error) alert(result.error)
  }
  const remove = (): void => {
    const message = `Delete ${routine.name}? Unfiled results will be kept. All other run history will be deleted.`
    if (confirm(message)) void api.remove(routine.id)
  }
  const edit = (): void => {
    const { id, workspaceId, name, title, color, agent, prompt, schedule, enabled, allowEdits } = routine
    useRoutines
      .getState()
      .edit({ ...blankDraft(workspace), id, workspaceId, name, title, color, agent, prompt, schedule, enabled, allowEdits })
  }

  return (
    <div className="rt-actions">
      {running ? (
        <button className="icon-btn" title="Cancel this run" onClick={stop(() => void api.cancel(running.id))}>
          <Square size={14} />
        </button>
      ) : (
        <button className="icon-btn" title="Run now" onClick={stop(() => void runNow())}>
          <Play size={14} />
        </button>
      )}
      <button
        className="icon-btn"
        title={routine.enabled ? 'Pause schedule' : 'Resume schedule'}
        onClick={stop(() => void api.setEnabled(routine.id, !routine.enabled))}
      >
        {routine.enabled ? <Pause size={14} /> : <Play size={14} className="rt-resume-icon" />}
      </button>
      <button className="icon-btn" title="Edit" onClick={stop(edit)}>
        <Pencil size={14} />
      </button>
      <button className="icon-btn icon-btn--danger" title="Delete" onClick={stop(remove)}>
        <Trash2 size={14} />
      </button>
    </div>
  )
}

export function ProgressBar({ run, history, now }: { run: RoutineRun | undefined; history: RoutineRun[]; now: number }): JSX.Element {
  const progress = run ? estimateProgress(run, history, now) : 0
  return (
    <div className={`rt-progress${run && progress === null ? ' rt-progress--indeterminate' : ''}`}>
      {run && <div className="rt-progress__fill" style={progress === null ? undefined : { width: `${progress * 100}%` }} />}
    </div>
  )
}

export function ReviewLink({ run }: { run: RoutineRun }): JSX.Element | null {
  const workspace = useStore(s => s.workspaces.find(w => w.tasks.some(t => t.source?.runId === run.id)))
  const task = workspace?.tasks.find(t => t.source?.runId === run.id)
  if (!workspace || !task) return run.taskAdded ? <span className="rt-muted">Review card unavailable</span> : null
  return <button type="button" className="rt-link rt-review-link" onClick={event => {
    event.stopPropagation()
    if (openTarget({ kind: 'task', workspaceId: workspace.id, taskId: task.id, review: true })) useRoutines.getState().select(null)
  }}>Open Review card</button>
}

export function RoutineCard({ routine, workspace, now }: { routine: Routine; workspace: Workspace; now: number }): JSX.Element {
  const runs = useRoutines((s) => s.runs)
  const select = useRoutines((s) => s.select)
  const history = runsOf(runs, routine.id)
  const running = activeRun(runs, routine.id)
  const unreviewed = needsReview(runs, routine.id)
  const last = history.find((r) => r.status !== 'running')

  const status = !routine.enabled ? 'Paused' : routine.nextRunAt != null ? 'Next · ' + localTime(routine.nextRunAt, now) : 'Next time unknown'

  return (
    <article
      className={`rt-card${running ? ' rt-card--running' : ''}${routine.enabled ? '' : ' rt-card--paused'}`}
      style={colorStyle(routine.color)}
      onClick={() => select(routine.id)}
      tabIndex={0}
      onKeyDown={e => {
        if (e.target === e.currentTarget && !e.nativeEvent.isComposing && (e.key === 'Enter' || e.key === ' ')) {
          e.preventDefault()
          select(routine.id)
        }
      }}
    >
      <header className="rt-card__head">
        <Avatar routine={routine} />
        <span className="rt-card__name">{routine.name}</span>
        <span className="rt-card__agent">{AGENT_PRESETS[routine.agent].label}</span>
        <RoutineActions routine={routine} workspace={workspace} running={running} />
      </header>
      <div className="rt-card__title">{routine.title || 'Untitled job'}</div>
      <p className="rt-card__prompt">{routine.prompt}</p>
      <div className="rt-card__meta">
        <span className="rt-chip">{describeSchedule(routine.schedule)}</span>
        <span className="rt-card__status">{status}</span>
      </div>
      {running && <span className="rt-card__status">Running · {formatWhen(running.startedAt, now)} {catchUp(running, now)}</span>}
      <ProgressBar run={running} history={history} now={now} />
      <footer className="rt-card__foot">
        {unreviewed > 0 && (
          <span className="rt-badge">
            <Check size={12} /> Ready for review{unreviewed > 1 ? ` · ${unreviewed}` : ''}
          </span>
        )}
        {last ? (<>
          <span className={`rt-card__last rt-card__last--${last.status}`}>
            Last run {last.status} · {localTime(last.startedAt, now)}
          </span>
          {last.trigger === 'catch-up' && <span className="rt-card__status">{catchUp(last, now)}</span>}
          {last.summary && <span className="rt-last-summary">{last.summary}</span>}
          <ReviewLink run={last} />
        </>) : (
          !running && <span className="rt-card__last">No runs yet</span>
        )}
      </footer>
    </article>
  )
}

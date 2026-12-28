import { Ban, CheckCircle2, CircleDashed, Eye, Loader2, X, XCircle } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { describeSchedule, type Routine, type RoutineRun, type RunStatus } from '@shared/features/routines'
import { AGENT_PRESETS, type Workspace } from '@shared/types'
import { Avatar, ProgressBar, RoutineActions, ReviewLink } from './RoutineCard'
import { activeRun, runsOf, useRoutines } from './store'
import { colorStyle, formatDuration, formatWhen, useNow, localTime, catchUp } from './util'

const STATUS_ICON: Record<RunStatus, JSX.Element> = {
  running: <Loader2 size={14} className="rt-spin" />,
  succeeded: <CheckCircle2 size={14} />,
  failed: <XCircle size={14} />,
  cancelled: <Ban size={14} />
}

const TRIGGER_LABEL = { schedule: null, manual: 'Manual', 'catch-up': 'Caught up' } as const

/** `openRun`: a run the user was just taken to; `onOpened` drops it, so it is selected once. Showing it does not mark it as reviewed. */
export function RoutineDrawer({ routine, workspace, openRun, onOpened }: {
  routine: Routine; workspace: Workspace; openRun?: string; onOpened?: () => void
}): JSX.Element {
  const allRuns = useRoutines((s) => s.runs)
  const outputs = useRoutines((s) => s.outputs)
  const select = useRoutines((s) => s.select)
  const loadOutput = useRoutines((s) => s.loadOutput)
  const runs = runsOf(allRuns, routine.id)
  const running = activeRun(allRuns, routine.id)
  const now = useNow(running ? 1000 : 30000)
  const last = runs.find(r => r.status !== 'running')
  const dialog = useRef<HTMLDialogElement>(null)
  const editing = useRoutines(s => !!s.editing)
  const closeRef = useRef<HTMLButtonElement>(null)
  const [runId, setRunId] = useState<string | null>(null)
  const run = runs.find((r) => r.id === runId) ?? runs[0]
  const output = run ? outputs[run.id] : undefined
  const outputRef = useRef<HTMLPreElement>(null)
  const unreviewed = runs.filter((r) => r.status === 'succeeded' && !r.reviewed).length

  // A newly started run takes over the viewer.
  useEffect(() => {
    if (running) setRunId(running.id)
  }, [running?.id])

  // After the effect above, so the requested run wins when the drawer opens on a routine that is running.
  useEffect(() => {
    if (!openRun) return
    setRunId(openRun)
    onOpened?.()
  }, [openRun])

  useEffect(() => {
    if (run && output === undefined) void loadOutput(run.id)
  }, [run?.id, output === undefined])

  // Re-read the stored output once a run ends: it holds what the live stream may have dropped.
  useEffect(() => {
    if (run && run.status !== 'running') void loadOutput(run.id)
  }, [run?.id, run?.status])

  // Follow the output while it streams, unless the user scrolled up to read.
  useEffect(() => {
    const el = outputRef.current
    if (el && run?.status === 'running' && el.scrollHeight - el.scrollTop - el.clientHeight < 80)
      el.scrollTop = el.scrollHeight
  }, [output, run?.status])

  useEffect(() => {
    const modal = dialog.current
    if (!modal || editing) return
    const previous = document.activeElement
    modal.showModal()
    closeRef.current?.focus()
    return () => {
      modal.close()
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus()
    }
  }, [editing])

  return (
    <dialog ref={dialog} className="rt-scrim" aria-label={`${routine.name} runs`}
      onClick={event => { if (event.target === event.currentTarget) select(null) }}
      onKeyDown={event => {
        if (event.key === 'Escape' && event.nativeEvent.isComposing) event.preventDefault()
        if (event.key !== 'Tab' || event.nativeEvent.isComposing) return
        // At a native dialog boundary Electron can move focus out to the window.
        const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('button:enabled, summary, [tabindex="0"]'))
          .filter(el => el.getClientRects().length)
        const first = controls[0], last = controls[controls.length - 1]
        if (event.target === (event.shiftKey ? first : last)) {
          event.preventDefault()
          const next = event.shiftKey ? last : first
          next.focus()
        }
      }}
      onCancel={event => { event.preventDefault(); select(null) }}>
      <aside className="rt-drawer" style={colorStyle(routine.color)} aria-label={`${routine.name} runs`}>
        <header className="rt-drawer__head">
          <Avatar routine={routine} size="lg" />
          <div className="rt-drawer__titles">
            <h2>{routine.name}</h2>
            <span>{routine.title || 'Untitled job'}</span>
          </div>
          <RoutineActions routine={routine} workspace={workspace} running={running} />
          <button ref={closeRef} className="icon-btn" title="Close (Esc)" onClick={() => select(null)}>
            <X size={16} />
          </button>
        </header>

        <div className="rt-drawer__meta">
          <span className="rt-chip">{describeSchedule(routine.schedule)}</span>
          <span className="rt-chip rt-chip--plain">{AGENT_PRESETS[routine.agent].label}</span>
          <span className="rt-chip rt-chip--plain">{routine.allowEdits ? 'Can edit files' : 'Read-only'}</span>
          <span className="rt-drawer__next">
            {!routine.enabled ? 'Paused' : routine.nextRunAt != null ? `Next run ${localTime(routine.nextRunAt, now)}` : 'Next time unknown'}
          </span>
        </div>

        {last && <div className="rt-last-run">Last run {last.status} · {localTime(last.startedAt, now)} {catchUp(last, now)}</div>}
        <details className="rt-drawer__prompt">
          <summary>Prompt</summary>
          <pre>{routine.prompt || '(empty)'}</pre>
        </details>

        <div className="rt-drawer__body">
          <section className="rt-runs">
            <div className="rt-section-head">
              <span>Runs</span>
              {unreviewed > 0 && (
                <button className="rt-link" onClick={() => void window.api.routines.markReviewed({ routineId: routine.id })}>
                  Mark all reviewed
                </button>
              )}
            </div>
            {runs.length === 0 && <p className="rt-muted">No runs yet. Use Run now to try it.</p>}
            <ul>
              {runs.map((r) => (
                <li key={r.id}>
                  <button
                    className={`rt-run rt-run--${r.status}${r.id === run?.id ? ' rt-run--active' : ''}`}
                    onClick={() => setRunId(r.id)}
                  >
                    <span className="rt-run__icon">{STATUS_ICON[r.status]}</span>
                    <span className="rt-run__when">{formatWhen(r.startedAt, now)}</span>
                    <span className="rt-run__dur">
                      {formatDuration((r.finishedAt ?? now) - r.startedAt)}
                    </span>
                    {TRIGGER_LABEL[r.trigger] && <span className="rt-run__tag">{TRIGGER_LABEL[r.trigger]}</span>}
                    {r.status === 'succeeded' && !r.reviewed && <span className="rt-run__unread" title="Not reviewed" />}
                  </button>
                </li>
              ))}
            </ul>
          </section>

          <section className="rt-output">
            {run ? (
              <>
                <div className="rt-section-head">
                  <span className={`rt-output__status rt-output__status--${run.status}`}>
                    {STATUS_ICON[run.status]}
                    {run.status === 'running' ? 'Running' : run.status[0].toUpperCase() + run.status.slice(1)}
                    {run.exitCode !== null && run.status === 'failed' ? ` · exit ${run.exitCode}` : ''}
                  </span>
                  {run.status === 'succeeded' &&
                    (run.reviewed ? (
                      <span className="rt-muted rt-reviewed">
                        <CircleDashed size={12} /> Reviewed
                      </span>
                    ) : (
                      <button
                        className="btn btn--primary rt-btn-sm"
                        onClick={() => void window.api.routines.markReviewed({ runId: run.id })}
                      >
                        <Eye size={13} /> Mark reviewed
                      </button>
                    ))}
                </div>
                <div className="rt-run-links">{catchUp(run, now)} <ReviewLink run={run} /></div>
                {run.status === 'running' && <ProgressBar run={run} history={runs} now={now} />}
                {run.summary && run.status !== 'running' && <div className="rt-summary">{run.summary}</div>}
                <pre className="rt-output__text" ref={outputRef}>
                  {output === undefined ? 'Loading…' : output || (run.status === 'running' ? 'Waiting for output…' : '(no output)')}
                </pre>
              </>
            ) : (
              <p className="rt-muted">Run output appears here.</p>
            )}
          </section>
        </div>
      </aside>
    </dialog>
  )
}

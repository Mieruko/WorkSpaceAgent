import { useState } from 'react'
import { CalendarClock, Plus } from 'lucide-react'
import type { Workspace } from '@shared/types'
import { RoutineCard } from './RoutineCard'
import { RoutineDialog } from './RoutineDialog'
import { RoutineDrawer } from './RoutineDrawer'
import { useArrival } from '../../navigate'
import { useStore } from '../../store'
import { fileTasks, resolveResult, selectUnresolvedResults, useRoutines, type UnresolvedResult } from './store'
import { Timeline } from './Timeline'
import { TEMPLATES, blankDraft, colorStyle, useNow } from './util'
import './routines.css'

function PendingResult({ result, workspaces }: { result: UnresolvedResult; workspaces: Workspace[] }): JSX.Element {
  const [destination, setDestination] = useState('')
  const [busy, setBusy] = useState(false)
  const choose = async (id: string | null): Promise<void> => {
    setBusy(true)
    try {
      await resolveResult(result.id, id)
    } finally {
      setBusy(false)
    }
  }
  const project = workspaces.find((w) => w.id === destination)
  return (
    <li id={`routine-result-${result.id}`} tabIndex={-1}>
      <strong>{result.title}</strong> · {new Date(result.timestamp).toLocaleString()}
      <p>{result.summary}</p>
      {result.reason === 'missing-workspace' ? (
        <>
          <p>This result has no project. It will go to Review if its project returns.</p>
          {result.error === 'choice' && <p role="alert">Could not save your choice. Please try again.</p>}
          <div className="rt-result-actions">
            <select
              aria-label={`Project for ${result.title}`}
              value={project?.id ?? ''}
              disabled={busy}
              onChange={(e) => setDestination(e.target.value)}
            >
              <option value="">Choose a project</option>
              {workspaces.map((w) => <option key={w.id} value={w.id}>{w.name} · {w.path}</option>)}
            </select>
            <button className="btn btn--primary rt-btn-sm" disabled={busy || !project}
              onClick={() => project && void choose(project.id)}>
              File in Review
            </button>
            <button className="btn rt-btn-sm" disabled={busy} onClick={() => void choose(null)}>
              Dismiss
            </button>
          </div>
        </>
      ) : (
        <div className="rt-result-actions">
          <span role="status">
            {result.error === 'mark' ? 'Could not confirm filing.' : 'Could not save the Review result.'}
            {' '}Retrying automatically.
          </span>
          <button className="btn rt-btn-sm" onClick={() => fileTasks(result.id)}>Retry now</button>
        </div>
      )}
    </li>
  )
}

/** The Routines view: agents that run on a schedule and hand back results for review. */
export function RoutinesView({ workspace }: { workspace: Workspace }): JSX.Element {
  const loaded = useRoutines((s) => s.loaded)
  const allRoutines = useRoutines((s) => s.routines)
  const runs = useRoutines((s) => s.runs)
  const filingErrors = useRoutines((s) => s.filingErrors)
  const workspaces = useStore((s) => s.workspaces)
  const filedRuns = useStore((s) => s.filedRuns)
  const pending = selectUnresolvedResults({ routines: allRoutines, runs, filingErrors }, workspaces, filedRuns)
  const selectedId = useRoutines((s) => s.selectedId)
  const editing = useRoutines((s) => s.editing)
  const select = useRoutines((s) => s.select)
  const edit = useRoutines((s) => s.edit)
  const routines = allRoutines.filter((r) => r.workspaceId === workspace.id)
  const ids = new Set(routines.map((r) => r.id))
  const ownRuns = runs.filter((r) => ids.has(r.routineId))
  const anyRunning = ownRuns.some((r) => r.status === 'running')
  // Tick every second while something runs (progress bars), otherwise twice a minute (timeline).
  const now = useNow(anyRunning ? 1000 : 30_000)
  const selected = routines.find((r) => r.id === selectedId)
  const [openRun, setOpenRun] = useState<string>()
  const [gone, setGone] = useState(false)
  useArrival('routine', ({ workspaceId, routineId, runId }) => {
    if (!loaded || workspaceId !== workspace.id) return false
    const unfiled = runId ? document.getElementById(`routine-result-${runId}`) : null
    if (unfiled) {
      unfiled.scrollIntoView({ block: 'center' })
      unfiled.focus({ preventScroll: true })
      return true
    }
    // Never open another run in place of the one that was asked for.
    const missing = !routines.some((r) => r.id === routineId) || (!!runId && !runs.some((r) => r.id === runId))
    setGone(missing)
    setOpenRun(missing ? undefined : runId)
    select(missing ? null : routineId)
    return true
  })

  return (
    <section className="rt-view">
      <div className="rt-scroll">
        <header className="rt-header">
          <div>
            <h1>Routines</h1>
            <p>Your agents run on a schedule. You review the result.</p>
          </div>
          {routines.length > 0 && (
            <button className="btn btn--primary rt-new" onClick={() => edit(blankDraft(workspace))}>
              <Plus size={14} /> New routine
            </button>
          )}
        </header>

        {gone && !selected && <p role="alert">This run is no longer available.</p>}
        {pending.length > 0 && (
          <section className="rt-pending" aria-label="Pending results across all projects">
            <h2>Pending results · All projects</h2>
            <ul>
              {pending.map((result) => <PendingResult key={result.id} result={result} workspaces={workspaces} />)}
            </ul>
          </section>
        )}

        <Timeline routines={routines} runs={ownRuns} now={now} onPick={select} />

        {loaded && routines.length === 0 ? (
          <div className="rt-empty">
            <CalendarClock size={36} strokeWidth={1.5} />
            <h2>Put an agent on a routine</h2>
            <p>
              Give a teammate a recurring job, like triaging issues every morning or updating dependencies overnight.
              It runs headless in <strong>{workspace.name}</strong> and the result waits here for your review.
            </p>
            <button className="btn btn--primary btn--lg" onClick={() => edit(blankDraft(workspace))}>
              <Plus size={15} /> Create your first routine
            </button>
            <div className="rt-templates__row rt-templates__row--center">
              {TEMPLATES.map((t) => (
                <button
                  key={t.label}
                  className="rt-template"
                  style={colorStyle(t.draft.color)}
                  onClick={() => edit(blankDraft(workspace, t))}
                >
                  <span className="rt-avatar rt-avatar--sm">{t.draft.name[0]}</span>
                  {t.draft.name} · {t.label}
                </button>
              ))}
            </div>
          </div>
        ) : (
          <div className="rt-grid">
            {routines.map((r) => (
              <RoutineCard key={r.id} routine={r} workspace={workspace} now={now} />
            ))}
          </div>
        )}
      </div>

      {selected && <RoutineDrawer key={selected.id} routine={selected} workspace={workspace} openRun={openRun} onOpened={() => setOpenRun(undefined)} />}
      {editing && <RoutineDialog initial={editing} />}
    </section>
  )
}

import { X } from 'lucide-react'
import { useEffect, useState } from 'react'
import {
  DAY_NAMES,
  ROUTINE_AGENTS,
  ROUTINE_COLORS,
  nextRunAfter,
  type RoutineDraft,
  type RoutineSchedule
} from '@shared/features/routines'
import { AGENT_PRESETS } from '@shared/types'
import { useRoutines } from './store'
import { TEMPLATES, colorStyle, formatWhen } from './util'

const KINDS: { kind: RoutineSchedule['kind']; label: string }[] = [
  { kind: 'daily', label: 'Daily' },
  { kind: 'weekdays', label: 'Weekdays' },
  { kind: 'weekly', label: 'Weekly' },
  { kind: 'interval', label: 'Every N hours' }
]

function withKind(schedule: RoutineSchedule, kind: RoutineSchedule['kind']): RoutineSchedule {
  if (schedule.kind === kind) return schedule
  const time = 'time' in schedule ? schedule.time : '09:00'
  if (kind === 'interval') return { kind, hours: 4 }
  if (kind === 'weekly') return { kind, day: 'day' in schedule ? schedule.day : 5, time }
  return { kind, time }
}

export function RoutineDialog({ initial }: { initial: RoutineDraft }): JSX.Element {
  const availability = useRoutines((s) => s.availability)
  const close = (): void => useRoutines.getState().edit(null)
  const [draft, setDraft] = useState<RoutineDraft>(initial)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const patch = (p: Partial<RoutineDraft>): void => setDraft((d) => ({ ...d, ...p }))
  const isNew = !initial.id
  const s = draft.schedule
  const validSchedule = s.kind === 'interval'
    ? Number.isInteger(s.hours) && s.hours >= 1 && s.hours <= 168
    : !!s.time
  const valid = draft.name.trim() !== '' && draft.prompt.trim() !== '' && validSchedule

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.stopPropagation()
        close()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [])

  const submit = async (): Promise<void> => {
    if (!valid || saving) return
    setSaving(true)
    setError('')
    try {
      const saved = await window.api.routines.save(draft)
      close()
      if (isNew) useRoutines.getState().select(saved.id)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save routine.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="rt-modal" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <form
        className="rt-dialog"
        onSubmit={(e) => {
          e.preventDefault()
          void submit()
        }}
      >
        <header className="rt-dialog__head">
          <h2>{isNew ? 'New routine' : `Edit ${initial.name}`}</h2>
          <button type="button" className="icon-btn" title="Close" onClick={close}>
            <X size={16} />
          </button>
        </header>

        {isNew && (
          <div className="rt-templates">
            <span className="rt-label">Start from a template</span>
            <div className="rt-templates__row">
              {TEMPLATES.map((t) => (
                <button
                  type="button"
                  key={t.label}
                  className="rt-template"
                  style={colorStyle(t.draft.color)}
                  onClick={() => setDraft((d) => ({ ...d, ...t.draft }))}
                >
                  <span className="rt-avatar rt-avatar--sm">{t.draft.name[0]}</span>
                  {t.label}
                </button>
              ))}
            </div>
          </div>
        )}

        <div className="rt-form-row">
          <label className="rt-field rt-field--name">
            <span className="rt-label">Name</span>
            <input
              autoFocus
              value={draft.name}
              placeholder="Atlas"
              maxLength={24}
              onChange={(e) => patch({ name: e.target.value })}
            />
          </label>
          <label className="rt-field">
            <span className="rt-label">Job</span>
            <input
              value={draft.title}
              placeholder="Update dependencies"
              maxLength={80}
              onChange={(e) => patch({ title: e.target.value })}
            />
          </label>
        </div>

        <div className="rt-field">
          <span className="rt-label">Colour</span>
          <div className="rt-swatches">
            {ROUTINE_COLORS.map((c) => (
              <button
                type="button"
                key={c}
                className={`rt-swatch${draft.color === c ? ' rt-swatch--on' : ''}`}
                style={colorStyle(c)}
                title={c}
                onClick={() => patch({ color: c })}
              />
            ))}
          </div>
        </div>

        <div className="rt-field">
          <span className="rt-label">Agent</span>
          <div className="rt-seg">
            {ROUTINE_AGENTS.map((a) => (
              <button
                type="button"
                key={a}
                className={`rt-seg__btn${draft.agent === a ? ' rt-seg__btn--on' : ''}`}
                disabled={!availability[a] && draft.agent !== a}
                title={availability[a] ? undefined : `${AGENT_PRESETS[a].label} isn't installed`}
                onClick={() => patch({ agent: a })}
              >
                {AGENT_PRESETS[a].label}
                {!availability[a] && <span className="rt-seg__note">not found</span>}
              </button>
            ))}
          </div>
        </div>

        <label className="rt-field">
          <span className="rt-label">Prompt</span>
          <textarea
            rows={6}
            value={draft.prompt}
            placeholder="What should the agent do each time it runs? It works headless in the project folder and its final message becomes the result you review."
            onChange={(e) => patch({ prompt: e.target.value })}
          />
        </label>

        <div className="rt-field">
          <span className="rt-label">Schedule</span>
          <div className="rt-seg">
            {KINDS.map(({ kind, label }) => (
              <button
                type="button"
                key={kind}
                className={`rt-seg__btn${s.kind === kind ? ' rt-seg__btn--on' : ''}`}
                onClick={() => patch({ schedule: withKind(s, kind) })}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="rt-schedule">
            {s.kind === 'weekly' && (
              <select value={s.day} onChange={(e) => patch({ schedule: { ...s, day: Number(e.target.value) } })}>
                {DAY_NAMES.map((name, i) => (
                  <option key={name} value={i}>
                    {name}
                  </option>
                ))}
              </select>
            )}
            {s.kind === 'interval' ? (
              <label className="rt-inline">
                Every
                <input
                  type="number"
                  min={1}
                  max={168}
                  required
                  value={s.hours || ''}
                  onChange={(e) => patch({ schedule: { kind: 'interval', hours: Number(e.target.value) } })}
                />
                hours
              </label>
            ) : (
              <label className="rt-inline">
                at
                <input
                  type="time"
                  value={s.time}
                  required
                  onChange={(e) => patch({ schedule: { ...s, time: e.target.value } })}
                />
              </label>
            )}
            {draft.enabled && validSchedule && <span className="rt-muted">First run {formatWhen(nextRunAfter(s, Date.now()))}</span>}
          </div>
        </div>

        <label className="rt-check">
          <input type="checkbox" checked={draft.allowEdits} onChange={(e) => patch({ allowEdits: e.target.checked })} />
          <span>
            Allow file edits
            <small>
              Off: the agent can read and report but tool calls that change files are denied. On: Claude runs with
              acceptEdits, Codex with a workspace-write sandbox.
            </small>
          </span>
        </label>
        <label className="rt-check">
          <input type="checkbox" checked={draft.enabled} onChange={(e) => patch({ enabled: e.target.checked })} />
          <span>
            Run on schedule
            <small>Runs happen while WorkSpaceAgent is open; a slot missed while it was closed runs once when it starts.</small>
          </span>
        </label>

        {error && <p role="alert">{error}</p>}
        <footer className="rt-dialog__foot">
          <button type="button" className="btn" onClick={close}>
            Cancel
          </button>
          <button type="submit" className="btn btn--primary" disabled={!valid || saving}>
            {isNew ? 'Create routine' : 'Save'}
          </button>
        </footer>
      </form>
    </div>
  )
}

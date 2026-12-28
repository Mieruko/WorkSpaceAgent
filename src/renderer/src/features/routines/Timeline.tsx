import { runsBetween, type Routine, type RoutineRun } from '@shared/features/routines'
import { colorStyle, formatWhen } from './util'

const HOUR = 3_600_000
/** The bar shows a rolling day: a little of the past, mostly what's coming. */
const BEFORE = 4 * HOUR
const SPAN = 24 * HOUR

interface Dot {
  key: string
  at: number
  routine: Routine
  kind: 'upcoming' | 'past' | 'running'
  title: string
}

export function Timeline({ routines, runs, now, onPick }: {
  routines: Routine[]
  runs: RoutineRun[]
  now: number
  onPick: (routineId: string) => void
}): JSX.Element {
  const start = now - BEFORE
  const end = start + SPAN
  const pos = (t: number): string => `${(((t - start) / SPAN) * 100).toFixed(3)}%`

  const dots: Dot[] = []
  for (const routine of routines) {
    if (routine.enabled) {
      for (const at of runsBetween(routine.schedule, now, end, routine.nextRunAt ?? undefined))
        dots.push({ key: `${routine.id}-${at}`, at, routine, kind: 'upcoming', title: `${routine.name} · ${formatWhen(at, now)}` })
    }
  }
  for (const run of runs) {
    const routine = routines.find((r) => r.id === run.routineId)
    if (!routine || run.startedAt < start) continue
    const running = run.status === 'running'
    dots.push({
      key: run.id,
      at: run.startedAt,
      routine,
      kind: running ? 'running' : 'past',
      title: `${routine.name} · ${running ? 'running since' : run.status} ${formatWhen(run.startedAt, now)}`
    })
  }

  // Hour ticks on the clock, labelled every six hours (12 AM, 6 AM, 12 PM, 6 PM).
  const ticks: { at: number; label: string | null }[] = []
  const first = new Date(start)
  first.setMinutes(0, 0, 0)
  for (let t = first.getTime() + HOUR; t < end; t += HOUR) {
    const h = new Date(t).getHours()
    ticks.push({ at: t, label: h % 6 === 0 ? `${h % 12 === 0 ? 12 : h % 12} ${h < 12 ? 'AM' : 'PM'}` : null })
  }

  return (
    <div className="rt-timeline" aria-label="Next 24 hours">
      <div className="rt-timeline__track">
        <div className="rt-timeline__past" style={{ width: pos(now) }} />
        {ticks.map((tick) => (
          <span
            key={tick.at}
            className={`rt-timeline__tick${tick.label ? ' rt-timeline__tick--major' : ''}`}
            style={{ left: pos(tick.at) }}
          />
        ))}
        {dots.map((dot) => (
          <button
            key={dot.key}
            className={`rt-timeline__dot rt-timeline__dot--${dot.kind}`}
            style={{ left: pos(dot.at), ...colorStyle(dot.routine.color) }}
            title={dot.title}
            onClick={() => onPick(dot.routine.id)}
          />
        ))}
        <div className="rt-timeline__now" style={{ left: pos(now) }} title={`Now · ${formatWhen(now, now)}`} />
      </div>
      <div className="rt-timeline__labels">
        {ticks
          .filter((t) => t.label)
          .map((tick) => (
            <span key={tick.at} style={{ left: pos(tick.at) }}>
              {tick.label}
            </span>
          ))}
      </div>
    </div>
  )
}

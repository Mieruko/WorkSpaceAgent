/** window.api.routines — the renderer-facing API of the routines feature, implemented in src/preload/features/routines.ts. */

/** Agents that can run headless on a schedule (a plain shell has nothing to prompt). */
export type RoutineAgent = 'claude' | 'codex' | 'antigravity'

export const ROUTINE_AGENTS: RoutineAgent[] = ['claude', 'codex', 'antigravity']

/** `time` is local "HH:MM" (24h); `day` is 0 = Sunday … 6 = Saturday. */
export type RoutineSchedule =
  | { kind: 'daily'; time: string }
  | { kind: 'weekdays'; time: string }
  | { kind: 'weekly'; day: number; time: string }
  | { kind: 'interval'; hours: number }

/** Names of global status colours, so the UI agent's theme decides the actual hue. */
export type RoutineColor = 'accent' | 'idle' | 'working' | 'waiting' | 'danger' | 'starting'

export const ROUTINE_COLORS: RoutineColor[] = ['accent', 'idle', 'working', 'waiting', 'danger', 'starting']

export interface Routine {
  id: string
  workspaceId: string
  /** Project folder the agent runs in, captured from the workspace when the routine was saved. */
  cwd: string
  /** Teammate name shown on the card, e.g. "Atlas". */
  name: string
  /** Short job title, e.g. "Update dependencies"; also the Kanban task title. */
  title: string
  color: RoutineColor
  agent: RoutineAgent
  prompt: string
  schedule: RoutineSchedule
  enabled: boolean
  /** Lets the agent edit files; otherwise it runs read-only (unapproved tools are denied). */
  allowEdits: boolean
  createdAt: number
  /** Next scheduled start (epoch ms); null while paused. */
  nextRunAt: number | null
  /** Wall date to re-anchor calendar jobs when the OS time zone changes. */
  nextLocalDate?: string
}

export type RoutineDraft = Omit<Routine, 'id' | 'createdAt' | 'nextRunAt' | 'nextLocalDate'> & { id?: string }

export type RunStatus = 'running' | 'succeeded' | 'failed' | 'cancelled'

/** manual = Run now; catch-up = the slot was missed while the app was closed. */
export type RunTrigger = 'schedule' | 'manual' | 'catch-up'

export interface RoutineRun {
  id: string
  routineId: string
  trigger: RunTrigger
  scheduledFor?: number
  startedAt: number
  finishedAt: number | null
  status: RunStatus
  exitCode: number | null
  /** Combined stdout/stderr, last ~100 KB. Empty in list snapshots; fetch it with getRun(). */
  output: string
  outputBytes: number
  /** The agent's final message, or the first lines of output. */
  summary: string
  reviewed: boolean
  /** The renderer has filed this (successful) run as a Kanban task. */
  taskAdded: boolean
  /** Explicit dismissal, independent of reading the output or creating a card. */
  dismissed?: boolean
  /** Explicit destination, or the original project retained after deleting a routine. */
  taskWorkspaceId?: string
  taskTitle?: string
  /** Place in the recorded order, filled in for list snapshots. Start times go backwards when the clock is set back. */
  order?: number
}

/** Sorts the earlier attempt first. */
export const byAttempt = (a: RoutineRun, b: RoutineRun): number => (a.order ?? 0) - (b.order ?? 0) || a.startedAt - b.startedAt

export function pendingResult(run: RoutineRun): boolean {
  return run.status === 'succeeded' && !run.taskAdded && !run.dismissed
}

export function taskTitle(routine: Routine): string {
  const job = routine.title || routine.prompt.split('\n')[0].slice(0, 60)
  return job ? `${routine.name}: ${job}` : routine.name
}

export interface RoutinesSnapshot {
  routines: Routine[]
  runs: RoutineRun[]
  availability: Record<RoutineAgent, boolean>
}

export type RoutineEvent =
  | { type: 'snapshot'; snapshot: RoutinesSnapshot }
  | { type: 'output'; runId: string; chunk: string }
  | { type: 'finished'; run: RoutineRun; routine: Routine }
  /** The user clicked a "finished" notification. */
  | { type: 'open'; routineId: string; workspaceId: string }

export interface RoutinesApi {
  list: () => Promise<RoutinesSnapshot>
  save: (draft: RoutineDraft) => Promise<Routine>
  remove: (id: string) => Promise<void>
  setEnabled: (id: string, enabled: boolean) => Promise<void>
  /** Starts a run now unless one is already going; resolves with an error message on failure. */
  runNow: (id: string) => Promise<{ ok: boolean; error?: string }>
  cancel: (runId: string) => Promise<void>
  /** Marks one run reviewed, or every run of a routine when given its id. */
  markReviewed: (target: { runId?: string; routineId?: string }) => Promise<void>
  /** Resolves once the acknowledgement has been written to routines.json. */
  markTaskAdded: (runId: string) => Promise<void>
  /** Persist an explicit destination for this run only, or dismiss it with null. */
  resolveResult: (runId: string, workspaceId: string | null) => Promise<void>
  /** A run including its full captured output. */
  getRun: (runId: string) => Promise<RoutineRun | null>
  onEvent: (cb: (event: RoutineEvent) => void) => () => void
}

// ---------- schedule (pure; shared by the main scheduler, the UI and tests) ----------

const HOUR = 3_600_000

export function parseTime(time: string): { h: number; m: number } {
  const match = /^(\d{1,2}):(\d{2})$/.exec(time.trim())
  if (!match) return { h: 9, m: 0 }
  return { h: Math.min(23, Number(match[1])), m: Math.min(59, Number(match[2])) }
}

/**
 * The first start strictly after `after` (epoch ms), in local time. Interval schedules count
 * from `after`, which callers pass as the moment the last run started (or the routine was enabled).
 */
export function nextRunAfter(schedule: RoutineSchedule, after: number): number {
  if (schedule.kind === 'interval') return after + Math.max(1, schedule.hours) * HOUR
  const { h, m } = parseTime(schedule.time)
  const base = new Date(after)
  // 8 days covers every weekly slot; building dates from local parts keeps wall time across DST.
  for (let offset = 0; offset <= 8; offset++) {
    const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() + offset, h, m, 0, 0)
    if (d.getTime() <= after) continue
    const day = d.getDay()
    if (schedule.kind === 'weekdays' && (day === 0 || day === 6)) continue
    if (schedule.kind === 'weekly' && day !== schedule.day) continue
    return d.getTime()
  }
  return after + 24 * HOUR
}

export function localDate(at: number): string {
  const d = new Date(at)
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map(n => String(n).padStart(2, '0')).join('-')
}

export function localSlot(schedule: Exclude<RoutineSchedule, { kind: 'interval' }>, day: string): number {
  const [year, month, date] = day.split('-').map(Number)
  const { h, m } = parseTime(schedule.time)
  return new Date(year, month - 1, date, h, m).getTime()
}

/** Every start in (from, to], for the timeline. Interval runs step from `anchor` (the next due run). */
export function runsBetween(schedule: RoutineSchedule, from: number, to: number, anchor?: number): number[] {
  const out: number[] = []
  if (schedule.kind === 'interval') {
    const step = Math.max(1, schedule.hours) * HOUR
    let t = anchor ?? nextRunAfter(schedule, from)
    // Walk back to the first slot inside the window, then forward.
    t -= Math.floor((t - from) / step) * step
    if (t <= from) t += step
    for (; t <= to && out.length < 64; t += step) out.push(t)
    return out
  }
  let t = from
  for (let i = 0; i < 64; i++) {
    t = nextRunAfter(schedule, t)
    if (t > to) break
    out.push(t)
  }
  return out
}

export const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

export function formatClock(time: string): string {
  const { h, m } = parseTime(time)
  return `${h % 12 === 0 ? 12 : h % 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`
}

/** "Weekdays · 9:00 AM", "Nightly · 2:00 AM", "Fridays · 5:00 PM", "Every 4 hours". */
export function describeSchedule(schedule: RoutineSchedule): string {
  switch (schedule.kind) {
    case 'interval':
      return schedule.hours === 1 ? 'Every hour' : `Every ${schedule.hours} hours`
    case 'weekdays':
      return `Weekdays · ${formatClock(schedule.time)}`
    case 'weekly':
      return `${DAY_NAMES[schedule.day] ?? 'Monday'}s · ${formatClock(schedule.time)}`
    case 'daily': {
      const { h } = parseTime(schedule.time)
      return `${h < 6 || h >= 22 ? 'Nightly' : 'Daily'} · ${formatClock(schedule.time)}`
    }
  }
}

import { useEffect, useState } from 'react'
import type { CSSProperties } from 'react'
import type { RoutineColor, RoutineDraft, RoutineRun } from '@shared/features/routines'
import type { Workspace } from '@shared/types'

const COLOR_VARS: Record<RoutineColor, string> = {
  accent: 'var(--accent)',
  idle: 'var(--st-idle)',
  working: 'var(--st-working)',
  waiting: 'var(--st-waiting)',
  danger: 'var(--danger)',
  starting: 'var(--st-starting)'
}

/** Exposes a routine's colour to its CSS as --rt-c. */
export const colorStyle = (color: RoutineColor): CSSProperties => ({ ['--rt-c' as string]: COLOR_VARS[color] })

/** Current time, refreshed every `ms` while mounted. */
export function useNow(ms: number, active = true): number {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!active) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), ms)
    return () => clearInterval(timer)
  }, [ms, active])
  return now
}

const clock = (t: number): string => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })

/** "Today 2:00 PM", "Tomorrow 9:00 AM", "Fri 5:00 PM", "Oct 3, 5:00 PM". */
export function formatWhen(t: number, now = Date.now()): string {
  const day = (x: number): number => {
    const d = new Date(x)
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  }
  const diff = Math.round((day(t) - day(now)) / 86_400_000)
  if (diff === 0) return `Today ${clock(t)}`
  if (diff === 1) return `Tomorrow ${clock(t)}`
  if (diff === -1) return `Yesterday ${clock(t)}`
  if (Math.abs(diff) < 7) return `${new Date(t).toLocaleDateString([], { weekday: 'short' })} ${clock(t)}`
  return `${new Date(t).toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${clock(t)}`
}

/** Include the local calendar date and zone beyond today, even across DST boundaries. */
export function localTime(at: number, now: number): string {
  const date = new Date(at)
  return date.toDateString() === new Date(now).toDateString() ? 'Today ' + clock(at)
    : date.toLocaleString([], { year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' })
}

export function catchUp(run: RoutineRun, now: number): string {
  return run.trigger !== 'catch-up' ? '' : 'Catch-up · missed ' + (run.scheduledFor == null ? 'time unknown' : localTime(run.scheduledFor, now))
}

export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`
}

/** Elapsed share of a running run, estimated from recent successful runs; null when there's no history. */
export function estimateProgress(run: RoutineRun, history: RoutineRun[], now: number): number | null {
  const done = history.filter((r) => r.status === 'succeeded' && r.finishedAt).slice(0, 5)
  if (done.length === 0) return null
  const avg = done.reduce((sum, r) => sum + ((r.finishedAt as number) - r.startedAt), 0) / done.length
  return Math.min(0.95, (now - run.startedAt) / Math.max(avg, 1000))
}

export interface RoutineTemplate {
  label: string
  draft: Pick<RoutineDraft, 'name' | 'title' | 'color' | 'prompt' | 'schedule' | 'allowEdits'>
}

/** The four teammates from the BridgeMind film. */
export const TEMPLATES: RoutineTemplate[] = [
  {
    label: 'Triage issues',
    draft: {
      name: 'Scout',
      title: 'Triage new issues',
      color: 'idle',
      schedule: { kind: 'weekdays', time: '09:00' },
      allowEdits: false,
      prompt:
        'Triage the issues opened in this repository since the last weekday (use `gh issue list` if the GitHub CLI is available). For each issue suggest a label, a priority (P0–P3) and a one-line next step. Do not change anything. Reply with a short triage table.'
    }
  },
  {
    label: 'Update dependencies',
    draft: {
      name: 'Atlas',
      title: 'Update dependencies',
      color: 'accent',
      schedule: { kind: 'daily', time: '02:00' },
      allowEdits: true,
      prompt:
        'Check this project for outdated dependencies. Apply safe patch and minor updates, run the build and tests, and revert any update that breaks them. Reply with what you updated and anything that needs a human decision (major versions, failures).'
    }
  },
  {
    label: 'Write changelog',
    draft: {
      name: 'Relay',
      title: 'Write the changelog',
      color: 'waiting',
      schedule: { kind: 'weekly', day: 5, time: '17:00' },
      allowEdits: false,
      prompt:
        'Read the git history of the last 7 days and draft a changelog entry grouped into Features, Fixes and Chores, in plain language for users. Reply with the Markdown only.'
    }
  },
  {
    label: 'Review PRs',
    draft: {
      name: 'Nova',
      title: 'Review open pull requests',
      color: 'working',
      schedule: { kind: 'interval', hours: 4 },
      allowEdits: false,
      prompt:
        'List the open pull requests (`gh pr list`) and review the diff of each one that changed since your last review. For each, reply with risks, likely bugs and concrete suggestions. Do not push, comment or approve.'
    }
  }
]

export function blankDraft(workspace: Workspace, template?: RoutineTemplate): RoutineDraft {
  return {
    workspaceId: workspace.id,
    cwd: workspace.path,
    agent: 'claude',
    enabled: true,
    name: '',
    title: '',
    color: 'accent',
    prompt: '',
    schedule: { kind: 'weekdays', time: '09:00' },
    allowEdits: false,
    ...template?.draft
  }
}

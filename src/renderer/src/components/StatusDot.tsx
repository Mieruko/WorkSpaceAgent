import type { AgentStatus } from '@shared/types'

export const STATUS_LABELS: Record<AgentStatus, string> = {
  starting: 'Starting',
  working: 'Working',
  idle: 'Idle',
  waiting: 'Needs input',
  exited: 'Exited'
}

/** The most urgent status among some panes: what a workspace row should show. */
export function mostUrgent(statuses: (AgentStatus | undefined)[]): AgentStatus | null {
  for (const s of ['waiting', 'working', 'idle', 'exited'] as const) if (statuses.includes(s)) return s
  return null
}

export function StatusDot({ status, withLabel }: { status: AgentStatus; withLabel?: boolean }): JSX.Element {
  return (
    <span className={`status status--${status}`} title={STATUS_LABELS[status]}>
      <span className="status__dot" />
      {withLabel ? <span className="status__label">{STATUS_LABELS[status]}</span> : <span className="sr-only">{STATUS_LABELS[status]}</span>}
    </span>
  )
}

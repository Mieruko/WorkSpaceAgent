import { QUOTA_AGENTS } from '@shared/features/quota'
import { useStore } from '../../store'
import { limitText, paneWarning, pct, resetsIn, useNow } from './format'
import { AGENT_NAMES, providerUsage, useQuota } from './store'
import { reportedUsed } from './allocate'

const bar = (used: number | null): React.CSSProperties => ({ width: `${used === null ? 0 : Math.min(100, used)}%` })

/**
 * Compact per-agent usage bars (5-hour over weekly) for the top bar. Shows only agents with
 * something known; clicking opens the Quota view.
 */
export function QuotaMeter(): JSX.Element | null {
  const now = useNow(30_000)
  const state = useQuota()
  const setView = useStore((s) => s.setView)
  const rows = QUOTA_AGENTS.map((a) => providerUsage(state, a, now)).filter(
    (e) => (e.fiveHourUsed !== null || e.weeklyUsed !== null) && (state.availability?.[e.agent] ?? true)
  )
  if (rows.length === 0) {
    const estimates = QUOTA_AGENTS.flatMap((agent) => {
      const used = state.settings.manual[agent]
      return used == null || state.availability?.[agent] === false ? [] : [AGENT_NAMES[agent] + ' ' + pct(used) + ' used']
    })
    if (!estimates.length) return null
    return (
      <button className="qt-mini" onClick={() => setView('quota')} title={'Manual estimate · ' + estimates.join(' · ')}>
        Quota · Manual estimate
      </button>
    )
  }
  return (
    <button className="qt-mini" onClick={() => setView('quota')} title="Provider quota by default account. Open Quota for the plan and delivery accounts">
      {rows.map((e) => {
        const warning = paneWarning(e, now)
        const tip = [
          'Provider quota',
          AGENT_NAMES[e.agent],
          !warning && e.reading?.account && 'Default account · ' + e.reading.account.label,
          e.fiveHourUsed !== null && `${e.quotaGroup ? e.quotaGroup.label : '5-hour'} ${pct(e.fiveHourUsed)} used`,
          e.weeklyUsed !== null && `weekly ${pct(e.weeklyUsed)} used`,
          ...(e.agent === 'antigravity' ? e.reading?.groups?.flatMap((g) => g.limits.map((l) => {
            const used = reportedUsed(l.window, now)
            return `${g.label} · ${l.label}: ${l.status === 'disabled' ? 'disabled' : used === null ? 'unknown' : `${pct(100 - used)} left`} ${resetsIn(l.window?.resetsAt, now) ?? ''}`
          })) ?? [] : []),
          e.rejected && (warning ?? limitText(e.reading, e.quotaGroup, now))
        ]
          .filter(Boolean)
          .join(' · ')
        return (
          <span
            key={e.agent}
            className={`qt-mini__agent${e.rejected ? ' qt-mini__agent--out' : ''}`}
            title={tip}
          >
            <span className="qt-mini__label">{AGENT_NAMES[e.agent]}</span>
            <span className="qt-mini__bars">
              <span className="qt-mini__track">
                <span className="qt-mini__fill" style={bar(e.fiveHourUsed)} />
              </span>
              <span className="qt-mini__track">
                <span className="qt-mini__fill qt-mini__fill--weekly" style={bar(e.weeklyUsed)} />
              </span>
            </span>
          </span>
        )
      })}
    </button>
  )
}

import { useEffect, useState } from 'react'
import { AlertTriangle, X } from 'lucide-react'
import type { CodexAccountQuota, QuotaAgent, QuotaWindow } from '@shared/features/quota'
import type { AgentShare } from './allocate'
import { limitText, pct, readingSourceLine, reasonText, resetsIn, sharePct, sourceLine } from './format'
import { AGENT_NAMES, clearLimitHit, codexLimitHit, updateSettings, useQuota, type Effective } from './store'
import { isRejected, reportedUsed } from './allocate'
import { groupUsage, reportedGroupUsed, selectedQuotaGroup } from './groups'
import type { AccountFacts } from './limits'

function level(used: number): string {
  return used >= 90 ? 'high' : used >= 70 ? 'mid' : 'low'
}

function Meter({
  label,
  window,
  now,
  status = 'active'
}: {
  label: string
  window: QuotaWindow | null
  now: number
  status?: 'active' | 'disabled' | 'unknown'
}): JSX.Element {
  const used = status === 'active' ? reportedUsed(window, now) : null
  const reset = resetsIn(window?.resetsAt, now)
  return (
    <div className="qt-meter">
      <div className="qt-meter__head">
        <span>{label}</span>
        <span className="qt-meter__value">{status === 'disabled' ? 'Disabled' : used === null ? 'Unknown' : `${pct(100 - used)} left`}</span>
      </div>
      <div className="qt-meter__track" role={used !== null ? 'meter' : undefined}
        aria-label={label} aria-valuemin={used !== null ? 0 : undefined}
        aria-valuemax={used !== null ? 100 : undefined} aria-valuenow={used ?? undefined}
        aria-valuetext={used !== null ? `${pct(used)} used` : undefined}>
        {used !== null && (
          <div className={`qt-meter__fill qt-meter__fill--${level(used)}`} style={{ width: `${Math.min(100, used)}%` }} />
        )}
      </div>
      <div className="qt-meter__foot">
        {status === 'disabled' ? 'Disabled by provider' : used !== null ? `${pct(used)} used` : 'Not reported'}
        {reset && <span title={new Date(window!.resetsAt!).toLocaleString()}>{reset}</span>}
      </div>
    </div>
  )
}

/** Number field that only commits on blur/Enter, so typing "1." does not snap back. */
function NumberField({
  value,
  onCommit,
  min,
  max,
  step,
  placeholder,
  label
}: {
  value: number | null
  onCommit: (v: number | null) => void
  min: number
  max?: number
  step: number
  placeholder?: string
  label: string
}): JSX.Element {
  const [text, setText] = useState(value === null ? '' : String(value))
  useEffect(() => setText(value === null ? '' : String(value)), [value])
  const commit = (): void => {
    if (text.trim() === '') {
      // Restore the previous display if applying the default won't change the store.
      setText(value === null ? '' : String(value))
      return onCommit(null)
    }
    const n = Number(text)
    if (!Number.isFinite(n)) return setText(value === null ? '' : String(value))
    const bounded = Math.min(max ?? Infinity, Math.max(min, n))
    setText(String(bounded))
    onCommit(bounded)
  }
  return (
    <input
      className="qt-input"
      type="number"
      aria-label={label}
      value={text}
      min={min}
      max={max}
      step={step}
      placeholder={placeholder}
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
    />
  )
}

function Explanation({ facts }: { facts?: AccountFacts }): JSX.Element {
  return <>
    {facts?.exclusion && <p className="qt-explanation qt-card__warn">{facts.exclusion}</p>}
    {facts?.notice && <p className="qt-card__warn">{facts.notice}</p>}
    {facts?.forecasts.map((line) => <p key={line} className="qt-explanation">{line}</p>)}
  </>
}

function CodexAccountCard({ reading, preferred, now, facts }: {
  reading: CodexAccountQuota
  preferred: boolean
  now: number
  facts?: AccountFacts
}): JSX.Element {
  const hit = useQuota((state) => codexLimitHit(state, reading, now))
  const { id, label } = reading.account
  const rejected = hit !== null || isRejected(reading, now)
  return (
    <section className={`qt-group${preferred ? ' qt-group--selected' : ''}`} data-account-id={id} aria-label={`Codex account ${label}`}>
      <header className="qt-group__head">
        <h3>{label}</h3>
        {reading.plan && <span className="qt-chip">{reading.plan}</span>}
        {rejected && <span className="qt-chip qt-chip--state">Limit hit</span>}
      </header>
      {preferred && <span className="qt-group__selected">Default account</span>}
      {rejected && <p className="qt-card__warn">{limitText(reading, undefined, now)}</p>}
      <div className="qt-group__meters">
        <Meter label="5-hour" window={reading.fiveHour} now={now} />
        <Meter label="Weekly" window={reading.weekly} now={now} />
      </div>
      <Explanation facts={facts} />
      <div className="qt-card__source" title={reading.error}>
        {!facts?.exclusion && (reading.source === 'unknown' ? 'No usage reading yet' : readingSourceLine(reading, now))}
        {reading.stale && <span className="qt-card__warn"> · Live read failed</span>}
        {hit !== null && <button className="qt-link" onClick={() => clearLimitHit('codex', id)}>Clear limit flag</button>}
      </div>
    </section>
  )
}

export function AgentCard({
  e,
  share,
  accounts = [],
  now,
  installed
}: {
  e: Effective
  share: AgentShare
  accounts?: AccountFacts[]
  now: number
  installed: boolean
}): JSX.Element {
  const settings = useQuota((s) => s.settings)
  const agent: QuotaAgent = e.agent
  const codexAccounts = useQuota((s) => agent === 'codex' ? s.readings?.codexAccounts : undefined)
  const reading = e.reading
  const facts = accounts.find((a) => a.agent === agent && a.accountId === reading?.account?.id)
  const manual = settings.manual[agent] != null
  const plan = reading?.plan
  const groups = agent === 'antigravity' ? reading?.groups ?? [] : []
  const selected = selectedQuotaGroup(reading, settings.antigravityQuotaGroup)
  const set = <K extends 'capacity' | 'included' | 'manual'>(key: K, value: (typeof settings)[K][QuotaAgent]): void =>
    updateSettings({ [key]: { ...settings[key], [agent]: value } })

  return (
    <article
      className={`qt-card${groups.length ? ' qt-card--grouped' : ''}${share.reason ? ' qt-card--out' : ''}`}
      data-agent={agent}
    >
      <header className="qt-card__head">
        <span className="qt-card__dot" />
        <span className="qt-card__name">{AGENT_NAMES[agent]}</span>
        {reading?.account && !codexAccounts?.length && <span className="qt-route">{reading.account.label}</span>}
        {plan && !codexAccounts?.length && <span className="qt-chip">{plan}</span>}
        <label className="qt-switch" title={installed ? 'Include in the split' : 'Not installed'}>
          <input
            type="checkbox"
            checked={settings.included[agent] && installed}
            disabled={!installed}
            onChange={(ev) => set('included', ev.target.checked)}
          />
          <span className="qt-switch__track" />
          <span className="qt-switch__label">Include</span>
        </label>
      </header>

      {manual && <p className="qt-card__warn">
        Manual estimate · {settings.manual[agent]}% used for the task split.
        {agent === 'codex' && ' Higher provider usage still applies.'} Provider readings are shown below.
      </p>}
      {groups.length > 0 ? <>
        <div className="qt-pool-choice">
          <label className="qt-field">
            <span>Quota for task split</span>
            <select className="qt-select" value={settings.antigravityQuotaGroup ?? ''}
              onChange={(ev) => updateSettings({ antigravityQuotaGroup: ev.target.value || null })}>
              <option value="">Auto ({selectedQuotaGroup(reading, null)?.label})</option>
              {settings.antigravityQuotaGroup && !selected && <option value={settings.antigravityQuotaGroup}>Unavailable: {settings.antigravityQuotaGroup}</option>}
              {groups.map((g) => <option key={g.id} value={g.id}>{g.label}</option>)}
            </select>
          </label>
          <p>Choose the pool matching your CLI model. This changes quota math only.</p>
        </div>
        <div className="qt-groups">
          {groups.map((g) => {
            const { rejected } = groupUsage(g, now)
            const used = reportedGroupUsed(g, now)
            return <section key={g.id} className={`qt-group${selected?.id === g.id ? ' qt-group--selected' : ''}`}>
              <header className="qt-group__head">
                <h3>{g.label}</h3>
                <span className={`qt-chip${rejected ? ' qt-chip--state' : ''}`}>
                  {rejected ? 'Limit hit' : used === null ? 'Unknown' : `${pct(100 - used)} left`}
                </span>
              </header>
              {rejected && <p className="qt-card__warn">{limitText(reading, g, now)}</p>}
              {selected?.id === g.id && <span className="qt-group__selected">{manual ? 'Manual estimate overrides this pool' : 'Used for task split'}</span>}
              <div className="qt-group__meters">
                {g.limits.map((l) => <Meter key={l.id} label={l.kind === 'five-hour' ? '5-hour' : l.kind === 'weekly' ? 'Weekly' : l.label}
                  window={l.window} now={now} status={l.status} />)}
              </div>
            </section>
          })}
        </div>
      </> : codexAccounts?.length ? <>
        <div className="qt-groups qt-codex-accounts">
          {codexAccounts.map((account) => (
            <CodexAccountCard key={account.account.id} reading={account} preferred={account.account.id === reading?.account?.id} now={now}
              facts={accounts.find((a) => a.agent === agent && a.accountId === account.account.id)} />
          ))}
        </div>
      </> : <div className="qt-card__meters">
        <Meter label="5-hour" window={reading?.fiveHour ?? null} now={now} />
        <Meter label="Weekly" window={reading?.weekly ?? null} now={now} />
      </div>}

      {!codexAccounts?.length && <Explanation facts={facts} />}
      {accounts.filter((a) => (a.exclusion || a.notice) && a.agent === agent && a !== facts && !codexAccounts?.some((r) => r.account.id === a.accountId))
        .map((a) => <p className="qt-explanation qt-card__warn" key={a.accountId ?? 'provider'}>
          {a.accountId && (a.accountLabel ?? 'Account not known') + ' · '}{a.exclusion ?? a.notice}
        </p>)}
      {!codexAccounts?.length && !facts?.exclusion && <div className="qt-card__source" title={reading?.error ?? ''}>
        {reading?.signedOut ? <span className="qt-card__warn">Sign in to Claude Code to see current usage.</span> : sourceLine(e, now)}
        {reading?.stale && <span className="qt-card__warn"> (live read failed)</span>}
        {reading?.error && !reading.stale && !reading.signedOut && <span className="qt-card__warn"> · Usage unavailable</span>}
      </div>}

      <div className={`qt-card__verdict${share.reason ? ' qt-card__verdict--out' : ''}`}>
        {share.reason ? (
          <>
            {(share.reason === 'rejected' || share.reason === 'reserve') && <AlertTriangle size={13} />}
            {codexAccounts?.length ? 'No eligible account for new work' :
              facts?.exclusion ? 'No new work' : reasonText(share.reason, settings.reservePercent, share.headroom)}
          </>
        ) : (
          <>
            Gets <strong>{sharePct(share.weight)}</strong> of new work
          </>
        )}
        {e.limitHitAt !== null && !codexAccounts?.length && (
          <button className="qt-link" title="The pane message was a false alarm" onClick={() => clearLimitHit(agent)}>
            Clear limit flag
          </button>
        )}
      </div>

      <div className="qt-card__controls">
        <label className="qt-field" title="Relative plan size: 2 means this plan holds twice the work of a plan set to 1">
          <span>Plan size ×</span>
          <NumberField
            label={`${AGENT_NAMES[agent]} plan size`}
            value={settings.capacity[agent]}
            min={0}
            max={100}
            step={0.5}
            onCommit={(v) => set('capacity', v ?? 1)}
          />
        </label>
        <label className="qt-field" title="Overrides the reading with your own estimate">
          <span>Assume</span>
          <NumberField
            label={`${AGENT_NAMES[agent]} assumed usage`}
            value={settings.manual[agent]}
            min={0}
            max={100}
            step={5}
            placeholder="auto"
            onCommit={(v) => set('manual', v)}
          />
          <span>% used</span>
          {manual && (
            <button className="icon-btn" title="Use the reading again" onClick={() => set('manual', null)}>
              <X size={13} />
            </button>
          )}
        </label>
      </div>
    </article>
  )
}

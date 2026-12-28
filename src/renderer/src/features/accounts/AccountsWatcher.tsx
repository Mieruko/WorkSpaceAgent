import { useEffect, useRef, useState } from 'react'
import { Check, ChevronDown, Clock, Info, Loader2, Play, Plus, UserRound, X } from 'lucide-react'
import { useShallow } from 'zustand/react/shallow'
import { fallbackPlan, nextFallback } from '@shared/features/accounts'
import { AGENT_PRESETS } from '@shared/types'
import { useStore } from '../../store'
import { accountUsedUp, unreadableLimit, useQuota } from '../quota/store'
import { checkArmed } from './resume'
import { useAccounts, type LimitBanner } from './store'
import './accounts.css'

const DONE_AUTO_CLOSE_MS = 12_000

function useNow(intervalMs: number): number {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs)
    return () => clearInterval(timer)
  }, [intervalMs])
  return now
}

export function formatCountdown(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  if (h >= 24) return `${Math.floor(h / 24)}d ${h % 24}h`
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`
  return `${m}m ${String(s % 60).padStart(2, '0')}s`
}

function formatClock(t: number): string {
  const d = new Date(t)
  const sameDay = d.toDateString() === new Date().toDateString()
  return d.toLocaleString(undefined, sameDay ? { hour: 'numeric', minute: '2-digit' } : { weekday: 'short', hour: 'numeric', minute: '2-digit' })
}

/** Where a pane lives, for the banner's wording; null once the pane is gone. */
function usePanePlace(paneId: string): { workspaceId: string; workspace: string; index: number } | null {
  return useStore(
    useShallow((s) => {
      for (const w of s.workspaces) {
        const index = w.panes.findIndex((p) => p.id === paneId)
        if (index >= 0) return { workspaceId: w.id, workspace: w.name, index }
      }
      return null
    })
  )
}

/** Always mounted: surfaces account events (an agent hitting its usage limit) over the app. */
export function AccountsWatcher(): JSX.Element | null {
  const banners = useAccounts((s) => s.banners)
  const notices = useAccounts((s) => s.notices)
  const now = useNow(1000)

  useEffect(() => {
    const { refresh, setSnapshot, addLimit } = useAccounts.getState()
    refresh()
    const offChange = window.api.accounts.onChange(setSnapshot)
    const offLimit = window.api.accounts.onLimit(addLimit)
    return () => {
      offChange()
      offLimit()
    }
  }, [])

  // Armed panes continue once their account has room again.
  useEffect(checkArmed, [now])

  if (banners.length === 0 && notices.length === 0) return null
  return (
    <div className="ac-stack" aria-live="polite">
      {notices.map((n) => (
        <div key={n.id} className="ac-card ac-card--notice">
          <Info size={16} className="ac-card__icon" />
          <div className="ac-card__body">
            <div className="ac-card__title">{n.title}</div>
            <div className="ac-card__text">{n.body}</div>
          </div>
          <button className="ac-icon-btn" title="Dismiss" onClick={() => useAccounts.getState().closeNotice(n.id)}>
            <X size={14} />
          </button>
        </div>
      ))}
      {banners.map((b) => (
        <LimitCard key={b.waitId ?? b.paneId} banner={b} now={now} />
      ))}
    </div>
  )
}

function LimitCard({ banner, now }: { banner: LimitBanner; now: number }): JSX.Element | null {
  const place = usePanePlace(banner.paneId)
  const snapshot = useAccounts((s) => s.snapshot)
  const { arm, dismiss, resume, disarm, switchAccount } = useAccounts.getState()
  const fallback = useStore((s) => s.workspaces.find((w) => w.id === place?.workspaceId)?.panes[place?.index ?? -1]?.fallback)
  const [menuOpen, setMenuOpen] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)

  // The pane was closed or restarted: nothing left to resume.
  useEffect(() => {
    if (!place) dismiss(banner.paneId, banner.waitId)
  }, [place, banner.paneId, banner.waitId, dismiss])

  useEffect(() => {
    if (banner.phase !== 'done') return
    const timer = setTimeout(() => dismiss(banner.paneId, banner.waitId), DONE_AUTO_CLOSE_MS)
    return () => clearTimeout(timer)
  }, [banner.phase, banner.paneId, banner.waitId, dismiss])

  useEffect(() => {
    if (!menuOpen) return
    const onDown = (e: MouseEvent): void => {
      if (!menuRef.current?.contains(e.target as Node)) setMenuOpen(false)
    }
    window.addEventListener('mousedown', onDown)
    return () => window.removeEventListener('mousedown', onDown)
  }, [menuOpen])

  const accounts = snapshot?.[banner.agent].accounts ?? []
  const plan = fallbackPlan(fallback, accounts)
  const unreadable = useQuota((s) => unreadableLimit(s, banner.agent, banner.accountId))
  const usedUp = useQuota(useShallow((s) => plan.order.filter((id) => accountUsedUp(s, banner.agent, id, now))))

  if (!place) return null
  const label = AGENT_PRESETS[banner.agent].label
  const free = nextFallback(plan, banner.accountId, (id) => usedUp.includes(id))
  const next = accounts.find((a) => a.id === (free ?? nextFallback(plan, banner.accountId)))
  const current = accounts.find((a) => a.id === banner.accountId)
  const where = `${label} in Pane ${place.index + 1} (${place.workspace})`
  const showPane = (): void => {
    const s = useStore.getState()
    s.setActiveWorkspace(place.workspaceId)
    s.setView('agents')
    s.setFocused(banner.paneId)
  }

  if (banner.phase === 'switching' || banner.phase === 'continuing' || banner.phase === 'done') {
    const result = banner.result
    return (
      <div className={`ac-card${result && !result.ok ? ' ac-card--error' : ''}`}>
        {banner.phase !== 'done' ? (
          <Loader2 size={16} className="ac-card__icon ac-spin" />
        ) : (
          <Check size={16} className="ac-card__icon ac-card__icon--ok" />
        )}
        <div className="ac-card__body">
          <div className="ac-card__title">
            {banner.phase === 'switching' ? `Moving ${where} to another account…`
              : banner.phase === 'continuing' ? `Continuing ${where}…` : where}
          </div>
          {result && <div className="ac-card__text">{result.note}</div>}
        </div>
        <button className="ac-icon-btn" title="Dismiss" onClick={() => dismiss(banner.paneId, banner.waitId)}>
          <X size={14} />
        </button>
      </div>
    )
  }

  const armed = banner.phase === 'armed'
  const resetIn = banner.resetsAt !== undefined ? banner.resetsAt - now : undefined
  return (
    <div className="ac-card ac-card--limit" role="alert">
      <span className="ac-card__dot" />
      <div className="ac-card__body">
        <div className="ac-card__title">
          <button className="ac-link" title="Show pane" onClick={showPane}>
            {where}
          </button>{' '}
          reached its usage limit.
        </div>
        <div className="ac-card__text">
          The session is paused. Nothing is lost.
          {current && !current.isDefault && <> Account: {current.label}.</>}
        </div>
        {!!plan.order.length && !next && <div className="ac-card__text">End of the backup list. Choose an account or wait for reset.</div>}
        {next && !free && <div className="ac-card__text">The backup accounts are used up too. Wait for a reset or choose one yourself.</div>}
        {banner.result && !banner.result.ok && <div className="ac-error" role="alert">{banner.result.note}</div>}
        {unreadable ? <div className="ac-card__text">{unreadable}</div> : banner.resetsAt !== undefined && (
          <div className="ac-card__meta">
            <Clock size={12} />
            {resetIn !== undefined && resetIn > 0
              ? `${armed && banner.check ? banner.check.note + ' ' : ''}Resets ${formatClock(banner.resetsAt)} · in ${formatCountdown(resetIn)}`
              : armed ? banner.check?.note ?? 'Reset time reached.' : 'The limit should have reset by now.'}
            {armed && (resetIn! > 0 ? ' · continues automatically once the limits are free'
              : banner.check && banner.check.retryAt > now ? ` Next check in ${formatCountdown(banner.check.retryAt - now)}.` : '')}
          </div>
        )}
        <div className="ac-card__actions">
          {armed || unreadable ? <>
            {armed && <button className="ac-btn" onClick={() => disarm(banner.paneId, banner.waitId)}>
              Cancel auto-resume
            </button>}
            <button className="ac-btn" title="Send “continue” to the agent without waiting" onClick={() => resume(banner.paneId)}>
              <Play size={13} /> Continue now
            </button>
          </> : resetIn !== undefined && resetIn > 0 ? (
            <button className="ac-btn" title="Continues once the reset time has passed and a new reading shows free limits" onClick={() => arm(banner.paneId)}>
              Resume when ready
            </button>
          ) : (
            <button className="ac-btn" title="Send “continue” to the agent" onClick={() => resume(banner.paneId)}>
              <Play size={13} /> Resume
            </button>
          )}
          {next && (
            <button className="ac-btn ac-btn--primary"
              onClick={() => void switchAccount(banner.paneId, next.id, plan.automatic && free ? banner.waitId : undefined)}>
              <span className="ac-menu__label">{plan.automatic && free ? 'Continue on' : 'Switch to'} {next.label}</span>
            </button>
          )}
          <div className="ac-menu" ref={menuRef}
            onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setMenuOpen(false) }}
            onKeyDown={e => {
              if (menuOpen && e.key === 'Escape') {
                e.preventDefault()
                e.stopPropagation()
                setMenuOpen(false)
                menuRef.current?.querySelector('button')?.focus()
              }
            }}>
            <button className={next ? "ac-btn" : "ac-btn ac-btn--primary"} onClick={() => setMenuOpen((o) => !o)} aria-expanded={menuOpen}>
              Choose account <ChevronDown size={13} />
            </button>
            {menuOpen && (
              <div className="ac-menu__list" role="menu">
                {accounts.map((a) => (
                  <button
                    key={a.id}
                    role="menuitem"
                    className="ac-menu__item"
                    disabled={a.id === banner.accountId}
                    onClick={() => {
                      setMenuOpen(false)
                      switchAccount(banner.paneId, a.id)
                    }}
                  >
                    <UserRound size={14} />
                    <span className="ac-menu__label">{a.label}</span>
                    {a.id === banner.accountId && <span className="ac-menu__hint">limited</span>}
                  </button>
                ))}
                {accounts.length <= 1 && <div className="ac-menu__empty">No other {label} accounts yet.</div>}
                <div className="ac-menu__sep" />
                <button
                  role="menuitem"
                  className="ac-menu__item"
                  onClick={() => {
                    setMenuOpen(false)
                    useStore.getState().setAccountsOpen(true)
                  }}
                >
                  <Plus size={14} />
                  <span className="ac-menu__label">Add or manage accounts…</span>
                </button>
              </div>
            )}
          </div>
        </div>
      </div>
      <button className="ac-icon-btn" title="Dismiss" onClick={() => dismiss(banner.paneId, banner.waitId)}>
        <X size={14} />
      </button>
    </div>
  )
}

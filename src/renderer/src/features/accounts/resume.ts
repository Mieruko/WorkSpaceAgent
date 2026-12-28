import type { ContinueResult } from '@shared/features/accounts'
import { useStore } from '../../store'
import { failedRetry, hitEpoch, limitsSince, refresh, requireFresh, unreadableLimit, useQuota } from '../quota/store'
import { useAccounts, type LimitBanner } from './store'

const FIRST_DELAY_MS = 10_000
const MAX_DELAY_MS = 5 * 60_000

const NOT_SENT: Record<Exclude<ContinueResult, 'sent' | 'busy' | 'recheck'> | 'moved' | 'ended', string> = {
  unready: 'Not continued: could not confirm the agent’s ready input. Check the terminal for a prompt or pasted text.',
  changed: 'Not continued: this terminal got new input or was restarted while it waited.',
  failed: 'Could not confirm that it continued. Check the terminal before you press Resume.',
  moved: 'Not continued: this pane uses another account now.',
  ended: 'Not continued: the agent in this terminal has ended.'
}

let reading = false

const due = (): LimitBanner[] =>
  useAccounts.getState().banners.filter((b) => b.phase === 'armed' && b.resetsAt !== undefined && b.resetsAt <= Date.now())

const limitsOf = (b: LimitBanner): ReturnType<typeof limitsSince> =>
  limitsSince(useQuota.getState(), b.agent, b.accountId, b.resetsAt!, Date.now())

function stop(b: LimitBanner, why: keyof typeof NOT_SENT): void {
  useAccounts.getState().updateBanner(b.paneId, { phase: 'limit', check: undefined, result: { ok: false, resumed: false, note: NOT_SENT[why] } })
}

function hold(b: LimitBanner, note: string, wait = b.check ?? { retryAt: 0, delay: 0 }): void {
  if (b.check?.note === note && b.check.retryAt === wait.retryAt) return
  useAccounts.getState().updateBanner(b.paneId, { check: { note, retryAt: wait.retryAt, delay: wait.delay } })
}

async function send(b: LimitBanner): Promise<void> {
  const accounts = useAccounts.getState()
  accounts.updateBanner(b.paneId, { phase: 'continuing', check: undefined, result: undefined })
  const epoch = hitEpoch(b.agent, b.accountId)
  const outcome = await window.api.accounts.continuePane(b.paneId, b.accountId, b.waitId, epoch).catch((): ContinueResult => 'failed')
  const current = useAccounts.getState().banners.find((item) => item.paneId === b.paneId)
  if (current?.waitId !== b.waitId || current.phase !== 'continuing') {
    if (outcome === 'sent') {
      if (current?.waitId === b.waitId) accounts.close(b.paneId)
      accounts.notify('Auto-resume', 'The terminal already sent “continue” for the previous limit.')
    }
    if (outcome === 'failed') accounts.notify('Auto-resume', NOT_SENT.failed)
    return
  }
  if (outcome === 'sent') accounts.close(b.paneId)
  else if (outcome === 'recheck') {
    requireFresh(b.agent, b.accountId)
    accounts.updateBanner(b.paneId, { phase: 'armed', check: { note: 'Another pane hit a limit. Checking again…', retryAt: 0, delay: 0 } })
  } else if (outcome === 'busy') accounts.updateBanner(b.paneId, { phase: 'armed', check: { note: 'Waiting until the terminal is idle.', retryAt: 0, delay: 0 } })
  else stop(b, outcome)
}

function unreadNote(b: LimitBanner): string {
  const entry = useAccounts.getState().snapshot?.[b.agent]
  const active = entry?.accounts.find((a) => a.id === entry.activeId)
  // Codex is read per account. The other CLIs only answer for the account in use.
  return b.agent !== 'codex' && active && active.id !== b.accountId
    ? `Only the limits of ${active.label} can be read now, not of this pane's account.`
    : 'The limits of this account could not be read.'
}

/**
 * Runs once a second while the app is open. The reset time alone proves nothing: a pane continues only on a
 * reading of its own account that was taken after it and shows room. All waiting panes share one read.
 */
export function checkArmed(): void {
  const now = Date.now()
  const { statuses, workspaces } = useStore.getState()
  const read = new Set<string>()
  for (const b of due()) {
    const pane = workspaces.flatMap((w) => w.panes).find((p) => p.id === b.paneId)
    if (!pane) continue
    const unreadable = unreadableLimit(useQuota.getState(), b.agent, b.accountId)
    if (pane.accountId && pane.accountId !== b.accountId) stop(b, 'moved')
    else if (statuses[b.paneId] === 'exited') stop(b, 'ended')
    else if (unreadable) hold(b, unreadable, { retryAt: 0, delay: 0 })
    else if (limitsOf(b).state === 'free') {
      if (statuses[b.paneId] === 'idle') void send(b)
      else hold(b, 'Limits are free again. Waiting until the terminal is idle.')
    } else {
      const retry = failedRetry(useQuota.getState(), now, b.resetsAt, b.agent)
      if (retry) {
        hold(b, unreadNote(b), retry)
        continue
      }
      const wait = b.check?.retryAt ?? 0
      // Further away than any delay: the clock was set back.
      if (wait <= now || wait - now > MAX_DELAY_MS) read.add(b.waitId)
    }
  }
  if (!read.size || reading) return
  reading = true
  for (const b of due()) if (read.has(b.waitId)) hold(b, 'Checking limits before it continues…')
  void refresh(true, true).finally(() => {
    reading = false
    for (const b of due()) {
      if (!read.has(b.waitId)) continue
      const limits = limitsOf(b)
      if (limits.state === 'free') continue
      const state = useQuota.getState()
      const retry = failedRetry(state, Date.now(), b.resetsAt, b.agent)
      if (retry) {
        hold(b, unreadNote(b), retry)
        continue
      }
      if (limits.resetsAt !== undefined && limits.resetsAt > Date.now()) {
        useAccounts.getState().updateBanner(b.paneId, {
          resetsAt: limits.resetsAt, check: { note: 'This account is still used up.', retryAt: 0, delay: 0 }
        })
        continue
      }
      const delay = Math.min(MAX_DELAY_MS, b.check?.delay ? b.check.delay * 2 : FIRST_DELAY_MS)
      const note = limits.state === 'used' ? 'This account is still used up.'
        : limits.missing ? `The ${limits.missing} limit could not be verified.` : unreadNote(b)
      hold(b, note, { retryAt: Date.now() + delay, delay })
    }
    checkArmed()
  })
}

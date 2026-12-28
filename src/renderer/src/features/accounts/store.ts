import { fallbackPlan, nextFallback } from '@shared/features/accounts'
import { create } from 'zustand'
import type { AccountAgent, AccountsSnapshot, LimitEvent, SwitchResult } from '@shared/features/accounts'
import { useStore } from '../../store'
import { accountUsedUp, recordLimit, useQuota } from '../quota/store'
import { errorText } from '../review/useChanges'

/** A pane that hit its usage limit, and what the user chose to do about it. */
export interface LimitBanner extends LimitEvent {
  /** limit: just reported; armed: continues after resetsAt (see resume.ts); continuing: being sent; switching/done: account switch. */
  phase: 'limit' | 'armed' | 'continuing' | 'switching' | 'done'
  result?: SwitchResult
  /** Why an armed pane whose reset time has passed still waits, and when its limits are read again. */
  check?: { note: string; retryAt: number; delay: number }
}

/** A short-lived message, e.g. how to finish signing in. */
export interface Notice {
  id: string
  title: string
  body: string
}

interface AccountsStore {
  snapshot: AccountsSnapshot | null
  loadError?: string
  banners: LimitBanner[]
  notices: Notice[]
  setSnapshot: (snapshot: AccountsSnapshot) => void
  refresh: () => Promise<void>
  addLimit: (event: LimitEvent) => void
  updateBanner: (paneId: string, patch: Partial<LimitBanner>) => void
  /** Removes a banner; the pane may report a limit again later. */
  dismiss: (paneId: string, waitId?: string) => void
  disarm: (paneId: string, waitId: string) => void
  /** Continue this pane once its account has room again. */
  arm: (paneId: string) => void
  /** Removes a banner that is settled. */
  close: (paneId: string) => void
  /** Sends "continue" to the pane now (the limit has reset, or the user says so). */
  resume: (paneId: string) => void
  switchAccount: (paneId: string, accountId: string, waitId?: string) => Promise<void>
  notify: (title: string, body: string) => void
  closeNotice: (id: string) => void
}

const RESUME_PROMPT = 'continue'

export const useAccounts = create<AccountsStore>((set, get) => ({
  snapshot: null,
  banners: [],
  notices: [],
  setSnapshot: (snapshot) => set({ snapshot, loadError: undefined }),
  refresh: async () => {
    try {
      get().setSnapshot(await window.api.accounts.list())
    } catch (err) {
      const loadError = errorText(err).replace(/^.*Error: /s, '')
      set({ loadError })
      if (!useStore.getState().accountsOpen) get().notify('Could not load accounts', loadError)
    }
  },

  addLimit: (event) => {
    const pane = useStore.getState().workspaces.flatMap((w) => w.panes).find((p) => p.id === event.paneId)
    const plan = fallbackPlan(pane?.agent === event.agent ? pane.fallback : undefined, get().snapshot?.[event.agent].accounts ?? [])
    const next = plan.automatic
      ? nextFallback(plan, event.accountId, (id) => accountUsedUp(useQuota.getState(), event.agent, id, Date.now())) : undefined
    const existing = get().banners.find((b) => b.paneId === event.paneId)
    if (existing && existing.waitId === event.waitId) return
    recordLimit(event)
    set((s) => ({ banners: [...s.banners.filter((b) => b.paneId !== event.paneId), { ...event, phase: 'limit' }] }))
    if (next && event.waitId) void get().switchAccount(event.paneId, next, event.waitId)
  },
  updateBanner: (paneId, patch) =>
    set((s) => ({ banners: s.banners.map((b) => (b.paneId === paneId ? { ...b, ...patch } : b)) })),
  dismiss: (paneId, waitId) => {
    const banner = get().banners.find((b) => b.paneId === paneId)
    if (waitId && banner?.waitId !== waitId) return
    if (banner && banner.phase !== 'done') window.api.accounts.acknowledge(paneId, banner.waitId)
    get().close(paneId)
  },
  disarm: (paneId, waitId) => {
    const b = get().banners.find((item) => item.paneId === paneId && item.waitId === waitId)
    if (!b || (b.phase !== 'armed' && b.phase !== 'continuing')) return
    // The click can race the render that replaces Cancel with Dismiss.
    if (b.phase === 'continuing') window.api.accounts.acknowledge(paneId, waitId)
    get().updateBanner(paneId, { phase: 'limit', check: undefined })
  },
  arm: (paneId) => {
    const b = get().banners.find((item) => item.paneId === paneId)
    if (!b || b.phase === 'continuing') return
    get().updateBanner(paneId, { phase: 'armed', check: undefined, result: undefined })
  },
  close: (paneId) => set((s) => ({ banners: s.banners.filter((b) => b.paneId !== paneId) })),
  resume: (paneId) => {
    const banner = get().banners.find((b) => b.paneId === paneId)
    if (!banner || banner.phase === 'continuing') return
    window.api.accounts.acknowledge(paneId, banner.waitId)
    window.api.pty.sendPrompt(paneId, RESUME_PROMPT)
    get().close(paneId)
  },
  switchAccount: async (paneId, accountId, waitId) => {
    const banner = get().banners.find((b) => b.paneId === paneId)
    if (waitId && (!banner || banner.waitId !== waitId || accountUsedUp(useQuota.getState(), banner.agent, accountId, Date.now()))) return
    const limitedId = banner?.accountId
    get().updateBanner(paneId, { phase: 'switching' })
    let result: SwitchResult
    try {
      result = await window.api.accounts.switchPane(paneId, accountId, waitId)
    } catch (err) {
      result = { ok: false, resumed: false, note: `Couldn't switch accounts: ${(err as Error).message}` }
    }
    if (result.ok) useStore.getState().setPaneAccount(paneId, accountId, limitedId)
    if (get().banners.find((b) => b.paneId === paneId)?.waitId !== banner?.waitId) return
    get().updateBanner(paneId, { phase: result.ok ? 'done' : 'limit', result })
  },
  notify: (title, body) =>
    set((s) => ({ notices: [...s.notices, { id: crypto.randomUUID(), title, body }] })),
  closeNotice: (id) => set((s) => ({ notices: s.notices.filter((n) => n.id !== id) }))
}))

/** The account new processes of `agent` start with, for chips elsewhere in the UI. */
export function useActiveAccount(agent: AccountAgent): { id: string; label: string } | null {
  return useAccounts((s) => {
    const entry = s.snapshot?.[agent]
    const account = entry?.accounts.find((a) => a.id === entry.activeId)
    return account ? account : null
  })
}

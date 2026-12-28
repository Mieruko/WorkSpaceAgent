import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import type { AgentStatus, Workspace } from '@shared/types'
import type { AccountsSnapshot, ContinueResult, LimitEvent } from '@shared/features/accounts'
import { DEFAULT_QUOTA_SETTINGS, type AgentQuota, type CodexAccountQuota, type QuotaReadings } from '@shared/features/quota'
import { useStore } from '../../store'
import { accountUsedUp, checkResets, clearLimitHit, hitEpoch, refresh, requireFresh, startQuota, useQuota } from '../quota/store'
import { useAccounts, type LimitBanner } from './store'
import { checkArmed } from './resume'

const START = 1_800_000_000_000
const RESET = START + 60_000
let now = START
Date.now = () => now

const acks: unknown[][] = []
const continued: unknown[][] = []
const prompts: unknown[][] = []
const switched: unknown[][] = []
let reads = 0
let answer: () => Promise<QuotaReadings>
let result: () => Promise<ContinueResult>
Object.assign(globalThis, { window: { api: {
  quota: { read: () => { reads++; return answer() }, saveSettings: () => {} },
  accounts: {
    acknowledge: (...args: unknown[]) => { acks.push(args) },
    continuePane: (...args: unknown[]) => { continued.push(args); return result() },
    switchPane: async (...args: unknown[]) => { switched.push(args); return { ok: true, resumed: true, note: '' } }
  },
  pty: { sendPrompt: (...args: unknown[]) => prompts.push(args) },
  store: { checkpoint: async () => {} }
} } })

const reading = (id: string, used: number, resetsAt: number | null, extra: Partial<CodexAccountQuota> = {}): CodexAccountQuota => ({
  agent: 'codex', fiveHour: { usedPercent: used, resetsAt }, weekly: { usedPercent: 10, resetsAt: START + 500_000_000 },
  source: 'codex-live', observedAt: now, stale: false, rejected: used >= 100, ...extra, account: { id, label: id }
})
const quota = (...codexAccounts: CodexAccountQuota[]): QuotaReadings => {
  const none: AgentQuota = { agent: 'claude', fiveHour: null, weekly: null, source: 'unknown', observedAt: null, stale: false, rejected: false }
  return { claude: none, codex: codexAccounts[0], codexAccounts, antigravity: { ...none, agent: 'antigravity' } }
}
const flush = async (): Promise<void> => { for (let i = 0; i < 12; i++) await new Promise((r) => setImmediate(r)) }
/** What the mounted watcher does: look once a second. */
const tick = async (ms = 1000): Promise<void> => { now += ms; checkArmed(); await flush() }
const banner = (paneId = 'p'): LimitBanner | undefined => useAccounts.getState().banners.find((b) => b.paneId === paneId)
const status = (id: string, s: AgentStatus): void => useStore.getState().setStatus(id, s)
const event = (paneId = 'p', extra: Partial<LimitEvent> = {}): LimitEvent =>
  ({ paneId, waitId: paneId + '-' + (extra.at ?? START), agent: 'codex', accountId: 'a', resetsAt: RESET, message: 'limit', at: START, ...extra })
const arm = (paneId = 'p', extra: Partial<LimitEvent> = {}): void => {
  useAccounts.getState().addLimit(event(paneId, extra))
  useAccounts.getState().arm(paneId)
}

beforeEach(() => {
  now = START
  reads = 0
  for (const list of [acks, continued, prompts, switched]) list.length = 0
  answer = async () => quota(reading('a', 5, RESET + 18_000_000), reading('b', 5, RESET + 18_000_000))
  result = async () => 'sent'
  const w: Workspace = { id: 'w', name: 'w', path: '.', tasks: [], layout: null, autoArrange: true,
    panes: [{ id: 'p', agent: 'codex', accountId: 'a' }, { id: 'q', agent: 'codex', accountId: 'a' }] }
  useStore.setState({ workspaces: [w], activeWorkspaceId: 'w', loaded: true, statuses: { p: 'idle', q: 'idle' } })
  useAccounts.setState({ banners: [], notices: [], snapshot: null })
  useQuota.setState({ settings: DEFAULT_QUOTA_SETTINGS, settingsLoaded: true, resetWaits: [], checkedAt: null, paneHits: {}, failedRead: undefined, providerRetries: {}, blocked: {}, codexLimitHits: {}, limitHits: {}, readError: undefined,
    // As the app knows it before the reset: used up, and the window ends then.
    readings: quota(reading('a', 100, RESET), reading('b', 20, RESET)) })
})

test('an armed pane continues once, on a reading taken after its reset', async () => {
  arm()
  await tick(30_000)
  assert.equal(reads, 0, 'nothing to read before the reset')
  let release!: (r: QuotaReadings) => void
  answer = () => new Promise((done) => { release = done })
  await tick(31_000)
  assert.equal(reads, 1)
  assert.deepEqual(continued, [], 'the old reading only says that the reset time has passed')
  assert.match(banner()!.check!.note, /Checking/)
  await tick()
  assert.equal(reads, 1, 'one read at a time')
  release(quota(reading('a', 5, RESET + 18_000_000)))
  await flush()
  for (let i = 0; i < 5; i++) await tick()
  assert.deepEqual(continued, [['p', 'a', 'p-' + START, undefined]])
  assert.equal(banner(), undefined)
  assert.deepEqual(prompts, [], 'never typed past the checks in main')
})

test('a failed read keeps it waiting, says so and tries again ever later, at most every 5 minutes', async () => {
  arm()
  answer = async () => { throw new Error('offline') }
  now = RESET
  await tick()
  assert.deepEqual(continued, [])
  assert.match(banner()!.check!.note, /could not be read/i)
  const delays: number[] = []
  for (let i = 0; i < 8; i++) {
    const { retryAt } = banner()!.check!
    delays.push(retryAt - now)
    const before = reads
    await tick(retryAt - now - 1)
    assert.equal(reads, before)
    await tick(1)
    assert.equal(reads, before + 1)
  }
  assert.deepEqual(delays, [10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000, 300_000])
  answer = async () => quota(reading('a', 5, RESET + 18_000_000))
  await tick(300_000)
  await tick()
  assert.equal(continued.length, 1)
})

test('old, foreign, cached and signed-out readings do not count', async () => {
  arm()
  now = RESET + 1000
  for (const bad of [
    () => quota(reading('b', 5, null)),
    () => quota(reading('a', 5, null, { stale: true })),
    () => quota(reading('a', 5, null, { observedAt: RESET - 1 })),
    () => quota(reading('a', 5, null, { readStartedAt: RESET - 1 })),
    () => quota(reading('a', 5, null, { signedOut: true })),
    () => quota(reading('a', 5, null, { error: 'cached' })),
    () => quota({ ...reading('a', 5, null), fiveHour: null, weekly: null })
  ]) {
    answer = async () => bad()
    await tick(300_000)
    await tick()
    assert.deepEqual(continued, [])
    assert.equal(banner()!.phase, 'armed')
  }
})

test('a Claude pane on an account that is not in use says why its limits stay unknown', async () => {
  const accounts = ['a', 'b'].map((id) => ({ id, agent: 'claude' as const, label: id === 'b' ? 'Studio' : id, dir: '', isDefault: false }))
  useAccounts.setState({ snapshot: { claude: { agent: 'claude', supported: true, signInHint: '', activeId: 'b', accounts } } as unknown as AccountsSnapshot })
  arm('p', { agent: 'claude' })
  answer = async () => ({ ...quota(reading('a', 5, null)), claude: { ...reading('b', 5, null), agent: 'claude', account: undefined } })
  now = RESET
  await tick()
  await tick()
  assert.deepEqual(continued, [])
  assert.match(banner()!.check!.note, /Only the limits of Studio can be read/)
  useAccounts.setState((s) => ({ snapshot: { ...s.snapshot!, claude: { ...s.snapshot!.claude, activeId: 'a' } } }))
  await tick(300_000)
  await tick()
  assert.equal(continued.length, 1)
})

test('a limit that is still used up moves the wait to its own reset', async () => {
  arm()
  const later = RESET + 90_000_000
  answer = async () => quota(reading('a', 3, RESET + 18_000_000, { weekly: { usedPercent: 100, resetsAt: later }, rejected: true }))
  now = RESET
  await tick()
  await tick()
  assert.deepEqual(continued, [])
  assert.equal(banner()!.phase, 'armed')
  assert.equal(banner()!.resetsAt, later)
  const before = reads
  await tick(1_000_000)
  assert.equal(reads, before, 'no polling until then')
  answer = async () => quota(reading('a', 3, null, { weekly: { usedPercent: 0, resetsAt: null } }))
  now = later
  await tick()
  await tick()
  assert.equal(continued.length, 1)
})

test('a rejection without a reset time is checked again later', async () => {
  arm()
  answer = async () => quota(reading('a', 40, null, { rejected: true }))
  now = RESET
  await tick()
  await tick()
  assert.deepEqual(continued, [])
  assert.match(banner()!.check!.note, /still used up/i)
  assert.equal(banner()!.resetsAt, RESET)
})

test('sleep past the reset and a clock set back neither send early nor stop it for ever', async () => {
  arm()
  answer = async () => quota(reading('a', 0, now + 18_000_000))
  await tick(8 * 3_600_000)
  assert.equal(reads, 1)
  await tick()
  assert.equal(continued.length, 1)

  arm('q')
  answer = async () => { throw new Error('offline') }
  now = RESET + 3_600_000
  await tick()
  // The clock goes back by more than any delay: the next try is not hours away.
  now = RESET + 1000
  const before = reads
  answer = async () => quota(reading('a', 5, null))
  await tick()
  assert.equal(reads, before + 1)
  await tick()
  assert.equal(continued.length, 2)
  assert.equal(continued[1][0], 'q')
})

test('two banners share one read and each continues once, on its own account only', async () => {
  useStore.setState((s) => ({ workspaces: s.workspaces.map((w) => ({ ...w, panes: [...w.panes, { id: 'r', agent: 'codex', accountId: 'b' }] })), statuses: { ...s.statuses, r: 'idle' } }))
  arm('p')
  arm('q', { at: START + 1 })
  arm('r', { at: START + 2, accountId: 'b' })
  answer = async () => quota(reading('a', 5, null), reading('b', 100, null))
  now = RESET
  await tick()
  assert.equal(reads, 1)
  for (let i = 0; i < 4; i++) await tick()
  assert.deepEqual(continued, [['p', 'a', 'p-' + START, undefined], ['q', 'a', 'q-' + (START + 1), undefined]])
  assert.match(banner('r')!.check!.note, /still used up/i)
})

test('nothing is sent while the terminal works, waits for input or is starting; it goes on once it is idle', async () => {
  arm()
  now = RESET
  for (const s of ['working', 'waiting', 'starting'] as const) {
    status('p', s)
    await tick()
    await tick()
    assert.deepEqual(continued, [], s)
    assert.match(banner()!.check!.note, /terminal/i)
  }
  status('p', 'idle')
  await tick()
  assert.equal(continued.length, 1)
  arm('q')
  status('q', 'exited')
  await tick()
  assert.equal(banner('q')!.phase, 'limit')
  assert.match(banner('q')!.result!.note, /has ended/)
})

test('another pane hitting the next limit makes the others read again first', async () => {
  arm('p')
  arm('q')
  status('q', 'working')
  now = RESET
  await tick()
  await tick()
  assert.equal(continued.length, 1)
  // p went on and used the account up again.
  now += 5000
  useQuota.setState({ codexLimitHits: { a: now } })
  answer = async () => quota(reading('a', 100, RESET + 18_000_000))
  status('q', 'idle')
  await tick()
  await tick()
  assert.equal(continued.length, 1)
  assert.equal(banner('q')!.resetsAt, RESET + 18_000_000)
})

test('disarming, dismissing or another account during the read stops it', async () => {
  for (const change of [
    () => useAccounts.getState().updateBanner('p', { phase: 'limit' }),
    () => useAccounts.getState().dismiss('p'),
    () => useStore.getState().setPaneAccount('p', 'b')
  ]) {
    now = START
    continued.length = 0
    useAccounts.setState({ banners: [] })
    useStore.getState().setPaneAccount('p', 'a')
    useQuota.setState({ readings: quota(reading('a', 100, RESET)) })
    arm()
    let release!: (r: QuotaReadings) => void
    answer = () => new Promise((done) => { release = done })
    now = RESET
    await tick()
    change()
    release(quota(reading('a', 5, null), reading('b', 5, null)))
    await flush()
    await tick()
    await tick()
    assert.deepEqual(continued, [])
    assert.notEqual(banner()?.phase, 'armed')
  }
})

test('main refusing the message ends the wait with the reason, or keeps it when the terminal was only busy', async () => {
  arm()
  now = RESET
  result = async () => 'busy'
  await tick()
  await tick()
  assert.equal(continued.length > 0, true)
  assert.equal(banner()!.phase, 'armed')
  for (const [outcome, text] of [['changed', /new input/i], ['failed', /check the terminal/i], ['unready', /ready input/i]] as const) {
    continued.length = 0
    useAccounts.getState().arm('p')
    result = async () => outcome
    for (let i = 0; i < 4; i++) await tick()
    assert.equal(continued.length, 1, outcome)
    assert.equal(banner()!.phase, 'limit')
    assert.match(banner()!.result!.note, text)
  }
  continued.length = 0
  useAccounts.getState().arm('p')
  result = async () => { throw new Error('IPC closed') }
  for (let i = 0; i < 4; i++) await tick()
  assert.equal(continued.length, 1)
  assert.equal(banner()!.phase, 'limit')
})

test('the same limit reported again keeps the wait; a limit after new input asks the user again', () => {
  arm()
  useAccounts.getState().addLimit(event())
  assert.equal(banner()!.phase, 'armed')
  useAccounts.getState().addLimit(event('p', { at: START + 5000 }))
  assert.equal(banner()!.phase, 'limit')
  assert.equal(banner()!.at, START + 5000)
})

test('Resume still sends at once, without a reading', () => {
  arm()
  useAccounts.getState().resume('p')
  assert.deepEqual(prompts, [['p', 'continue']])
  assert.equal(banner(), undefined)
  assert.equal(reads, 0)
})

test('automatic switching passes over a backup known to be used up and keeps the order otherwise', async () => {
  const accounts = ['a', 'b', 'c'].map((id) => ({ id, agent: 'codex' as const, label: id, dir: '', isDefault: false }))
  const hit = async (readings: QuotaReadings | null, hits: Record<string, number> = {}): Promise<unknown> => {
    switched.length = 0
    useAccounts.setState({ banners: [], snapshot: { codex: { agent: 'codex', supported: true, signInHint: '', activeId: 'a', accounts } } as unknown as AccountsSnapshot })
    useStore.setState((s) => ({ workspaces: s.workspaces.map((w) => ({ ...w, panes: [{ id: 'p', agent: 'codex', accountId: 'a', fallback: { order: ['b', 'c'], automatic: true } }] })) }))
    useQuota.setState({ readings, codexLimitHits: hits })
    useAccounts.getState().addLimit(event())
    await flush()
    return switched[0]?.[1]
  }
  const later = START + 100_000
  assert.equal(await hit(quota(reading('a', 100, RESET), reading('b', 100, later), reading('c', 20, later))), 'c')
  assert.equal(await hit(quota(reading('a', 100, RESET), reading('b', 99, later), reading('c', 1, later))), 'b', 'the order is the user\'s, not the most headroom')
  assert.equal(await hit(null), 'b', 'nothing known')
  assert.equal(await hit(quota(reading('b', 100, null, { rejected: false }), reading('c', 1, later))), 'c', 'fresh full window without a reset')
  assert.equal(await hit(quota(reading('a', 100, RESET))), 'b', 'no reading of b')
  assert.equal(await hit(null, { b: START - 500 }), 'c', 'no reading, but a pane on it just reported its limit')
  assert.equal(await hit(quota(reading('b', 100, START - 1), reading('c', 1, later))), 'b', 'its window was reset since')
  assert.equal(await hit(quota(reading('b', 100, later, { stale: true }), reading('c', 1, later))), 'c', 'an old reading of a window that has not ended still holds')
  assert.equal(await hit(quota(reading('b', 20, later, { observedAt: START - 1000 }), reading('c', 1, later)), { b: START - 500 }), 'c', 'a pane on it just reported its limit')
  assert.equal(await hit(quota(reading('b', 100, later), reading('c', 100, later))), undefined)
  assert.equal(banner()!.phase, 'limit')
})

test('Dismiss during an automatic account switch cancels it', () => {
  useAccounts.getState().addLimit(event())
  useAccounts.getState().updateBanner('p', { phase: 'switching' })
  useAccounts.getState().dismiss('p', event().waitId)
  assert.deepEqual(acks, [['p', event().waitId]])
  assert.equal(banner(), undefined)
})

test('a read already in progress at reset cannot release an armed pane', async () => {
  arm()
  const pending: ((r: QuotaReadings) => void)[] = []
  answer = () => new Promise((done) => pending.push(done))
  now = RESET - 1
  void refresh(true)
  await tick(2)
  pending.shift()!(quota(reading('a', 5, null)))
  await flush()
  const premature = continued.length
  pending.shift()!(quota(reading('a', 100, RESET + 90000)))
  await flush()
  assert.equal(premature, 0)
  assert.equal(banner()?.resetsAt, RESET + 90000)
  assert.equal(reads, 2)
})

test('a weekly answer alone cannot clear the five-hour limit, but reserve does not block resuming', async () => {
  arm()
  answer = async () => quota(reading('a', 5, null, { fiveHour: null }))
  await tick(61_000)
  assert.deepEqual(continued, [])
  assert.match(banner()!.check!.note, /could not/)
  answer = async () => quota(reading('a', 99, null))
  await tick(10_000)
  assert.equal(continued.length, 1)
})

test('a pending Cancel auto-resume click still cancels once the paste has started', async () => {
  arm()
  let finish!: (result: ContinueResult) => void
  result = () => new Promise((done) => { finish = done })
  await tick(61_000)
  const id = banner()!.waitId
  useAccounts.getState().disarm('p', id)
  finish('changed')
  await flush()
  assert.deepEqual(acks, [['p', id]])
  assert.equal(banner()?.phase, 'limit')
})

test('dismiss notifies main until Enter and reports a send that already committed', async () => {
  arm()
  let finish!: (result: ContinueResult) => void
  result = () => new Promise((done) => { finish = done })
  await tick(61_000)
  const id = banner()!.waitId
  useAccounts.getState().dismiss('p')
  finish('sent')
  await flush()
  assert.deepEqual(acks, [['p', id]])
  assert.match(useAccounts.getState().notices[0]?.body ?? '', /already sent/i)
})

for (const dismiss of [true, false]) {
  test('late completion keeps the new wait on the same pane, dismissed=' + dismiss, async () => {
    arm()
    let finish!: (result: ContinueResult) => void
    result = () => new Promise((done) => { finish = done })
    await tick(61_000)
    if (dismiss) useAccounts.getState().dismiss('p')
    useAccounts.getState().addLimit(event('p', { waitId: 'another' }))
    finish('sent')
    await flush()
    assert.equal(banner()?.waitId, 'another')
    if (dismiss) assert.match(useAccounts.getState().notices[0]?.body ?? '', /already sent/i)
  })
}

test('a clock rollback after a newer limit still allows a fresh later request', async () => {
  arm()
  now = RESET
  useQuota.setState({ codexLimitHits: { a: now + 3600_000 }, paneHits: { '["codex","a"]': { at: now + 3600_000, revision: 0 } } })
  await tick()
  assert.equal(continued.length, 1)
})

test('a full weekly window seen by a background poll survives a partial reply before its reset', async () => {
  arm()
  const later = RESET + 60_000
  answer = async () => quota(reading('a', 5, null, { weekly: { usedPercent: 100, resetsAt: later } }))
  await refresh(true)
  answer = async () => quota(reading('a', 5, null, { weekly: null }))
  await refresh(true)
  await tick(61_000)
  assert.equal(continued.length, 0)
  await tick(61_000)
  assert.equal(continued.length, 0)
  assert.match(banner()!.check!.note, /weekly/i)
  answer = async () => quota(reading('a', 5, null))
  await tick(300_000)
  assert.equal(continued.length, 1)
})

for (const message of ['Usage limit reached.', "You've hit your limit · resets 7pm", 'Weekly limit reached']) {
  test('an incomplete first reading cannot release ' + message, async () => {
    useQuota.setState({ readings: null })
    arm('p', { message })
    answer = async () => quota(reading('a', 5, null, { weekly: null }))
    await tick(61_000)
    assert.equal(continued.length, 0)
    assert.match(banner()!.check!.note, /weekly/i)
    answer = async () => quota(reading('a', 5, null, { fiveHour: message.startsWith('Weekly') ? null : { usedPercent: 5, resetsAt: null } }))
    await tick(10_000)
    assert.equal(continued.length, 1)
  })
}

test('a backup with a known full window stays unavailable through partial reads until its reset', async () => {
  answer = async () => quota(reading('b', 100, RESET))
  await refresh(true)
  answer = async () => quota(reading('b', 5, null, { fiveHour: null }))
  await refresh(true)
  assert.equal(accountUsedUp(useQuota.getState(), 'codex', 'b', RESET - 1), true)
  assert.equal(accountUsedUp(useQuota.getState(), 'codex', 'b', RESET), false)
})

test('a pre-reset background reading cannot erase a full window even if it returns after reset', async () => {
  arm()
  const later = RESET + 10_000
  answer = async () => quota(reading('a', 50, null, { weekly: { usedPercent: 100, resetsAt: later } }))
  await refresh(true)
  now = later + 1
  answer = async () => quota(reading('a', 50, null, { readStartedAt: later - 1 }))
  await refresh(true)
  answer = async () => quota(reading('a', 50, null, { weekly: null }))
  await tick()
  assert.equal(continued.length, 0)
  assert.match(banner()!.check!.note, /weekly/i)
  answer = async () => quota(reading('a', 50, null))
  await tick(10_000)
  assert.equal(continued.length, 1)
})

test('a newly discovered reset does not inherit a different reset failure in the same millisecond', async () => {
  now = RESET
  useQuota.setState({ readings: quota(reading('a', 100, RESET - 1)) })
  answer = async () => { throw new Error('offline') }
  checkResets(now)
  await flush()
  assert.equal(reads, 1)
  useQuota.setState({ readings: quota(reading('a', 100, RESET)) })
  checkResets(now)
  await flush()
  assert.equal(reads, 2)
  checkResets(now)
  await flush()
  assert.equal(reads, 2, 'the same reset shares the retry')
})

test('a skipped provider cannot regain freshness from a simultaneous poll of another provider', async () => {
  arm()
  now = RESET
  answer = async () => quota(reading('a', 5, null), reading('b', 5, null, { error: 'offline' }))
  await refresh(true)
  requireFresh('codex', 'a', 2)
  await refresh(true, true)
  await tick()
  assert.equal(continued.length, 0)
  clearLimitHit('codex', 'a')
  assert.equal(hitEpoch('codex', 'a'), 2, 'clearing a dispatch flag must preserve the wait generation')
  await refresh(true)
  await tick()
  assert.deepEqual(continued, [['p', 'a', 'p-' + START, 2]])
})

test('a newer account hit during submission returns the wait to a fresh check', async () => {
  arm()
  result = async () => 'recheck'
  await tick(61_000)
  assert.equal(banner()?.phase, 'armed')
  assert.match(banner()!.check!.note, /limit/i)
  result = async () => 'sent'
  await tick()
  assert.equal(reads, 2)
  assert.equal(continued.length, 2)
  assert.equal(banner(), undefined)
})

test('a second pane’s weekly report blocks the whole account through partial answers', async () => {
  arm('p', { message: 'Session limit reached' })
  const later = RESET + 60_000
  useAccounts.getState().addLimit(event('q', { message: 'Weekly limit reached', resetsAt: later }))
  useAccounts.getState().dismiss('q')
  await tick(61_000)
  assert.equal(continued.length, 0, 'even a complete answer before the weekly reset cannot release it')
  answer = async () => quota(reading('a', 5, null, { weekly: null }))
  await tick(61_000)
  assert.equal(continued.length, 0)
  assert.match(banner()!.check!.note, /weekly/i)
  answer = async () => quota(reading('a', 5, null, { fiveHour: null }))
  await tick(300_000)
  assert.equal(continued.length, 1, 'each window was verified after its own reset')
})

test('a model limit cannot be cleared by ordinary session and weekly readings', async () => {
  arm('p', { agent: 'claude', message: "You've hit your Opus limit · resets 7pm" })
  answer = async () => ({ ...quota(reading('a', 5, null)), claude: { ...reading('a', 5, null), agent: 'claude' } })
  await tick(61_000)
  assert.equal(continued.length, 0)
  assert.match(banner()!.check!.note, /Opus.*cannot be read.*Continue now/i)
  useAccounts.getState().resume('p')
  assert.deepEqual(prompts, [['p', 'continue']])
})

test('a partial answer neither forgets nor renews an undated full backup window', async () => {
  answer = async () => quota(reading('b', 100, null))
  await refresh(true)
  now += 30_000
  answer = async () => quota(reading('b', 5, null, { fiveHour: null }))
  await refresh(true)
  assert.equal(accountUsedUp(useQuota.getState(), 'codex', 'b', START + 3599999), true)
  assert.equal(accountUsedUp(useQuota.getState(), 'codex', 'b', START + 3600000), false)
})

test('an undated exhaustion does not end with an older reset time', async () => {
  answer = async () => quota(reading('b', 100, START + 40_000))
  await refresh(true)
  now += 30_000
  answer = async () => quota(reading('b', 100, null))
  await refresh(true)
  now += 10_001
  answer = async () => quota(reading('b', 5, null, { fiveHour: null }))
  await refresh(true)
  assert.equal(accountUsedUp(useQuota.getState(), 'codex', 'b', now), true)
  assert.equal(accountUsedUp(useQuota.getState(), 'codex', 'b', START + 30_000 + 3600000), false)
})

test('undated rejection and full windows expire for backup selection after one hour', () => {
  for (const used of [5, 100]) {
    const state = { ...useQuota.getState(), readings: quota(reading('b', used, null, { rejected: true })) }
    assert.equal(accountUsedUp(state, 'codex', 'b', START + 3599999), true)
    assert.equal(accountUsedUp(state, 'codex', 'b', START + 3600000), false)
  }
})

test('unattributed and per-account hits invalidate earlier evidence, and polls respect the banner retry', async (t) => {
  let poll!: () => void
  let hit!: (agent: 'claude', accountId?: string) => void
  t.mock.method(globalThis, 'setInterval', (fn: () => void) => { poll = fn })
  Object.assign(window, { addEventListener: () => {} })
  Object.assign(globalThis, { document: { addEventListener: () => {} } })
  Object.assign(window.api.accounts, { onChange: () => {} })
  Object.assign(window.api.quota, { loadSettings: async () => ({}), onLimitHit: (fn: typeof hit) => { hit = fn } })
  useQuota.setState({ readings: null, checkedAt: null })
  answer = async () => { throw new Error('offline') }
  startQuota()
  await flush()
  arm()
  now = RESET
  for (let i = 0; i <= 60; i++) {
    if (i % 5 === 0) { poll(); await flush() }
    await tick()
  }
  const attempts = reads
  await refresh(true)
  assert.equal(reads, attempts + 1)
  useAccounts.getState().dismiss('p')
  arm('q', { agent: 'claude' })
  status('q', 'working')
  answer = async () => ({ ...quota(reading('a', 5, null)), claude: { ...reading('a', 5, null), agent: 'claude' } })
  await refresh(true)
  await tick()
  hit('claude', 'a')
  hit('claude', 'b')
  const used = accountUsedUp(useQuota.getState(), 'claude', 'a', now)
  await tick()
  await refresh(true)
  await tick()
  hit('claude')
  status('q', 'idle')
  answer = async () => { throw new Error('still offline') }
  await tick()
  assert.deepEqual({ attempts, used, sends: continued.length }, { attempts: 4, used: true, sends: 0 })

  useAccounts.getState().dismiss('q')
  let codex = 0
  let claude = 0
  useQuota.setState({ viewOpen: true, resetWaits: [] })
  Object.assign(window.api.quota, { read: async (opts: { skip?: string[] }) => {
    if (!opts.skip?.includes('codex')) codex++
    if (!opts.skip?.includes('claude')) claude++
    return quota(reading('a', 5, null, { error: 'offline' }))
  } })
  await refresh(true)
  arm()
  for (let i = 0; i < 149; i++) {
    if (i % 5 === 0) { poll(); await flush() }
    await tick()
  }
  assert.equal(codex, 4, 'only the initial read and retries at 10, 30 and 70 seconds have run')
  assert.equal(banner()?.check?.retryAt, now + 1000)
  assert.ok(claude > codex, 'healthy providers still poll at 60 seconds during the 80s retry')
  await refresh(true)
  assert.equal(codex, 5, 'explicit refresh bypasses the deadline')
})

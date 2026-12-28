import { ipcMain } from 'electron'
import { randomUUID } from 'crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { rm } from 'fs/promises'
import { homedir } from 'os'
import { join, resolve, sep } from 'path'
import {
  ACCOUNT_AGENTS,
  DEFAULT_ACCOUNT_ID,
  type Account,
  type AccountAgent,
  type AccountsSnapshot,
  type AgentAccounts,
  type ContinueResult,
  type LimitEvent,
  type SwitchResult
} from '@shared/features/accounts'
import { AGENT_PRESETS, type AgentKind } from '@shared/types'
import type { MainContext } from '../context'
import { resumeArgsFor } from '../agents'
import { setAgentEnvProvider } from '../env'
import { codexContinuationOutput, detectLimit, terminalText } from './accounts-limits'
import { inheritCodexYolo } from './codex-account-config'
import {
  codexResetFromRollout,
  codexContinued,
  codexLimitTurn,
  copySession,
  findClaudeSession,
  findCodexSession,
  type FoundSession
} from './accounts-sessions'
import { findPaneCodexSession, savedSession } from './sessions'

/*
 * Test hooks, never set in normal use:
 *  WSA_ACCOUNTS_TEST_HOME   folder standing in for the user's home, so the Default accounts are
 *                           <it>/.claude and <it>/.codex instead of the real ones.
 *  WSA_ACCOUNTS_TEST_AGENT  "claude" | "codex": shell panes are treated as that agent (limit
 *                           detection, session lookup, env) and a switch restarts the shell and
 *                           prints the command it would have run instead of starting the CLI.
 */
const TEST_HOME = process.env.WSA_ACCOUNTS_TEST_HOME
const TEST_AGENT = ACCOUNT_AGENTS.find((a) => a !== 'antigravity' && a === process.env.WSA_ACCOUNTS_TEST_AGENT)

interface AgentSpec {
  /** Variable that points the CLI at another config folder; absent when the CLI has none. */
  envVar?: string
  defaultDir: () => string
  signInHint: string
  unsupportedReason?: string
}

// Variable names verified against the installed CLIs (Claude Code 2.1.x reads CLAUDE_CONFIG_DIR
// for its whole config, .claude.json and credentials included; Codex 0.162 reads CODEX_HOME).
const SPECS: Record<AccountAgent, AgentSpec> = {
  claude: {
    envVar: 'CLAUDE_CONFIG_DIR',
    defaultDir: () => (TEST_HOME ? join(TEST_HOME, '.claude') : process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')),
    signInHint: 'Claude Code walks you through signing in there. If it opens straight to a prompt, run /login.'
  },
  codex: {
    envVar: 'CODEX_HOME',
    defaultDir: () => (TEST_HOME ? join(TEST_HOME, '.codex') : process.env.CODEX_HOME || join(homedir(), '.codex')),
    signInHint: 'Codex opens its sign-in screen there. Choose "Sign in with ChatGPT" and finish in the browser.'
  },
  antigravity: {
    defaultDir: () => join(TEST_HOME ?? homedir(), '.gemini', 'antigravity-cli'),
    signInHint: '',
    unsupportedReason:
      'Antigravity has no verified way to use a separate config folder, so it always runs on your normal sign-in.'
  }
}

interface StoredAccount {
  id: string
  agent: AccountAgent
  label: string
  createdAt: number
}

interface Stored {
  accounts: StoredAccount[]
  active: Partial<Record<AccountAgent, string>>
  rotation: Record<string, boolean>
}

/** What we know about an agent pane's current process. */
interface PaneState {
  wait?: { id: string; input: number; turn: number; claimed: boolean; epoch: number }
  reportedTurn?: number
  failedTurn?: string
  textTurn?: number
  checking?: boolean
  reportedSubmit?: number
  agent: AccountAgent
  accountId: string
  cwd: string
  startedAt: number
  /** Recent raw output, so messages and ANSI sequences split across chunks are still seen. */
  text: string
  /** Limit messages are ignored until then (just reported, acknowledged, or a resumed session replaying old ones). */
  quietUntil: number
  pending: NodeJS.Timeout | null
}

const TEXT_LIMIT = 3000
/** After a report, a repaint of the same message is not a new limit. */
const REPORTED_QUIET_MS = 10 * 60_000
const ACK_QUIET_MS = 20_000
/** A resumed session replays its transcript, old limit messages included. */
const RESPAWN_QUIET_MS = 30_000
/** Lets the rest of a message (its reset time) arrive before reporting it. */
const SETTLE_MS = 400

export function register(ctx: MainContext): () => AccountsSnapshot {
  const file = ctx.dataFile('accounts.json')
  const dirOf = (id: string): string => ctx.dataFile(join('accounts', id))
  let stored: Stored = load(file)
  let saved = JSON.stringify(stored)
  const panes = new Map<string, PaneState>()
  const hits = new Map<string, number>()
  const keyOf = (state: PaneState): string => state.agent + ':' + state.accountId
  /** Panes that change accounts, each with the wait that asked for it. Dismiss takes the wait away. */
  const switching = new Map<string, string | undefined>()
  const removing = new Set<string>()

  const save = (): void => {
    const next = JSON.stringify(stored, null, 2)
    try {
      writeFileSync(`${file}.tmp`, next)
      renameSync(`${file}.tmp`, file)
      saved = next
    } catch (err) {
      stored = JSON.parse(saved) as Stored
      throw err
    }
  }

  const accountsOf = (agent: AccountAgent): Account[] => [
    { id: DEFAULT_ACCOUNT_ID, agent, label: 'Default', dir: SPECS[agent].defaultDir(), isDefault: true },
    ...stored.accounts
      .filter((a) => a.agent === agent)
      .map((a) => ({ id: a.id, agent, label: a.label, dir: dirOf(a.id), isDefault: false }))
  ].map((account) => agent === 'codex' ? {
    ...account,
    // File storage can be detected locally. Users can also include a keyring-backed sign-in.
    inRotation: stored.rotation[account.id] ?? existsSync(join(account.dir, 'auth.json'))
  } : account)

  /** An account by id; the Default id needs the agent kind, every agent has one. */
  const find = (id: string, agent: AccountAgent): Account | undefined => accountsOf(agent).find((a) => a.id === id)

  const activeOf = (agent: AccountAgent): Account => {
    const id = stored.active[agent]
    return (id && find(id, agent)) || accountsOf(agent)[0]
  }

  const snapshot = (): AccountsSnapshot => {
    const entry = (agent: AccountAgent): AgentAccounts => ({
      agent,
      supported: !!SPECS[agent].envVar,
      unsupportedReason: SPECS[agent].unsupportedReason,
      envVar: SPECS[agent].envVar,
      signInHint: SPECS[agent].signInHint,
      accounts: accountsOf(agent),
      activeId: activeOf(agent).id
    })
    return { claude: entry('claude'), codex: entry('codex'), antigravity: entry('antigravity') }
  }

  const changed = (): void => {
    save()
    ctx.send('accounts:changed', snapshot())
  }

  const setActive = (agent: AccountAgent, id: string): void => {
    if (!ACCOUNT_AGENTS.includes(agent)) throw new Error('Unknown agent')
    if (!find(id, agent)) throw new Error('No such account')
    if (removing.has(id)) throw new Error('This account is being removed')
    stored.active[agent] = id
    changed()
  }

  /** Agent kind a pane's process counts as for accounts, if any. */
  const accountAgent = (kind: AgentKind): AccountAgent | undefined =>
    kind === 'shell' ? TEST_AGENT : ACCOUNT_AGENTS.find((a) => a === kind && SPECS[a].envVar)

  setAgentEnvProvider((kind) => {
    const agent = accountAgent(kind)
    if (!agent) return {}
    const account = activeOf(agent)
    const envVar = SPECS[agent].envVar
    return account.isDefault || !envVar ? {} : { [envVar]: account.dir }
  })

  ctx.ptys.setAccountProvider(({ id, agent: kind, accountId }) => {
    const agent = accountAgent(kind)
    const envVar = agent && SPECS[agent].envVar
    if (!agent || !envVar) return undefined
    const available = accountsOf(agent).filter((account) => !removing.has(account.id))
    const preferred = available.find((account) => account.id === stored.active[agent]) ?? available[0]
    let selected = available.find((account) => account.id === accountId)
    if (!selected && agent === 'codex') {
      const session = savedSession(id)
      if (session?.agent === 'codex') {
        // Recover the selected profile if its session was saved before the workspace update.
        // Old records without a config folder still launch on the previously preferred profile.
        selected = available.find((account) => account.dir === session.configDir) ?? preferred
      } else {
        const counts = new Map<string, number>()
        for (const [paneId, state] of panes) {
          if (state.agent === agent && ctx.ptys.info(paneId))
            counts.set(state.accountId, (counts.get(state.accountId) ?? 0) + 1)
        }
        selected = available.filter((account) => account.inRotation).sort((a, b) =>
          (counts.get(a.id) ?? 0) - (counts.get(b.id) ?? 0) || Number(b === preferred) - Number(a === preferred)
        )[0]
      }
    }
    const account = selected ?? preferred
    if (agent === 'codex' && !account.isDefault) {
      try { inheritCodexYolo(SPECS.codex.defaultDir(), account.dir) }
      catch (error) { console.warn('Could not inherit the default Codex permissions', error) }
    }
    return { id: account.id, env: { [envVar]: account.dir } }
  })

  const paneState = (id: string): PaneState | undefined => {
    const known = panes.get(id)
    if (known) return known
    const info = ctx.ptys.info(id)
    const agent = info && accountAgent(info.agent)
    const accountId = ctx.ptys.accountId(id)
    if (!info || !agent || !accountId) return undefined
    const state: PaneState = {
      agent,
      accountId,
      cwd: info.cwd,
      startedAt: info.startedAt,
      text: '',
      // The startup transcript can include failures from a different account.
      quietUntil: info.resumed ? Date.now() + RESPAWN_QUIET_MS : 0,
      reportedTurn: info.resumed ? 0 : undefined,
      pending: null
    }
    panes.set(id, state)
    return state
  }

  ctx.ptys.addStartListener((id) => {
    const previous = panes.get(id)
    if (previous?.pending) clearTimeout(previous.pending)
    panes.delete(id)
    paneState(id)
  })

  const findSession = (paneId: string, state: PaneState, account: Account): Promise<FoundSession | null> =>
    state.agent === 'claude'
      ? findClaudeSession(account.dir, state.cwd, state.startedAt,
          ctx.ptys.info(paneId)?.agent === 'shell' ? undefined : savedSession(paneId)?.sessionId ?? '')
      : state.agent === 'codex'
        ? ctx.ptys.info(paneId)?.agent === 'shell'
          ? findCodexSession(account.dir, state.cwd, state.startedAt)
          : findPaneCodexSession(paneId, account.dir)
        : Promise.resolve(null)

  const schedule = (id: string, state: PaneState): void => {
    const input = ctx.ptys.inputVersion(id)
    const turn = ctx.ptys.turn(id)
    if (input === undefined || turn === undefined) return
    state.textTurn = turn
    state.pending = setTimeout(() => void report(id, state, input, turn), SETTLE_MS)
  }

  const report = async (paneId: string, state: PaneState, input: number, turnNumber: number): Promise<void> => {
    state.pending = null
    if (panes.get(paneId) !== state || ctx.ptys.turn(paneId) !== turnNumber) return
    const hit = detectLimit(state.agent, terminalText(state.text))
    if (!hit) return
    state.text = ''
    const submitted = ctx.ptys.lastSubmission(paneId)
    let resetsAt = hit.resetsAt
    if (state.agent === 'codex' && ctx.ptys.info(paneId)?.agent === 'codex') {
      state.checking = true
      try {
        const account = find(state.accountId, state.agent)
        if (!account) return
        const session = await findSession(paneId, state, account).catch(() => null)
        if (!session) return
        // The CLI can print the failure just before flushing task_complete.
        const since = Math.max(state.startedAt, submitted)
        let turn: string | null = null
        for (const delay of [0, 350, 850, 1400]) {
          if (delay) await new Promise((resolve) => setTimeout(resolve, delay))
          if (panes.get(paneId) !== state || ctx.ptys.turn(paneId) !== turnNumber) return
          turn = await codexLimitTurn(session.file, since).catch(() => null)
          if (turn) break
        }
        if (!turn || turn === state.failedTurn) return
        resetsAt ??= await codexResetFromRollout(session.file).catch(() => undefined)
        if (await codexLimitTurn(session.file, since).catch(() => null) !== turn) return
        if (state.textTurn === turnNumber) state.failedTurn = turn
      } finally {
        if (state.textTurn === turnNumber) {
          state.checking = false
          if (panes.get(paneId) === state && ctx.ptys.turn(paneId) === turnNumber && detectLimit(state.agent, terminalText(state.text))) {
            schedule(paneId, state)
          }
        }
      }
    }
    if (panes.get(paneId) !== state || !ctx.ptys.info(paneId) || ctx.ptys.turn(paneId) !== turnNumber) return
    state.quietUntil = Date.now() + REPORTED_QUIET_MS
    if (state.reportedTurn === turnNumber && state.wait) return
    state.reportedSubmit = submitted
    state.reportedTurn = turnNumber
    const epoch = (hits.get(keyOf(state)) ?? 0) + 1
    hits.set(keyOf(state), epoch)
    state.wait = { id: randomUUID(), input, turn: turnNumber, claimed: false, epoch }
    const event: LimitEvent = {
      waitId: state.wait.id,
      paneId,
      agent: state.agent,
      accountId: state.accountId,
      resetsAt,
      message: hit.message.slice(0, 200),
      at: Date.now()
    }
    ctx.send('quota:limit-hit', state.agent, state.accountId, epoch)
    ctx.send('accounts:limit', event)
  }

  ctx.ptys.addOutputListener((id, data) => {
    const state = paneState(id)
    if (!state) return
    const turn = ctx.ptys.turn(id)
    if (state.textTurn !== turn) {
      if (state.pending) clearTimeout(state.pending)
      state.pending = null
      state.checking = false
      state.text = ''
      state.textTurn = turn
    }
    if (Date.now() < state.quietUntil && (state.reportedTurn === undefined || turn === state.reportedTurn)) return
    // Keep raw chunks so an ANSI sequence split between two writes is stripped correctly.
    state.text = (state.text + data).slice(-TEXT_LIMIT)
    const text = terminalText(state.text)
    if (state.pending || state.checking) return
    // Cheap check first; the full patterns only run when a limit word showed up.
    if (!/limit|credits|budget/i.test(text)) return
    if (!detectLimit(state.agent, text)) return
    schedule(id, state)
  })

  // Forget panes whose process is gone (closed panes; a restarted pane gets a new id).
  setInterval(() => {
    for (const [id, state] of panes) if (!ctx.ptys.info(id)) {
      if (state.pending) clearTimeout(state.pending)
      panes.delete(id)
    }
  }, 60_000).unref()

  const ownsWait = (id: string, state: PaneState, waitId: string): boolean =>
    panes.get(id) === state && !!state.wait && state.wait.id === waitId &&
    ctx.ptys.accountId(id) === state.accountId && ctx.ptys.inputVersion(id) === state.wait.input &&
    ctx.ptys.turn(id) === state.wait.turn

  const switchPane = async (paneId: string, accountId: string, waitId?: string): Promise<SwitchResult> => {
    const state = paneState(paneId)
    if (!state) return { ok: false, resumed: false, note: "This pane isn't running an agent that has accounts." }
    const target = find(accountId, state.agent)
    if (!target) return { ok: false, resumed: false, note: 'That account no longer exists.' }
    if (removing.has(accountId)) return { ok: false, resumed: false, note: 'That account is being removed.' }
    const authorized = (): boolean => waitId === undefined || (ownsWait(paneId, state, waitId) &&
      !state.wait?.claimed && state.accountId !== accountId && ctx.ptys.status(paneId) !== 'waiting')
    const sameFailedTurn = async (saved: FoundSession): Promise<boolean> => {
      if (waitId === undefined || state.agent !== 'codex' || ctx.ptys.info(paneId)?.agent === 'shell') return true
      return !!state.failedTurn && await codexLimitTurn(saved.file, Math.max(state.startedAt, state.reportedSubmit ?? 0)) === state.failedTurn
    }
    const cancelled = { ok: false, resumed: false, note: 'The terminal or its usage limit changed. Choose an account manually.' }
    if (!authorized()) return cancelled
    const source = find(state.accountId, state.agent) ?? accountsOf(state.agent)[0]

    let session: FoundSession | null = null
    let copiedFile: string | undefined
    try {
      session = await findSession(paneId, state, source)
      if (!authorized() || panes.get(paneId) !== state) return cancelled
      if (!session && waitId !== undefined)
        return { ok: false, resumed: false, note: 'No saved session found. Automatic switching stopped.' }
      if (session) {
        if (!await sameFailedTurn(session) || !authorized()) return cancelled
        copiedFile = await copySession(session, source.dir, target.dir)
        if (!await sameFailedTurn(session)) return cancelled
      }
    } catch (err) {
      return { ok: false, resumed: false, note: `Could not copy the session: ${(err as Error).message}. The pane was left running.` }
    }
    if (panes.get(paneId) !== state || !ctx.ptys.info(paneId))
      return { ok: false, resumed: false, note: 'The pane closed or restarted while finding its session.' }
    if (!authorized()) return cancelled
    if (waitId === undefined && state.agent === 'claude') setActive(state.agent, target.id)

    const label = AGENT_PRESETS[state.agent].label
    const args = session ? resumeArgsFor(state.agent, session.sessionId)
      : state.agent === 'claude' ? ['--session-id', randomUUID()] : []
    const banner = `\r\n\x1b[2m── ${label} continues on account "${target.label}" ──\x1b[0m\r\n`
    ctx.send('pty:data', paneId, banner)
    const info = ctx.ptys.info(paneId)
    const nativeContinue = !!session && waitId !== undefined && info?.agent === 'codex'
    if (state.pending) clearTimeout(state.pending)
    let restarted: boolean
    if (info?.agent === 'shell' && TEST_AGENT) {
      restarted = ctx.ptys.respawn(paneId, [], undefined, target.id)
      const envVar = SPECS[state.agent].envVar
      const command = [AGENT_PRESETS[state.agent].command, ...args].join(' ')
      ctx.send('pty:data', paneId, `\x1b[33m[test] would run: ${command}  with ${envVar}=${target.dir}\x1b[0m\r\n`)
    } else {
      restarted = ctx.ptys.respawn(paneId, args, undefined, target.id, nativeContinue ? 'continue' : undefined)
    }
    if (!restarted) return { ok: false, resumed: false, note: 'The pane is no longer running.' }
    const now = Date.now()
    const resumedState: PaneState = { ...state, checking: false, failedTurn: undefined, wait: undefined, reportedTurn: 0, reportedSubmit: 0, accountId: target.id, startedAt: now, text: '', quietUntil: now + RESPAWN_QUIET_MS, pending: null }
    panes.set(paneId, resumedState)

    if (session && waitId !== undefined) {
      let submitted = false
      if (nativeContinue && copiedFile) {
        // Codex accepts a positional prompt on resume. Never paste a second copy or press Enter.
        while (panes.get(paneId) === resumedState && Date.now() < resumedState.quietUntil &&
               ctx.ptys.info(paneId) && !ctx.ptys.lastSubmission(paneId)) {
          if (await codexContinued(copiedFile).catch(() => false)) {
            submitted = true
            break
          }
          await new Promise((resolve) => setTimeout(resolve, 300))
        }
        if (submitted && panes.get(paneId) === resumedState) {
          // A second account can run out of credits before the rollout flushes to disk.
          const output = codexContinuationOutput(ctx.ptys.screenLines(paneId) ?? [])
          if (detectLimit('codex', output) && !resumedState.pending) {
            resumedState.text = output
            schedule(paneId, resumedState)
          }
        }
      } else {
        submitted = await ctx.ptys.continueResumedPane(paneId, session.sessionId, () => switching.get(paneId) === waitId).catch(() => false)
      }
      // The replay has settled. A new request can hit the next account's limit immediately.
      if (submitted) resumedState.quietUntil = 0
      const note = submitted
        ? `Resumed on "${target.label}" and sent “continue”.`
        : `Switched to "${target.label}". Could not confirm “continue”. Check the terminal for sign-in or approval.`
      return { ok: true, resumed: true, sessionId: session.sessionId, note }
    }

    if (session)
      return { ok: true, resumed: true, sessionId: session.sessionId, note: `Resumed the session on "${target.label}".` }
    return {
      ok: true,
      resumed: false,
      note: `Couldn't find this pane's saved session, so "${target.label}" started a fresh one.`
    }
  }

  ipcMain.handle('accounts:list', () => snapshot())
  ipcMain.handle('accounts:add', (_e, agent: AccountAgent, label: string) => {
    if (!SPECS[agent]?.envVar) throw new Error(`${AGENT_PRESETS[agent]?.label ?? agent} doesn't support accounts`)
    const id = randomUUID().slice(0, 8)
    const name = label.trim() || `Account ${stored.accounts.filter((a) => a.agent === agent).length + 2}`
    const dir = dirOf(id)
    mkdirSync(dir, { recursive: true })
    if (agent === 'codex') inheritCodexYolo(SPECS.codex.defaultDir(), dir)
    stored.accounts.push({ id, agent, label: name, createdAt: Date.now() })
    changed()
    return accountsOf(agent).find((a) => a.id === id)
  })
  ipcMain.handle('accounts:rename', (_e, id: string, label: string) => {
    const account = stored.accounts.find((a) => a.id === id)
    if (!account || !label.trim()) return
    account.label = label.trim()
    changed()
  })
  ipcMain.handle('accounts:remove', async (_e, id: string) => {
    // The Default account is the user's own login; it is not ours to remove.
    const account = stored.accounts.find((a) => a.id === id)
    if (!account || id === DEFAULT_ACCOUNT_ID) return
    if (switching.size || [...panes].some(([paneId, state]) => state.accountId === id && ctx.ptys.info(paneId)))
      throw new Error('Close panes using this account before removing it, and wait for any account switch to finish.')
    const dir = resolve(dirOf(id))
    const root = resolve(ctx.dataFile('accounts')) + sep
    if (!dir.startsWith(root)) throw new Error('Invalid account directory')
    removing.add(id)
    try {
      await rm(dir, { recursive: true, force: true })
      stored.accounts = stored.accounts.filter((a) => a.id !== id)
      if (stored.active[account.agent] === id) delete stored.active[account.agent]
      delete stored.rotation[id]
      changed()
    } finally {
      removing.delete(id)
    }
  })
  ipcMain.handle('accounts:setActive', (_e, agent: AccountAgent, id: string) => setActive(agent, id))
  ipcMain.handle('accounts:setInRotation', (_e, id: string, enabled: boolean) => {
    if (!find(id, 'codex') || removing.has(id)) throw new Error('No such Codex account')
    if (typeof enabled !== 'boolean') throw new Error('Invalid account setting')
    stored.rotation[id] = enabled
    changed()
  })
  ipcMain.handle('accounts:switchPane', async (_e, paneId: string, accountId: string, waitId?: string) => {
    if (switching.has(paneId)) return { ok: false, resumed: false, note: 'This pane is already switching accounts.' }
    switching.set(paneId, waitId)
    try {
      return await switchPane(paneId, accountId, waitId)
    } finally {
      switching.delete(paneId)
    }
  })
  ipcMain.handle('accounts:continuePane', async (_e, paneId: string, accountId: string, waitId: string, checkedEpoch?: number): Promise<ContinueResult> => {
    const state = panes.get(paneId)
    if (!state?.wait || state.wait.claimed || state.accountId !== accountId) return 'changed'
    const wait = state.wait
    const epoch = checkedEpoch ?? wait.epoch
    const owns = (): boolean => !switching.has(paneId) && ownsWait(paneId, state, waitId)
    const valid = (): boolean => owns() && hits.get(keyOf(state)) === epoch
    if (!owns()) return 'changed'
    if (!valid()) return 'recheck'
    if (ctx.ptys.status(paneId) !== 'idle') return 'busy'
    wait.claimed = true
    if (await ctx.ptys.continueIdle(paneId, accountId, valid)) return 'sent'
    if (!owns()) return 'changed'
    if (!valid()) {
      wait.claimed = false
      return 'recheck'
    }
    return 'unready'
  })
  ipcMain.on('accounts:acknowledge', (_e, paneId: string, waitId: string) => {
    if (switching.get(paneId) === waitId) switching.set(paneId, undefined)
    const state = panes.get(paneId)
    if (!state?.wait || state.wait.id !== waitId) return
    state.wait = undefined
    // A newer turn can already have printed its own limit while this IPC was in flight.
    if (state.reportedTurn === ctx.ptys.turn(paneId)) {
      if (state.pending) clearTimeout(state.pending)
      state.pending = null
      state.text = ''
      state.quietUntil = Date.now() + ACK_QUIET_MS
    }
  })
  return snapshot
}

function load(file: string): Stored {
  try {
    if (!existsSync(file)) return { accounts: [], active: {}, rotation: {} }
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<Stored>
    const accounts = Array.isArray(raw.accounts)
      ? raw.accounts.filter((a) => a && typeof a.id === 'string' && /^[a-f0-9-]{8,36}$/i.test(a.id) &&
          (a.agent === 'claude' || a.agent === 'codex') && typeof a.label === 'string')
      : []
    const rotation = Object.fromEntries([DEFAULT_ACCOUNT_ID, ...accounts.map((a) => a.id)]
      .filter((id) => typeof raw.rotation?.[id] === 'boolean').map((id) => [id, raw.rotation![id]]))
    return { accounts, active: raw.active && typeof raw.active === 'object' ? raw.active : {}, rotation }
  } catch {
    return { accounts: [], active: {}, rotation: {} }
  }
}

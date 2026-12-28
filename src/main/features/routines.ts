import { spawn, type ChildProcess } from 'child_process'
import { randomUUID } from 'crypto'
import { app, Notification, powerMonitor } from 'electron'
import { promises as fs, readFileSync, renameSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  ROUTINE_AGENTS,
  nextRunAfter,
  localDate,
  localSlot,
  pendingResult,
  taskTitle,
  type Routine,
  type RoutineAgent,
  type RoutineDraft,
  type RoutineEvent,
  type RoutineRun,
  type RoutinesSnapshot,
  type RunStatus,
  type RunTrigger
} from '@shared/features/routines'
import { AGENT_PRESETS, reviveLegacyAgent } from '@shared/types'
import { detectAgents, resolvedAgentPath } from '../agents'
import type { MainContext } from '../context'
import { agentEnv } from '../env'
import { loadState } from '../persistence'
import { promptWithMemorySnapshot } from './memory-context'

const TICK_MS = 30_000
/** A scheduled start picked up this late was missed (app closed or asleep): it runs once, "caught up". */
const LATE_MS = 2 * 60_000
const OUTPUT_CAP = 100 * 1024
const RUNS_KEPT = 30
const SAVE_RETRY_MS = 2000
const CHUNK_FLUSH_MS = 250
const SUMMARY_CHARS = 600
const isWindows = process.platform === 'win32'

// eslint-disable-next-line no-control-regex
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[@-Z\\-_]/g

interface LiveRun {
  child: ChildProcess
  cancelled: boolean
  /** Output not yet sent to the renderer; flushed on a timer so a chatty agent can't flood IPC. */
  pending: string
  flush: ReturnType<typeof setTimeout> | null
  /** Final-message file (codex -o). */
  lastMessageFile: string | null
  stdout: string
}

interface Saved {
  routines: Routine[]
  runs: RoutineRun[]
}

let ctx: MainContext
let routines: Routine[] = []
let runs: RoutineRun[] = []
let availability: Record<RoutineAgent, boolean> = { claude: false, codex: false, antigravity: false }
const live = new Map<string, LiveRun>()
/** Routines between "decided to start" and "process spawned"; guards against double starts. */
const starting = new Set<string>()
let ready: Promise<void> = Promise.resolve()

// ---------- persistence ----------

const file = (): string => ctx.dataFile('routines.json')
let writing: Promise<void> = Promise.resolve()

let closing = false
let changedSinceLoad = false

// Keep IPC reads and unrelated snapshots at 'running' until the file is replaced.
const unsavedSuccesses = new Set<RoutineRun>()
let retrySave: ReturnType<typeof setTimeout> | undefined

type ResultPatch = { taskAdded: true } | { dismissed: true; reviewed: true } | { taskWorkspaceId: string }

function serialize(run?: RoutineRun, patch?: ResultPatch): string {
  return JSON.stringify({
    routines,
    runs: runs.map((r) => {
      if (unsavedSuccesses.has(r)) return { ...r, status: 'succeeded' as const }
      return r === run ? { ...r, ...patch } : r
    })
  } satisfies Saved)
}

/** Serialize at the head of the queue so a later ordinary save cannot undo a committed
 * acknowledgement. Publish the staged fields only after replacement, even to list(). */
function save(change?: { id: string; patch: ResultPatch }): Promise<void> {
  const operation = writing.then(async () => {
    const run = change && runs.find((r) => r.id === change.id)
    if (change) {
      if (!run || run.status !== 'succeeded') throw Error('Routine result not found.')
      if ('taskAdded' in change.patch && run.taskAdded) return
      if ('dismissed' in change.patch && run.dismissed) return
      if (!pendingResult(run)) throw Error('This result has already been handled.')
    }
    const patch = change?.patch
    // Another process may finish while writing. Publish only the successes in this write.
    const completing = [...unsavedSuccesses]
    const data = serialize(run, patch)
    if (closing) throw Error('App is closing.')
    await fs.writeFile(`${file()}.tmp`, data, 'utf8')
    // A synchronous quit can occur during the write. Never replace its final snapshot.
    if (closing) throw Error('App is closing.')
    renameSync(`${file()}.tmp`, file())
    if (run) Object.assign(run, patch)
    for (const result of completing) {
      unsavedSuccesses.delete(result)
      result.status = 'succeeded'
    }
    if (run || completing.length) emit({ type: 'snapshot', snapshot: snapshot() })
    for (const result of completing) announceFinished(result)
  })
  writing = operation.catch((err) => {
    if (change || closing) return
    console.error('Failed to save routines', err)
    if (unsavedSuccesses.size && !retrySave) {
      retrySave = setTimeout(() => {
        retrySave = undefined
        if (!closing && unsavedSuccesses.size) void save()
      }, SAVE_RETRY_MS)
    }
  })
  return operation
}

function saveSync(): void {
  try {
    writeFileSync(`${file()}.quit`, serialize(), 'utf8')
    renameSync(`${file()}.quit`, file())
  } catch (err) {
    console.error('Failed to save routines', err)
  }
}

function load(): void {
  try {
    const data = JSON.parse(readFileSync(file(), 'utf8'), reviveLegacyAgent) as Partial<Saved>
    routines = Array.isArray(data.routines) ? data.routines : []
    runs = Array.isArray(data.runs) ? data.runs : []
  } catch {
    routines = []
    runs = []
  }
  // A successful process can still be reading its final message when we quit.
  for (const run of runs)
    if (run.status === 'running') {
      run.finishedAt ??= Date.now()
      if (run.exitCode === 0) {
        run.status = 'succeeded'
        run.summary ||= firstLines(run.output) || 'Finished with no output.'
      } else {
        run.status = 'failed'
        run.summary ||= 'Interrupted: the app closed during this run.'
      }
    }
}

// ---------- renderer events ----------

const emit = (event: RoutineEvent): void => ctx.send('routines:event', event)

function snapshot(): RoutinesSnapshot {
  return {
    routines,
    runs: runs.map((r, order) => ({ ...r, output: '', order })),
    availability
  }
}

function changed(): void {
  changedSinceLoad = true
  void save()
  emit({ type: 'snapshot', snapshot: snapshot() })
}

// ---------- process handling ----------

const quoteWin = (arg: string): string => (/[\s"&|<>^()]/.test(arg) ? `"${arg.replace(/"/g, '""')}"` : arg)

/** npm installs agents as .cmd shims, which only cmd.exe can start; .exe and POSIX binaries spawn directly. */
function spawnAgent(path: string, args: string[], cwd: string, env: Record<string, string>): ChildProcess {
  const options = { cwd, env, windowsHide: true }
  if (isWindows && /\.(cmd|bat)$/i.test(path)) {
    const line = [path, ...args].map(quoteWin).join(' ')
    return spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${line}"`], {
      ...options,
      windowsVerbatimArguments: true
    })
  }
  return spawn(path, args, options)
}

/** Headless invocation per agent. The prompt goes on stdin where the CLI reads it, so it never meets shell quoting. */
function argsFor(routine: Routine, runId: string, prompt: string): { args: string[]; lastMessageFile: string | null } {
  switch (routine.agent) {
    case 'claude':
      // Print mode denies any tool that needs approval, so without acceptEdits the run is read-only.
      return {
        args: ['-p', '--output-format', 'text', ...(routine.allowEdits ? ['--permission-mode', 'acceptEdits'] : [])],
        lastMessageFile: null
      }
    case 'codex': {
      const lastMessageFile = join(tmpdir(), `wsa-routine-${runId}.txt`)
      return {
        args: [
          'exec',
          '--skip-git-repo-check',
          '--color',
          'never',
          '-s',
          routine.allowEdits ? 'workspace-write' : 'read-only',
          '-o',
          lastMessageFile,
          '-'
        ],
        lastMessageFile
      }
    }
    case 'antigravity':
      // agy 1.3 ignores stdin in print mode, so the prompt rides in the argument; agy.exe spawns
      // directly, so it still never meets shell quoting. Plan mode can't touch files; print mode
      // otherwise edits freely, so accept-edits just makes the allowed case explicit.
      return {
        args: ['--mode', routine.allowEdits ? 'accept-edits' : 'plan', `--print=${prompt}`],
        lastMessageFile: null
      }
  }
}

function killTree(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null) return
  // cmd.exe shims leave the agent as a grandchild, so the whole tree has to go.
  if (isWindows) spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true })
  else child.kill('SIGTERM')
}

function append(run: RoutineRun, liveRun: LiveRun, text: string): void {
  const clean = text.replace(ANSI, '').replace(/\r\n/g, '\n')
  run.outputBytes += Buffer.byteLength(clean)
  run.output += clean
  if (run.output.length > OUTPUT_CAP) run.output = '[… earlier output trimmed]\n' + run.output.slice(-OUTPUT_CAP)
  liveRun.pending += clean
  if (!liveRun.flush) liveRun.flush = setTimeout(() => flush(run.id, liveRun), CHUNK_FLUSH_MS)
}

function flush(runId: string, liveRun: LiveRun): void {
  if (liveRun.flush) clearTimeout(liveRun.flush)
  liveRun.flush = null
  if (!liveRun.pending) return
  emit({ type: 'output', runId, chunk: liveRun.pending })
  liveRun.pending = ''
}

function firstLines(text: string, last = false): string {
  const lines = text.split('\n').map((l) => l.trimEnd()).filter((l) => l.trim())
  const picked = (last ? lines.slice(-6) : lines.slice(0, 8)).join('\n')
  return picked.length > SUMMARY_CHARS ? `${picked.slice(0, SUMMARY_CHARS).trimEnd()}…` : picked
}

async function summarize(run: RoutineRun, liveRun: LiveRun): Promise<string> {
  if (liveRun.lastMessageFile) {
    const last = await fs.readFile(liveRun.lastMessageFile, 'utf8').catch(() => '')
    if (last.trim()) return firstLines(last)
  }
  // claude -p --output-format text prints only the final message on stdout.
  return firstLines(liveRun.stdout || run.output) || 'Finished with no output.'
}

function failureSummary(output: string, code: number | null): string {
  if (/signed out|not (?:logged|signed) in|unauthorized|authentication (?:failed|required)|please (?:log|sign) in|invalid api key|401\b/i.test(output))
    return 'Sign in to the agent CLI, then use Run now.'
  if (/usage limit|rate.limit|quota exceeded|limit reached|hit (?:your |the )?limit|out of credits|429\b/i.test(output))
    return 'Account limit reached. Check Quota and wait for the reset before retrying.'
  return firstLines(output, true) || `Exited with code ${code ?? '?'}.`
}

async function finish(run: RoutineRun, code: number | null, error?: string): Promise<void> {
  const liveRun = live.get(run.id)
  if (!liveRun || run.status !== 'running') return
  live.delete(run.id)
  if (error) append(run, liveRun, `\n${error}\n`)
  flush(run.id, liveRun)
  const status: RunStatus = liveRun.cancelled ? 'cancelled' : code === 0 && !error ? 'succeeded' : 'failed'
  run.exitCode = code
  run.finishedAt = Date.now()
  // Only a successful exit can remain 'running' with code 0 across an await.
  // Wait to publish the result so the card receives the final message.
  if (status === 'succeeded') {
    run.summary = await summarize(run, liveRun)
  } else {
    run.reviewed = true
    run.summary = status === 'cancelled' ? 'Cancelled.' : failureSummary(run.output, code)
  }
  if (liveRun.lastMessageFile) fs.unlink(liveRun.lastMessageFile).catch(() => {})
  if (status === 'succeeded') {
    unsavedSuccesses.add(run)
    void save()
    return
  }
  run.status = status
  announceFinished(run)
  changed()
}

function announceFinished(run: RoutineRun): void {
  const routine = routines.find((r) => r.id === run.routineId)
  if (routine) {
    emit({ type: 'finished', run, routine })
    notify(routine, run)
  }
}

function notify(routine: Routine, run: RoutineRun): void {
  if (run.status === 'cancelled' || !Notification.isSupported()) return
  const ok = run.status === 'succeeded'
  const n = new Notification({
    title: ok ? `${routine.name} finished · Ready for review` : `${routine.name} failed`,
    body: ok ? routine.title || run.summary.split('\n')[0] : run.summary.split('\n').pop() || 'See the run output.'
  })
  n.on('click', () => {
    const win = ctx.getWindow()
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore()
      win.focus()
    }
    emit({ type: 'open', routineId: routine.id, workspaceId: routine.workspaceId })
  })
  n.show()
}

function recordFailure(routine: Routine, trigger: RunTrigger, message: string, scheduledFor?: number): void {
  const now = Date.now()
  runs.push({
    id: randomUUID(),
    routineId: routine.id,
    trigger,
    scheduledFor,
    startedAt: now,
    finishedAt: now,
    status: 'failed',
    exitCode: null,
    output: message,
    outputBytes: message.length,
    summary: message,
    reviewed: true,
    taskAdded: false
  })
  prune(routine.id)
  changed()
}

function prune(routineId: string): void {
  const own = runs.filter((r) => r.routineId === routineId && r.status !== 'running' && !pendingResult(r))
  if (own.length <= RUNS_KEPT) return
  // Runs are kept in the order they were recorded, which a changed clock cannot disturb.
  const drop = new Set(own.slice(0, own.length - RUNS_KEPT).map((r) => r.id))
  runs = runs.filter((r) => !drop.has(r.id))
}

const isRunning = (routineId: string): boolean =>
  starting.has(routineId) || runs.some((r) => r.routineId === routineId && r.status === 'running')

/** The workspace's current folder; null when the workspace was removed from the app. */
async function workspaceFolder(routine: Routine): Promise<string | null> {
  const state = await loadState()
  if (!Array.isArray(state.workspaces)) return routine.cwd
  return state.workspaces.find((w) => w.id === routine.workspaceId)?.path ?? null
}

async function startRun(source: Routine, trigger: RunTrigger, scheduledFor?: number): Promise<{ ok: boolean; error?: string }> {
  // Editing a routine mutates it in place. Keep the job and its destination together.
  const routine = { ...source }
  const filing = { taskWorkspaceId: routine.workspaceId, taskTitle: taskTitle(routine) }
  if (isRunning(routine.id)) return { ok: false, error: `${routine.name} is already running.` }
  starting.add(routine.id)
  const plan = plans.get(routine.id)
  try {
    let path = resolvedAgentPath(routine.agent)
    if (!path) {
      await refreshAvailability()
      path = resolvedAgentPath(routine.agent)
    }
    const label = AGENT_PRESETS[routine.agent].label
    if (!path) {
      const error = `${label} isn't installed or isn't on PATH.`
      recordFailure(routine, trigger, error, scheduledFor)
      return { ok: false, error }
    }
    const cwd = await workspaceFolder(routine)
    if (!cwd) {
      const error = 'This routine’s workspace no longer exists. Edit the routine to select a workspace.'
      if (routines.includes(source)) recordFailure(routine, trigger, error, scheduledFor)
      return { ok: false, error }
    }
    if (!(await fs.stat(cwd).then((s) => s.isDirectory()).catch(() => false))) {
      const error = `The project folder ${cwd} doesn't exist.`
      recordFailure(routine, trigger, error, scheduledFor)
      return { ok: false, error }
    }

    const run: RoutineRun = {
      id: randomUUID(),
      routineId: routine.id,
      ...filing,
      trigger,
      scheduledFor,
      startedAt: Date.now(),
      finishedAt: null,
      status: 'running',
      exitCode: null,
      output: '',
      outputBytes: 0,
      summary: '',
      reviewed: false,
      taskAdded: false
    }
    const { prompt } = await promptWithMemorySnapshot(cwd, routine.prompt)
    // Consume the scheduled slot on disk before starting an external process.
    if (trigger !== 'manual') await save()
    if (trigger !== 'manual' && (!source.enabled || plans.get(routine.id) !== plan))
      return { ok: false, error: 'Schedule was paused or changed.' }
    if (closing || !routines.includes(source)) return { ok: false, error: 'Routine no longer available.' }
    const { args, lastMessageFile } = argsFor(routine, run.id, prompt)
    const env = { ...agentEnv(routine.agent), NO_COLOR: '1' }
    let child: ChildProcess
    try {
      child = spawnAgent(path, args, cwd, env)
    } catch (err) {
      const error = `Couldn't start ${label}: ${(err as Error).message}`
      recordFailure(routine, trigger, error, scheduledFor)
      return { ok: false, error }
    }
    const liveRun: LiveRun = { child, cancelled: false, pending: '', flush: null, lastMessageFile, stdout: '' }
    live.set(run.id, liveRun)
    runs.push(run)
    // An interval counts from the latest start, manual ones included.
    if (source.enabled && source.schedule.kind === 'interval')
      source.nextRunAt = nextRunAfter(source.schedule, run.startedAt)
    prune(routine.id)

    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (text: string) => {
      if (liveRun.stdout.length < OUTPUT_CAP) liveRun.stdout += text.replace(ANSI, '')
      append(run, liveRun, text)
    })
    child.stderr?.on('data', (text: string) => append(run, liveRun, text))
    child.on('error', (err) => void finish(run, null, `Couldn't start ${label}: ${err.message}`))
    child.on('close', (code) => void finish(run, code))
    child.stdin?.on('error', () => {}) // the agent may exit before reading everything
    child.stdin?.end(routine.agent === 'antigravity' ? '' : prompt)

    changed()
    return { ok: true }
  } catch (err) {
    const error = 'Could not prepare routine. ' + (err instanceof Error ? err.message : String(err))
    if (!closing && routines.includes(source)) recordFailure(routine, trigger, error, scheduledFor)
    return { ok: false, error }
  } finally {
    starting.delete(routine.id)
  }
}

function cancelRun(runId: string): void {
  const liveRun = live.get(runId)
  if (!liveRun) return
  liveRun.cancelled = true
  killTree(liveRun.child)
}

// ---------- scheduler ----------

/** Counts pauses and schedule changes, so a start that is still being prepared can tell that its slot is no longer valid. */
const plans = new Map<string, number>()
const replan = (routine: Routine, now: number): void => {
  plans.set(routine.id, (plans.get(routine.id) ?? 0) + 1)
  planNext(routine, now)
}

function planNext(routine: Routine, now: number): void {
  routine.nextRunAt = routine.enabled ? nextRunAfter(routine.schedule, now) : null
  routine.nextLocalDate = routine.nextRunAt !== null && routine.schedule.kind !== 'interval'
    ? localDate(routine.nextRunAt) : undefined
}

function tick(): void {
  if (closing) return
  const now = Date.now()
  let dirty = false
  for (const routine of routines) {
    if (!routine.enabled) continue
    if (routine.nextRunAt !== null && routine.schedule.kind !== 'interval') {
      const day = routine.nextLocalDate ?? localDate(routine.nextRunAt)
      const local = localSlot(routine.schedule, day)
      if (Number.isFinite(local) && (routine.nextRunAt !== local || !routine.nextLocalDate)) {
        routine.nextRunAt = local
        routine.nextLocalDate = day
        dirty = true
      }
    }
    const due = routine.nextRunAt
    if (due !== null && due > now) continue
    const late = due !== null && now - due > LATE_MS
    // However many slots were missed, the routine runs once and then resumes its schedule.
    planNext(routine, now)
    dirty = true
    // A slot that arrives while the previous run is still going is skipped, never doubled up.
    if (due !== null && !isRunning(routine.id)) void startRun(routine, late ? 'catch-up' : 'schedule', due)
  }
  if (dirty) changed()
}

export function updateAvailability(found: Awaited<ReturnType<typeof detectAgents>>): void {
  availability = Object.fromEntries(ROUTINE_AGENTS.map((a) => [a, found[a]])) as Record<RoutineAgent, boolean>
  emit({ type: 'snapshot', snapshot: snapshot() })
}

async function refreshAvailability(): Promise<void> {
  updateAvailability(await detectAgents())
}

async function init(): Promise<void> {
  await app.whenReady()
  load()
  await refreshAvailability()
  powerMonitor.on('resume', tick)
  app.once('before-quit', () => powerMonitor.removeListener('resume', tick))
  // Give the window a moment to load before catching up on runs missed while the app was closed.
  setTimeout(() => {
    tick()
    setInterval(tick, TICK_MS)
  }, 3000)
}

// ---------- IPC ----------

function sanitize(draft: RoutineDraft): Omit<Routine, 'id' | 'createdAt' | 'nextRunAt'> {
  const schedule = draft.schedule
  return {
    workspaceId: draft.workspaceId,
    cwd: draft.cwd,
    name: draft.name.trim() || 'Routine',
    title: draft.title.trim(),
    color: draft.color,
    agent: ROUTINE_AGENTS.includes(draft.agent) ? draft.agent : 'claude',
    prompt: draft.prompt,
    schedule:
      schedule.kind === 'interval'
        ? { kind: 'interval', hours: Math.min(168, Math.max(1, Math.round(schedule.hours) || 1)) }
        : schedule,
    enabled: draft.enabled,
    allowEdits: draft.allowEdits
  }
}

export function register(context: MainContext): void {
  ctx = context
  ready = init()

  context.ipc.handle('routines:list', async () => {
    await ready
    return snapshot()
  })

  context.ipc.handle('routines:save', async (_e, draft: RoutineDraft) => {
    await ready
    const fields = sanitize(draft)
    const now = Date.now()
    let routine = draft.id ? routines.find((r) => r.id === draft.id) : undefined
    if (routine) {
      const reschedule =
        JSON.stringify(routine.schedule) !== JSON.stringify(fields.schedule) || routine.enabled !== fields.enabled
      Object.assign(routine, fields)
      if (reschedule) replan(routine, now)
    } else {
      routine = {
        ...fields,
        id: randomUUID(),
        createdAt: now,
        nextRunAt: null
      }
      planNext(routine, now)
      routines.push(routine)
    }
    changed()
    return routine
  })

  context.ipc.handle('routines:remove', async (_e, id: string) => {
    await ready
    for (const run of runs) if (run.routineId === id) cancelRun(run.id)
    // Unfiled successes outlive their schedule. Preserve enough context to reconcile
    // them even if the workspace is also gone or the renderer restarts.
    const routine = routines.find((r) => r.id === id)
    runs = runs.filter((run) => {
      if (run.routineId !== id) return true
      const readingSummary = run.status === 'running' && run.exitCode === 0
      if (!pendingResult(run) && !readingSummary) return false
      if (routine) {
        run.taskWorkspaceId ??= routine.workspaceId
        run.taskTitle ??= taskTitle(routine)
      }
      return true
    })
    routines = routines.filter((r) => r.id !== id)
    changed()
  })

  context.ipc.handle('routines:setEnabled', async (_e, id: string, enabled: boolean) => {
    await ready
    const routine = routines.find((r) => r.id === id)
    if (!routine) return
    routine.enabled = enabled
    // Resuming starts from now: slots skipped while paused are not caught up.
    replan(routine, Date.now())
    changed()
  })

  context.ipc.handle('routines:runNow', async (_e, id: string) => {
    await ready
    const routine = routines.find((r) => r.id === id)
    if (!routine) return { ok: false, error: 'Routine not found.' }
    return startRun(routine, 'manual')
  })

  context.ipc.handle('routines:cancel', async (_e, runId: string) => {
    await ready
    cancelRun(runId)
  })

  context.ipc.handle('routines:markReviewed', async (_e, target: { runId?: string; routineId?: string }) => {
    await ready
    for (const run of runs)
      if (run.status !== 'running' && (run.id === target.runId || run.routineId === target.routineId))
        run.reviewed = true
    changed()
  })

  context.ipc.handle('routines:markTaskAdded', async (_e, runId: string) => {
    await ready
    return save({ id: runId, patch: { taskAdded: true } })
  })

  context.ipc.handle('routines:resolveResult', async (_e, runId: string, workspaceId: string | null) => {
    await ready
    if (workspaceId !== null && (typeof workspaceId !== 'string' || !workspaceId)) {
      throw Error('Choose a project.')
    }
    return save({
      id: runId,
      patch: workspaceId === null ? { dismissed: true, reviewed: true } : { taskWorkspaceId: workspaceId }
    })
  })

  context.ipc.handle('routines:getRun', async (_e, runId: string) => {
    await ready
    return runs.find((r) => r.id === runId) ?? null
  })

  app.on('before-quit', () => {
    for (const [runId, liveRun] of live) {
      liveRun.cancelled = true
      killTree(liveRun.child)
      const run = runs.find((r) => r.id === runId)
      if (run && run.status === 'running') {
        run.status = 'cancelled'
        run.finishedAt = Date.now()
        run.reviewed = true
        run.summary = 'Cancelled: the app was closed during this run.'
      }
    }
    live.clear()
    closing = true
    clearTimeout(retrySave)
    if (changedSinceLoad || routines.length || runs.length) saveSync()
  })
}

import type { ChildProcess } from 'node:child_process'
import { subscribe, unsubscribe } from 'node:diagnostics_channel'
import { fixture, git } from './task-runner.fixture'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import type { Swarm, SwarmMemberUsage, SwarmTask, SwarmTaskDecision } from '../../shared/features/swarm'
import { interruptedPanes } from '../../shared/features/swarm'
import type { MergeResult, TaskVerification, TaskWorktree } from '../../shared/features/tasks'
import { assessQuality } from './swarm-quality'
import { writeSwarmSnapshot } from './swarm-persistence'
import { SwarmTaskEngine, failureText, parseVerdict, workerBlocked, type TaskEngineDeps, type TaskHost, type TurnEnd } from './swarm-tasks'

const settle = async (): Promise<void> => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)) }

function swarmOf(o: { reviewer?: boolean; builders?: number } = {}): Swarm {
  const builders = [
    { paneId: 'p-atlas', name: 'Atlas', role: 'builder' as const, agent: 'codex' as const, model: 'gpt-6-luna' },
    { paneId: 'p-forge', name: 'Forge', role: 'builder' as const, agent: 'claude' as const, model: 'claude-sonnet-5-5' }
  ].slice(0, o.builders ?? 1)
  return {
    id: 's1', workspaceId: 'w', root: 'D:/proj', mission: 'Build a game', status: 'running', boardSlug: 'swarm-s1', createdAt: 0,
    members: [
      { paneId: 'p-lead', name: 'Lead', role: 'coordinator', agent: 'claude', model: 'claude-opus-5-5' },
      ...builders,
      ...(o.reviewer ?? true ? [{ paneId: 'p-nova', name: 'Nova', role: 'reviewer' as const, agent: 'claude' as const }] : [])
    ]
  }
}

/** A fake hub lending members and fake worktrees, checks and merges; the test decides when each turn ends. */
function harness(o: {
  worktrees?: boolean; reviewer?: boolean; builders?: number; checks?: Array<'passed' | 'failed'>; verdicts?: string[]
  mergeErrors?: string[]; strays?: string[][]; answer?: string; initial?: SwarmTask[]
} = {}) {
  const swarm = swarmOf(o)
  const lent = new Map<string, string>() // member → task
  const log: string[] = []
  const prompts: Array<{ pane: string; text: string }> = []
  const reports: string[] = []
  const waiting = new Map<string, (e: TurnEnd) => void>()
  const used = new Map<string, number>() // pane → requests so far
  const checks = [...(o.checks ?? [])]
  const verdicts = [...(o.verdicts ?? [])]
  const mergeErrors = [...(o.mergeErrors ?? [])]
  const strays = [...(o.strays ?? [])]
  let clock = 1000
  let revision = 'rev'
  let merges = 0
  const paneOf = (name: string): string => swarm.members.find((m) => m.name === name)!.paneId
  const deps: TaskEngineDeps = {
    now: () => clock,
    prepare: async (_root, taskId): Promise<TaskWorktree | undefined> => o.worktrees === false ? undefined
      : { path: `D:/proj/.git/wt/${taskId}`, branch: `wsa/task-${taskId}`, repositoryPath: 'D:/proj', baseCommit: 'a'.repeat(40), baseBranch: 'main' },
    verify: async (): Promise<TaskVerification> => {
      const status = checks.shift() ?? 'passed'
      return { status, revision: 'rev', results: [{ command: 'npm test', exitCode: status === 'passed' ? 0 : 1, output: 'FAIL parser.test.ts\nexpected 2 got 3', durationMs: 5 }] }
    },
    snapshot: async () => revision,
    merge: async () => {
      merges++
      const error = mergeErrors.shift()
      if (error) throw new Error(error)
      return { mergedCommit: 'c0ffee1234567890c0ffee1234567890c0ffee12', taskCommit: 'beef001234567890beef001234567890beef0012' }
    },
    rootChanges: async () => strays.shift() ?? [],
    sleep: async (ms) => { clock += ms }
  }
  const host: TaskHost = {
    swarm: (id) => (id === swarm.id ? swarm : undefined),
    changed: () => undefined,
    report: (_s, text) => reports.push(text),
    acquire: (_s, name, taskId) => {
      if (lent.has(name)) return undefined
      lent.set(name, taskId)
      log.push(`acquire ${name}`)
      return paneOf(name)
    },
    release: (_s, name) => { lent.delete(name); log.push(`release ${name}`) },
    reset: async (pane) => { log.push(`reset ${pane}`) },
    send: (pane, text) => {
      prompts.push({ pane, text })
      clock++
      used.set(pane, (used.get(pane) ?? 0) + 2)
    },
    turnEnd: (pane) => new Promise((resolve) => waiting.set(pane, resolve)),
    interrupt: (pane) => { log.push(`interrupt ${pane}`); waiting.get(pane)?.('idle') },
    answer: async (pane, since) => {
      log.push(`answer ${pane} since ${since}`)
      return pane === 'p-nova' ? (verdicts.shift() ?? 'APPROVED\nInspected src/parser.ts and tested 1+2 -> 3.') : (o.answer ?? 'RESULT: done\nCHANGED: src/parser.ts\nCHECKED: npm test passes\nNOTES: UI flows not covered by this parser task')
    },
    usage: (pane): SwarmMemberUsage => ({ context: 10, requests: 10 + (used.get(pane) ?? 0), input: 1000 * (10 + (used.get(pane) ?? 0)), output: 100, usd: 0.1 * (10 + (used.get(pane) ?? 0)) }),
    rebind: (pane, marker) => log.push(`rebind ${pane} ${marker.slice(0, 12)}`)
  }
  const engine = new SwarmTaskEngine(deps, host, o.initial)
  const end = async (pane: string, how: TurnEnd = 'idle'): Promise<void> => {
    await settle()
    const resolve = waiting.get(pane)
    assert.ok(resolve, `${pane} is not waiting for a turn`)
    waiting.delete(pane)
    resolve(how)
    await settle()
  }
  return { swarm, engine, prompts, reports, log, lent, end, waiting, deps, host, setRevision: (r: string) => { revision = r }, merges: () => merges }
}

const one = { execution: 'delegated' as const, title: 'Parser', spec: 'Write the parser.', acceptance: ['parses 1+2'], files: ['src/parser.ts'], checks: ['npm test'] }
const passingCheck = (revision: string): TaskVerification => ({ status: 'passed', revision,
  results: [{ command: 'npm test', exitCode: 0, durationMs: 5, output: 'parser tests passed' }] })

test('memory handoff completes before resetting a worker; cancellation during the save sends no task', async () => {
  const h = harness({ reviewer: false })
  let finish!: () => void
  const gate = new Promise<void>((resolve) => { finish = resolve })
  h.deps.remember = async () => { await gate }
  const [task] = h.engine.create(h.swarm, 'Lead', [one])
  await settle()
  assert.ok(!h.log.some((l) => l.startsWith('reset')))
  h.engine.cancel(task.id)
  finish()
  await settle()
  assert.equal(h.engine.get(task.id)!.status, 'cancelled')
  assert.equal(h.prompts.length, 0)
  assert.equal(h.lent.size, 0)
})

test('failed handoff before reset preserves the conversation and reports the memory failure', async () => {
  const h = harness({ reviewer: false })
  h.deps.remember = async () => { throw new Error('Disk unavailable') }
  const [task] = h.engine.create(h.swarm, 'Lead', [one])
  await settle()
  assert.equal(h.engine.get(task.id)!.status, 'failed')
  assert.equal(h.engine.get(task.id)!.memoryError, 'Disk unavailable')
  assert.ok(!h.log.some((l) => l.startsWith('reset')))
  assert.equal(h.prompts.length, 0)
  assert.match(h.reports[0], /SAVE FAILED: Disk unavailable/)
})

test('worker and reviewer reports are saved before releasing their contexts and reporting to Lead', async () => {
  const h = harness()
  h.deps.remember = async (_swarm, task) => {
    if (task.review) h.log.push('memory reviewer')
    else if (task.evidence) h.log.push('memory worker')
    else h.log.push('memory assignment')
  }
  const [task] = h.engine.create(h.swarm, 'Lead', [{ ...one, requestReview: true }])
  await h.end('p-atlas')
  await h.end('p-nova')
  assert.ok(h.log.indexOf('memory assignment') < h.log.indexOf('reset p-atlas'))
  assert.ok(h.log.indexOf('memory worker') < h.log.indexOf('reset p-nova'))
  assert.ok(h.log.indexOf('memory reviewer') < h.log.indexOf('release Nova'))
  assert.ok(h.log.indexOf('memory reviewer') < h.log.indexOf('release Atlas'))
  assert.match(h.reports[0], new RegExp(`tasks/${task.id}`))
  assert.match(h.prompts[0].text, /memory_context\(\) for this assignment if/)
  assert.match(h.prompts[0].text, /Use task_note/)
})

test('a failed result save leaves execution evidence available and never implies task acceptance', async () => {
  const h = harness({ reviewer: false })
  h.deps.remember = async (_swarm, task) => { if (task.evidence) throw new Error('Disk full') }
  const [task] = h.engine.create(h.swarm, 'Lead', [one])
  await h.end('p-atlas')
  const t = h.engine.get(task.id)!
  assert.equal(t.status, 'awaiting_lead')
  assert.equal(t.evidence?.complete, true)
  assert.equal(t.memoryError, 'Disk full')
  assert.equal(t.accepted, undefined)
  assert.match(h.reports[0], /SAVE FAILED: Disk full/)
  assert.equal(h.lent.size, 0)
})

test('retry and restored tasks save handoff again before starting fresh worker context', async () => {
  const h = harness({ reviewer: false })
  const saved: SwarmTask[] = []
  h.deps.remember = async (_swarm, task) => { saved.push(task) }
  const [task] = h.engine.create(h.swarm, 'Lead', [one])
  await h.end('p-atlas')
  h.engine.retry(task.id, 'Also cover tabs.')
  await settle()
  assert.ok(saved.some((t) => t.status === 'running' && t.attempts === 0 && t.spec.includes('Also cover tabs')))
  await h.end('p-atlas')
  const restored = harness({ reviewer: false, initial: [h.engine.get(task.id)!] })
  restored.deps.remember = async (_swarm, task) => { restored.log.push(`remember ${task.id}`) }
  restored.engine.retry(task.id, 'After restart')
  await settle()
  assert.ok(restored.log.indexOf(`remember ${task.id}`) < restored.log.indexOf('reset p-atlas'))
  await restored.end('p-atlas')
  assert.equal(restored.engine.get(task.id)!.status, 'awaiting_lead')
})

test('idle cancellation saves its scope decision in memory', async () => {
  const h = harness({ reviewer: false })
  const saved: SwarmTask[] = []
  h.deps.remember = async (_swarm, task) => { saved.push(task) }
  const [task] = h.engine.create(h.swarm, 'Lead', [one])
  await h.end('p-atlas')
  h.engine.cancel(task.id, 'Scope deferred.')
  await settle()
  assert.equal(saved.at(-1)?.status, 'cancelled')
  assert.equal(saved.at(-1)?.note, 'Scope deferred.')
})

async function decide(h: ReturnType<typeof harness>, task: SwarmTask, action: SwarmTaskDecision['action'] = 'accept', extra: Partial<SwarmTaskDecision> = {}): Promise<SwarmTask> {
  const t = h.engine.get(task.id)!
  const acceptance = t.acceptance.length ? t.acceptance : [t.spec]
  return h.engine.decide(h.swarm, 'Lead', { id: t.id, expected_version: t.version ?? 0, action,
    reason: 'Inspected implementation and verified the required behaviour; optional style finding is outside scope.',
    revision: 'rev', acceptance, evidence: acceptance.map((criterion) => ({ criterion, evidence: 'src/parser.ts; npm test passed; 1+2 -> 3 verified in integrated flow.' })), ...extra })
}

function stopTeam(h: ReturnType<typeof harness>): void {
  h.swarm.status = 'stopped'
  h.engine.stopSwarm(h.swarm.id)
}

// Observe actual process starts. The spawn event precedes exit and delivery of the command's result.
async function observeStarts(run: () => Promise<unknown>, started: (child: ChildProcess) => void): Promise<void> {
  const observe = (message: unknown): void => {
    const child = (message as { process: ChildProcess }).process
    child.once('spawn', () => started(child))
  }
  subscribe('child_process', observe)
  try { await run() } finally { unsubscribe('child_process', observe) }
}

for (const boundary of ['first merge-tree', 'add', 'last merge-tree', 'merge', 'no Stop'] as const) {
  test('Stop barrier with real Git at ' + boundary, async () => {
    await fixture(async (root, runner) => {
      const h = harness()
      h.swarm.root = root
      const [task] = h.engine.create(h.swarm, 'Lead', [{ ...one, execution: 'lead', checks: [] }])
      const tree = task.worktree = await runner.prepare(root, 'stop-test')
      const base = await git(root, 'rev-parse', 'HEAD')
      await fs.writeFile(join(tree.path, 'value.txt'), 'edited\n')
      const revision = await runner.snapshot(tree.path)
      h.deps.snapshot = cwd => runner.snapshot(cwd)
      h.deps.merge = (...args) => runner.merge(...args)
      const commands: string[] = []
      let preflights = 0
      await observeStarts(() => decide(h, task, 'accept', { revision }), child => {
        if (child.spawnfile !== 'git') return
        const command = child.spawnargs.find(a => ['merge-tree', 'add', 'commit', 'merge'].includes(a))
        if (!command) return
        if (command === 'merge-tree') preflights++
        commands.push(command)
        if ((boundary === 'first merge-tree' && command === 'merge-tree' && preflights === 1) ||
            (boundary === 'add' && command === 'add' && preflights === 1) ||
            (boundary === 'last merge-tree' && command === 'merge-tree' && preflights === 2) ||
            (boundary === 'merge' && command === 'merge')) stopTeam(h)
      })
      const current = h.engine.get(task.id)!
      const head = await git(root, 'rev-parse', 'HEAD')
      if (boundary === 'no Stop') {
        assert.notEqual(head, base)
        assert.equal(current.mergedCommit, head)
        assert.equal(current.status, 'done')
        assert.ok(current.accepted)
      } else if (boundary === 'merge') {
        assert.notEqual(head, base)
        assert.equal(current.mergedCommit, head)
        assert.equal(current.status, 'awaiting_lead')
        assert.equal(current.interruption?.merge, 'integrated')
        assert.equal(current.accepted, undefined)
      } else {
        assert.equal(h.swarm.status, 'stopped', commands.join(' '))
        assert.equal(head, base, commands.join(' '))
        assert.equal(commands.includes('merge'), false)
        assert.equal(commands.includes('commit'), boundary === 'last merge-tree')
        assert.equal(commands.filter(c => c === 'add').length, boundary === 'first merge-tree' ? 1 : 2)
        assert.equal(current.status, 'awaiting_lead')
        assert.equal(current.interruption?.merge, 'unknown')
        assert.equal(current.accepted, undefined)
      }
    })
  })
}

for (const action of ['accept', 'record_integrated'] as const) {
  for (const read of [1, 2, 3]) {
    test('Stop barrier in ' + action + ' snapshot ' + read, async () => {
      const h = harness()
      const [task] = h.engine.create(h.swarm, 'Lead', [{ ...one, execution: 'lead' }])
      // Previously accepted work stays done while validating a fresh record_integrated.
      if (action === 'record_integrated') await decide(h, task, action)
      const before = h.engine.get(task.id)!.accepted
      let snapshots = 0, checks = 0
      h.deps.snapshot = async () => {
        if (++snapshots === read) stopTeam(h)
        return 'rev'
      }
      h.deps.verify = async () => { checks++; return passingCheck('rev') }
      await decide(h, task, action).catch(error => assert.match(error.message, /stopped|changed|superseded/i))
      assert.equal(snapshots, read)
      assert.equal(checks, read === 1 ? 0 : 1)
      const current = h.engine.get(task.id)!
      assert.equal(current.accepted, read === 1 ? before : undefined)
      if (read > 1) assert.notEqual(current.status, 'done')
    })
  }
}

for (const phase of ['remember', 'snapshot', 'inspect', 'rootDiff', 'no Stop'] as const) {
  test('Stop barrier while preparing review at ' + phase, async () => {
    const h = harness()
    const [task] = h.engine.create(h.swarm, 'Lead', [{ ...one, execution: 'lead' }])
    if (phase === 'inspect') task.worktree = await h.deps.prepare(h.swarm.root, task.id)
    const steps: string[] = []
    const step = (name: string): void => {
      steps.push(name)
      if (name === phase) stopTeam(h)
    }
    h.deps.remember = async (_s, t) => { if (t.status === 'reviewing') step('remember') }
    h.deps.snapshot = async () => { step('snapshot'); return 'rev' }
    h.deps.inspect = async () => { step('inspect'); return { revision: 'rev', diff: 'change' } }
    h.deps.rootDiff = async () => { step('rootDiff'); return 'change' }
    const result = decide(h, task, 'review')
    await settle()
    if (h.waiting.has('p-nova')) await h.end('p-nova')
    const current = await result
    if (phase === 'no Stop') {
      assert.equal(current.review?.status, 'valid')
      assert.equal(h.prompts.length, 1)
    } else {
      assert.equal(steps.at(-1), phase, steps.join(' '))
      assert.equal(h.prompts.length, 0)
      assert.equal(h.log.includes('reset p-nova'), false)
      assert.equal(current.status, 'cancelled')
    }
    assert.equal(h.lent.size, 0)
  })
}

for (const mode of ['Stop', 'cancel', 'Stop at close', 'cancel at close', 'no Stop'] as const) {
  test('Stop barrier between verification commands with ' + mode, async () => {
    await fixture(async (root, runner) => {
      const h = harness()
      h.swarm.root = root
      const checks = ['node -e "console.log(111)"', 'node -e "console.log(222)"']
      const [task] = h.engine.create(h.swarm, 'Lead', [{ ...one, execution: 'lead', checks }])
      const ids: string[] = []
      h.deps.verify = (cwd, commands, scope, id) => runner.verify(cwd, commands, 10_000, id, scope)
      h.deps.cancelVerification = (cwd, id) => {
        ids.push(id)
        runner.cancelVerification(cwd, id)
      }
      const started: number[] = []
      const cancel = (): void => mode.startsWith('Stop') ? stopTeam(h) : h.engine.cancel(task.id)
      await observeStarts(() => decide(h, task, 'verify'), child => {
        const command = checks.findIndex(c => child.spawnargs.some(arg => arg.includes(c)))
        if (command < 0) return
        started.push(command)
        if (command === 0 && mode !== 'no Stop') {
          if (mode.endsWith('close')) child.once('close', cancel)
          else cancel()
        }
      })
      const result = h.engine.get(task.id)!
      if (mode === 'no Stop') {
        assert.deepEqual(started, [0, 1])
        assert.equal(result.checkResult?.passed, true)
      } else {
        assert.deepEqual(started, [0])
        assert.equal(ids.length, 1)
        assert.ok(ids[0])
        assert.equal(result.status, 'cancelled')
        assert.equal(result.checkResult, undefined)
      }
    })
  })
}

test('Stop while record_integrated waits for a superseded check cancels only the remaining verification', async () => {
  const h = harness()
  const [a, b] = h.engine.create(h.swarm, 'Lead', ['A', 'B'].map(title => ({ ...one, title, execution: 'lead' })))
  const ids: string[] = [], cancelled: string[] = []
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  h.deps.verify = async (cwd, _commands, _scope, id) => {
    assert.equal(cwd, h.swarm.root)
    assert.ok(id)
    ids.push(id)
    await gate
    return passingCheck('rev')
  }
  h.deps.cancelVerification = (_cwd, id) => { cancelled.push(id) }
  const verifying = Promise.all([decide(h, a, 'verify'), decide(h, b, 'verify')])
  await settle()
  assert.equal(new Set(ids).size, 2)
  const decision = decide(h, a, 'record_integrated')
  await settle()
  assert.deepEqual(cancelled, [ids[0]])
  stopTeam(h)
  assert.deepEqual(cancelled, ids)
  release()
  await assert.rejects(decision, /superseded/i)
  await verifying
  assert.equal(ids.length, 2)
  assert.equal(h.engine.get(a.id)!.accepted, undefined)
  assert.equal(h.engine.get(b.id)!.checkResult, undefined)
})

test('execution, automatic checks and advisory review await Lead acceptance before merge', async () => {
  const h = harness()
  const [task] = h.engine.create(h.swarm, 'Lead', [{ ...one, requestReview: true }])
  await settle()
  assert.deepEqual(h.log.slice(0, 3), ['acquire Atlas', 'reset p-atlas', 'rebind p-atlas [swarm task '])
  assert.match(h.prompts[0].text, /WORK ONLY IN D:\/proj\/.git\/wt\//)
  await h.end('p-atlas')
  assert.equal(h.engine.get(task.id)!.status, 'reviewing')
  await h.end('p-nova')
  const pending = h.engine.get(task.id)!
  assert.equal(pending.status, 'awaiting_lead')
  assert.equal(pending.review?.status, 'valid')
  assert.equal(pending.review?.approved, true)
  assert.equal(pending.checkResult?.passed, true)
  assert.equal(pending.evidence?.complete, true)
  assert.equal(pending.accepted, undefined)
  assert.equal(h.merges(), 0)
  assert.equal(h.lent.size, 0)
  assert.equal(pending.usage?.requests, 4)
  assert.ok(h.reports[0].includes('inspect_task'))
  const accepted = await decide(h, task)
  assert.equal(accepted.status, 'done')
  assert.equal(h.merges(), 1)
  assert.equal(accepted.accepted?.revision, 'rev')
  assert.equal(accepted.decisions?.at(-1)?.by, 'Lead')
})


test('Lead arbitrates review findings; only its revise decision starts another worker round', async () => {
  const h = harness({ verdicts: ['CHANGES REQUIRED\nHigh: parser.ts line 5 rejects spaces. Evidence: parse(1 + 2) fails. Recommend allow spaces.'] })
  const [task] = h.engine.create(h.swarm, 'Lead', [{ ...one, requestReview: true }])
  await h.end('p-atlas'); await h.end('p-nova')
  assert.equal(h.engine.get(task.id)!.status, 'awaiting_lead')
  assert.equal(h.prompts.filter((p) => p.pane === 'p-atlas').length, 1)
  const revised = await decide(h, task, 'revise', { reason: 'Confirmed spaces are required; fix parser whitespace handling.' })
  await settle()
  assert.equal(revised.status, 'running')
  assert.match(h.prompts.at(-1)!.text, /Confirmed spaces are required/)
  await h.end('p-atlas'); await h.end('p-nova')
  assert.equal(h.engine.get(task.id)!.status, 'awaiting_lead')
  assert.equal((await decide(h, task)).status, 'done')
})


test('check repair rounds run only under explicit Lead authorization and return unresolved failures to Lead', async () => {
  const h = harness({ checks: ['failed', 'failed', 'failed'] })
  const [task] = h.engine.create(h.swarm, 'Lead', [{ ...one, checkRetries: 2 }])
  for (let i = 0; i < 3; i++) await h.end('p-atlas')
  const t = h.engine.get(task.id)!
  assert.equal(t.status, 'awaiting_lead')
  assert.equal(t.attempts, 3)
  assert.equal(t.checkResult?.passed, false)
  assert.equal(h.merges(), 0)
  assert.equal(h.lent.size, 0)
  assert.match(h.reports[0], /checks: failed/)
  const h2 = harness({ checks: ['failed'] })
  const [t2] = h2.engine.create(h2.swarm, 'Lead', [one])
  await h2.end('p-atlas')
  assert.equal(h2.engine.get(t2.id)!.attempts, 1)
  assert.equal(h2.prompts.length, 1)
})


test('dirty shared workspace is reported to Lead; workers are never told to reset user changes', async () => {
  const h = harness({ reviewer: false, strays: [['src/parser.ts', 'notes.txt']] })
  const [task] = h.engine.create(h.swarm, 'Lead', [one])
  await h.end('p-atlas')
  assert.match(h.engine.get(task.id)!.note!, /Lead must inspect ownership/)
  assert.equal(h.prompts.length, 1)
  assert.ok(h.prompts.every((p) => !/git checkout|restore them/.test(p.text)))
  assert.equal(h.merges(), 0)
})


test('one task per member: two builders run two tasks, a third waits for whoever frees up first', async () => {
  const h = harness({ reviewer: false, builders: 2 })
  const [a, b, c] = h.engine.create(h.swarm, 'Lead', [1, 2, 3].map((i) => ({ title: `T${i}`, spec: 'x', execution: 'delegated' })))
  await settle()
  // Tasks without files wait until the first task shows the workspace gets worktrees, then start on their own.
  assert.equal(h.engine.get(a.id)!.assignee, 'Atlas')
  assert.equal(h.engine.get(b.id)!.assignee, 'Forge')
  assert.equal(h.engine.get(c.id)!.status, 'queued')
  assert.equal(h.engine.get(c.id)!.note, 'Waiting for a free builder or frontend member.')
  await h.end('p-forge')
  await settle()
  h.engine.pump()
  await settle()
  assert.equal(h.engine.get(c.id)!.assignee, 'Forge')
  assert.equal(h.engine.get(c.id)!.status, 'running')
})

test('assignee is honoured; Lead can implement directly without lending or clearing its context', async () => {
  const h = harness({ builders: 2, reviewer: false })
  const [t] = h.engine.create(h.swarm, 'Lead', [{ title: 'UI', spec: 'x', assignee: 'forge' }])
  await settle()
  assert.equal(h.engine.get(t.id)!.assignee, 'Forge')
  assert.equal(h.prompts[0].pane, 'p-forge')
  assert.throws(() => h.engine.create(h.swarm, 'Lead', [{ title: 'X', spec: 'x', assignee: 'missing' }]), /assignee must name a teammate/)
  const lonely = harness()
  lonely.swarm.members = lonely.swarm.members.filter((m) => m.role !== 'builder')
  const [direct] = lonely.engine.create(lonely.swarm, 'Lead', [{ ...one, execution: undefined }])
  assert.equal(direct.execution, 'lead')
  assert.equal(direct.status, 'awaiting_lead')
  assert.equal(lonely.prompts.length, 0)
  assert.equal((await decide(lonely, direct, 'record_integrated')).status, 'done')
})

test('a named worker returns check evidence to Lead; only an explicit follow-up question wakes a reviewer', async () => {
  const h = harness({ builders: 2 })
  const spec = 'Preserve numeric results because saved formulas depend on them. Check tabs; locale handling is unknown.'
  h.deps.inspect = async () => ({ revision: 'rev', diff: 'diff --git a/src/parser.ts b/src/parser.ts\n+skipTab()' })
  const [task] = h.engine.create(h.swarm, 'Lead', [{ ...one, spec, execution: undefined, assignee: 'forge' }])
  await h.end('p-forge')
  assert.deepEqual(h.prompts.map((p) => p.pane), ['p-forge'])
  for (const detail of [spec, 'src/parser.ts', 'parses 1+2', 'npm test', `tasks/${task.id}`]) assert.ok(h.prompts[0].text.includes(detail))
  const inspected = await h.engine.inspect(h.swarm, task.id)
  assert.equal(inspected.checksCurrent, true)
  assert.match(inspected.task!.checkResult!.output, /npm test \(exit 0/)
  assert.equal(inspected.task!.review, undefined)
  const question = 'Do saved formulas with a tab retain numeric precedence?'
  const reviewing = decide(h, task, 'review', { reason: question })
  await h.end('p-nova')
  const result = await reviewing
  assert.equal(result.review?.revision, 'rev')
  for (const detail of [question, '+skipTab()', 'npm test (exit 0', 'src/parser.ts', 'UI flows not covered']) assert.ok(h.prompts[1].text.includes(detail), detail)
  assert.equal((await decide(h, task)).status, 'done')
  assert.deepEqual(h.prompts.map((p) => p.pane), ['p-forge', 'p-nova'])
})

test('direct work with required review returns findings before acceptance and requires a fresh review after edits', async () => {
  const h = harness({ builders: 2, checks: ['failed'] })
  h.deps.rootDiff = async (root, files) => {
    assert.equal(root, h.swarm.root)
    assert.deepEqual(files, one.files)
    return '+scoped root change'
  }
  const [task] = h.engine.create(h.swarm, 'Lead', [{ ...one, execution: undefined, requestReview: true }])
  const failed = await decide(h, task, 'record_integrated')
  assert.equal(failed.accepted, undefined)
  assert.match(failed.note!, /checks failed/)
  assert.equal(h.prompts.length, 0)
  const pending = decide(h, task, 'record_integrated', { limitations: ['Mobile layout unverified'] })
  await h.end('p-nova')
  assert.equal((await pending).status, 'awaiting_lead')
  assert.match(h.prompts[0].text, /Diff preview:\n\+scoped root change/)
  assert.match(h.prompts[0].text, /Lead observations \(rev\)[\s\S]*1\+2 -> 3 verified[\s\S]*Mobile layout unverified/)
  assert.equal(h.engine.get(task.id)!.review?.revision, 'rev')
  h.setRevision('rev2')
  h.deps.verify = async () => passingCheck('rev2')
  await assert.rejects(decide(h, task, 'record_integrated'), /Code changed/)
  const edited = decide(h, task, 'record_integrated', { revision: 'rev2' })
  await h.end('p-nova')
  assert.equal((await edited).accepted, undefined)
  assert.equal((await decide(h, task, 'record_integrated', { revision: 'rev2' })).status, 'done')
  assert.deepEqual(h.prompts.map((p) => p.pane), ['p-nova', 'p-nova'])
})

test('required review cannot be satisfied by the implementer, an invalid verdict or an old check result', async () => {
  const h = harness({ verdicts: ['APPROVED'] })
  const [own] = h.engine.create(h.swarm, 'Lead', [{ ...one, assignee: 'Nova', requestReview: true }])
  await h.end('p-nova')
  assert.equal(h.engine.get(own.id)!.review?.status, 'unavailable')
  assert.equal((await decide(h, own)).accepted, undefined)
  await assert.rejects(decide(h, own, 'review'), /independent reviewer/)
  const [t] = h.engine.create(h.swarm, 'Lead', [{ ...one, requestReview: true }])
  await h.end('p-atlas')
  h.host.answer = async () => 'APPROVED'
  await h.end('p-nova')
  assert.equal(h.engine.get(t.id)!.review?.status, 'invalid')
  h.engine.opened((await h.engine.inspect(h.swarm, t.id)).task!)
  const pending = decide(h, t)
  await h.end('p-nova')
  assert.equal((await pending).accepted, undefined)
  h.engine.opened((await h.engine.inspect(h.swarm, t.id)).task!)
  h.deps.verify = async () => passingCheck('prior-code')
  const stale = await decide(h, t)
  assert.match(stale.note!, /do not match the inspected revision/)
  assert.equal(h.merges(), 0)
})

test('Lead can revise direct work in the same session; acceptance cannot discard an original criterion', async () => {
  const h = harness()
  const [t] = h.engine.create(h.swarm, 'Lead', [{ ...one, execution: undefined, assignee: 'lead' }])
  assert.throws(() => h.engine.create(h.swarm, 'Lead', [{ ...one, execution: 'lead', assignee: 'Atlas' }]), /conflicts/)
  const criteria = [...t.acceptance, 'parses tabs']
  await decide(h, t, 'revise', { reason: 'Keep compatibility with tab-separated input.', acceptance: criteria })
  await assert.rejects(decide(h, t, 'record_integrated', { acceptance: [criteria[0]] }), /every existing acceptance criterion/)
  assert.equal((await decide(h, t, 'record_integrated')).status, 'done')
  assert.equal(h.prompts.length, 0)
})

test('Lead-owned work cannot bypass a prerequisite or a missing configured check result', async () => {
  const h = harness()
  const [first, next] = h.engine.create(h.swarm, 'Lead', [{ ...one, execution: undefined },
    { ...one, execution: undefined, title: 'Next', depends_on: ['Parser'], checks: ['npm test', 'npm run build'] }])
  await assert.rejects(decide(h, next, 'record_integrated'), /prerequisite/)
  await decide(h, first, 'record_integrated')
  h.deps.verify = async () => passingCheck('rev')
  const result = await decide(h, next, 'record_integrated')
  assert.equal(result.accepted, undefined)
  assert.match(result.checkResult!.output, /Missing successful results/)
  assert.equal(h.prompts.length, 0)
})

test('a named independent teammate can provide the requested review even without a reviewer role', async () => {
  const h = harness({ builders: 2, reviewer: false })
  const [t] = h.engine.create(h.swarm, 'Lead', [{ ...one, assignee: 'Atlas', requestReview: true }])
  await h.end('p-atlas')
  assert.equal(h.engine.get(t.id)!.review?.status, 'unavailable')
  h.host.answer = async () => 'APPROVED\nExercised tabs and precedence in parser.ts.'
  const review = decide(h, t, 'review', { assignee: 'Forge', reason: 'Do tabs preserve precedence?' })
  await h.end('p-forge')
  assert.equal((await review).review?.status, 'valid')
  assert.equal((await decide(h, t)).status, 'done')
})

test('a review requested mid-task still needs current findings after reload and returns to the named reviewer with the original question', async () => {
  const h = harness({ builders: 2, reviewer: false })
  const [task] = h.engine.create(h.swarm, 'Lead', [{ ...one, execution: undefined }])
  h.host.answer = async () => 'APPROVED\nChecked numeric precedence with saved tabs.'
  const question = 'Do saved tabs preserve numeric precedence?'
  const first = decide(h, task, 'review', { assignee: 'Forge', reason: question })
  await h.end('p-forge')
  const saved = await first
  assert.equal(saved.requestReview, true)
  const resumed = harness({ builders: 2, reviewer: false, initial: [saved] })
  resumed.setRevision('rev2')
  resumed.deps.verify = async () => passingCheck('rev2')
  resumed.host.answer = h.host.answer
  const refresh = decide(resumed, task, 'record_integrated', { revision: 'rev2' })
  await resumed.end('p-forge')
  assert.equal((await refresh).accepted, undefined)
  assert.ok(resumed.prompts[0].text.includes(question))
  assert.equal((await decide(resumed, task, 'record_integrated', { revision: 'rev2' })).status, 'done')
  assert.equal(resumed.prompts.length, 1)
})

test('failed prerequisite blocks dependents; record_integrated accepts actual root evidence and unblocks without worker rerun', async () => {
  const h = harness({ reviewer: false, answer: 'RESULT: blocked - missing dependency' })
  const [a, b] = h.engine.create(h.swarm, 'Lead', [one, { title: 'Evaluator', spec: 'Evaluate.', execution: 'delegated', depends_on: ['parser'] }])
  await h.end('p-atlas')
  assert.equal(h.engine.get(a.id)!.status, 'failed')
  assert.equal(h.engine.get(b.id)!.status, 'queued')
  const before = h.prompts.filter((p) => p.text.includes('TASK: Parser')).length
  const accepted = await decide(h, a, 'record_integrated')
  await settle()
  assert.equal(accepted.status, 'done')
  assert.equal(accepted.accepted?.integratedRevision, 'rev')
  assert.equal(h.engine.get(b.id)!.status, 'running')
  assert.equal(h.prompts.filter((p) => p.text.includes('TASK: Parser')).length, before)
  assert.equal(h.merges(), 0)
})


test('create_tasks validates everything first: nothing is created on a bad entry', () => {
  const h = harness()
  assert.throws(() => h.engine.create(h.swarm, 'Lead', [one, { title: 'B', spec: 'x', depends_on: ['nope'] }]), /depends on "nope"/)
  assert.throws(() => h.engine.create(h.swarm, 'Lead', [{ title: 'A', spec: 'x', depends_on: ['B'] }, { title: 'B', spec: 'y', depends_on: ['A'] }]), /in a circle/)
  assert.throws(() => h.engine.create(h.swarm, 'Lead', [{ title: '', spec: 'x' }]), /title/)
  assert.throws(() => h.engine.create(h.swarm, 'Lead', []), /Pass `tasks`/)
  assert.equal(h.engine.list().length, 0)
  assert.throws(() => h.engine.create(h.swarm, 'Lead', [{ title: 'Big', spec: 'x'.repeat(20001) }]), /20000[\s\S]*Reference/)
  assert.throws(() => h.engine.create(h.swarm, 'Lead', [{ title: 'Wide', spec: 'x', files: Array.from({ length: 101 }, (_, i) => `${i}.ts`) }]), /At most 100 files/)
  assert.equal(h.engine.list().length, 0)
  h.swarm.paused = true
  const [boundary] = h.engine.create(h.swarm, 'Lead', [{ title: 'Boundary', spec: 'x'.repeat(20000), files: Array.from({ length: 6 }, (_, i) => `${i}.ts`) }])
  assert.equal(boundary.spec.length, 20000)
  assert.equal(boundary.files.length, 6)
})

test('retry immediately after cancellation waits for the old run and preserves its worktree', async () => {
  const h = harness({ reviewer: false })
  const [task] = h.engine.create(h.swarm, 'Lead', [one])
  await settle()
  const worktree = task.worktree
  h.engine.cancel(task.id)
  h.engine.retry(task.id, 'Keep the existing parser; fix its empty input case.')
  await settle()
  assert.equal(h.engine.get(task.id)!.status, 'running')
  assert.deepEqual(h.engine.get(task.id)!.worktree, worktree)
  assert.equal(h.log.filter((s) => s === 'acquire Atlas').length, 2)
  assert.match(h.prompts.at(-1)!.text, /Coordinator note for this retry: Keep the existing parser/)
  await h.end('p-atlas')
  assert.equal(h.engine.get(task.id)!.status, 'awaiting_lead')
})

test('cancel interrupts the member, gives it back and merges nothing; retry runs it again', async () => {
  const h = harness({ reviewer: false })
  const [task] = h.engine.create(h.swarm, 'Lead', [one])
  await settle()
  h.engine.cancel(task.id)
  await settle()
  assert.equal(h.engine.get(task.id)!.status, 'cancelled')
  assert.ok(h.log.includes('interrupt p-atlas'))
  assert.ok(h.log.includes('release Atlas'))
  assert.match(h.reports[0] ?? '', /cancelled/)
  const worktree = h.engine.get(task.id)!.worktree
  h.engine.retry(task.id, 'Handle empty input too.')
  await settle()
  assert.deepEqual(h.engine.get(task.id)!.worktree, worktree)
  assert.match(h.prompts.at(-1)!.text, /Coordinator note for this retry: Handle empty input too\./)
  await h.end('p-atlas')
  assert.equal(h.engine.get(task.id)!.status, 'awaiting_lead')
})

test('approval waits, transient merge retry and conflicts preserve correct Lead decision state', async () => {
  const h = harness({ reviewer: false, mergeErrors: ['The workspace has local changes. Commit or stash them before merging.'] })
  const [task] = h.engine.create(h.swarm, 'Lead', [one])
  await h.end('p-atlas', 'waiting')
  assert.match(h.engine.get(task.id)!.note!, /Waiting for approval/)
  await h.end('p-atlas')
  assert.equal((await decide(h, task)).status, 'done')
  const c = harness({ reviewer: false, mergeErrors: ['Merge preflight failed. CONFLICT (content): src/parser.ts'] })
  const [t2] = c.engine.create(c.swarm, 'Lead', [one])
  await c.end('p-atlas')
  const result = await decide(c, t2)
  assert.equal(result.status, 'awaiting_lead')
  assert.equal(result.accepted, undefined)
  assert.match(result.note!, /Merge failed: Merge preflight failed/)
})


test('a member that reports RESULT: blocked fails the task with its reason; nothing is checked or merged', async () => {
  const h = harness({ reviewer: false, answer: 'RESULT: blocked - the atlas API it needs does not exist yet\nCHANGED: none' })
  const [task] = h.engine.create(h.swarm, 'Lead', [one])
  await settle()
  await h.end('p-atlas')
  const t = h.engine.get(task.id)!
  assert.equal(t.status, 'failed')
  assert.equal(t.note, 'Atlas is blocked: the atlas API it needs does not exist yet')
  assert.equal(t.mergedCommit, undefined)
})

test('shared-folder execution still obtains advisory review and awaits Lead, with one active worker at a time', async () => {
  const h = harness({ worktrees: false, builders: 2 })
  const [t1, t2] = h.engine.create(h.swarm, 'Lead', [{ ...one, title: 'A', requestReview: true }, { ...one, title: 'B' }])
  await settle()
  assert.match(h.prompts[0].text, /the shared project folder/)
  assert.equal(h.engine.get(t2.id)!.status, 'queued')
  await h.end('p-atlas')
  assert.equal(h.engine.get(t1.id)!.status, 'reviewing')
  await h.end('p-nova')
  assert.equal(h.engine.get(t1.id)!.status, 'awaiting_lead')
  assert.equal(h.engine.get(t2.id)!.status, 'running')
  assert.equal((await decide(h, t1)).status, 'done')
  assert.equal(h.merges(), 0)
})


test('shared folder: tasks with separate files run side by side and check only their own files; overlapping ones wait', async () => {
  const h = harness({ worktrees: false, reviewer: false, builders: 2 })
  const scopes: Array<string[] | undefined> = []
  const verify = h.deps.verify
  h.deps.verify = async (cwd, checks, scope) => { scopes.push(scope); return verify(cwd, checks, scope) }
  const [ocr, media, overlap] = h.engine.create(h.swarm, 'Lead', [
    { ...one, title: 'OCR', files: ['pkg/ocr.py', 'tests/test_ocr.py'] },
    { ...one, title: 'Media', files: ['pkg\\media.py', './tests/test_media.py'] },
    { ...one, title: 'More OCR', files: ['pkg/ocr.py'] }
  ])
  await settle()
  assert.equal(h.engine.get(ocr.id)!.assignee, 'Atlas')
  assert.equal(h.engine.get(media.id)!.assignee, 'Forge')
  assert.equal(h.engine.get(media.id)!.status, 'running')
  assert.equal(h.engine.get(overlap.id)!.status, 'queued')
  assert.match(h.engine.get(overlap.id)!.note ?? '', /Waiting for OCR: it changes the same files/)
  await h.end('p-atlas')
  assert.deepEqual(scopes[0], ['pkg/ocr.py', 'tests/test_ocr.py'])
  assert.equal(h.engine.get(overlap.id)!.status, 'running')
  assert.equal(h.engine.get(overlap.id)!.assignee, 'Atlas')
})

test('shared folder: a task without files runs alone', async () => {
  const h = harness({ worktrees: false, reviewer: false, builders: 2 })
  const [wide, narrow] = h.engine.create(h.swarm, 'Lead', [{ ...one, title: 'Wide', files: [] }, { ...one, title: 'Narrow' }])
  await settle()
  assert.equal(h.engine.get(wide.id)!.status, 'running')
  assert.equal(h.engine.get(narrow.id)!.status, 'queued')
  assert.match(h.engine.get(narrow.id)!.note ?? '', /tasks run together only when each lists its files/)
})

test('tasks running when the app closed load as failed; a paused swarm starts nothing', async () => {
  const running: SwarmTask = { id: 'told', swarmId: 's1', title: 'Old', spec: 'x', acceptance: [], files: [], checks: [], dependsOn: [], agent: 'claude', status: 'running', createdBy: 'Lead', createdAt: 1, updatedAt: 1, attempts: 1, workerId: 'p-atlas' }
  const h = harness({ initial: [running] })
  assert.equal(h.engine.get('told')!.status, 'failed')
  assert.equal(h.engine.get('told')!.workerId, undefined)
  h.swarm.paused = true
  h.engine.retry('told')
  await settle()
  assert.equal(h.prompts.length, 0)
  delete h.swarm.paused
  h.engine.pump()
  await settle()
  assert.equal(h.prompts.length, 1)
})

test('verdicts, blocked summaries and failure text', () => {
  assert.deepEqual(parseVerdict('APPROVED\nLooks good.'), { status: 'valid', approved: true, notes: 'Looks good.' })
  assert.deepEqual(parseVerdict('Some preamble\n● **CHANGES REQUIRED**\n1. fix x'), { status: 'valid', approved: false, notes: '1. fix x' })
  assert.equal(parseVerdict('I think it is fine').approved, false)
  assert.equal(parseVerdict('CHANGES REQUIRED\nHigh: quota.ts line 20 ignores the usage limit. Reproduced by exceeding the budget.').status, 'valid')
  assert.equal(parseVerdict('APPROVED\nQuota exhausted. Try tomorrow.').status, 'unavailable')
  const unlabelled = `The verdict was forgotten.\n${'a'.repeat(9000)}\nHIGH: the client timed out and lost data.\n${'b'.repeat(9000)}`
  assert.deepEqual(parseVerdict(unlabelled), { status: 'invalid', approved: false, notes: unlabelled })
  assert.equal(workerBlocked('RESULT: done\nCHANGED: a.ts'), undefined)
  assert.equal(workerBlocked('• **RESULT: BLOCKED**: missing API key'), 'missing API key')
  assert.equal(workerBlocked('RESULT: blocked'), 'no reason given')
  const long = failureText({ status: 'failed', results: [{ command: 'npm test', exitCode: 1, output: 'x'.repeat(20000), durationMs: 1 }] }, 100)
  assert.ok(long.startsWith('…') && long.length === 101)
})

for (const [answer, status] of [
  // Nothing said is not a badly formatted verdict: the hub hands over an empty answer when none belongs to the request.
  ['', 'unavailable'], ['APPROVED', 'invalid'], ['CHANGES REQUIRED', 'invalid'], ['I think it is fine', 'invalid'],
  ['Quota exhausted. Try tomorrow.', 'unavailable'], ['You hit your usage limit', 'unavailable'], ['tool failed: service offline', 'unavailable']
] as const) {
  test(`review ${JSON.stringify(answer)} stays ${status}, never repairs code or counts as approval`, async () => {
    const h = harness({ verdicts: [answer] })
    const [t] = h.engine.create(h.swarm, 'Lead', [{ ...one, requestReview: true }])
    await h.end('p-atlas'); await h.end('p-nova')
    const result = h.engine.get(t.id)!
    assert.equal(result.status, 'awaiting_lead')
    assert.equal(result.review?.status, status)
    assert.equal(result.review?.approved, false)
    assert.equal(result.attempts, 1)
    assert.equal(h.prompts.filter((p) => p.pane === 'p-atlas').length, 1)
    assert.equal(h.merges(), 0)
  })
}

test('review timeout/tool errors release members and retain work, without charging a builder repair attempt', async () => {
  for (const mode of ['timeout', 'tool error']) {
    const h = harness()
    const [t] = h.engine.create(h.swarm, 'Lead', [{ ...one, requestReview: true }])
    await h.end('p-atlas')
    if (mode === 'tool error') h.host.answer = async () => { throw new Error('Transcript tool failed') }
    await h.end('p-nova', mode === 'timeout' ? 'timeout' : 'idle')
    assert.equal(h.engine.get(t.id)!.review?.status, 'unavailable')
    assert.equal(h.engine.get(t.id)!.status, 'awaiting_lead')
    assert.equal(h.engine.get(t.id)!.attempts, 1)
    assert.ok(h.engine.get(t.id)!.worktree)
    assert.equal(h.lent.size, 0)
  }
})

test('Lead can reject an optional review request and accept with reason plus independent criterion evidence', async () => {
  const h = harness({ verdicts: ['CHANGES REQUIRED\nLow: parser.ts prefer a different variable name; optional style improvement.'] })
  const [t] = h.engine.create(h.swarm, 'Lead', [{ ...one, requestReview: true }])
  await h.end('p-atlas'); await h.end('p-nova')
  // task_status and the report say only that there are findings. Accepting over them needs their words.
  await h.engine.inspect(h.swarm, t.id)
  await assert.rejects(decide(h, t), /not opened the review[\s\S]*optional style improvement/)
  assert.equal(h.merges(), 0)
  assert.equal((await decide(h, t)).status, 'done')
  assert.match(h.engine.get(t.id)!.decisions!.at(-1)!.reason, /outside scope/)
  assert.equal(h.prompts.filter((p) => p.pane === 'p-atlas').length, 1)
})

test('findings the Lead read before its conversation was compacted are shown again', async () => {
  const h = harness({ verdicts: ['CHANGES REQUIRED\nHigh: parser.ts loses the last line.'] })
  const [t] = h.engine.create(h.swarm, 'Lead', [{ ...one, requestReview: true }])
  await h.end('p-atlas'); await h.end('p-nova')
  h.engine.opened((await h.engine.inspect(h.swarm, t.id)).task!)
  h.host.leadSince = () => 1e9
  await assert.rejects(decide(h, t), /loses the last line/)
})

test('a message that arrives while an acceptance runs stops it before anything is integrated', async () => {
  for (const at of ['checks', 'waiting to merge', 'inside the merge', 'record'] as const) {
    const h = harness({ reviewer: false, ...(at === 'waiting to merge' ? { mergeErrors: ['The workspace has local changes'] } : {}) })
    let open = false
    const shown: boolean[] = []
    h.host.waits = (_s, _t, what, room) => { shown.push(room !== undefined); return open ? `Not decided. Arrived before ${what}: #9` : undefined }
    const [t] = h.engine.create(h.swarm, 'Lead', [one])
    await h.end('p-atlas')
    if (at === 'checks') h.deps.verify = async () => { open = true; return passingCheck('rev') }
    if (at === 'waiting to merge') h.deps.sleep = async () => { open = true }
    let git = 0
    if (at === 'inside the merge') h.deps.merge = async (...args) => {
      open = true
      if (!args[5]!()) throw new Error('Integration cancelled.')
      git++
      return { mergedCommit: 'c', taskCommit: 't' }
    }
    if (at === 'record') {
      const verify = h.deps.verify
      let after = false
      h.deps.verify = async (...args) => { const v = await verify(...args); after = true; return v }
      let reads = 0
      h.deps.snapshot = async () => { if (after && ++reads === 2) open = true; return 'rev' }
    }
    const result = await decide(h, t, at === 'record' ? 'record_integrated' : 'accept')
    assert.equal(result.status, 'awaiting_lead', at)
    assert.equal(result.accepted, undefined, at)
    assert.match(result.note!, /^Not decided\. Arrived before .*#9/, at)
    assert.equal(git, 0, at)
    assert.equal(h.merges(), at === 'waiting to merge' ? 1 : 0, at)
    assert.deepEqual([shown[0], shown.slice(1).some(Boolean)], [true, false], at)
    // Settled: the same decision goes through.
    open = false
    h.deps.merge = async () => ({ mergedCommit: 'c', taskCommit: 't' })
    h.deps.verify = async () => passingCheck('rev')
    h.deps.snapshot = async () => 'rev'
    assert.equal((await decide(h, t, at === 'record' ? 'record_integrated' : 'accept')).status, 'done', at)
  }
})

test('a blocker that arrives right behind the merge keeps the task open, and the merge is not repeated', async () => {
  const h = harness({ reviewer: false })
  let open = false
  h.host.waits = (_s, _t, what) => open ? `Not decided. Arrived before ${what}: #9` : undefined
  const [t] = h.engine.create(h.swarm, 'Lead', [one])
  await h.end('p-atlas')
  const merge = h.deps.merge
  h.deps.merge = async (...args) => { const done = await merge(...args); h.deps.snapshot = async () => { open = true; return 'merged' }; return done }
  const held = await decide(h, t)
  assert.deepEqual([held.status, held.accepted, held.mergedCommit?.slice(0, 7), h.merges()], ['awaiting_lead', undefined, 'c0ffee1', 1])
  assert.match(held.note!, /^Not decided\. Arrived before the record: #9[\s\S]*merged as c0ffee123456/)
  open = false
  h.deps.snapshot = async () => 'merged'
  h.deps.verify = async () => passingCheck('merged')
  const done = await decide(h, t, 'accept', { revision: 'merged' })
  assert.deepEqual([done.status, h.merges()], ['done', 1])
})

test('findings count as read only when the refusal that carries them reaches the Lead', async () => {
  const h = harness({ verdicts: ['CHANGES REQUIRED\nHigh: parser.ts loses the last line.'] })
  const [t] = h.engine.create(h.swarm, 'Lead', [{ ...one, requestReview: true }])
  await h.end('p-atlas'); await h.end('p-nova')
  h.host.waits = () => { throw new Error('could not save swarm messages. ENOSPC') }
  await assert.rejects(decide(h, t), /ENOSPC/)
  h.host.waits = () => undefined
  await assert.rejects(decide(h, t), /loses the last line/)
  assert.equal((await decide(h, t)).status, 'done')
})

test('a task that fails while its notes are saved reports nothing once the swarm has stopped', async () => {
  for (const stop of [false, true]) {
    const h = harness({ reviewer: false })
    h.deps.verify = async () => { throw new Error('disk gone') }
    let finish!: () => void
    h.deps.remember = async (_s, t) => { if (t.status === 'failed') await new Promise<void>(r => { finish = r }) }
    const [t] = h.engine.create(h.swarm, 'Lead', [one])
    await h.end('p-atlas')
    assert.equal(h.engine.get(t.id)!.status, 'failed')
    if (stop) h.swarm.status = 'stopped'
    finish()
    await settle()
    assert.equal(h.reports.length, stop ? 0 : 1)
  }
})

test('Lead may request review again after invalid review; attempts stay unchanged', async () => {
  const h = harness({ verdicts: ['', 'APPROVED\nparser.ts: inspected diff and exercised 1+2 -> 3.'] })
  const [t] = h.engine.create(h.swarm, 'Lead', [{ ...one, requestReview: true }])
  await h.end('p-atlas'); await h.end('p-nova')
  const review = decide(h, t, 'review')
  await h.end('p-nova')
  const result = await review
  assert.equal(result.review?.status, 'valid')
  assert.equal(result.status, 'awaiting_lead')
  assert.equal(result.attempts, 1)
})

test('a DONE with incomplete evidence and passing checks never becomes accepted automatically', async () => {
  const h = harness({ reviewer: false, answer: 'RESULT: done' })
  const [t] = h.engine.create(h.swarm, 'Lead', [one])
  await h.end('p-atlas')
  assert.equal(h.engine.get(t.id)!.evidence?.complete, false)
  assert.equal(h.engine.get(t.id)!.checkResult?.passed, true)
  assert.equal(h.engine.get(t.id)!.status, 'awaiting_lead')
  assert.equal(h.engine.get(t.id)!.accepted, undefined)
  await assert.rejects(decide(h, t, 'accept', { evidence: [] }), /every acceptance criterion/)
  assert.equal(h.merges(), 0)
})

test('stale task versions and stale code revisions cannot be accepted, even when checks passed', async () => {
  const h = harness({ reviewer: false })
  const [t] = h.engine.create(h.swarm, 'Lead', [one])
  await h.end('p-atlas')
  const inspected = await h.engine.inspect(h.swarm, t.id)
  assert.equal(inspected.checksCurrent, true)
  await assert.rejects(decide(h, t, 'accept', { expected_version: 0 }), /Stale task version/)
  h.setRevision('new-code')
  await assert.rejects(decide(h, t), /Code changed/)
  assert.equal((await h.engine.inspect(h.swarm, t.id)).checksCurrent, false)
  assert.equal(h.merges(), 0)
})

test('edits during Lead-requested verification invalidate acceptance; merge never reads a newer uninspected revision', async () => {
  const h = harness({ reviewer: false })
  const [t] = h.engine.create(h.swarm, 'Lead', [one])
  await h.end('p-atlas')
  h.deps.verify = async () => { h.setRevision('changed-during-check'); return passingCheck('changed-during-check') }
  const result = await decide(h, t)
  assert.equal(result.status, 'awaiting_lead')
  assert.match(result.note!, /Code changed/)
  assert.equal(result.accepted, undefined)
  assert.equal(h.merges(), 0)
})

test('a late worker answer cannot overwrite manual integration or reopen its accepted dependency', async () => {
  const h = harness({ reviewer: false })
  let resolveAnswer!: (value: string) => void
  h.host.answer = () => new Promise((resolve) => { resolveAnswer = resolve })
  const [a, b] = h.engine.create(h.swarm, 'Lead', [one, { title: 'Next', spec: 'Use parser.', execution: 'delegated', depends_on: ['Parser'] }])
  const late = h.end('p-atlas')
  await settle()
  const integration = decide(h, a, 'record_integrated')
  await settle()
  resolveAnswer('RESULT: blocked - obsolete worker conclusion')
  await late
  const accepted = await integration
  assert.equal(accepted.status, 'done')
  assert.equal(accepted.accepted?.by, 'Lead')
  assert.ok(!h.reports.some((r) => r.includes('obsolete worker conclusion')))
  assert.equal(h.engine.get(b.id)!.status, 'running')
  assert.equal(h.merges(), 0)
})

test('cancelling in-flight verification followed by retry fences the old result and preserves worktree', async () => {
  const h = harness({ reviewer: false })
  let finish!: (v: TaskVerification) => void
  const original = h.deps.verify
  h.deps.verify = () => new Promise((resolve) => { finish = resolve })
  const [t] = h.engine.create(h.swarm, 'Lead', [one])
  await h.end('p-atlas')
  assert.equal(h.engine.get(t.id)!.status, 'checking')
  const worktree = h.engine.get(t.id)!.worktree
  h.engine.cancel(t.id)
  h.engine.retry(t.id, 'New decision: preserve parser and fix errors.')
  h.deps.verify = original
  finish({ status: 'passed', results: [], revision: 'old' })
  await settle()
  assert.equal(h.engine.get(t.id)!.status, 'running')
  assert.deepEqual(h.engine.get(t.id)!.worktree, worktree)
  assert.equal(h.engine.get(t.id)!.checkResult, undefined)
  await h.end('p-atlas')
  assert.equal(h.engine.get(t.id)!.status, 'awaiting_lead')
})

test('restored evidence/Lead decisions survive; legacy auto-done requires explicit acceptance', async () => {
  const h = harness({ reviewer: false })
  const [t] = h.engine.create(h.swarm, 'Lead', [one])
  await h.end('p-atlas')
  const accepted = await decide(h, t)
  const restored = harness({ initial: [accepted] })
  assert.deepEqual(restored.engine.get(t.id)!.accepted, accepted.accepted)
  assert.deepEqual(restored.engine.get(t.id)!.decisions, accepted.decisions)
  assert.equal(restored.engine.get(t.id)!.status, 'done')
  const legacy = harness({ initial: [{ ...accepted, accepted: undefined }] })
  assert.equal(legacy.engine.get(t.id)!.status, 'awaiting_lead')
  assert.equal((await decide(legacy, legacy.engine.get(t.id)!, 'record_integrated')).status, 'done')
})

test('product completion requires current requirement evidence, integration verification and disclosed gaps', () => {
  const s = swarmOf()
  const criterion = { id: 'flow', requirement: 'Player can save and resume the game', status: 'verified' as const, evidence: 'Opened save menu, restarted, resumed at saved position; evidence/playthrough.md', revision: 'rev' }
  const input = { expected_version: 0, reason: 'Derived from mission; tested integrated user journey.', revision: 'rev', criteria: [criterion], complete: true }
  assert.throws(() => assessQuality(s, 'Lead', input, 'rev', [], 1), /integration\/user-flow/)
  const full = { ...input, integration: ['Save -> restart -> resume verified in running app'], report: 'Verified save/resume; limitations: no mobile testing.' }
  assert.equal(assessQuality(s, 'Lead', full, 'rev', [], 1).status, 'complete')
  assert.throws(() => assessQuality(s, 'Lead', full, 'changed', [], 1), /current code revision/)
  assert.throws(() => assessQuality(s, 'Lead', { ...full, criteria: [{ ...criterion, status: 'unverified' }] }, 'rev', [], 1), /Unverified\/failing/)
  assert.throws(() => assessQuality(s, 'Lead', { ...full, criteria: [{ ...criterion, status: 'deferred', reason: 'Product risk accepted; mobile support postponed.' }] }, 'rev', [], 1), /disclose/)
  const deferred = assessQuality(s, 'Lead', { ...full, criteria: [{ ...criterion, status: 'deferred', reason: 'Save support postponed; original mission remains partly unmet.' }], remaining: ['Save/resume is missing'] }, 'rev', [], 1)
  assert.equal(deferred.criteria[0].status, 'deferred')
})

test('Lead controls concurrency and may lend another role for implementation without mandatory review', async () => {
  const h = harness({ builders: 2 })
  h.swarm.quality = assessQuality(h.swarm, 'Lead', { expected_version: 0, reason: 'Serialize risky shared API work.', criteria: [{ id: 'parser', requirement: 'Parses expressions', status: 'unverified' }], max_parallel: 1 }, 'rev', [], 1)
  const [a, b] = h.engine.create(h.swarm, 'Lead', [one, { ...one, title: 'Other' }])
  await settle(); h.engine.pump(); await settle()
  assert.equal(h.engine.get(a.id)!.status, 'running')
  assert.equal(h.engine.get(b.id)!.status, 'queued')
  h.swarm.quality = { ...h.swarm.quality, maxParallel: 2 }
  h.engine.pump(); await settle()
  assert.equal(h.engine.get(b.id)!.status, 'running')
  const h2 = harness()
  const [reviewerBuild] = h2.engine.create(h2.swarm, 'Lead', [{ ...one, assignee: 'Nova', requestReview: false }])
  await settle()
  assert.equal(h2.prompts[0].pane, 'p-nova')
  await h2.end('p-nova')
  assert.equal(h2.engine.get(reviewerBuild.id)!.status, 'awaiting_lead')
  assert.equal(h2.engine.get(reviewerBuild.id)!.review, undefined)
})

test('atomic persistence keeps the newest Lead acceptance and quality history across a real JSON reload', async () => {
  const root = await fs.mkdtemp(join(tmpdir(), 'wsa swarm state '))
  try {
    const h = harness({ reviewer: false })
    const [t] = h.engine.create(h.swarm, 'Lead', [one])
    await h.end('p-atlas')
    const file = join(root, 'swarms.json')
    writeSwarmSnapshot(file, { swarms: [h.swarm], members: [], messages: [], tasks: h.engine.list() })
    const accepted = await decide(h, t)
    h.swarm.quality = assessQuality(h.swarm, 'Lead', { expected_version: 0, reason: 'Task accepted; product flow still unverified.', criteria: [{ id: 'flow', requirement: 'Integrated flow works', status: 'unverified' }] }, 'rev', [accepted], 1)
    writeSwarmSnapshot(file, { swarms: [h.swarm], members: [], messages: [], tasks: h.engine.list() })
    const saved = JSON.parse(await fs.readFile(file, 'utf8'))
    assert.equal(saved.swarms[0].quality.status, 'in_progress')
    const restored = harness({ initial: saved.tasks })
    assert.equal(restored.engine.get(t.id)!.status, 'done')
    assert.deepEqual(restored.engine.get(t.id)!.accepted, accepted.accepted)
    assert.deepEqual(restored.engine.get(t.id)!.decisions, accepted.decisions)
    assert.equal(await fs.access(`${file}.tmp`).then(() => true, () => false), false)
  } finally {
    assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep) && root.includes('wsa swarm state '))
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('stop/cancel cannot mislabel an integration already in progress or erase its pending result', async () => {
  const h = harness({ reviewer: false })
  let finish!: (merged: MergeResult) => void
  h.deps.merge = () => new Promise((resolve) => { finish = resolve })
  const [t] = h.engine.create(h.swarm, 'Lead', [one])
  await h.end('p-atlas')
  const integration = decide(h, t)
  await settle()
  assert.equal(h.engine.get(t.id)!.status, 'merging')
  assert.throws(() => h.engine.cancel(t.id), /Integration is already in progress/)
  stopTeam(h)
  assert.throws(() => h.engine.removeSwarm(h.swarm.id), /in-progress integration/)
  finish({ mergedCommit: 'c0ffee1234567890c0ffee1234567890c0ffee12', taskCommit: 'beef001234567890beef001234567890beef0012' })
  const result = await integration
  assert.equal(result.status, 'awaiting_lead')
  assert.equal(result.interruption?.merge, 'integrated')
  assert.equal(h.engine.get(t.id)!.worktree?.taskCommit, 'beef001234567890beef001234567890beef0012')
  assert.equal(h.engine.get(t.id)!.accepted, undefined)
})

test('manually integrated work is inspected/reviewed at root; a Lead revision starts a fresh checkout from current root', async () => {
  const h = harness({ reviewer: false })
  const [t] = h.engine.create(h.swarm, 'Lead', [one])
  await h.end('p-atlas')
  const branch = h.engine.get(t.id)!.worktree!.branch
  await decide(h, t, 'record_integrated')
  assert.equal((await h.engine.inspect(h.swarm, t.id)).cwd, h.swarm.root)
  await decide(h, t, 'verify')
  assert.equal((await h.engine.inspect(h.swarm, t.id)).cwd, h.swarm.root, 'clearing acceptance for new verification must not point back to the old worker branch')
  await decide(h, t, 'revise', { assignee: 'Atlas', reason: 'New evidence shows an edge case; repair against current integrated code.' })
  await settle()
  assert.notEqual(h.engine.get(t.id)!.worktree!.branch, branch)
  assert.ok(h.engine.get(t.id)!.checkoutId?.startsWith(t.id))
  assert.equal(h.engine.get(t.id)!.accepted, undefined)
  assert.equal(h.engine.get(t.id)!.integrated, undefined)
  assert.ok(h.engine.get(t.id)!.decisions!.find((d) => d.action === 'record_integrated')!.evidence?.length)
})

test('Lead can cancel a failed task as a scope decision, retaining its failure evidence and decision reason', async () => {
  const h = harness({ reviewer: false, answer: 'RESULT: blocked - legacy API missing' })
  const [t] = h.engine.create(h.swarm, 'Lead', [one])
  await h.end('p-atlas')
  assert.equal(h.engine.get(t.id)!.status, 'failed')
  const result = await decide(h, t, 'cancel', { reason: 'Legacy API is outside original scope; requirement deferred with impact documented.' })
  assert.equal(result.status, 'cancelled')
  assert.match(result.summary!, /legacy API missing/)
  assert.equal(result.decisions!.at(-1)!.action, 'cancel')
  assert.match(result.decisions!.at(-1)!.reason, /outside original scope/)
})

test('interrupted worker identity fences retry, cancellation and reassignment until reconciled', async () => {
  const first = harness()
  const [task] = first.engine.create(first.swarm, 'Lead', [one])
  await settle()
  const h = harness({ builders: 2 })
  h.host.unresolved = () => true
  const engine = new SwarmTaskEngine(h.deps, h.host, [task])
  const saved = engine.get(task.id)!
  assert.equal(saved.interruption?.workerId, 'p-atlas')
  await assert.rejects(engine.decide(h.swarm, 'Lead', { id: task.id, action: 'revise', reason: 'retry', assignee: 'Forge', expected_version: saved.version! }), /session/)
  engine.cancel(task.id)
  assert.throws(() => engine.retry(task.id), /session/)
  engine.pump()
  assert.equal(h.log.length, 0)
  h.host.unresolved = () => false
  engine.retry(task.id)
  await settle()
  assert.equal(h.prompts.length, 1)
})

test('a merge interrupted after Git integration still needs record_integrated', async () => {
  const h = harness()
  const [task] = h.engine.create(h.swarm, 'Lead', [one])
  await h.end('p-atlas')
  const engine = new SwarmTaskEngine(h.deps, h.host, [{ ...task, status: 'merging' }])
  // Git out of reach at the start of the app: nothing may run again until a later check answers.
  await engine.reconcileMerges(async () => 'unknown')
  assert.throws(() => engine.retry(task.id), /record_integrated/)
  await engine.reconcileMerges(async () => 'integrated')
  const t = engine.get(task.id)!
  assert.equal(t.status, 'awaiting_lead')
  assert.match(t.note!, /integrated, not recorded/i)
  assert.throws(() => engine.retry(task.id), /record_integrated/)
  await engine.decide(h.swarm, 'Lead', { id: t.id, action: 'record_integrated', reason: 'verified root', expected_version: t.version!, revision: 'rev', evidence: [{ criterion: one.acceptance[0], evidence: 'verified parser' }] })
  assert.equal(engine.get(t.id)?.status, 'done')
  assert.equal(h.merges(), 0)
})

test('a reassigned task is not typed when the original session is at work again before the new worker is ready', async () => {
  const first = harness()
  const [task] = first.engine.create(first.swarm, 'Lead', [one])
  await settle()
  const h = harness({ builders: 2 })
  let busy = false
  h.host.unresolved = (t) => busy && t.interruption?.workerId === 'p-atlas'
  let ready!: () => void
  h.host.reset = () => new Promise((done) => { ready = done })
  const engine = new SwarmTaskEngine(h.deps, h.host, [structuredClone(task)])
  await engine.decide(h.swarm, 'Lead', { id: task.id, action: 'revise', reason: 'Atlas is gone', assignee: 'Forge', expected_version: engine.get(task.id)!.version! })
  await settle()
  busy = true
  ready()
  await settle()
  assert.equal(h.prompts.length, 0)
  assert.equal(engine.get(task.id)!.status, 'failed')
  assert.match(engine.get(task.id)!.note!, /original session/)
  assert.match(h.reports.at(-1)!, /original session/)
  assert.throws(() => engine.retry(task.id), /original session/)
  busy = false
  h.host.reset = async () => undefined
  engine.retry(task.id)
  await settle()
  assert.deepEqual(h.prompts.map((p) => p.pane), ['p-forge'])
  assert.equal(engine.get(task.id)!.interruption, undefined)
})

test('a queued reassignment waits while the original session is at work, says so, and starts once afterwards', async () => {
  const first = harness()
  const [task] = first.engine.create(first.swarm, 'Lead', [one])
  await settle()
  const h = harness({ builders: 2 })
  let busy = false
  h.host.unresolved = (t) => busy && t.interruption?.workerId === 'p-atlas'
  const engine = new SwarmTaskEngine(h.deps, h.host, [structuredClone(task)])
  h.lent.set('Forge', 'other')
  await engine.decide(h.swarm, 'Lead', { id: task.id, action: 'revise', reason: 'Atlas is gone', assignee: 'Forge', expected_version: engine.get(task.id)!.version! })
  busy = true
  h.lent.delete('Forge')
  engine.pump()
  await settle()
  assert.equal(h.prompts.length, 0)
  assert.equal(engine.get(task.id)!.status, 'queued')
  assert.match(engine.get(task.id)!.note!, /had this task before the restart/)
  busy = false
  engine.pump()
  engine.pump()
  await settle()
  assert.deepEqual(h.prompts.map((p) => p.pane), ['p-forge'])
})

test('work that Git already contains stays protected when the app closes again during its checks', async () => {
  const h = harness()
  const [task] = h.engine.create(h.swarm, 'Lead', [one])
  await h.end('p-atlas')
  const evidence = [{ criterion: one.acceptance[0], evidence: 'verified parser' }]
  const engine = new SwarmTaskEngine(h.deps, h.host, [{ ...structuredClone(task), status: 'merging' }])
  await engine.reconcileMerges(async () => 'integrated')
  const verify = h.deps.verify
  h.deps.verify = () => new Promise(() => undefined)
  void engine.decide(h.swarm, 'Lead', { id: task.id, action: 'record_integrated', reason: 'verified root', expected_version: engine.get(task.id)!.version!, revision: 'rev', evidence })
  await settle()
  assert.equal(engine.get(task.id)!.status, 'checking')
  h.deps.verify = verify
  const again = new SwarmTaskEngine(h.deps, h.host, [structuredClone(engine.get(task.id)!)])
  assert.equal(again.get(task.id)!.status, 'awaiting_lead')
  assert.throws(() => again.retry(task.id), /record_integrated/)
  await again.reconcileMerges(async () => 'integrated')
  assert.match(again.get(task.id)!.note!, /integrated, not recorded/i)
  const t = again.get(task.id)!
  await assert.rejects(again.decide(h.swarm, 'Lead', { id: t.id, action: 'revise', reason: 'again', expected_version: t.version! }), /record_integrated/)
  await again.decide(h.swarm, 'Lead', { id: t.id, action: 'record_integrated', reason: 'verified root', expected_version: t.version!, revision: 'rev', evidence })
  assert.equal(again.get(t.id)?.status, 'done')
  assert.equal(h.merges(), 0)
})

test('a second restart during a reassignment still remembers the session that had the task first', async () => {
  const first = harness()
  const [task] = first.engine.create(first.swarm, 'Lead', [one])
  await settle()
  const h = harness({ builders: 2 })
  let busy = false
  h.host.unresolved = (t) => busy && interruptedPanes(t).includes('p-atlas')
  h.host.reset = () => new Promise(() => undefined)
  const engine = new SwarmTaskEngine(h.deps, h.host, [structuredClone(task)])
  await engine.decide(h.swarm, 'Lead', { id: task.id, action: 'revise', reason: 'Atlas is gone', assignee: 'Forge', expected_version: engine.get(task.id)!.version! })
  await settle()
  assert.equal(engine.get(task.id)!.workerId, 'p-forge')
  // The app closes while Forge's CLI is still being prepared: nothing was typed there yet.
  h.host.reset = async () => undefined
  let saved = structuredClone(engine.get(task.id)!)
  for (let i = 0; i < 2; i++) {
    const again = new SwarmTaskEngine(h.deps, h.host, [saved])
    assert.deepEqual(interruptedPanes(again.get(task.id)!).sort(), ['p-atlas', 'p-forge'])
    busy = true
    assert.throws(() => again.retry(task.id), /original session/)
    assert.equal(h.prompts.length, 0)
    saved = structuredClone(again.get(task.id)!)
  }
  busy = false
  h.lent.clear()
  const last = new SwarmTaskEngine(h.deps, h.host, [saved])
  last.retry(task.id)
  await settle()
  assert.deepEqual(h.prompts.map((p) => p.pane), ['p-forge'])
  assert.equal(last.get(task.id)!.interruption, undefined)
})

test('a prompt that never went out runs no check, no review and reports why', async () => {
  const h = harness()
  const [task] = h.engine.create(h.swarm, 'Lead', [{ ...one, requestReview: true }])
  await settle()
  await h.end('p-atlas', 'unsent')
  const t = h.engine.get(task.id)!
  assert.equal(t.status, 'failed')
  assert.match(t.note!, /^Not sent: Atlas/)
  assert.equal(t.checkResult, undefined)
  assert.equal(t.evidence, undefined)
  assert.equal(t.review, undefined)
  assert.ok(!h.log.some((l) => l.startsWith('answer') || l === 'acquire Nova'))
  assert.equal(h.lent.size, 0)
})

test('an unconfirmed prompt keeps the task running until its own answer, checked once', async () => {
  const h = harness({ reviewer: false })
  const [task] = h.engine.create(h.swarm, 'Lead', [one])
  await settle()
  await h.end('p-atlas', 'check')
  assert.equal(h.engine.get(task.id)!.status, 'running')
  assert.match(h.engine.get(task.id)!.note!, /^Not confirmed: Atlas/)
  const version = h.engine.get(task.id)!.version
  await h.end('p-atlas', 'check')
  assert.equal(h.engine.get(task.id)!.version, version, 'the same report changes nothing')
  await h.end('p-atlas', 'waiting')
  assert.equal(h.engine.get(task.id)!.note, 'Waiting for approval in its terminal.')
  assert.ok(!h.log.some((l) => l.startsWith('answer')))
  await h.end('p-atlas')
  const t = h.engine.get(task.id)!
  assert.equal(t.status, 'awaiting_lead')
  assert.equal(t.note, 'Execution finished; Lead must inspect evidence and decide.')
  assert.equal(h.prompts.length, 1)
})

test('a turn that ended without a report is not checked or reviewed', async () => {
  const h = harness({ answer: ' ' })
  const [task] = h.engine.create(h.swarm, 'Lead', [{ ...one, requestReview: true }])
  await settle()
  await h.end('p-atlas')
  const t = h.engine.get(task.id)!
  assert.equal(t.status, 'failed')
  assert.match(t.note!, /ended without a report/)
  assert.equal(t.checkResult, undefined)
  assert.equal(t.review, undefined)
})

for (const [how, verdict, note] of [['unsent', undefined, /^Not sent: Nova/], ['idle', '', /without a verdict/]] as const)
  test(`a reviewer that ${how === 'unsent' ? 'never got the request' : 'said nothing'} gives no verdict and the worker's evidence stays`, async () => {
    const h = harness({ verdicts: verdict === undefined ? [] : [verdict] })
    const [task] = h.engine.create(h.swarm, 'Lead', [{ ...one, requestReview: true }])
    await settle()
    await h.end('p-atlas')
    await h.end('p-nova', how)
    const t = h.engine.get(task.id)!
    assert.equal(t.status, 'awaiting_lead')
    assert.equal(t.review?.status, 'unavailable')
    assert.equal(t.review?.approved, false)
    assert.match(t.review!.notes, note)
    assert.match(t.note!, /requested review did not take place/)
    assert.equal(t.evidence?.complete, true)
    assert.equal(t.checkResult?.passed, true)
    assert.equal(h.merges(), 0)
  })

const FINDING = 'CHANGES REQUIRED\nHIGH src/parser.ts:12 returns zero for 1+2.'
const reviewed = async (o: Parameters<typeof harness>[0]): Promise<{ h: ReturnType<typeof harness>; id: string }> => {
  const h = harness(o)
  const [task] = h.engine.create(h.swarm, 'Lead', [{ ...one, requestReview: true }])
  await settle()
  await h.end('p-atlas')
  return { h, id: task.id }
}
const askAgain = (h: ReturnType<typeof harness>, id: string): Promise<SwarmTask> => h.engine.decide(h.swarm, 'Lead',
  { action: 'review', id, expected_version: h.engine.get(id)!.version!, reason: 'Is the empty input covered?' })

test('a verdict that comes in while the task is cancelled changes nothing', async () => {
  const { h, id } = await reviewed({ verdicts: ['APPROVED\nLooks right.'] })
  let resume!: (revision: string) => void
  h.deps.snapshot = () => new Promise((done) => { resume = done })
  await h.end('p-nova')
  h.engine.cancel(id, 'stop')
  const version = h.engine.get(id)!.version
  resume('rev')
  await settle()
  const t = h.engine.get(id)!
  assert.deepEqual([t.status, t.version, t.review], ['cancelled', version, undefined])
})

test('findings may quote a provider error; a verdict that is only such an error is none', async () => {
  const { h, id } = await reviewed({ verdicts: [`${FINDING}\nReproduced, stderr was:\nError: 429 Too many requests`] })
  await h.end('p-nova')
  assert.equal(h.engine.get(id)!.review?.status, 'valid')
  assert.equal(parseVerdict('CHANGES REQUIRED\nError: 429 Too many requests').status, 'unavailable')
})

test("the reviewer's words are kept when the reviewed revision cannot be confirmed", async () => {
  for (const [snapshot, why] of [
    [async () => { throw new Error('locked checkout') }, /locked checkout/], [async () => 'other', /Code changed during review/]
  ] as Array<[() => Promise<string>, RegExp]>) {
    const { h, id } = await reviewed({ verdicts: [FINDING] })
    h.deps.snapshot = snapshot
    await h.end('p-nova')
    const { review } = h.engine.get(id)!
    assert.equal(review?.status, 'invalid')
    assert.match(review!.notes, why)
    assert.match(review!.notes, /src\/parser\.ts:12/)
  }
})

test('a follow-up review that never took place keeps the findings and says so', async () => {
  const { h, id } = await reviewed({ verdicts: [FINDING] })
  await h.end('p-nova')
  const asked = askAgain(h, id)
  await settle()
  await h.end('p-nova', 'unsent')
  const t = await asked
  assert.match(t.review!.notes, /src\/parser\.ts:12/)
  assert.match(t.note!, /^The requested review did not take place: Not sent: Nova.*The previous review is kept\.$/)
})

for (const cause of ['the code could not be read once', 'the code changed']) test(`findings of a second review are kept beside the first one when ${cause}`, async () => {
  const { h, id } = await reviewed({ verdicts: ['APPROVED\nParser cases tested.', FINDING] })
  await h.end('p-nova')
  const saved: SwarmTask[] = []
  h.deps.remember = async (_, task) => { saved.push(task) }
  const asked = askAgain(h, id)
  await settle()
  if (cause === 'the code changed') h.setRevision('changed')
  else {
    const read = h.deps.snapshot
    h.deps.snapshot = async () => { h.deps.snapshot = read; throw new Error('locked briefly') }
  }
  await h.end('p-nova')
  const t = await asked
  const seen = (await h.engine.inspect(h.swarm, id)).task!
  for (const record of [t, seen, saved.at(-1)!]) {
    assert.equal(record.review!.approved, true, 'the confirmed review stays')
    assert.match(record.unconfirmedReview!.notes, /src\/parser\.ts:12/)
    assert.equal(record.unconfirmedReview!.approved, false)
  }
  assert.match(t.note!, /^Nova answered, but .*unconfirmedReview/)

  // The next decision keeps both with it; a confirmed review replaces them.
  const again = askAgain(h, id)
  await settle()
  await h.end('p-nova')
  const last = await again
  assert.equal(last.unconfirmedReview, undefined)
  assert.match(last.decisions!.at(-1)!.unconfirmedReview!.notes, /src\/parser\.ts:12/)
})

test('the review a decision was made on stays with that decision', async () => {
  const { h, id } = await reviewed({ verdicts: [FINDING, 'APPROVED\nEmpty input returns undefined, tested.'] })
  await h.end('p-nova')
  const asked = askAgain(h, id)
  await settle()
  await h.end('p-nova')
  const t = await asked
  assert.equal(t.review?.approved, true)
  assert.match(t.decisions!.at(-1)!.review!.notes, /src\/parser\.ts:12/)
  await h.engine.decide(h.swarm, 'Lead', { action: 'revise', id, expected_version: t.version!, reason: 'Fix line 12.' })
  assert.equal(h.engine.get(id)!.review, undefined)
  assert.match(h.engine.get(id)!.decisions!.at(-1)!.review!.notes, /Empty input/)
})

test('every prompt of a task starts with a line of its own', async () => {
  const h = harness({ checks: ['failed', 'failed', 'passed'] })
  h.engine.create(h.swarm, 'Lead', [{ ...one, checkRetries: 2 }])
  await settle()
  await h.end('p-atlas')
  await h.end('p-atlas')
  assert.equal(new Set(h.prompts.map((p) => p.text.split('\n')[0])).size, 3)
})

test('usage limit keeps the builder and reviewer on their original leases', async () => {
  const h = harness()
  const [t] = h.engine.create(h.swarm, 'Lead', [{ ...one, requestReview: true }])
  for (const [id, name] of [['p-atlas', 'Atlas'], ['p-nova', 'Nova']]) {
    await h.end(id, 'limit')
    assert.equal(h.engine.get(t.id)?.note, name + ' reached its usage limit. The task goes on when its CLI does.')
    assert.ok(h.waiting.has(id))
    assert.equal(h.engine.get(t.id)?.review, undefined)
    await h.end(id)
  }
  assert.equal(h.engine.get(t.id)?.review?.status, 'valid')
  assert.doesNotMatch(h.engine.get(t.id)?.note ?? '', /usage limit/)
})

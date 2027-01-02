import assert from 'node:assert/strict'
import { mock, test, type TestContext } from 'node:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PtyManager } from './pty'
import { stripAnsi } from './features/delegate-ready'
import { compactCommand, SwarmHub, type SwarmDeps } from './features/swarm'
import type { AgentStatus, PtyCreateOptions } from '../shared/types'
import { modelArgsFor, setLaunchEnvProvider } from './agents'
import { agentEnv, setAgentEnvProvider } from './env'
import { isLean, markLean } from './lean'

function promptPane(t: TestContext, prepare?: () => Promise<string>, size = { cols: 80, rows: 24 }, agent: PtyCreateOptions['agent'] = 'codex') {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  // xterm schedules parsing with setTimeout(fn). Node 22 MockTimers treats an omitted
  // delay as NaN and can defer these frames behind the next one-second Enter check.
  const timers = globalThis.setTimeout
  globalThis.setTimeout = new Proxy(timers, {
    apply(target, receiver, args) {
      args[1] ??= 0
      return Reflect.apply(target, receiver, args)
    }
  })
  t.after(() => { globalThis.setTimeout = timers })
  const nodePty = require('@lydell/node-pty') as typeof import('@lydell/node-pty')
  const writes: string[] = []
  const resizes: number[][] = []
  const spawns: number[][] = []
  let output!: (data: string) => void
  let exit!: (event: { exitCode: number }) => void
  let onWrite = (_data: string): void => undefined
  t.mock.method(nodePty, 'spawn', (_file: string, _args: string[], options: { cols: number; rows: number }) => {
    const { cols, rows } = options
    spawns.push([cols, rows])
    return {
      cols, rows,
      onData: (listener: (data: string) => void) => { output = listener },
      // ConPTY can defer updating cols/rows until the child connects.
      onExit: (listener: typeof exit) => { exit = listener }, kill: () => undefined, resize: (cols: number, rows: number) => resizes.push([cols, rows]),
      write: (data: string) => { writes.push(data); onWrite(data) }
    }
  })
  const errors: string[] = []
  const statuses: [AgentStatus, string?][] = []
  const manager = new PtyManager({
    data: (_id, data) => { if (data.includes('Could not deliver')) errors.push(data) },
    exit: () => undefined, status: (_id, status, attempt) => statuses.push([status, attempt])
  }, prepare)
  manager.create({ id: 'p', agent, cwd: '.', ...size })
  t.after(() => { manager.dispose(); assert.deepEqual(errors, []) })
  const advance = async (ms: number): Promise<void> => {
    // Let both the promise queue and xterm's asynchronous parser drain between ticks.
    await new Promise<void>((resolve) => setImmediate(resolve))
    while (ms > 0) {
      const step = Math.min(ms, 50)
      t.mock.timers.tick(step)
      await new Promise<void>((resolve) => setImmediate(resolve))
      ms -= step
    }
    t.mock.timers.tick(0)
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  const settle = () => (manager as unknown as { settle(): void }).settle()
  return { manager, writes, errors, exit: () => exit({ exitCode: 0 }), spawns, resizes, statuses, settle, output: (screen: string) => output(`\x1b[2J\x1b[H${screen}`), rawOutput: (data: string) => output(data), advance, onWrite: (listener: typeof onWrite) => { onWrite = listener } }
}

test('interactive panes remove inherited NO_COLOR across agent launches and respawns without changing headless env', (t) => {
  const before = process.env.NO_COLOR
  process.env.NO_COLOR = '1'
  t.after(() => {
    if (before === undefined) delete process.env.NO_COLOR
    else process.env.NO_COLOR = before
    setLaunchEnvProvider(() => ({}))
  })
  setLaunchEnvProvider(() => ({ no_color: '1', WSA_COLOR_TEST_CONTEXT: 'preserved' }))
  const nodePty = require('@lydell/node-pty') as typeof import('@lydell/node-pty')
  const launches: Record<string, string>[] = []
  t.mock.method(nodePty, 'spawn', (_file: string, _args: string[] | string, options: Parameters<typeof nodePty.spawn>[2]) => {
    launches.push(options!.env as Record<string, string>)
    return { cols: 80, rows: 24, onData: () => undefined, onExit: () => undefined, kill: () => undefined }
  })
  const manager = new PtyManager({ data: () => undefined, exit: () => undefined, status: () => undefined })
  try {
    for (const agent of ['claude', 'codex', 'antigravity', 'shell'] as const) {
      manager.create({ id: agent, agent, cwd: '.', cols: 80, rows: 24 })
      manager.respawn(agent)
      for (const env of launches.slice(-2)) {
        assert.ok(!Object.keys(env).some((key) => key.toUpperCase() === 'NO_COLOR'))
        assert.equal(env.TERM, 'xterm-256color')
        assert.equal(env.COLORTERM, 'truecolor')
        if (agent !== 'shell') assert.equal(env.WSA_COLOR_TEST_CONTEXT, 'preserved')
      }
      assert.equal(manager.launchInfo(agent)?.env.NO_COLOR, undefined)
    }
    assert.equal(process.env.NO_COLOR, '1')
    assert.equal(agentEnv('claude').NO_COLOR, '1', 'headless callers retain their own output policy')
  } finally { manager.dispose() }
})

test('PTY sends ANSI palette and truecolor sequences to the renderer unchanged', (t) => {
  const nodePty = require('@lydell/node-pty') as typeof import('@lydell/node-pty')
  let output!: (data: string) => void
  t.mock.method(nodePty, 'spawn', () => ({
    cols: 80, rows: 24, onData: (listener: typeof output) => { output = listener },
    onExit: () => undefined, kill: () => undefined
  }))
  const received: string[] = []
  const manager = new PtyManager({ data: (_id, data) => received.push(data), exit: () => undefined, status: () => undefined })
  try {
    manager.create({ id: 'color', agent: 'shell', cwd: '.', cols: 80, rows: 24 })
    const colored = '\x1b[31mred\x1b[0m \x1b[38;5;45mcyan\x1b[0m \x1b[38;2;30;120;240mtruecolor\x1b[0m'
    output(colored)
    assert.deepEqual(received, [colored])
  } finally { manager.dispose() }
})

test('long programmatic pastes wait proportionally before Enter, with a five-second cap', async (t) => {
  const pane = promptPane(t)
  // A second broadcast needs the CLI to release the first input.
  pane.onWrite(data => { if (data === '\r') pane.output('› ') })
  pane.manager.sendPrompt('p', 'x'.repeat(4000))
  await pane.advance(1499)
  assert.equal(pane.writes.filter((w) => w === '\r').length, 0)
  await pane.advance(1)
  assert.equal(pane.writes.filter((w) => w === '\r').length, 1)
  await pane.advance(1100)
  pane.manager.sendPrompt('p', 'x'.repeat(100_000))
  await pane.advance(4999)
  assert.equal(pane.writes.filter((w) => w === '\r').length, 1)
  await pane.advance(1)
  assert.equal(pane.writes.filter((w) => w === '\r').length, 2)
  await pane.advance(1100)
})

test('an unsent paste on the rendered input screen gets at most three Enter retries', async (t) => {
  const pane = promptPane(t)
  pane.manager.sendPrompt('p', 'x'.repeat(4000))
  await pane.advance(1)
  pane.output('› [Pasted Content 4000 chars]\r\n? for shortcuts')
  await pane.advance(10_000)
  assert.equal(pane.writes.filter((w) => w === '\r').length, 4)
})

test('paste retry retains pre-paste input UI when Codex redraws only the input contents', async (t) => {
  const pane = promptPane(t)
  pane.output('› \r\n? for shortcuts')
  await pane.advance(1)
  pane.onWrite((data) => {
    if (data.startsWith('\x1b[200~')) pane.rawOutput('\x1b[1;3H[Pasted Content 4000 chars]\x1b[K')
  })
  pane.manager.sendPrompt('p', 'x'.repeat(4000))
  await pane.advance(10_000)
  assert.equal(pane.writes.filter((w) => w === '\r').length, 4)
})

test('Enter waits until a slowly typed-in paste has stopped redrawing (Codex on Windows)', async (t) => {
  const pane = promptPane(t)
  pane.manager.sendPrompt('p', 'x'.repeat(3000))
  // Codex echoes the paste key by key for ~8s; every redraw is output.
  for (let ms = 0; ms < 8000; ms += 200) {
    pane.output(`› ${'x'.repeat(Math.floor(ms / 10))}`)
    await pane.advance(200)
    assert.equal(pane.writes.filter((w) => w === '\r').length, 0, `Enter sent mid-paste at ${ms}ms`)
  }
  await pane.advance(1000)
  assert.equal(pane.writes.filter((w) => w === '\r').length, 1)
})

test('Enter is retried while the prompt sits inline in the input box, even without "? for shortcuts"', async (t) => {
  const pane = promptPane(t)
  const prompt = '[Swarm message from Lead to you]\nPlease take the parser task.\n(Answer with send_message.)'
  pane.manager.sendPrompt('p', prompt)
  await pane.advance(1)
  pane.output('› [Swarm message from Lead to you]\r\n  Please take the parser task.\r\n  (Answer with send_message.)\r\n\r\n  GPT-6.1-Sol high · D:\work\r\n  ⚠ 1 warning · f2 to view')
  await pane.advance(10_000)
  assert.equal(pane.writes.filter((w) => w === '\r').length, 4)
})

test('no Enter retry once the prompt moved from the input box into the history', async (t) => {
  const pane = promptPane(t)
  const prompt = 'Please take the parser task. (Answer with send_message.)'
  pane.manager.sendPrompt('p', prompt)
  await pane.advance(1)
  pane.output(`› ${prompt}\r\n\r\n• Working (2s • esc to interrupt)\r\n\r\n› Ask Codex to do anything\r\n  GPT-6.1-Sol high`)
  await pane.advance(10_000)
  assert.equal(pane.writes.filter((w) => w === '\r').length, 1)
})

test('only changes in effective size resize the PTY and notify mirrors, even before ConPTY connects', (t) => {
  const { manager, resizes } = promptPane(t)
  const notifications: number[][] = []
  manager.addResizeListener((_id, cols, rows) => notifications.push([cols, rows]))
  manager.resize('p', 80, 24)
  manager.resize('p', 80, 25)
  manager.resize('p', 80, 25)
  manager.resize('p', 80, 24)
  manager.resize('p', 90, 24)
  manager.resize('p', 1, 0)
  manager.resize('p', 2, 1)
  assert.deepEqual(resizes, [[80, 25], [80, 24], [90, 24], [2, 1]])
  assert.deepEqual(notifications, resizes)
  assert.equal(manager.screenLines('p')?.length, 1)
  manager.resize('p', 100, 30)
  assert.equal(manager.respawn('p'), true)
  assert.equal(manager.screenLines('p')?.length, 30)
  manager.resize('p', 100, 30)
  assert.equal(resizes.length, 5)
})

test('reattaching after reload resizes the existing PTY and status screen once before hide/show', async (t) => {
  const pane = promptPane(t, undefined, { cols: 140, rows: 38 })
  const notifications: number[][] = []
  pane.manager.addResizeListener((_id, cols, rows) => notifications.push([cols, rows]))
  const attach = { id: 'p', agent: 'codex', cwd: '.', cols: 90, rows: 22 } as const
  pane.manager.create(attach)
  // An unchanged hide/show sends no resize. The new viewport must already be correct.
  assert.deepEqual(pane.resizes, [[90, 22]])
  pane.output('x'.repeat(91))
  await pane.advance(1)
  const screen = pane.manager.screenLines('p')!
  assert.equal(screen.length, 22)
  assert.deepEqual(screen.slice(0, 2), ['x'.repeat(90), 'x'])
  pane.manager.create(attach)
  pane.manager.resize('p', 90, 22)
  assert.deepEqual(pane.resizes, [[90, 22]])
  assert.deepEqual(notifications, pane.resizes)
  assert.deepEqual(pane.statuses, [['starting', undefined]])
})

test('hidden reload preserves the PTY, screen and trust prompt until the first measured fit', async (t) => {
  const pane = promptPane(t, undefined, { cols: 140, rows: 38 })
  await pane.advance(10_000)
  pane.manager.create({ id: 'p', agent: 'codex', cwd: '.', cols: 0, rows: 0 })
  await pane.advance(300)
  pane.output('Do you trust this folder? Enter to confirm')
  await pane.advance(2000)
  pane.settle()
  assert.equal(pane.manager.status('p'), 'waiting')
  assert.deepEqual(pane.spawns, [[140, 38]])
  assert.deepEqual(pane.resizes, [])
  assert.equal(pane.manager.screenLines('p')?.length, 38)
  pane.manager.resize('p', 90, 22)
  pane.manager.resize('p', 90, 22)
  assert.deepEqual(pane.resizes, [[90, 22]])
  assert.equal(pane.manager.screenLines('p')?.length, 22)
  assert.equal(pane.manager.status('p'), 'waiting')
})

test('a new hidden pane starts with a usable PTY and screen before its first fit', (t) => {
  const pane = promptPane(t, undefined, { cols: 0, rows: 0 })
  assert.deepEqual(pane.spawns, [[80, 24]])
  assert.equal(pane.manager.screenLines('p')?.length, 24)
  pane.manager.resize('p', 80, 24)
  assert.deepEqual(pane.resizes, [])
})

test('shared screen snapshots follow pane dimensions and optionally include bounded scrollback', async (t) => {
  const pane = promptPane(t)
  pane.manager.resize('p', 100, 12)
  pane.output(`${'x'.repeat(90)}\r\nfooter`)
  await pane.advance(1)
  const viewport = pane.manager.screenLines('p')!
  assert.equal(viewport.length, 12)
  assert.equal(viewport[0], 'x'.repeat(90))
  assert.equal(viewport[1], 'footer')
  pane.rawOutput('\r\n' + Array.from({ length: 250 }, (_, i) => `line ${i}`).join('\r\n'))
  await pane.advance(1)
  const history = pane.manager.screenLines('p', true)!
  assert.ok(history.length > 12 && history.length <= 212)
  assert.equal(pane.manager.screenLines('p')!.length, 12)
  assert.equal(history.at(-1), 'line 249')
  assert.equal(pane.manager.screenLines('missing'), undefined)
  pane.manager.kill('p')
  assert.equal(pane.manager.screenLines('p'), undefined)
})

test('Enter retries stop after submission clears the placeholder', async (t) => {
  const pane = promptPane(t)
  pane.manager.sendPrompt('p', 'x'.repeat(4000))
  await pane.advance(1)
  pane.output('› [Pasted Content 4000 chars]\r\n? for shortcuts')
  pane.onWrite((data) => { if (data === '\r') pane.output('Working on the task...\r\n› \r\n? for shortcuts') })
  await pane.advance(10_000)
  assert.equal(pane.writes.filter((w) => w === '\r').length, 1)
})

test('Enter retries do not accept an approval dialog containing a paste placeholder', async (t) => {
  const pane = promptPane(t)
  pane.manager.sendPrompt('p', 'x'.repeat(4000))
  await pane.advance(1)
  pane.output('› [Pasted Content 4000 chars]\r\n? for shortcuts')
  pane.onWrite((data) => { if (data === '\r') pane.output('Do you want to allow this command?\r\n› [Pasted Content 4000 chars]\r\n? for shortcuts') })
  await pane.advance(10_000)
  assert.equal(pane.writes.filter((w) => w === '\r').length, 1)
})

test('broadcast never presses Enter when an approval appears during paste', async (t) => {
  const pane = promptPane(t)
  pane.manager.sendPrompt('p', 'sample task')
  await pane.advance(1)
  pane.output('Do you trust this folder?\r\nEnter to confirm')
  await pane.advance(5000)
  assert.equal(pane.writes.includes('\r'), false)
})

test('manual input cancels a pending automated Enter', async (t) => {
  const pane = promptPane(t)
  const outcome: boolean[] = []
  pane.manager.sendPrompt('p', 'x'.repeat(4000), (submitted) => outcome.push(submitted))
  await pane.advance(100)
  pane.manager.write('p', 'manual text')
  await pane.advance(10_000)
  assert.equal(pane.writes.filter((w) => w === '\r').length, 0)
  assert.deepEqual(outcome, [false])
})

test('only the first task is prepared and queued follow-up prompts stay verbatim', async () => {
  const writes: string[] = []
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const prepared: string[] = []
  const manager = new PtyManager({ data: () => undefined, exit: () => undefined, status: () => undefined }, async (_id, prompt) => {
    prepared.push(prompt)
    await gate
    return `Call memory_context before working.\n${prompt}`
  })
  const session: { promptQueue?: Promise<void> } = Object.assign({}, {
    promptQueue: undefined as Promise<void> | undefined,
    status: 'idle', agent: 'shell', bootScreen: null,
    pty: { write: (data: string) => writes.push(data), kill: () => undefined }
  })
  const sessions = (manager as unknown as { sessions: Map<string, unknown> }).sessions
  sessions.set('p', session)
  try {
    manager.sendPrompt('p', 'first')
    manager.sendPrompt('p', 'second')
    await new Promise<void>((resolve) => setImmediate(resolve))
    assert.deepEqual(prepared, ['first'])
    assert.deepEqual(writes, [])
    release()
    await session.promptQueue
    assert.deepEqual(prepared, ['first'])
    assert.deepEqual(writes, [
      '\x1b[200~Call memory_context before working.\nfirst\x1b[201~', '\r',
      '\x1b[200~second\x1b[201~', '\r'
    ])
  } finally { manager.dispose() }
})

test('a pending memory read cannot deliver an old task into a replacement terminal', async () => {
  const writes: string[] = []
  let release!: () => void
  const manager = new PtyManager({ data: () => undefined, exit: () => undefined, status: () => undefined }, async () => {
    await new Promise<void>((resolve) => { release = resolve })
    return 'Old memory and task'
  })
  const sessions = (manager as unknown as { sessions: Map<string, unknown> }).sessions
  const install = (): { promptQueue?: Promise<void> } => {
    const session = { promptQueue: undefined as Promise<void> | undefined, status: 'idle', bootScreen: null, pty: { write: (text: string) => writes.push(text), kill: () => undefined } }
    sessions.set('p', session)
    return session
  }
  try {
    const old = install()
    manager.sendPrompt('p', 'task')
    await new Promise<void>((resolve) => setImmediate(resolve))
    manager.kill('p')
    install()
    release()
    await old.promptQueue
    assert.deepEqual(writes, [])
  } finally { manager.dispose() }
})

test('pane models reach CLI arguments and survive account respawns', () => {
  const nodePty = require('@lydell/node-pty') as typeof import('@lydell/node-pty')
  const launches: Array<{ file: string; args: string[] }> = []
  const spawn = mock.method(nodePty, 'spawn', (file: string, args: string[] | string) => {
    launches.push({ file, args: args as string[] })
    return { cols: 80, rows: 24, onData: () => undefined, onExit: () => undefined, kill: () => undefined } as unknown as ReturnType<typeof nodePty.spawn>
  })
  const manager = new PtyManager({ data: () => undefined, exit: () => undefined, status: () => undefined })
  try {
    for (const [agent, model, flag] of [
      ['claude', 'claude-sonnet-5-5', '--model'],
      ['codex', 'gpt-6.1-sol', '-m'],
      ['antigravity', 'custom-model', '--model']
    ] as const) {
      manager.create({ id: agent, agent, model, cwd: '.', cols: 80, rows: 24 })
      assert.ok(launches.at(-1)!.args.some((arg) => arg.includes(`'${flag}' '${model}'`)))
      manager.respawn(agent, agent === 'codex' ? ['resume', 'session-id'] : [])
      assert.ok(launches.at(-1)!.args.some((arg) => arg.includes(`'${flag}' '${model}'`)))
    }
    manager.create({ id: 'default', agent: 'codex', model: '', cwd: '.', cols: 80, rows: 24 })
    assert.ok(!launches.at(-1)!.args.join(' ').includes("'-m'"))
  } finally {
    manager.dispose()
    spawn.mock.restore()
  }
})

test('Codex auto-switch passes continue once on resume without typing into the terminal', async (t) => {
  const pane = promptPane(t)
  const launches = t.mock.method(require('@lydell/node-pty'), 'spawn')
  const observed: string[] = []
  pane.manager.addPromptListener((_id, text) => observed.push(text))
  pane.manager.respawn('p', ['resume', 'saved'], undefined, 'backup', 'continue')
  const args = launches.mock.calls[0].arguments[1] as string[]
  assert.match(args.join(' '), /'resume' 'saved' 'continue'/)
  assert.deepEqual(observed, ['continue'])
  pane.output('Do you trust this folder? Enter to confirm')
  await pane.advance(4000)
  assert.deepEqual(pane.writes, [])
})

test('guarded paste waits for a resumed prompt and submits continue once', async (t) => {
  const pane = promptPane(t)
  const schedule = setTimeout
  t.mock.method(globalThis, 'setTimeout', (callback: () => void, delay = 0) => schedule(callback, delay))
  pane.manager.respawn('p', ['resume', 'saved'])
  const submitted = pane.manager.continueResumedPane('p', 'saved')
  await pane.advance(500)
  pane.manager.write('p', '\x1b[1;1R')
  assert.equal(pane.writes.pop(), '\x1b[1;1R')
  await pane.advance(1500)
  assert.deepEqual(pane.writes, [])
  pane.output(codexReady)
  pane.onWrite((text) => { if (text.includes('continue')) pane.output(codexPaste) })
  await pane.advance(1600)
  pane.settle()
  await pane.advance(1900)
  assert.equal(await submitted, true)
  assert.deepEqual(pane.writes, ['\x1b[200~continue\x1b[201~', '\r'])
  assert.equal(await pane.manager.continueResumedPane('p', 'saved'), false)
})

for (const moment of ['never', 'before the paste', 'before Enter']) {
  test('auto-switch continues only while it is wanted, cancelled: ' + moment, async (t) => {
    const pane = promptPane(t)
    const schedule = setTimeout
    t.mock.method(globalThis, 'setTimeout', (callback: () => void, delay = 0) => schedule(callback, delay))
    pane.manager.respawn('p', ['resume', 'saved'])
    let wanted = true
    const submitted = pane.manager.continueResumedPane('p', 'saved', () => wanted)
    await pane.advance(2000)
    pane.output(codexReady)
    pane.onWrite((text) => {
      if (!text.includes('continue')) return
      pane.output(codexPaste)
      if (moment === 'before Enter') wanted = false
    })
    if (moment === 'before the paste') wanted = false
    await pane.advance(1600)
    pane.settle()
    await pane.advance(1900)
    assert.equal(await submitted, moment === 'never')
    const paste = '\x1b[200~continue\x1b[201~'
    assert.deepEqual(pane.writes, moment === 'never' ? [paste, '\r'] : moment === 'before Enter' ? [paste] : [])
  })
}

test('auto-switch does not submit in a fresh pane, dialog, edited prompt or replacement process', async (t) => {
  const pane = promptPane(t)
  assert.equal(await pane.manager.continueResumedPane('p', 'saved'), false)
  for (const action of ['dialog', 'input', 'restart']) {
    pane.manager.respawn('p', ['resume', 'saved'])
    const submitted = pane.manager.continueResumedPane('p', 'saved')
    await pane.advance(500)
    pane.output('› Ask Codex to do anything')
    if (action === 'dialog') pane.output('Do you trust this folder? Enter to confirm')
    if (action === 'input') pane.manager.write('p', 'draft')
    if (action === 'restart') pane.manager.respawn('p')
    await pane.advance(3000)
    assert.equal(await submitted, false)
  }
  assert.deepEqual(pane.writes, ['draft'])
})

test('model overrides use native provider settings and inherit CLI configuration when omitted', () => {
  assert.deepEqual(modelArgsFor('codex', '', { speed: 'normal' }), ['-c', 'service_tier=default'])
  assert.deepEqual(modelArgsFor('codex', undefined), [])
  assert.deepEqual(modelArgsFor('antigravity', 'gemini-4-neon', { reasoningEffort: 'low' }), ['--model', 'gemini-4-neon', '--effort', 'low'])
  assert.deepEqual(modelArgsFor('shell', 'ignored', { reasoningEffort: 'high', speed: 'fast' }), [])
})

test('restore provider arguments precede models; respawn pendingArgs bypass it even when empty', (t) => {
  const nodePty = require('@lydell/node-pty') as typeof import('@lydell/node-pty')
  const launches: string[] = []
  t.mock.method(nodePty, 'spawn', (_file: string, args: string[] | string) => {
    launches.push(Array.isArray(args) ? args.join(' ') : args)
    return { cols: 80, rows: 24, onData: () => undefined, onExit: () => undefined, kill: () => undefined }
  })
  const banners: string[] = []
  const manager = new PtyManager({ data: (_id, data) => banners.push(data), exit: () => undefined, status: () => undefined })
  let calls = 0
  manager.setResumeProvider(() => {
    calls++
    return { args: ['--resume', 'saved-session'], resumed: true }
  })
  try {
    manager.create({ id: 'p', agent: 'claude', model: 'sonnet', reasoningEffort: 'high', cwd: '.', cols: 80, rows: 24 })
    assert.match(launches[0], /'--resume' 'saved-session'.*'--model' 'sonnet' '--effort' 'high'/)
    assert.equal(manager.info('p')?.resumed, true)
    assert.equal(manager.info('p')?.cwd, '.')
    assert.equal(typeof manager.info('p')?.startedAt, 'number')
    assert.ok(banners.some((data) => data.includes('Resumed previous Claude Code session')))
    assert.deepEqual(manager.launchInfo('p')?.extraArgs, ['--resume', 'saved-session'])
    assert.equal(manager.respawn('p', ['--resume', 'account-session']), true)
    assert.equal(calls, 1)
    assert.equal(manager.info('p')?.resumed, false)
    assert.equal((launches[1].match(/--resume/g) ?? []).length, 1)
    assert.ok(launches[1].includes('account-session'))
    manager.respawn('p', [])
    assert.equal(calls, 1)
    assert.ok(!launches[2].includes('--resume'))
    for (const launch of launches) assert.match(launch, /'--effort' 'high'/)
    assert.equal(manager.info('p')?.resumed, false)
  } finally { manager.dispose() }
})

test('first prompt observers receive the prepared text actually delivered to the PTY', async (t) => {
  const pane = promptPane(t)
  const observed: string[] = []
  pane.manager.addPromptListener((_id, text) => observed.push(text))
  pane.manager.sendPrompt('p', 'Find this exact prompt in the rollout')
  await pane.advance(1)
  assert.deepEqual(observed, ['Find this exact prompt in the rollout'])
  assert.equal(pane.writes[0], `\x1b[200~${observed[0]}\x1b[201~`)
})

test('fresh swarm respawns retain pane identity and lean launch arguments without emitting exited', (t) => {
  const nodePty = require('@lydell/node-pty') as typeof import('@lydell/node-pty')
  const launches: string[] = []
  t.mock.method(nodePty, 'spawn', (_file: string, args: string[] | string) => {
    launches.push(Array.isArray(args) ? args.join(' ') : args)
    return { cols: 80, rows: 24, onData: () => undefined, onExit: () => undefined, kill: () => undefined }
  })
  const statuses: AgentStatus[] = []
  const exits: string[] = []
  const manager = new PtyManager({ data: () => undefined, exit: (id) => exits.push(id), status: (_id, status) => statuses.push(status) })
  markLean('lean-member')
  try {
    manager.create({ id: 'lean-member', agent: 'codex', reasoningEffort: 'high', speed: 'fast', cwd: '.', cols: 80, rows: 24 })
    manager.respawn('lean-member', [])
    assert.equal(launches.length, 2)
    for (const launch of launches) {
      assert.equal(launch.split('tool_output_token_limit=6000').length - 1, 1)
      assert.match(launch, /model_auto_compact_token_limit=160000/)
      assert.match(launch, /model_reasoning_effort=high/)
      assert.match(launch, /service_tier=fast/)
    }
    assert.equal(isLean('lean-member'), true)
    assert.ok(!statuses.includes('exited'))
    assert.deepEqual(exits, [])
  } finally {
    markLean('lean-member', false)
    manager.dispose()
  }
})

test('explicit pane closes notify the swarm while respawn preserves membership', () => {
  const exits: string[] = []
  const statuses: Array<[string, AgentStatus]> = []
  const manager = new PtyManager({ data: () => undefined, exit: (id) => exits.push(id), status: (id, status) => statuses.push([id, status]) })
  // Supply inert sessions: the lifecycle under test must not start real CLI processes.
  const sessions = (manager as unknown as { sessions: Map<string, unknown> }).sessions
  const install = (id: string) => sessions.set(id, {
    status: 'idle', bootScreen: null, cwd: '.', agent: 'codex', waitForReady: false,
    pty: { cols: 80, rows: 24, kill: () => undefined }
  })
  const hub = new SwarmHub({
    status: (id) => manager.status(id), screen: () => '', sendPrompt: () => undefined,
    write: () => undefined, restart: (id) => manager.respawn(id, []), lastOutputAt: () => 0,
    emit: () => undefined, save: () => undefined, notify: () => undefined
  })
  manager.addStatusListener((id, status) => hub.onStatus(id, status))
  install('a')
  install('b')
  const swarm = hub.start({ workspaceId: 'w', root: '.', mission: 'test', members: [
    { paneId: 'a', name: 'Alpha', agent: 'codex', role: 'coordinator' },
    { paneId: 'b', name: 'Beta', agent: 'codex', role: 'builder' }
  ] })
  try {
    const recreated: PtyCreateOptions[] = []
    manager.create = (options) => { recreated.push(options); install(options.id) }
    assert.equal(manager.respawn('a', ['--resume']), true)
    assert.equal(recreated[0].id, 'a')
    assert.deepEqual(exits, [])
    assert.deepEqual(statuses, [])
    assert.equal(hub.getSwarm(swarm.id)?.status, 'running')
    assert.ok(hub.findMember('a'))

    manager.kill('a')
    assert.equal(manager.status('a'), undefined)
    assert.deepEqual(exits, ['a'])
    assert.deepEqual(statuses, [['a', 'exited']])
    assert.equal(hub.getSwarm(swarm.id)?.status, 'running')
    assert.throws(() => hub.send(swarm.id, 'user', 'Alpha', 'hello'), /exited/)
    assert.equal(hub.send(swarm.id, 'user', 'Beta', 'hello').delivered, false)

    manager.kill('b')
    manager.kill('b')
    assert.deepEqual(exits, ['a', 'b'])
    assert.equal(hub.getSwarm(swarm.id)?.status, 'stopped')
    assert.throws(() => hub.send(swarm.id, 'user', 'Beta', 'hello'), /not running/)
  } finally {
    manager.dispose()
    hub.stop(swarm.id)
  }
})

function taskPane(t: TestContext, prepare?: () => Promise<string>, agent?: PtyCreateOptions['agent']) {
  const pane = promptPane(t, prepare, undefined, agent)
  // Node 22 mock timers misorder xterm's omitted delay behind the task deadline.
  const schedule = setTimeout
  t.mock.method(globalThis, 'setTimeout', (callback: () => void, delay = 0) => schedule(callback, delay))
  t.mock.timers.tick(10_000)
  const sessions = (pane.manager as unknown as {
    sessions: Map<string, { status: AgentStatus; accountId?: string; lastInput: number; waitingInput?: string }>
  }).sessions
  const session = sessions.get('p')!
  session.status = 'idle'
  session.accountId = 'A'
  return { ...pane, session, submit: (attempt = 'one') => pane.manager.submitTask('p', 'task', attempt, 'A') }
}

const codexReady = '› Ask Codex to do anything'
const codexPaste = '› continue\r\n  GPT-6.1-Sol high · D:\\work'

for (const screen of ['PS C:\\work> ', 'Select login method:', codexReady + '\r\nChoose a profile:', '❯ Try "fix tests"', '']) {
  test('automatic continuation never pastes into ' + (screen || 'an unknown screen'), async (t) => {
    const pane = taskPane(t)
    pane.output(screen)
    const receipt = pane.manager.continueIdle('p')
    await pane.advance(1200)
    assert.deepEqual(pane.writes, [])
    assert.equal(await receipt, false)
  })
}

for (const [name, gap] of [['a space', ' '], ['a non-breaking space', '\u00a0']]) {
  for (const input of ['\x1b[2mTry "fix tests"\x1b[m', '', 'my draft', 'Try "fix tests"']) {
    const draft = !!input && !input.startsWith('\x1b')
    test('automatic Claude continuation with ' + name + ' after its marker and ' + (input ? (draft ? 'the draft ' : 'the suggestion ') + stripAnsi(input) : 'an empty input'), async (t) => {
      const pane = taskPane(t, undefined, 'claude')
      const rule = '─'.repeat(30)
      const draw = (text: string): void => pane.output('\x1b[2J\x1b[H' + rule + '\r\n❯' + gap + text + '\r\n' + rule + '\r\n  ⏵⏵ auto mode on')
      pane.onWrite((data) => {
        if (data.startsWith('\x1b[200~')) draw('continue')
        if (data === '\r') draw('')
      })
      draw(input)
      const receipt = pane.manager.continueIdle('p')
      await pane.advance(2500)
      // A draft of the user is never joined with "continue".
      assert.deepEqual(pane.writes, draft ? [] : ['\x1b[200~continue\x1b[201~', '\r'])
      assert.equal(await receipt, !draft)
    })
  }
}

test('automatic continuation rechecks the active input after the paste', async (t) => {
  const pane = taskPane(t)
  pane.output(codexReady)
  pane.onWrite(() => pane.output(codexPaste + '\r\nSelect login method:'))
  const receipt = pane.manager.continueIdle('p')
  await pane.advance(1600)
  assert.deepEqual(pane.writes, ['\x1b[200~continue\x1b[201~'])
  assert.equal(await receipt, false)
})

for (const marker of ['• Working (2s • esc to interrupt)', '⠋ Working (3s)', 'esc to interrupt']) {
  for (const duringPaste of [false, true]) {
    test('active work despite idle status blocks ' + (duringPaste ? 'Enter ' : 'paste ') + marker, async (t) => {
      const pane = taskPane(t)
      pane.output((duringPaste ? '' : marker + '\r\n') + codexReady)
      pane.onWrite(() => pane.output(marker + '\r\n' + codexPaste))
      const receipt = pane.manager.continueIdle('p')
      await pane.advance(1600)
      assert.deepEqual(pane.writes, duringPaste ? ['\x1b[200~continue\x1b[201~'] : [])
      assert.equal(await receipt, false)
    })
  }
}

// Real accounts IPC handlers and PTY parser, with an inert process and no account files.
async function limitedPane(t: TestContext, dataFile = (name: string): string => 'unused-fixture/' + name) {
  const pane = taskPane(t)
  Object.assign(pane.session, { agent: 'claude' })
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const bind = handlers.set.bind(handlers)
  t.after(() => {
    delete require.cache[require.resolve('./features/accounts')]
    setAgentEnvProvider(() => ({}))
  })
  const { register } = require('./features/accounts') as typeof import('./features/accounts')
  const hits: unknown[][] = []
  let event!: import('../shared/features/accounts').LimitEvent
  register({
    ipc: { handle: bind, on: bind },
    ptys: pane.manager, dataFile,
    send: (channel: string, value: typeof event, ...args: unknown[]) => {
      if (channel === 'accounts:limit') event = value
      if (channel === 'quota:limit-hit') hits.push([value, ...args])
    }
  } as unknown as import('./context').MainContext)
  const rule = '─'.repeat(30)
  const input = (text: string) => [rule, '❯ ' + text, rule, '  ⏵⏵ auto mode on'].join('\r\n')
  // The CLI draws its suggestion faintly. The same words in the normal colour are a draft.
  pane.output("You've hit your session limit · resets 7pm\r\n" + input('\x1b[2mTry "fix tests"\x1b[m'))
  await pane.advance(600)
  assert.ok(event)
  pane.onWrite((text) => { if (text.includes('continue')) pane.output(input('continue')) })
  const token = event.waitId
  const otherHit = (): void => {
    pane.manager.setAccountProvider(() => ({ id: 'A', env: {} }))
    pane.manager.create({ id: 'q', agent: 'claude', cwd: '.', cols: 80, rows: 24 })
    pane.output("You've hit your session limit · resets 7pm")
  }
  return { ...pane, hits, otherHit, latest: () => event, send: (epoch?: number) => handlers.get('accounts:continuePane')!(null, 'p', 'A', token, epoch),
    dismiss: () => handlers.get('accounts:acknowledge')!(null, 'p', token),
    switchTo: (id: string) => handlers.get('accounts:switchPane')!(null, 'p', id, token) as Promise<{ ok: boolean }> }
}

for (const moment of ['while its session is copied', 'after the restart']) {
  test('Dismiss ends an automatic account switch ' + moment, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'wsa-switch-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    writeFileSync(join(dir, 'accounts.json'), JSON.stringify({ accounts: [{ id: 'bbbbbbbb', label: 'B', agent: 'claude' }] }))
    const file = require.resolve('./features/accounts-sessions')
    const real = require('./features/accounts-sessions')
    let copied = (): void => {}
    require.cache[file] = { exports: { ...real, findClaudeSession: async () => ({ sessionId: 'saved', file: 'saved.jsonl' }),
      copySession: async () => { copied(); return 'copy.jsonl' } }, loaded: true } as NodeModule
    t.after(() => { delete require.cache[file] })
    delete require.cache[require.resolve('./features/accounts')]
    const pane = await limitedPane(t, (name) => join(dir, name))
    const respawn = t.mock.method(pane.manager, 'respawn', () => true)
    const wanted: boolean[] = []
    t.mock.method(pane.manager, 'continueResumedPane', async (_id: string, _session: string, valid?: () => boolean) => {
      wanted.push(valid?.() ?? true)
      pane.dismiss()
      wanted.push(valid?.() ?? true)
      return false
    })
    if (moment === 'while its session is copied') copied = () => pane.dismiss()
    const result = await pane.switchTo('bbbbbbbb')
    assert.equal(respawn.mock.callCount(), moment === 'after the restart' ? 1 : 0)
    assert.equal(result.ok, moment === 'after the restart')
    assert.deepEqual(wanted, moment === 'after the restart' ? [true, false] : [])
  })
}

test('a second turn during limit settling reports its own message and token', async (t) => {
  const pane = await limitedPane(t)
  pane.manager.write('p', '\r')
  pane.output("You've hit your session limit · resets 7pm")
  await pane.advance(100)
  pane.manager.write('p', '\r')
  pane.output("You've hit your weekly limit · resets 8pm")
  await pane.advance(500)
  assert.equal(pane.hits.length, 2)
  assert.match(pane.latest().message, /weekly limit/)
})

for (const mode of ['manual', 'manual while working', 'manual with another footer', 'automatic', 'cleared', 'edited']) {
  test('an interrupted paste is reconciled with the composer on retry: ' + mode, async (t) => {
    const pane = taskPane(t)
    pane.output(codexReady)
    pane.onWrite((text) => { if (text.includes('continue')) pane.output(codexPaste) })
    let valid = true
    const first = pane.manager.continueIdle('p', 'A', () => valid)
    await pane.advance(100)
    valid = false
    await pane.advance(1800)
    assert.equal(await first, false)
    const paste = '\x1b[200~continue\x1b[201~'
    assert.deepEqual(pane.writes, [paste])
    if (mode === 'cleared') pane.output(codexReady)
    if (mode === 'edited') pane.output('› continue my draft')
    if (mode === 'manual with another footer') pane.output('› continue\r\n\r\n  GPT-6.1-Sol high · D:\\work\r\n  ⚠ 1 warning · f2 to view')
    if (mode === 'manual while working') pane.output('• Working (esc to interrupt)\r\n' + codexPaste)
    const manual = mode.startsWith('manual')
    const retry = manual ? pane.manager.sendPrompt('p', 'continue') : pane.manager.continueIdle('p')
    await pane.advance(5000)
    if (mode === 'edited') {
      assert.equal(await retry, false)
      assert.deepEqual(pane.writes, [paste])
      return
    }
    if (!manual) assert.equal(await retry, true)
    assert.deepEqual(pane.writes, mode === 'cleared' ? [paste, paste, '\r'] : [paste, '\r'])
  })
}

test('the confirmed Claude report publishes the account hit', async (t) => {
  const pane = await limitedPane(t)
  assert.deepEqual(pane.hits.map((h) => h.slice(0, 2)), [['claude', 'A']])
})

for (const claimed of [false, true]) {
  test('another hit on the account invalidates a ' + (claimed ? 'claimed' : 'pending') + ' continuation', async (t) => {
    const pane = await limitedPane(t)
    const request = claimed ? pane.send() : undefined
    await pane.advance(100)
    pane.otherHit()
    await pane.advance(500)
    const receipt = request ?? pane.send()
    await pane.advance(1500)
    assert.deepEqual(pane.writes, claimed ? ['\x1b[200~continue\x1b[201~'] : [])
    assert.equal(await receipt, 'recheck')
    assert.equal(pane.hits.length, 2)
    if (claimed) {
      const retry = pane.send(pane.hits[1][2] as number)
      await pane.advance(1500)
      assert.equal(await retry, 'sent')
      assert.deepEqual(pane.writes, ['\x1b[200~continue\x1b[201~', '\r'])
    }
  })
}

for (const change of ['draft', 'submit', 'replacement', 'account', 'dismiss']) {
  test('an old limit cannot submit after ' + change + ' even when time goes backwards', async (t) => {
    const pane = await limitedPane(t)
    t.mock.timers.setTime(9000)
    if (change === 'draft') pane.manager.write('p', 'my draft')
    if (change === 'submit') pane.manager.write('p', 'next\r')
    if (change === 'replacement') {
      pane.manager.setAccountProvider(() => ({ id: 'A', env: {} }))
      pane.manager.respawn('p')
      const sessions = (pane.manager as unknown as { sessions: Map<string, typeof pane.session> }).sessions
      sessions.get('p')!.status = 'idle'
      pane.output('─'.repeat(30) + '\r\n❯ Try "fix tests"\r\n' + '─'.repeat(30))
    }
    if (change === 'account') pane.session.accountId = 'B'
    if (change === 'dismiss') pane.dismiss()
    t.mock.timers.setTime(17000)
    const receipt = pane.send()
    await pane.advance(1600)
    assert.equal(await receipt, 'changed')
    assert.ok(!pane.writes.some((s) => s.includes('continue')))
  })
}

test('dismissing a continuation after paste prevents Enter', async (t) => {
  const pane = await limitedPane(t)
  const receipt = pane.send()
  await pane.advance(200)
  assert.equal(pane.writes.length, 1)
  pane.dismiss()
  await pane.advance(1600)
  assert.deepEqual(pane.writes, ['\x1b[200~continue\x1b[201~'])
  assert.notEqual(await receipt, 'sent')
})

test('one wait commits only once even with a frozen wall clock', async (t) => {
  const pane = await limitedPane(t)
  const task = { id: 'board', confirmed: true, expires: Infinity }
  const session = Object.assign(pane.session, { taskAttempt: task })
  const frozen = Date.now()
  const receipt = pane.send()
  await pane.advance(2000)
  t.mock.timers.setTime(frozen)
  const again = pane.send()
  await pane.advance(2000)
  assert.equal(await receipt, 'sent')
  assert.equal(await again, 'changed')
  assert.equal(session.taskAttempt, task)
})

test('continuing an idle pane presses Enter once and leaves its work with the task it had', async (t) => {
  const pane = taskPane(t, async () => assert.fail('A continuation is not a first task'))
  pane.output(codexReady)
  pane.onWrite((text) => { if (text.includes('continue')) pane.output(codexPaste) })
  const receipt = pane.manager.continueIdle('p')
  assert.equal(await pane.manager.continueIdle('p'), false, 'a second one does not queue behind the first')
  await pane.advance(1000)
  assert.equal(await receipt, true)
  assert.deepEqual(pane.writes, ['\x1b[200~continue\x1b[201~', '\r'])
  assert.ok(pane.manager.lastActivity('p') > 0)
  await pane.advance(200)
  pane.output('Working')
  await pane.advance(1100)
  pane.output('More')
  assert.deepEqual(pane.statuses.at(-1), ['working', undefined])
})

for (const change of ['typing', 'approval', 'respawn', 'exit', 'busy']) {
  test('an automatic continue is not submitted after ' + change, async (t) => {
    const pane = taskPane(t)
    pane.output(codexReady)
    pane.onWrite((text) => { if (text.includes('continue')) pane.output(codexPaste) })
    if (change === 'busy') pane.session.status = 'working'
    const receipt = pane.manager.continueIdle('p')
    await pane.advance(100)
    if (change === 'typing') pane.manager.write('p', 'mine')
    if (change === 'approval') pane.output('Do you want to proceed?')
    if (change === 'respawn') pane.manager.respawn('p')
    if (change === 'exit') pane.manager.kill('p')
    await pane.advance(2000)
    assert.equal(await receipt, false)
    assert.ok(!pane.writes.includes('\r'))
  })
}

test('a real resize filters redraws but a repeated size never extends the task activity filter', async (t) => {
  const pane = taskPane(t)
  const receipt = pane.submit()
  await pane.advance(1000)
  assert.equal((await receipt).submitted, true)
  pane.manager.resize('p', 100, 30)
  await pane.advance(700)
  pane.output('Repaint')
  assert.equal(pane.manager.status('p'), 'idle')
  pane.manager.resize('p', 100, 30)
  await pane.advance(100)
  pane.output('Working')
  assert.deepEqual(pane.statuses.at(-1), ['working', undefined])
  await pane.advance(1000)
  pane.manager.resize('p', 100, 30)
  pane.output('Still working')
  assert.deepEqual(pane.statuses.at(-1), ['working', 'one'])
})

test('only sustained activity after task Enter carries the attempt, including resumed work', async (t) => {
  const pane = taskPane(t)
  const receipt = pane.submit()
  await pane.advance(100)
  pane.output('› task')
  await pane.advance(1200)
  assert.equal((await receipt).submitted, true)
  assert.deepEqual(pane.statuses, [['starting', undefined]])
  pane.manager.write('p', '\x1b[1;1R') // xterm reply
  pane.output('Working')
  await pane.advance(999)
  pane.output('Still working')
  assert.deepEqual(pane.statuses.at(-1), ['working', undefined])
  await pane.advance(1)
  pane.output('Confirmed')
  await pane.advance(1700)
  pane.settle()
  pane.output('Working again')
  await pane.advance(1100)
  pane.output('More')
  assert.deepEqual(pane.statuses.slice(1), [['working', undefined], ['working', 'one'], ['idle', 'one'], ['working', 'one']])
  assert.equal(pane.writes.filter((s) => s === '\r').length, 1)
})

for (const boundary of ['input', 'prompt', 'respawn']) {
  test('unconfirmed task ownership ends on ' + boundary, async (t) => {
    const pane = taskPane(t)
    const receipt = pane.submit()
    await pane.advance(1000)
    assert.equal((await receipt).submitted, true)
    pane.output('Working')
    assert.deepEqual(pane.statuses.at(-1), ['working', undefined])
    if (boundary === 'input') pane.manager.write('p', 'user')
    if (boundary === 'prompt') pane.manager.sendPrompt('p', 'new prompt')
    if (boundary === 'respawn') pane.manager.respawn('p')
    await pane.advance(1100)
    pane.output('Would confirm an uninterrupted attempt')
    await pane.advance(2000)
    pane.settle()
    pane.output('New activity')
    await pane.advance(1100)
    pane.output('More activity')
    assert.equal(pane.statuses.at(-1)?.[0], 'working')
    assert.ok(pane.statuses.slice(2).every(([, attempt]) => !attempt))
  })
}

test('a listener replacing the process while output is delivered cannot publish stale work', async (t) => {
  const pane = taskPane(t)
  const receipt = pane.submit()
  await pane.advance(1000)
  assert.equal((await receipt).submitted, true)
  const off = pane.manager.addOutputListener(() => pane.manager.respawn('p'))
  pane.output('Late output')
  off()
  assert.deepEqual(pane.statuses.at(-1), ['starting', undefined])
})

async function approvalPane(t: TestContext, confirmed: boolean) {
  const pane = taskPane(t)
  if (confirmed) {
    const receipt = pane.submit()
    await pane.advance(1000)
    assert.equal((await receipt).submitted, true)
  } else {
    pane.manager.write('p', 'question\r')
    await pane.advance(200)
  }
  pane.output('Working')
  await pane.advance(1000)
  pane.output('Do you want to proceed?')
  await pane.advance(1700)
  pane.settle()
  assert.deepEqual(pane.statuses.at(-1), ['waiting', confirmed ? 'one' : undefined])
  return pane
}

for (const confirmed of [false, true]) {
  test('Escape and one ready redraw settle a dismissed approval exactly once, confirmed=' + confirmed, async (t) => {
    const pane = await approvalPane(t, confirmed)
    const before = pane.statuses.length
    pane.manager.write('p', '\x1b')
    pane.output('› Ask Codex to do anything')
    await pane.advance(1499)
    pane.settle()
    assert.equal(pane.statuses.length, before)
    await pane.advance(100)
    pane.settle()
    await pane.advance(2000)
    pane.settle()
    assert.deepEqual(pane.statuses.slice(before), [['idle', confirmed ? 'one' : undefined]])
  })
}

test('arrow keys and a partial redraw leave a visible approval waiting', async (t) => {
  const pane = await approvalPane(t, false)
  pane.manager.write('p', '\x1b[B')
  await pane.advance(160)
  pane.rawOutput('\x1b[2;1H  Yes\r\n❯ No')
  await pane.advance(2000)
  pane.settle()
  assert.deepEqual(pane.statuses.at(-1), ['waiting', undefined])
})

for (const arrow of [false, true]) {
  test('sustained partial menu redraws keep the approval waiting, arrow=' + arrow, async (t) => {
    const pane = await approvalPane(t, true)
    const before = pane.statuses.length
    if (arrow) pane.manager.write('p', '\x1b[B')
    await pane.advance(160)
    pane.rawOutput('\x1b[2;1H  Yes\r\n❯ No')
    await pane.advance(1080)
    pane.rawOutput('\x1b[3;1H❯ No')
    await pane.advance(2000)
    pane.settle()
    assert.deepEqual(pane.statuses.slice(before), [])
    assert.equal(pane.manager.status('p'), 'waiting')
  })
}

test('a single key dismissing the approval lets sustained work finish once', async (t) => {
  const pane = await approvalPane(t, true)
  const before = pane.statuses.length
  pane.manager.write('p', 'y')
  await pane.advance(160)
  pane.rawOutput('\x1b[2;1HYes')
  await pane.advance(1080)
  pane.output('Running')
  await pane.advance(50)
  assert.deepEqual(pane.statuses.at(-1), ['working', 'one'])
  await pane.advance(1700)
  pane.settle()
  await pane.advance(3100)
  pane.settle()
  assert.deepEqual(pane.statuses.slice(before), [['working', 'one'], ['idle', 'one']])
})

test('a shell question stays waiting while visible and clears after dismissal', async (t) => {
  const pane = taskPane(t)
  pane.manager.kill('p')
  pane.manager.create({ id: 'p', agent: 'shell', cwd: '.', cols: 80, rows: 24 })
  await pane.advance(2000)
  pane.settle()
  pane.manager.write('p', 'example\r')
  await pane.advance(200)
  pane.output('Continue? (y/n)')
  await pane.advance(2000)
  pane.settle()
  assert.deepEqual(pane.statuses.at(-1), ['waiting', undefined])
  pane.manager.write('p', '\x1b[B')
  await pane.advance(2000)
  pane.settle()
  assert.deepEqual(pane.statuses.at(-1), ['waiting', undefined])
  pane.manager.write('p', '\x1b')
  pane.output('PS >')
  await pane.advance(2000)
  pane.settle()
  assert.deepEqual(pane.statuses.at(-1), ['idle', undefined])
})

const terminalReplies = [
  '\x1b[?2004;2$y', '\x1b[4;1$y', '\x1bP1$r0m\x1b\\', '\x1bP0$r\x1b\\',
  '\x1b[8;24;80t', '\x1b[4;800;600t', '\x1b[6;16;8t', '\x1b[I', '\x1b[O',
  '\x1b]4;3;rgb:aaaa/bbbb/cccc\x1b\\', '\x1b[1;1R'
]

test('automatic xterm replies pass through without cancelling a task paste or counting as input', async (t) => {
  const pane = taskPane(t)
  const receipt = pane.submit()
  await pane.advance(100)
  assert.equal(pane.writes.length, 1)
  for (const reply of terminalReplies) pane.manager.write('p', reply)
  await pane.advance(1000)
  assert.equal((await receipt).submitted, true)
  assert.deepEqual(pane.writes.slice(1), [...terminalReplies, '\r'])
  assert.equal(pane.session.lastInput, 0)
})

test('a redraw without user input or with only a terminal reply leaves the approval waiting', async (t) => {
  const pane = await approvalPane(t, false)
  const lastInput = pane.session.lastInput
  for (const reply of ['', ...terminalReplies]) {
    if (reply) pane.manager.write('p', reply)
    pane.output('› Ask Codex to do anything')
    await pane.advance(2000)
    pane.settle()
    assert.deepEqual(pane.statuses.at(-1), ['waiting', undefined], JSON.stringify(reply))
    assert.equal(pane.session.waitingInput, undefined)
    assert.equal(pane.session.lastInput, lastInput)
  }
})

test('a boot trust prompt still waits for a recognized ready screen', async (t) => {
  const pane = taskPane(t)
  pane.manager.kill('p')
  pane.manager.create({ id: 'p', agent: 'codex', cwd: '.', cols: 80, rows: 24, waitForReady: true })
  pane.output('Do you trust this folder?')
  await pane.advance(2000)
  pane.settle()
  assert.deepEqual(pane.statuses.at(-1), ['waiting', undefined])
  pane.manager.write('p', '\x1b')
  pane.output('Loading...')
  await pane.advance(2000)
  pane.settle()
  assert.deepEqual(pane.statuses.at(-1), ['waiting', undefined])
  pane.output('› Ask Codex to do anything')
  await pane.advance(2000)
  pane.settle()
  assert.deepEqual(pane.statuses.at(-1), ['idle', undefined])
})

test('a confirmed task survives approval, input and a follow-up in the same process', async (t) => {
  const pane = await approvalPane(t, true)
  pane.manager.write('p', 'y\r')
  await pane.advance(200)
  pane.output('Running')
  assert.deepEqual(pane.statuses.at(-1), ['working', 'one'])
  pane.manager.write('p', 'follow up\r')
  await pane.advance(200)
  pane.output('Follow up')
  pane.manager.write('p', '\x03')
  await pane.advance(1700)
  pane.settle()
  assert.deepEqual(pane.statuses.slice(2), [['working', 'one'], ['waiting', 'one'], ['working', 'one'], ['idle', 'one']])
  pane.manager.respawn('p')
  await pane.advance(2000)
  pane.settle()
  pane.output('New process')
  await pane.advance(1100)
  pane.output('More')
  assert.ok(pane.statuses.slice(6).every(([, attempt]) => !attempt))
})

for (const redraw of [['› ta', '› tas'], ['› ', '› \r\n? for shortcuts']]) {
  test('brief redraw cannot confirm output after Enter: ' + redraw[0], async (t) => {
    const pane = taskPane(t)
    const receipt = pane.submit()
    await pane.advance(1000)
    assert.equal((await receipt).submitted, true)
    pane.output(redraw[0])
    await pane.advance(400)
    pane.output(redraw[1])
    await pane.advance(1800)
    pane.settle()
    assert.deepEqual(pane.statuses.slice(1), [['working', undefined], ['idle', undefined]])
    await pane.advance(30_000)
    pane.output('Unrelated work')
    await pane.advance(1100)
    pane.output('More')
    assert.ok(!pane.statuses.some(([, attempt]) => attempt))
  })
}

test('a redraw of unsent input after Enter cannot produce a tagged completion', async (t) => {
  const pane = taskPane(t)
  const receipt = pane.submit()
  await pane.advance(1000)
  assert.equal((await receipt).submitted, true)
  pane.rawOutput('\r\n\x1b[0m')
  pane.output('› [Pasted Content 4000 chars]\r\n? for shortcuts')
  await pane.advance(1800)
  pane.settle()
  assert.ok(!pane.statuses.some(([, attempt]) => attempt))
  assert.equal(pane.writes.filter((s) => s === '\r').length, 1)
})

test('task receipt rejects stale idle, wrong account and closed PTY before paste', async (t) => {
  const pane = taskPane(t)
  const refused = { attemptId: 'one', submitted: false }
  for (const status of ['starting', 'working', 'waiting'] as const) {
    pane.session.status = status
    assert.deepEqual(await pane.submit(), refused)
  }
  pane.session.status = 'idle'
  pane.session.accountId = 'B'
  assert.deepEqual(await pane.submit(), refused)
  pane.manager.kill('p')
  assert.deepEqual(await pane.submit(), refused)
  assert.deepEqual(pane.writes, [])
})

test('task receipt acknowledges only after Enter and excludes overlapping submissions', async (t) => {
  const pane = taskPane(t)
  let settled = false
  const receipt = pane.submit().then((result) => { settled = true; return result })
  await pane.advance(100)
  assert.equal(settled, false)
  assert.deepEqual(await pane.submit('two'), { attemptId: 'two', submitted: false })
  await pane.advance(5000)
  assert.equal(settled, true)
  assert.deepEqual(await receipt, { attemptId: 'one', submitted: true })
  assert.deepEqual(pane.writes, ['\x1b[200~task\x1b[201~', '\r'])
})

for (const interruption of ['input', 'change', 'replace', 'dialog', 'busy']) {
  test('task stops before Enter on ' + interruption, async (t) => {
    const pane = taskPane(t)
    const receipt = pane.submit()
    await pane.advance(100)
    if (interruption === 'input') pane.manager.write('p', 'manual')
    if (interruption === 'change') pane.session.accountId = 'B'
    if (interruption === 'replace') pane.manager.respawn('p')
    if (interruption === 'dialog') pane.output('Do you trust this folder?\r\nEnter to confirm')
    if (interruption === 'busy') pane.session.status = 'working'
    await pane.advance(5000)
    assert.deepEqual(await receipt, { attemptId: 'one', submitted: false })
    assert.equal(pane.writes.includes('\r'), false)
  })
}

test('ambiguous Enter failure rejects the task receipt', async (t) => {
  const pane = taskPane(t)
  pane.onWrite((data) => { if (data === '\r') throw new Error('write failed') })
  const failure = assert.rejects(pane.submit(), /write failed/)
  await pane.advance(5000)
  await failure
})

test('task refuses a pending approval even before status catches up', async (t) => {
  const pane = taskPane(t)
  pane.output('Do you trust this folder?\r\nEnter to confirm')
  const receipt = pane.manager.submitTask('p', 'task', 'optional-account')
  await pane.advance(1500)
  assert.deepEqual(await receipt, { attemptId: 'optional-account', submitted: false })
  assert.deepEqual(pane.writes, [])
})

test('task timeout rejects and late preparation cannot paste or submit', async (t) => {
  let release!: (text: string) => void
  const pane = taskPane(t, () => new Promise((resolve) => { release = resolve }))
  const failure = assert.rejects(pane.submit(), /timed out/)
  await pane.advance(100)
  t.mock.timers.tick(60_000)
  await failure
  release('late task')
  await pane.advance(5000)
  assert.deepEqual(pane.writes, [])
})

test('sustained output during task preparation still blocks paste', async (t) => {
  let release!: (text: string) => void
  const pane = taskPane(t, () => new Promise((resolve) => { release = resolve }))
  const receipt = pane.submit()
  for (let i = 0; i < 8; i++) {
    await pane.advance(200)
    pane.output('Working ' + i)
  }
  assert.equal(pane.session.status, 'working')
  release('late task')
  await pane.advance(2000)
  assert.deepEqual(await receipt, { attemptId: 'one', submitted: false })
  assert.deepEqual(pane.writes, [])
})

test('slow task paste waits for redraws to stop before acknowledging one Enter', async (t) => {
  const pane = taskPane(t)
  const text = 'x'.repeat(3000)
  const receipt = pane.manager.submitTask('p', text, 'slow', 'A')
  await pane.advance(100)
  for (let i = 0; i < 40; i++) {
    await pane.advance(200)
    pane.output('> ' + text.slice(0, (i + 1) * 75))
  }
  await pane.advance(650)
  assert.deepEqual(pane.writes, ['\x1b[200~' + text + '\x1b[201~'])
  await pane.advance(500)
  assert.deepEqual(await receipt, { attemptId: 'slow', submitted: true })
  assert.deepEqual(pane.writes.slice(1), ['\r'])
  pane.output('Working')
  assert.equal(pane.session.status, 'working')
})

test('a lingering paste placeholder never triggers a second task Enter', async (t) => {
  const pane = taskPane(t)
  const receipt = pane.manager.submitTask('p', 'x'.repeat(4000), 'large')
  await pane.advance(100)
  pane.output('\u203a [Pasted Content 4000 chars]\r\n? for shortcuts')
  await pane.advance(10_000)
  assert.deepEqual(await receipt, { attemptId: 'large', submitted: true })
  assert.equal(pane.writes.filter((data) => data === '\r').length, 1)
})

function receipts() {
  const outcomes: Array<[boolean, string | undefined]> = []
  return { outcomes, record: (ok: boolean, result?: string) => { outcomes.push([ok, result]) } }
}

test('H5 live composer reads dim suggestions, wrapped Unicode and normal draft cells', async (t) => {
  const pane = promptPane(t, undefined, { cols: 30, rows: 100 })
  const composer = () => pane.manager.composer('p')
  pane.output('› \x1b[2mA new suggestion\x1b[0m')
  await pane.advance(10)
  assert.deepEqual(composer(), { kind: 'empty' })
  const draft = 'Tiếng Việt ' + 'a'.repeat(60) + '你好'
  pane.output('› ' + draft + '\r\n? for shortcuts')
  await pane.advance(10)
  assert.deepEqual(composer(), { kind: 'draft', text: draft })
  pane.output('› \x1b[2m[Pasted Content 4050 chars]\x1b[0m')
  await pane.advance(10)
  assert.equal(composer()?.kind, 'draft')
  pane.output('› first' + '\r\n  more'.repeat(72))
  await pane.advance(10)
  assert.equal(composer()?.kind, 'draft')
})

test('H2 requireEmptyInput drains a pending redraw after preparation before pasting', async (t) => {
  let release!: (text: string) => void
  const pane = promptPane(t, () => new Promise((resolve) => { release = resolve }))
  const r = receipts()
  pane.output('› ')
  await pane.advance(10)
  pane.manager.sendPrompt('p', 'first', r.record, { requireEmptyInput: true })
  await pane.advance(10)
  pane.output('› typing')
  release('prepared')
  await pane.advance(5000)
  assert.deepEqual(r.outcomes, [[false, 'not_pasted']])
  assert.deepEqual(pane.writes, [])
})

test('requireEmptyInput refuses dialogs, missing composers and missing processes', async (t) => {
  const pane = promptPane(t)
  const r = receipts()
  for (const screen of ['Loading...', '› \r\nEnter to confirm']) {
    pane.output(screen)
    pane.manager.sendPrompt('p', 'first', r.record, { requireEmptyInput: true })
    await pane.advance(3000)
  }
  pane.manager.kill('p')
  pane.manager.sendPrompt('p', 'missing', r.record)
  assert.deepEqual(r.outcomes, Array(3).fill([false, 'not_pasted']))
  assert.deepEqual(pane.writes, [])
})

test('H1/H2 an ignored Enter leaves the first prompt in_input and the second untouched', async (t) => {
  const pane = promptPane(t)
  const a = receipts(), b = receipts()
  pane.output('› ')
  pane.onWrite((data) => { if (data.includes('first')) pane.output('› first') })
  pane.manager.sendPrompt('p', 'first', a.record, { requireEmptyInput: true })
  pane.manager.sendPrompt('p', 'second', b.record, { requireEmptyInput: true })
  await pane.advance(8000)
  assert.deepEqual(a.outcomes, [[false, 'in_input']])
  assert.deepEqual(b.outcomes, [[false, 'not_pasted']])
  assert.equal(pane.writes.filter(w => w === '\r').length, 1)
  pane.manager.write('p', '\r')
  pane.manager.kill('p')
  assert.deepEqual(a.outcomes, [[false, 'in_input'], [true, 'manual']])
})

test('a successful automatic Enter reports entered once, including on teardown', async (t) => {
  const pane = promptPane(t)
  const r = receipts()
  pane.output('› ')
  pane.onWrite(data => pane.output(data === '\r' ? '› ' : '› hello'))
  pane.manager.sendPrompt('p', 'hello', r.record, { requireEmptyInput: true })
  await pane.advance(3000)
  pane.manager.kill('p')
  assert.deepEqual(r.outcomes, [[true, 'entered']])
})

for (const end of ['exit', 'kill', 'respawn'] as const) {
  test('M1 ' + end + ' immediately settles both a paste and a queued prompt', async (t) => {
    const pane = promptPane(t)
    const a = receipts(), b = receipts()
    pane.manager.sendPrompt('p', 'first', a.record)
    pane.manager.sendPrompt('p', 'second', b.record)
    await pane.advance(50)
    assert.equal(pane.writes.length, 1)
    if (end === 'exit') pane.exit()
    else pane.manager[end]('p')
    assert.deepEqual(a.outcomes, [[false, 'process_gone']])
    assert.deepEqual(b.outcomes, [[false, 'not_pasted']])
    await pane.advance(5000)
    assert.equal(a.outcomes.length + b.outcomes.length, 2)
    assert.equal(pane.writes.length, 1)
  })
}

test('M1 process death during unresolved preparation never waits for the queue', async (t) => {
  const pane = promptPane(t, () => new Promise(() => {}))
  const r = receipts()
  pane.manager.sendPrompt('p', 'first', r.record)
  pane.manager.sendPrompt('p', 'second', r.record)
  await pane.advance(20)
  pane.manager.kill('p')
  assert.deepEqual(r.outcomes, [[false, 'not_pasted'], [false, 'not_pasted']])
})

test('H3 navigation and approval Enter do not submit, clearing ends ownership before unrelated Enter', async (t) => {
  const pane = promptPane(t)
  const r = receipts()
  pane.manager.sendPrompt('p', 'task', r.record)
  await pane.advance(10)
  pane.output('› task')
  await pane.advance(10)
  pane.manager.write('p', '\x1b[D')
  await pane.advance(1500)
  pane.output('› task\r\nDo you want to allow this command?')
  await pane.advance(10)
  pane.manager.write('p', '\r')
  await pane.advance(10)
  assert.deepEqual(r.outcomes, [[false, 'in_input']])
  pane.output('› task')
  await pane.advance(10)
  pane.manager.write('p', '\x15')
  pane.output('› ')
  await pane.advance(10)
  assert.deepEqual(r.outcomes, [[false, 'in_input']])
  await pane.advance(300)
  assert.deepEqual(r.outcomes, [[false, 'in_input'], [false, 'cleared']])
  pane.output('› another task')
  pane.manager.write('p', '\r')
  await pane.advance(5000)
  assert.deepEqual(r.outcomes, [[false, 'in_input'], [false, 'cleared']])
})

for (const [prompt, input, expected] of [
  ['same\nexact', 'same\r\n  exact', 'manual'],
  ['same\nexact', 'same\r\n  different', 'edited'],
  ['a'.repeat(4000), '[Pasted Content 4000 chars]', 'manual'],
  ['a'.repeat(4000), '[Pasted Content 4001 chars]', 'edited'],
  ['a'.repeat(4000), '[Pasted Content 4000 chars] extra', 'edited'],
  ['original ' + 'x'.repeat(24), 'changed ' + 'x'.repeat(24), 'edited']
] as const) {
  test('H4 immediate Enter uses only the pre-Enter composer for ' + input, async (t) => {
    const pane = promptPane(t)
    const r = receipts()
    pane.manager.sendPrompt('p', prompt, r.record)
    await pane.advance(10)
    pane.output('› ' + input + '\r\n  ? for shortcuts')
    pane.manager.write('p', '\r')
    pane.output('› ')
    await pane.advance(5000)
    assert.deepEqual(r.outcomes, [[expected === 'manual', expected]])
    assert.equal(pane.writes.filter(w => w === '\r').length, 1)
  })
}

test('in_input can resolve to edited once even with multiple Enters', async (t) => {
  const pane = promptPane(t)
  const r = receipts()
  pane.manager.sendPrompt('p', 'task', r.record)
  await pane.advance(10)
  pane.manager.write('p', '!')
  pane.output('› task!')
  await pane.advance(2000)
  pane.manager.write('p', '\r')
  pane.manager.write('p', '\r')
  pane.manager.kill('p')
  assert.deepEqual(r.outcomes, [[false, 'in_input'], [false, 'edited']])
})

test('in_input resolves to process_gone on replacement', async (t) => {
  const pane = promptPane(t)
  const r = receipts()
  pane.manager.sendPrompt('p', 'task', r.record)
  await pane.advance(10)
  pane.manager.write('p', '\x1b[D')
  await pane.advance(2000)
  pane.manager.respawn('p')
  assert.deepEqual(r.outcomes, [[false, 'in_input'], [false, 'process_gone']])
})

test('a draft redraw queued before a new edit cannot prove the edit was reflected on Enter', async (t) => {
  const pane = promptPane(t)
  const r = receipts()
  pane.manager.sendPrompt('p', 'task', r.record)
  await pane.advance(10)
  pane.output('› task')
  pane.manager.write('p', '!')
  pane.manager.write('p', '\r')
  await pane.advance(2500)
  assert.deepEqual(r.outcomes, [[false, 'edited']])
})

test('a later draft cannot take ownership after the automatic Enter has cleared the input', async (t) => {
  const pane = promptPane(t)
  const r = receipts()
  pane.manager.sendPrompt('p', 'first', r.record)
  await pane.advance(10)
  pane.output('› first')
  pane.onWrite(data => { if (data === '\r') pane.output('› ') })
  await pane.advance(850)
  assert.deepEqual(r.outcomes, [])
  await pane.advance(300)
  assert.deepEqual(r.outcomes, [[true, 'entered']])
  pane.output('› other')
  await pane.advance(20)
  pane.manager.write('p', '\r')
  await pane.advance(3000)
  assert.deepEqual(r.outcomes, [[true, 'entered']])
})

for (const [agent, input, expected] of [
  ['claude', '❯ [Pasted text #3 +3 lines]', 'manual'],
  ['claude', '❯ [Pasted text #3 +2 lines]', 'manual'],
  ['claude', '❯ [Pasted text #3 +1 line]', 'edited'],
  ['claude', '❯ [Pasted text #3 +4 lines]', 'edited'],
  ['antigravity', '> một\r\n  hai\r\n  ba', 'manual']
] as const) {
  test('whole input comparison for ' + input, async (t) => {
    const pane = promptPane(t, undefined, { cols: 80, rows: 24 }, agent)
    const r = receipts()
    pane.manager.sendPrompt('p', 'một\nhai\nba', r.record)
    await pane.advance(10)
    pane.output(input)
    pane.manager.write('p', '\r')
    await pane.advance(2500)
    assert.deepEqual(r.outcomes, [[expected === 'manual', expected]])
  })
}

test('failure writing Enter leaves an in_input receipt that a manual Enter can resolve', async (t) => {
  const pane = promptPane(t)
  const r = receipts()
  pane.manager.sendPrompt('p', 'task', r.record)
  await pane.advance(10)
  pane.output('› task')
  pane.onWrite(data => { if (data === '\r') throw new Error('Enter failed') })
  await pane.advance(3000)
  assert.match(pane.errors.shift() ?? '', /Enter failed/)
  assert.equal(pane.manager.turn('p'), 0)
  assert.equal(pane.manager.lastSubmission('p'), 0)
  assert.deepEqual(r.outcomes, [[false, 'in_input']])
  pane.onWrite(() => {})
  pane.manager.write('p', '\r')
  assert.deepEqual(r.outcomes, [[false, 'in_input'], [true, 'manual']])
})

test('guarded preparation cannot race a keystroke whose echo has not arrived', async (t) => {
  let release!: (text: string) => void
  const pane = promptPane(t, () => new Promise(resolve => { release = resolve }))
  pane.output('› ')
  const r = receipts()
  pane.manager.sendPrompt('p', 'first', r.record, { requireEmptyInput: true })
  await pane.advance(20)
  pane.manager.write('p', 'x')
  release('prepared')
  await pane.advance(3000)
  assert.deepEqual(r.outcomes, [[false, 'not_pasted']])
  assert.deepEqual(pane.writes, ['x'])
})

test('a space at the soft-wrap boundary remains part of the whole draft', async (t) => {
  const pane = promptPane(t, undefined, { cols: 12, rows: 10 })
  const prompt = '123456789 next'
  pane.output('› ' + prompt)
  await pane.advance(20)
  assert.deepEqual(pane.manager.composer('p'), { kind: 'draft', text: prompt })
})

test('a live draft with the literal text of a dim suggestion is still a draft', async (t) => {
  const pane = promptPane(t)
  const suggestion = 'Ask Codex to do anything'
  pane.output('› \x1b[2m' + suggestion + '\x1b[0m')
  await pane.advance(20)
  assert.equal(pane.manager.composer('p')?.kind, 'empty')
  pane.output('› ' + suggestion)
  await pane.advance(20)
  assert.equal(pane.manager.composer('p')?.kind, 'draft')
})

for (const echo of ['none', 'too recent', 'queued before key']) {
  test('guarded paste refuses an unconfirmed keystroke before sendPrompt: ' + echo, async (t) => {
    const pane = promptPane(t)
    const r = receipts()
    pane.output('› ')
    await pane.advance(10)
    if (echo === 'queued before key') pane.output('› ')
    pane.manager.write('p', 'x')
    if (echo === 'too recent') pane.output('› ')
    await pane.advance(echo === 'too recent' ? 100 : 800)
    pane.manager.sendPrompt('p', 'task', r.record, { requireEmptyInput: true })
    await pane.advance(2500)
    assert.deepEqual(r.outcomes, [[false, 'not_pasted']])
    assert.deepEqual(pane.writes, ['x'])
    pane.output('› ')
    await pane.advance(600)
    pane.manager.sendPrompt('p', 'retry', undefined, { requireEmptyInput: true })
    await pane.advance(50)
    assert.equal(pane.writes.at(-1), '\x1b[200~retry\x1b[201~')
  })
}

test('an unrelated redraw after an edit cannot make the stale draft a manual match', async (t) => {
  const pane = promptPane(t)
  const r = receipts()
  pane.manager.sendPrompt('p', 'task', r.record)
  await pane.advance(10)
  pane.output('› task')
  await pane.advance(10)
  pane.manager.write('p', '!')
  pane.output('› task\r\n? for shortcuts')
  await pane.advance(20)
  pane.manager.write('p', '\r')
  await pane.advance(2000)
  assert.deepEqual(r.outcomes, [[false, 'edited']])
})

test('erasing the screen briefly and repainting the same draft is not a rendered edit', async (t) => {
  const pane = promptPane(t)
  const r = receipts()
  pane.manager.sendPrompt('p', 'task', r.record)
  await pane.advance(10)
  pane.output('› task')
  await pane.advance(10)
  pane.manager.write('p', '!')
  pane.output('› ')
  await pane.advance(50)
  pane.output('› task')
  await pane.advance(50)
  pane.manager.write('p', '\r')
  await pane.advance(1000)
  assert.deepEqual(r.outcomes, [[false, 'edited']])
})

test('a rendered edit and a rendered undo allow a manual submission of the original text', async (t) => {
  const pane = promptPane(t)
  const r = receipts()
  pane.manager.sendPrompt('p', 'task', r.record)
  await pane.advance(10)
  pane.output('› task')
  await pane.advance(10)
  pane.manager.write('p', '!')
  pane.output('› task!')
  pane.manager.write('p', '\x7f')
  pane.output('› task')
  pane.manager.write('p', '\r')
  await pane.advance(1000)
  assert.deepEqual(r.outcomes, [[true, 'manual']])
})

for (const automatic of [true, false]) {
  test('a replacement draft during a brief blank frame is edited, automatic Enter: ' + automatic, async (t) => {
    const pane = promptPane(t)
    const r = receipts()
    pane.manager.sendPrompt('p', 'first', r.record)
    await pane.advance(10)
    pane.output('› first')
    await pane.advance(10)
    if (automatic) pane.onWrite(data => { if (data === '\r') pane.output('› ') })
    else pane.manager.write('p', '\x1b[D')
    await pane.advance(850)
    if (!automatic) {
      pane.manager.write('p', '\x15')
      pane.output('› ')
      await pane.advance(10)
    }
    pane.output('› other')
    pane.manager.write('p', '\r')
    await pane.advance(2000)
    assert.deepEqual(r.outcomes, automatic ? [[false, 'edited']] : [[false, 'in_input'], [false, 'edited']])
  })
}

test('Enter includes a continuation after a footer-like line in the comparison', async (t) => {
  const pane = promptPane(t)
  const r = receipts()
  pane.manager.sendPrompt('p', 'task', r.record)
  await pane.advance(10)
  pane.output('› task\r\n  GPT-6 fixes\r\n  other request\r\n  ? for shortcuts')
  pane.manager.write('p', '\r')
  await pane.advance(2000)
  assert.deepEqual(r.outcomes, [[false, 'edited']])
})

for (const screen of ['› task\r\nEnter to confirm', '› task\r\nPS D:\\work>']) {
  test('dialog or shell after automatic Enter is not a receipt: ' + screen.split('\n')[1], async (t) => {
    const pane = promptPane(t)
    const r = receipts()
    pane.onWrite(data => pane.output(data === '\r' ? screen : '› task'))
    pane.manager.sendPrompt('p', 'task', r.record)
    await pane.advance(3000)
    assert.deepEqual(r.outcomes, [[false, 'in_input']])
    assert.equal(pane.writes.filter(w => w === '\r').length, 1)
  })
}

test('clearing a retained draft after automatic Enter never confirms submission', async (t) => {
  const pane = promptPane(t)
  const r = receipts()
  pane.onWrite(data => { if (data.includes('task')) pane.output('› task') })
  pane.manager.sendPrompt('p', 'task', r.record)
  await pane.advance(900)
  assert.equal(pane.writes.at(-1), '\r')
  pane.manager.write('p', '\x15')
  pane.output('› ')
  await pane.advance(2000)
  assert.equal(r.outcomes.at(-1)?.[1], 'edited')
  assert.ok(r.outcomes.every(([ok]) => !ok))
})

test('the retry check waits for a late empty repaint to settle before closing the receipt', async (t) => {
  const pane = promptPane(t)
  const r = receipts()
  pane.onWrite(data => {
    if (data === '\r') setTimeout(() => pane.output('› '), 900)
    else pane.output('› task')
  })
  pane.manager.sendPrompt('p', 'task', r.record)
  await pane.advance(1800)
  assert.deepEqual(r.outcomes, [])
  await pane.advance(500)
  assert.deepEqual(r.outcomes, [[true, 'entered']])
  assert.equal(pane.writes.filter(w => w === '\r').length, 1)
})

for (const interrupted of [true, false]) {
  test('transient empty redraw cannot prove ' + (interrupted ? 'cleared' : 'entered'), async (t) => {
    const pane = promptPane(t)
    const r = receipts()
    pane.onWrite(data => { if (data.includes('task')) pane.output('› task') })
    pane.manager.sendPrompt('p', 'task', r.record)
    await pane.advance(100)
    if (interrupted) pane.manager.write('p', '\x1b[D')
    await pane.advance(interrupted ? 1000 : 1550)
    pane.output('› ')
    await pane.advance(150)
    pane.output('› task')
    await pane.advance(6000)
    assert.deepEqual(r.outcomes, [[false, 'in_input']])
    pane.manager.write('p', '\r')
    assert.deepEqual(r.outcomes, [[false, 'in_input'], [true, 'manual']])
  })
}

const claudeRule = '─'.repeat(80)
const claudeWelcome = (input: string) => '  Claude Code v2.1.358\r\n\r\n' + claudeRule + '❯\u00a0' + input + '\r\n' + claudeRule + '  ⏵⏵ auto mode on'
const claudeSnow = '\x1b[?25l\x1b[1;40H⠈ \x1b[2;32H✻\x1b[4;3H\x1b[?25h'

test('Claude welcome decorations do not hide real output or a turn in progress', async t => {
  const pane = promptPane(t, undefined, { cols: 80, rows: 24 }, 'claude')
  await pane.advance(2000)
  pane.output(claudeWelcome(''))
  await pane.advance(1800)
  pane.settle()
  const stream = async (chunk: string): Promise<void> => {
    for (let i = 0; i < 9; i++) {
      pane.rawOutput(chunk)
      await pane.advance(180)
      pane.settle()
    }
  }
  await stream(claudeSnow)
  assert.equal(pane.manager.status('p'), 'idle')
  await stream('\x1b[2;32HLoading tools')
  assert.equal(pane.manager.status('p'), 'working')
  await pane.advance(2000)
  pane.settle()
  assert.equal(pane.manager.status('p'), 'idle')
  pane.manager.write('p', 'question\r')
  await stream(claudeSnow)
  assert.equal(pane.manager.status('p'), 'working')
})

test('Claude Lead gets the mission once while the welcome screen keeps animating', async t => {
  const pane = promptPane(t, undefined, { cols: 80, rows: 24 }, 'claude')
  const { manager } = pane
  const hub = new SwarmHub({
    status: id => manager.status(id), screen: id => manager.screenLines(id)?.join('\n') ?? '',
    composer: id => manager.composer(id), sendPrompt: (...args) => manager.sendPrompt(...args),
    write: () => undefined, restart: () => false, lastOutputAt: () => 0,
    emit: () => undefined, save: () => undefined, notify: () => undefined
  })
  manager.addStatusListener((id, status) => hub.onStatus(id, status))
  const swarm = hub.start({ workspaceId: 'w', root: '.', mission: 'check the startup path', members: [
    { paneId: 'p', name: 'Lead', agent: 'claude', role: 'coordinator' }
  ] })
  pane.onWrite(data => {
    if (data.startsWith('\x1b[200~')) pane.output(claudeWelcome('[Pasted text #1 +' + (data.split('\n').length - 1) + ' lines]'))
    if (data === '\r') pane.output(claudeWelcome(''))
  })
  await pane.advance(2000)
  pane.output(claudeWelcome('\x1b[2mTry "fix tests"\x1b[m'))
  for (let i = 0; i < 18; i++) {
    await pane.advance(150)
    pane.rawOutput(claudeSnow)
    pane.rawOutput('\x1b[m')
    pane.settle()
    hub.pump()
    if (pane.writes.length) break
  }
  await pane.advance(8000)
  hub.pump()
  assert.equal(pane.writes.length, 2)
  assert.match(pane.writes[0], /check the startup path/)
  assert.equal(pane.writes[1], '\r')
  assert.equal(hub.memberStates()[0].hold, undefined)
  hub.stop(swarm.id)
})

/** A Lead in the pane `p`, its mission not given yet. */
function claudeLead(t: TestContext, pane: ReturnType<typeof promptPane>, mission = 'check the startup path', deps: Partial<SwarmDeps> = {}): SwarmHub {
  const { manager } = pane
  const hub = new SwarmHub({
    status: id => manager.status(id), screen: id => manager.screenLines(id)?.join('\n') ?? '',
    composer: id => manager.composer(id), sendPrompt: (...args) => manager.sendPrompt(...args),
    write: () => undefined, restart: () => false, lastOutputAt: () => 0,
    emit: () => undefined, save: () => undefined, notify: () => undefined, ...deps
  })
  manager.addStatusListener((id, status) => hub.onStatus(id, status))
  const swarm = hub.start({ workspaceId: 'w', root: '.', mission, members: [
    { paneId: 'p', name: 'Lead', agent: 'claude', role: 'coordinator' }
  ] })
  t.after(() => hub.stop(swarm.id))
  return hub
}

test('Claude Lead: a stale label after Enter cannot answer the next question before it is drawn', async t => {
  const pane = promptPane(t, undefined, { cols: 80, rows: 24 }, 'claude')
  const hub = claudeLead(t, pane)
  let awaitingApproval = false
  const keys: string[] = []
  pane.onWrite(data => {
    if (awaitingApproval) keys.push(data)
    else if (data === '\r') {
      awaitingApproval = true
      setTimeout(() => pane.output('  Permission to edit files\r\n\r\n❯ 1. Yes\r\n  2. No\r\n'), 1700)
    } else pane.output(claudeWelcome('[Pasted text #1 +' + (data.split('\n').length - 1) + ' lines]'))
  })
  await pane.advance(2000)
  pane.output(claudeWelcome(''))
  for (let i = 0; i < 50; i++) {
    await pane.advance(300)
    pane.settle()
    hub.pump()
  }
  assert.equal(pane.manager.composer('p')?.kind, 'dialog')
  assert.deepEqual(keys, [])
  assert.equal(pane.writes.length, 2)
  assert.ok(pane.writes[0].includes('check the startup path'))
  assert.equal(pane.writes[1], '\r')
  assert.equal(hub.memberStates()[0].mission?.stage, 'pasted')
})

for (const clipped of [true, false]) for (const key of ['', '\x1b[A']) {
  const size = clipped ? { cols: 40, rows: 6 } : { cols: 80, rows: 24 }
  test('Claude Lead: /compact releases the next message at ' + size.cols + 'x' + size.rows + (key ? ' after ↑' : ''), async t => {
    const pane = promptPane(t, undefined, size, 'claude')
    let tokens = 1000
    const hub = claudeLead(t, pane, undefined, {
      confirmPrompt: (id, mark) => pane.manager.confirmPrompt(id, mark),
      context: () => ({ tokens, at: Date.now() })
    })
    const draw = (s = ''): void => pane.output(clipped ? narrow + '❯\u00a0' + s + '\r\n' + narrow + '  ⏵⏵ auto mode on' : claudeWelcome(s))
    const tick = async (n: number): Promise<void> => {
      while (n--) { await pane.advance(5000); pane.settle(); hub.pump() }
    }
    const prompts: string[] = []
    const enters = (): number => pane.writes.filter(data => data === '\r').length
    pane.onWrite(data => {
      if (data.startsWith('\x1b[200~')) {
        const text = data.slice(6, -6)
        prompts.push(text)
        if (text.startsWith('/compact') && clipped) pane.output(text.slice(-150) + '\r\n' + narrow + '  ⏵⏵ auto mode on')
        else draw(text.startsWith('/') ? text : '[Pasted text #1 +' + (text.split('\n').length - 1) + ' lines]')
      }
      if (data === '\r') draw()
    })
    await pane.advance(2000)
    draw()
    await tick(4)
    assert.equal(enters(), 1)
    if (key) pane.manager.write('p', key)
    await tick(2)
    tokens = 200_000
    hub.send(hub.snapshot().swarms[0].id, 'user', 'Lead', 'follow up')
    await tick(14)
    assert.equal(prompts.length, 2)
    assert.equal(prompts[1], compactCommand('claude'))
    assert.equal(enters(), key && clipped ? 1 : 2)
    if (key && clipped) pane.manager.write('p', '\r')
    await pane.advance(500)
    hub.onStatus('p', 'working')
    tokens = 5000
    await pane.advance(5000)
    hub.onStatus('p', 'idle')
    await tick(60)
    assert.equal(prompts.length, 3)
    assert.match(prompts[2], /follow up/)
    assert.equal(enters(), 3)
  })
}

// The CLI draws late what the user typed, or puts an older draft back, after the mission was pasted into an empty input.
for (const [what, input, mission] of [
  ['before its label', (label: string) => 'LOCAL' + label],
  ['on lines above its label', (label: string) => 'older draft\r\n  second line ' + label],
  ['before its label and reads like its beginning', (label: string) => 'You are ' + label],
  ['before its label while the mission quotes a label', (label: string) => 'LOCAL' + label, 'explain [Pasted Content 72 chars]'],
  ['as the label of an older paste', (label: string) => '[Pasted text #1 +40 lines]' + label.replace('#1', '#2')],
  ['behind its label as the older paste that the mission asks about', (label: string) => label.replace('#1', '#2') + '[Pasted text #1 +40 lines]', 'explain [Pasted text #1 +40 lines]']
] as const) for (const when of ['with the paste', 'just before the Enter']) test(`Claude Lead: a draft that appears ${what} ${when} is not sent with the mission`, async t => {
  const pane = promptPane(t, undefined, { cols: 80, rows: 24 }, 'claude'), hub = claudeLead(t, pane, mission)
  let label = ''
  pane.onWrite(data => {
    if (!data.startsWith('\x1b[200~')) return
    label = '[Pasted text #1 +' + (data.split('\n').length - 1) + ' lines]'
    pane.output(claudeWelcome(when === 'with the paste' ? input(label) : label))
  })
  await pane.advance(2000)
  pane.output(claudeWelcome(''))
  for (let i = 0; i < 40 && !pane.writes.length; i++) { await pane.advance(150); pane.settle(); hub.pump() }
  assert.equal(pane.writes.length, 1)
  if (when !== 'with the paste') {
    await pane.advance(700)
    pane.output(claudeWelcome(input(label)))
  }
  await pane.advance(9000)
  hub.pump()
  assert.deepEqual(pane.writes.slice(1), [], 'Enter over a draft')
  assert.equal(hub.memberStates()[0].mission?.stage, 'pasted')
  // The user takes the draft out and presses Enter: that sends the mission, once.
  pane.manager.write('p', '\x7f')
  pane.output(claudeWelcome(label))
  await pane.advance(500)
  pane.manager.write('p', '\r')
  pane.output(claudeWelcome(''))
  await pane.advance(3000)
  hub.pump()
  const pastes = pane.writes.filter(data => data.startsWith('\x1b[200~'))
  assert.equal(pastes.length, 1)
  // Where the screen leaves a doubt the transcript settles it.
  Object.assign((hub as unknown as { deps: object }).deps, { turnRecord: () => ({ startedAt: Date.now(), prompt: pastes[0].slice(6, -6), open: true }) })
  hub.pump()
  assert.equal(hub.memberStates()[0].mission, undefined)
})

// What stands behind the mission got there by a key: the user typed it, called it back or put the cursor before it.
for (const [what, keys, sent] of [['words of the user', ['my own words', '\x01'], false], ['a paste of the user', ['\x1b[200~my own\rwords\x1b[201~'], false],
  ['an older message that the arrow key called back', ['\x1b[A', '\x01'], false], ['a draft that came back with Escape', ['\x1b'], false],
  ['a draft whose file name was picked with Enter', ['my own @wor', '\r', '\x1b[H'], false], ['a hint of the CLI that no key came before', [], true]] as const)
test(`Claude Lead: ${what}, drawn late behind the mission, ${sent ? 'does not hold' : 'holds'} the Enter`, async t => {
  const pane = promptPane(t, undefined, { cols: 80, rows: 24 }, 'claude'), hub = claudeLead(t, pane)
  await pane.advance(2000)
  pane.output(claudeWelcome(''))
  for (const key of keys) pane.manager.write('p', key)
  pane.output(claudeWelcome(''))
  pane.onWrite(data => {
    if (data.startsWith('\x1b[200~')) pane.output(claudeWelcome('[Pasted text #1 +' + (data.split('\n').length - 1) + ' lines]my own words'))
    if (data === '\r') pane.output(claudeWelcome(''))
  })
  for (let i = 0; i < 80 && pane.writes.length <= keys.length; i++) { await pane.advance(150); pane.settle(); hub.pump() }
  await pane.advance(9000)
  hub.pump()
  assert.deepEqual(pane.writes.slice(0, keys.length), keys)
  assert.equal(pane.writes.filter(data => data.includes('check the startup path')).length, 1)
  assert.equal(pane.writes.slice(keys.length).filter(data => data === '\r').length, sent ? 1 : 0)
  assert.equal(hub.memberStates()[0].mission?.stage === 'pasted', !sent)
  if (sent) return
  // The user presses Enter: both are gone, and what stands behind a later prompt is a hint again.
  pane.manager.write('p', '\r')
  await pane.advance(3000)
  hub.pump()
  const outcomes: (string | undefined)[] = []
  pane.manager.sendPrompt('p', 'one\ntwo', (_, outcome) => outcomes.push(outcome), { requireEmptyInput: true })
  await pane.advance(9000)
  assert.deepEqual(outcomes, ['entered'])
})

for (const agent of ['claude', 'codex'] as const) for (const command of [compactCommand(agent)!, 'check the parser'])
for (const mine of [' LOCAL', '<div>', ' <PRIVATE>', ' [<PRIVATE>', '\r\n  ' + command + 'LOCAL'])
test(`${agent}: "${command.slice(0, 16)}" of the app is not sent with ${JSON.stringify(mine)} that the user typed before it and the CLI draws late`, async t => {
  const pane = promptPane(t, undefined, { cols: 80, rows: 24 }, agent), { manager } = pane
  const draw = (text = ''): void => pane.output(agent === 'claude' ? claudeWelcome(text)
    : '› ' + (text || '\x1b[2mAsk Codex to do anything\x1b[0m') + '\r\n  ? for shortcuts')
  await pane.advance(2000)
  draw()
  await pane.advance(500)
  manager.write('p', '\x1b[200~' + mine.replace(/\r\n */, '\r') + '\x1b[201~')
  manager.write('p', '\x01')
  draw()
  await pane.advance(3500)
  pane.settle()
  pane.onWrite(data => {
    if (data.startsWith('\x1b[200~')) draw(command + mine)
    if (data === '\r') draw()
  })
  const outcomes: (string | undefined)[] = []
  manager.sendPrompt('p', command, (_, outcome) => outcomes.push(outcome), { requireEmptyInput: true })
  await pane.advance(9000)
  assert.equal(pane.writes.filter(data => data === `\x1b[200~${command}\x1b[201~`).length, 1)
  assert.equal(pane.writes.includes('\r'), false, 'Enter over the words of the user')
  assert.deepEqual(outcomes, ['in_input'])
})

// An Enter of the user can restore an older message, start a new line or pick a file name. It proves that the input was
// sent only when it follows a prompt of the app that stood there, and the input is empty afterwards.
const rewind = '  Rewind\r\n\r\n  Do you want to restore this message?\r\n❯ 1. Yes\r\n  2. No\r\n'
for (const [what, steps, sent] of [
  ['that a menu put back', ['\x1b', { screen: rewind }, '\r'], false],
  ['that a menu put back, which was not read yet at the Enter', ['\x1b', { screen: rewind, unread: true }, '\r'], false],
  ['of a draft in which Alt+Enter began a new line', ['my words', { screen: claudeWelcome('my words') }, '\x1b\r'], false],
  ['of a draft in which Enter began a new line', ['my words\\', { screen: claudeWelcome('my words\\') }, '\r'], false],
  ['of a draft in which Enter picked a file name', ['my @wor', { screen: claudeWelcome('my @wor') }, '\r'], false],
  ['after an Enter of the user on an empty input', ['\x1b[A', '\r'], false],
  ['after a broadcast that did not look at the input', ['\x1b[A', { broadcast: 'check the parser' }], false],
  ['that nobody put there, after the app sent a prompt', ['\x1b', { prompt: 'check the parser' }], true],
  ['that nobody put there', [], true]
] as [string, (string | { screen: string; unread?: boolean } | { broadcast: string } | { prompt: string })[], boolean][])
test(`words behind a prompt ${what} ${sent ? 'do not hold' : 'hold'} the Enter`, async t => {
  const pane = promptPane(t, undefined, { cols: 80, rows: 24 }, 'claude'), { manager } = pane, outcomes: (string | undefined)[] = []
  const send = async (text: string, behind = '', requireEmptyInput = true): Promise<void> => {
    pane.settle()
    pane.onWrite(data => {
      if (data.startsWith('\x1b[200~')) pane.output(claudeWelcome(text + behind))
      if (data === '\r') pane.output(claudeWelcome(''))
    })
    manager.sendPrompt('p', text, (_, outcome) => outcomes.push(outcome), { requireEmptyInput })
    await pane.advance(9000)
  }
  await pane.advance(2000)
  pane.output(claudeWelcome(''))
  await pane.advance(500)
  for (const step of steps) {
    if (typeof step === 'string') manager.write('p', step)
    else if ('screen' in step) {
      pane.output(step.screen)
      if (step.unread) continue
      await pane.advance(500)
      assert.equal(manager.composer('p')?.kind, step.screen === rewind ? 'dialog' : 'draft')
    } else {
      pane.output(claudeWelcome(''))
      await pane.advance(6000)
      await ('prompt' in step ? send(step.prompt) : send(step.broadcast, '', false))
      assert.deepEqual(outcomes.splice(0), ['entered'])
    }
  }
  pane.output(claudeWelcome(''))
  await pane.advance(6000)
  let before = pane.writes.length
  await send('check the tests', ' review the private notes')
  assert.deepEqual(outcomes.splice(0), [sent ? 'entered' : 'in_input'])
  assert.equal(pane.writes.slice(before).filter(data => data === '\r').length, sent ? 1 : 0)
  if (sent) return
  // One Enter of the user sends both. A hint that the app does not know holds nothing from then on.
  manager.write('p', '\r')
  await pane.advance(3500)
  assert.deepEqual(outcomes.splice(0), ['edited'])
  await send('check the docs', ' a hint of the CLI')
  assert.deepEqual(outcomes.splice(0), ['entered'])
  // Until the user presses a key again. A key between a prompt and its Enter can have changed the input as well.
  manager.write('p', '\x1b[A')
  for (const [keys, outcome] of [[['\x1b[H', '\r'], 'in_input'], [['\r'], 'in_input'], [[], 'entered']] as const) {
    pane.output(claudeWelcome(''))
    await pane.advance(6000)
    await send('check the types', ' an older message')
    assert.deepEqual(outcomes.splice(0), [outcome])
    for (const key of keys) manager.write('p', key)
    await pane.advance(500)
    assert.deepEqual(outcomes.splice(0), keys.length ? ['edited'] : [])
  }
})

test('an Enter of the user on a draft that does not show the prompt of the app is no proof that the input was sent', async t => {
  const pane = promptPane(t, undefined, { cols: 80, rows: 24 }, 'claude'), { manager } = pane, outcomes: (string | undefined)[] = []
  const send = async (text: string): Promise<void> => {
    pane.settle()
    manager.sendPrompt('p', text, (_, outcome) => outcomes.push(outcome), { requireEmptyInput: true })
    await pane.advance(6000)
  }
  await pane.advance(2000)
  pane.output(claudeWelcome(''))
  await pane.advance(500)
  // The CLI opens its menu before it takes in the paste, and shows only what was typed first.
  for (const key of ['my words', '\x1b', '\x1b']) manager.write('p', key)
  await pane.advance(6000)
  await send('check the parser')
  pane.output(claudeWelcome('my words'))
  await pane.advance(500)
  manager.write('p', '\r')
  pane.output(claudeWelcome(''))
  await pane.advance(6000)
  pane.onWrite(data => {
    if (data.startsWith('\x1b[200~')) pane.output(claudeWelcome('check the tests an older message'))
    if (data === '\r') pane.output(claudeWelcome(''))
  })
  await send('check the tests')
  assert.deepEqual(outcomes, ['edited', 'in_input'])
  assert.equal(pane.writes.filter(data => data === '\r').length, 1, 'only the Enter of the user')
})

// A computer under load: the CLI takes in keys and pastes, and draws nothing for a while.
for (const agent of ['claude', 'codex'] as const) {
  const slow = async (t: TestContext, keys: readonly string[]) => {
    const pane = promptPane(t, undefined, { cols: 80, rows: 24 }, agent), { manager } = pane, outcomes: (string | undefined)[] = []
    const draw = (text = ''): void => pane.output(agent === 'claude' ? claudeWelcome(text)
      : '› ' + (text || '\x1b[2mAsk Codex to do anything\x1b[0m') + '\r\n  ? for shortcuts')
    await pane.advance(2000)
    draw()
    await pane.advance(500)
    for (const key of keys) manager.write('p', key)
    await pane.advance(6000)
    pane.settle()
    pane.onWrite(data => { if (data === '\r') draw() })
    const send = (text: string): void =>
      manager.sendPrompt('p', text, (_, outcome) => outcomes.push(outcome), { requireEmptyInput: true })
    send('check the parser')
    return { pane, manager, outcomes, draw, send, enters: () => pane.writes.filter(data => data === '\r').length }
  }
  for (const [what, keys, drawn, sent] of [
    ['with what the user typed before it', ['LOCAL'], 'LOCALcheck the parser', false],
    ['with an older message that ↑ called back', ['\x1b[A', '\x01'], 'check the parserolder', false],
    ['alone, after a key that brought nothing', ['\x1b[A'], 'check the parser', true],
    ['alone, after no key', [], 'check the parser', true]
  ] as const) test(`${agent}: a prompt that the CLI draws only after twenty seconds, ${what}, is ${sent ? '' : 'not '}sent`, async t => {
    const { pane, outcomes, draw, enters } = await slow(t, keys)
    await pane.advance(20_000)
    assert.deepEqual([enters(), outcomes], [0, []], 'Enter over an input that nobody has seen')
    draw(drawn)
    await pane.advance(9000)
    assert.equal(pane.writes.filter(data => data.includes('check the parser')).length, 1)
    assert.equal(enters(), sent ? 1 : 0)
    assert.deepEqual(outcomes, [sent ? 'entered' : 'in_input'])
  })
  for (const keys of [['\x1b[A'], []]) test(`${agent}: a question that the CLI draws instead of the prompt gets no Enter ${keys.length ? 'after a key' : 'without a key'}`, async t => {
    const { pane, outcomes, enters } = await slow(t, keys)
    await pane.advance(10_000)
    pane.output('  Do you want to continue?\r\n' + (agent === 'claude' ? '❯' : '›') + ' 1. Yes\r\n  2. No\r\n')
    await pane.advance(3000)
    assert.deepEqual([enters(), outcomes], [0, ['in_input']])
  })
  for (const key of ['\x1b', '\r']) test(agent + ': a dialog that swallows the paste releases the pane after ' + JSON.stringify(key), async t => {
    const { pane, manager, outcomes, draw, send, enters } = await slow(t, [])
    await pane.advance(100)
    assert.deepEqual(pane.writes, ['\x1b[200~check the parser\x1b[201~'])
    pane.output('  Permission to edit files')
    await pane.advance(4000)
    assert.equal(manager.composer('p')?.kind, 'unknown')
    assert.equal(enters(), 0)
    pane.output('  Permission to edit files\r\n' + (agent === 'claude' ? '❯' : '›') + ' 1. Yes\r\n  2. No\r\n')
    await pane.advance(3000)
    assert.deepEqual([enters(), outcomes], [0, ['in_input']])
    manager.write('p', key)
    draw()
    await pane.advance(6000)
    pane.settle()
    assert.deepEqual(outcomes, ['in_input', key === '\r' ? 'edited' : 'cleared'])
    pane.onWrite(data => draw(data === '\r' ? '' : 'check the tests'))
    send('check the tests')
    await pane.advance(8000)
    assert.equal(outcomes[2], 'entered')
    assert.equal(enters(), key === '\r' ? 2 : 1)
  })
  for (const keys of [['\x1b[A'], []]) test(`${agent}: a prompt that is never drawn does not hold the pane for ever ${keys.length ? 'after a key' : 'without a key'}`, async t => {
    const { pane, manager, outcomes, draw, send, enters } = await slow(t, keys)
    await pane.advance(65_000)
    assert.deepEqual([enters(), outcomes], [0, ['in_input']])
    // The CLI is back: one Enter of the user, and the next prompt goes out by itself.
    draw('check the parser')
    await pane.advance(1000)
    manager.write('p', '\r')
    await pane.advance(6000)
    pane.settle()
    pane.onWrite(data => draw(data === '\r' ? '' : 'check the tests'))
    send('check the tests')
    await pane.advance(9000)
    assert.deepEqual([outcomes, enters()], [['in_input', 'manual', 'entered'], 2])
  })
}

// A small pane shows only the end of a long input, without its marker, so that nothing tells what stands above.
for (const keys of [['\x1b[A'], []]) test(`Claude: a prompt that is cut off by a small pane is ${keys.length ? 'not sent after a key of the user' : 'sent'}`, async t => {
  const pane = promptPane(t, undefined, { cols: 40, rows: 6 }, 'claude'), { manager } = pane, outcomes: (string | undefined)[] = []
  await pane.advance(2000)
  pane.output(narrow + '❯\u00a0\r\n' + narrow + '  ⏵⏵ auto mode on')
  await pane.advance(500)
  for (const key of keys) manager.write('p', key)
  await pane.advance(6000)
  pane.settle()
  const text = Array.from({ length: 60 }, (_, i) => 'word' + i).join(' ')
  pane.onWrite(data => { if (data.startsWith('\x1b[200~')) pane.output(text.slice(-150) + '\r\n' + narrow + '  ⏵⏵ auto mode on') })
  manager.sendPrompt('p', text, (_, outcome) => outcomes.push(outcome), { requireEmptyInput: true })
  await pane.advance(5000)
  assert.equal(manager.composer('p')?.kind, 'unknown')
  await pane.advance(60_000)
  assert.equal(pane.writes.filter(data => data === '\r').length, keys.length ? 0 : 1)
  assert.deepEqual(outcomes, ['in_input'])
})

test('Claude Lead: a suffix already on screen does not authorize Enter when the input disappears', async t => {
  const pane = promptPane(t, undefined, { cols: 40, rows: 6 }, 'claude')
  const tail = 'abcdefgh ijklmnop qrstuvwx'
  await pane.advance(2000)
  pane.output(tail + '\r\n' + narrow + '❯\u00a0\r\n' + narrow + '  ⏵⏵ auto mode on')
  await pane.advance(500)
  assert.equal(pane.manager.composer('p')?.kind, 'empty')
  pane.onWrite(() => pane.output('abcdefgh\r\n ijklmnop qrstuvwx\r\n' + narrow))
  const r = receipts()
  pane.manager.sendPrompt('p', 'A longer command ending in ' + tail, r.record, guarded)
  await pane.advance(65_000)
  assert.equal(pane.writes.length, 1)
  assert.deepEqual(r.outcomes, [[false, 'in_input']])
})

test('an Enter of the user on a prompt that xterm has not read yet counts for the next prompt as well', async t => {
  const pane = promptPane(t, undefined, { cols: 80, rows: 24 }, 'claude'), { manager } = pane, outcomes: (string | undefined)[] = []
  const send = (text: string): void =>
    manager.sendPrompt('p', text, (_, outcome) => outcomes.push(outcome), { requireEmptyInput: true })
  await pane.advance(2000)
  pane.output(claudeWelcome(''))
  await pane.advance(500)
  manager.write('p', '\x1b[A')
  await pane.advance(6000)
  pane.settle()
  send('check the parser')
  await pane.advance(300)
  pane.output(claudeWelcome('check the parser'))
  manager.write('p', '\r')
  assert.notEqual(manager.composer('p')?.kind, 'draft', 'the prompt is still on its way to the screen')
  pane.output(claudeWelcome(''))
  await pane.advance(6000)
  pane.settle()
  pane.onWrite(data => pane.output(claudeWelcome(data === '\r' ? '' : 'check the tests a hint of the CLI')))
  send('check the tests')
  await pane.advance(9000)
  assert.deepEqual(outcomes, ['manual', 'entered'])
})

test('Claude Lead: a key that only the falling snow followed counts as not drawn yet', async t => {
  const pane = promptPane(t, undefined, { cols: 80, rows: 24 }, 'claude'), hub = claudeLead(t, pane)
  await pane.advance(2000)
  pane.output(claudeWelcome(''))
  await pane.advance(50)
  pane.manager.write('p', 'LOCAL')
  for (let i = 0; i < 20; i++) {
    pane.rawOutput(claudeSnow)
    pane.rawOutput('\x1b[m')
    pane.settle()
    await pane.advance(150)
    hub.pump()
  }
  assert.deepEqual(pane.writes, ['LOCAL'], 'The mission was typed behind a key that is on its way')
  pane.output(claudeWelcome('LOCAL'))
  for (let i = 0; i < 60; i++) { await pane.advance(150); pane.settle(); hub.pump() }
  assert.deepEqual(pane.writes, ['LOCAL'])
  pane.onWrite(data => {
    if (data.startsWith('\x1b[200~')) pane.output(claudeWelcome('[Pasted text #1 +' + (data.split('\n').length - 1) + ' lines]'))
    if (data === '\r') pane.output(claudeWelcome(''))
  })
  pane.manager.write('p', '\x7f'.repeat(5))
  pane.output(claudeWelcome(''))
  for (let i = 0; i < 80; i++) { await pane.advance(150); pane.settle(); hub.pump() }
  assert.equal(pane.writes.filter(data => data.includes('check the startup path')).length, 1)
  assert.equal(pane.writes.filter(data => data === '\r').length, 1)
})

const narrow = '─'.repeat(40)
const narrowInput = (input: string, footer = '  ⏵⏵ auto mode on', above = ''): string =>
  ' Claude Code v2.1.358\r\n' + above + '\r\n' + narrow + '❯\u00a0' + input + '\r\n' + narrow + footer
const busyLine = '✻ Working… (esc to interrupt)\r\n'
const oldFrame = narrowInput('\x1b[2mTry "fix tests"\x1b[m')
for (const [name, screen, spinner, resumed, rows = 24] of [
  ['a request to log in between two rules', oldFrame + '\r\nPlease run /login\r\n' + narrow],
  ['choices between two rules', oldFrame + '\r\n  1. Here\r\n  2. There\r\n' + narrow],
  ['a running turn that stopped drawing', narrowInput('', undefined, busyLine)],
  ['a running turn with a long to-do list', narrowInput('', undefined, '* Checking 2 files…\r\n' + '  ☐ step\r\n'.repeat(12)), true],
  ['a running turn whose line has scrolled away', narrowInput('', undefined, busyLine + '  ☐ step\r\n'.repeat(30))],
  ['a running turn whose line has left a low pane', narrowInput('', undefined, busyLine + '  ☐ step\r\n'.repeat(12)), false, false, 8],
  ['a question between two rules', oldFrame + '\r\nDo you want to proceed? (y/n)\r\n' + narrow],
  ['a question with a long list below it', oldFrame + '\r\nDo you want to proceed? (y/n)\r\n' + '  src/file.ts\r\n'.repeat(18), false, false, 30],
  ['a footer that offers to interrupt', narrowInput('', '  ⏵⏵ auto mode on · Esc to interrupt'), true],
  ['a draft whose first rows are out of sight', narrowInput('notes\r\n' + narrow + '❯\u00a0'), false, false, 5],
  ['a draft longer than the pane', narrowInput('notes\r\n' + '  more\r\n'.repeat(30) + narrow + '❯\u00a0')],
  ['a flat draft with a blank before another input box', narrowInput('notes\r\nabc\r\n\r\n' + narrow + '❯\u00a0')],
  ['a flat draft ending in another input box', narrowInput('notes\r\nabc\r\n' + narrow + '❯\u00a0')],
  ['a flat draft longer than the viewport', narrowInput('notes\r\n' + 'more\r\n'.repeat(30) + narrow + '❯\u00a0')],
  ['a flat draft with a faint prompt inside', narrowInput('notes\r\none\r\ntwo\r\n' + narrow + '❯\u00a0\x1b[2mTry "fix tests"\x1b[m')],
  ['a pasted terminal screen in the draft', narrowInput('notes\r\n' + narrow + '❯\u00a0')],
  ['half a frame with a rule in the draft', ' Claude Code v2.1.358\r\n' + narrow + '❯\u00a0\r\n  ' + '─'.repeat(26)],
  ['only the top of the frame', ' Claude Code v2.1.358\r\n' + narrow + '❯\u00a0'],
  ['a login menu below an old frame', narrowInput('') + '\r\nSelect login method:\r\n  1. Claude account\r\n  2. Console'],
  ['an unknown menu below an old frame', narrowInput('') + '\r\nWhere to?\r\n  1. Here\r\n  2. There'],
  ['a request to log in', narrowInput('') + '\r\nPlease run /login'],
  ['a footer that asks to log in', narrowInput('', '  Not logged in · Run /login')],
  ['a running turn', narrowInput('', undefined, busyLine), true],
  ['a running turn of a resumed session', narrowInput('', undefined, busyLine), true, true]
] as Array<[string, string, boolean?, boolean?, number?]>) {
  test('Claude Lead: nothing is typed over ' + name + ', and the mission goes out once when it is gone', async t => {
    const pane = promptPane(t, undefined, { cols: 40, rows }, 'claude')
    if (resumed) pane.manager.respawn('p', ['--resume', 'testid'])
    await pane.advance(2000)
    const hub = claudeLead(t, pane)
    pane.onWrite(data => {
      if (data.startsWith('\x1b[200~')) pane.output(narrowInput('[Pasted text #1 +' + (data.split('\n').length - 1) + ' lines]'))
      if (data === '\r') pane.output(narrowInput(''))
    })
    pane.output(screen)
    const pass = async (count: number, chunk: (i: number) => string | undefined): Promise<void> => {
      for (let i = 0; i < count; i++) {
        const data = chunk(i)
        if (data) pane.rawOutput(data)
        await pane.advance(180)
        pane.settle()
        hub.pump()
      }
    }
    await pass(60, i => spinner ? '\x1b[2;1H' + (i % 2 ? '✻' : '*') : undefined)
    assert.deepEqual(pane.writes, [])
    pane.output(oldFrame)
    await pass(60, i => pane.writes.length || rows < 10 ? undefined : i % 2 ? '\x1b[1;35H⠈ \x1b[2;32H✻' : '\x1b[2;32H \x1b[1;35H⠐')
    assert.equal(pane.writes.length, 2)
    assert.match(pane.writes[0], /check the startup path/)
    assert.equal(pane.writes[1], '\r')
  })
}

for (const [name, arrives] of [
  ['a flat draft around a paste label', narrowInput('notes\r\nabc\r\n' + narrow + '❯\u00a0[Pasted text #1 +27 lines]')],
  ['a login menu', oldFrame + '\r\nSelect login method:\r\n  1. Claude account\r\n  2. Console\r\n' + narrow],
  ['a running turn', narrowInput('[Pasted text #1 +3 lines]', undefined, busyLine)],
  ...['Do you want to proceed? (y/n)', 'Press Enter to confirm', 'Allow execution once?', 'Enter to confirm · Esc to exit'].map(question =>
    ['the question ' + question, narrowInput('[Pasted text #1 +27 lines]') + '\r\n' + question + '\r\n' + narrow])
]) {
  test('Claude Lead: ' + name + ' that shows up after the paste gets no Enter', async t => {
    const pane = promptPane(t, undefined, { cols: 40, rows: 24 }, 'claude')
    await pane.advance(2000)
    const hub = claudeLead(t, pane)
    pane.output(oldFrame)
    pane.onWrite(data => { if (data !== '\r') pane.output(arrives) })
    for (let i = 0; i < 80; i++) {
      await pane.advance(180)
      pane.settle()
      hub.pump()
    }
    assert.equal(pane.writes.length, 1)
    assert.match(pane.writes[0], /check the startup path/)
  })
}

test('Claude Lead: Stop between the paste and its Enter leaves the text there unsent', async t => {
  const pane = promptPane(t, undefined, { cols: 40, rows: 24 }, 'claude')
  await pane.advance(2000)
  const hub = claudeLead(t, pane)
  pane.output(oldFrame)
  let label = ''
  pane.onWrite(data => {
    if (data !== '\r') label = '[Pasted text #1 +' + (data.split('\n').length - 1) + ' lines]'
    pane.output(narrowInput(data === '\r' ? '' : label))
  })
  for (let i = 0; i < 40 && !pane.writes.length; i++) {
    await pane.advance(180)
    pane.settle()
    hub.pump()
  }
  assert.equal(pane.writes.length, 1)
  hub.stop(hub.snapshot().swarms[0].id)
  await pane.advance(60_000)
  assert.equal(pane.writes.length, 1, 'no Enter after Stop')
})

test('Claude Lead: a mission that the user takes out of the input goes out once, along with their next message', async t => {
  const pane = promptPane(t, undefined, { cols: 40, rows: 24 }, 'claude')
  await pane.advance(2000)
  const hub = claudeLead(t, pane)
  pane.output(oldFrame)
  let swallow = true
  pane.onWrite(data => {
    if (data.startsWith('\x1b[200~')) pane.output(narrowInput('[Pasted text #1 +' + (data.split('\n').length - 1) + ' lines]'))
    if (data === '\r' && !swallow) pane.output(narrowInput(''))
    if (data === '\x15') pane.output(oldFrame)
  })
  const pass = async (count: number): Promise<void> => {
    for (let i = 0; i < count; i++) {
      await pane.advance(180)
      pane.settle()
      hub.pump()
    }
  }
  const pastes = (): string[] => pane.writes.filter(data => data.startsWith('\x1b[200~'))
  await pass(80)
  assert.deepEqual([pastes().length, hub.memberStates()[0].mission?.stage], [1, 'pasted'])
  swallow = false
  pane.manager.write('p', '\x15')
  await pass(200)
  assert.deepEqual([pastes().length, hub.memberStates()[0].mission?.stage], [1, 'pasted'], 'the app already wrote Enter, delivery remains uncertain')
  hub.send(hub.snapshot().swarms[0].id, 'user', 'Lead', 'Now please start.')
  await pass(80)
  assert.equal(pastes().length, 2)
  assert.match(pastes()[1], /check the startup path[\s\S]*Now please start\./)
  assert.notEqual(hub.memberStates()[0].mission?.stage, 'not_pasted')
  await pass(200)
  assert.equal(pastes().length, 2)
})

for (const [name, footer, above] of [['line', '  ⏵⏵ auto mode on', busyLine], ['footer', '  ⏵⏵ auto mode on · Esc to interrupt', '']]) {
  test('Claude Lead: once a ' + name + ' says that a turn runs, Enter is not pressed again', async t => {
    const pane = promptPane(t, undefined, { cols: 40, rows: 24 }, 'claude')
    await pane.advance(2000)
    const hub = claudeLead(t, pane)
    pane.output(oldFrame)
    let label = ''
    pane.onWrite(data => {
      if (data !== '\r') label = '[Pasted text #1 +' + (data.split('\n').length - 1) + ' lines]'
      pane.output(data === '\r' ? narrowInput(label, footer, above) : narrowInput(label))
    })
    const pass = async (count: number): Promise<void> => {
      for (let i = 0; i < count; i++) {
        await pane.advance(180)
        pane.settle()
        hub.pump()
      }
    }
    await pass(80)
    assert.deepEqual(pane.writes.map(data => data === '\r'), [false, true])
    assert.equal(hub.memberStates()[0].mission?.stage, 'pasted')
    // The turn takes the prompt out of the input: that was the Enter.
    pane.output(narrowInput(''))
    await pass(20)
    assert.equal(pane.writes.length, 2)
    assert.notEqual(hub.memberStates()[0].mission?.stage, 'pasted')
  })
}

for (const [name, rows, screen] of [
  ['after a plain transcript without an opening rule', 24, narrowInput('', undefined, '❯\u00a0old command\r\nabc')],
  ['after a prior boxed command and its answer', 24, narrowInput('', undefined, narrow + '❯\u00a0old command\r\n● Done\r\n  result')],
  ['after the compact result', 24, narrowInput('', undefined, narrow + '❯\u00a0/compact\r\n⎿  Compacted')],
  ['after a closed box and ordinary text', 24, narrowInput('', undefined, narrow + '❯\u00a0old command\r\n' + narrow + '\r\nabc')],
  ['with a status line of the user', 24, narrowInput('', '  main | 24% context | $0.15\r\n  ⏵⏵ auto mode on')],
  ['with a numbered status line of the user', 24, narrowInput('', '  1. branch main\r\n  2. 24% context\r\n  ⏵⏵ auto mode on')],
  ['too low for the banner while the snow falls', 8, narrowInput('', undefined, 'x\r\n'.repeat(5))],
  ['after an answer that quotes a running turn', 24, narrowInput('', undefined, '● Done. It said:\r\n  ✻ Working… (esc to interrupt)\r\n')],
  ['after a finished turn', 24, narrowInput('', undefined, '✻ Baked for 1m 6s\r\n')],
  ['after a long answer below a turn that is over', 8, narrowInput('', undefined, busyLine + '● Done:\r\n' + '  one more\r\n'.repeat(20))],
  ['with a quoted question in the answer above', 24, narrowInput('', undefined, '● It asked:\r\n  Do you want to proceed? (y/n)\r\n')]
] as Array<[string, number, string]>) {
  test('Claude Lead: a pane ' + name + ' gets the mission once', async t => {
    const pane = promptPane(t, undefined, { cols: 40, rows }, 'claude')
    await pane.advance(2000)
    const hub = claudeLead(t, pane)
    pane.output(screen)
    pane.onWrite(data => pane.output(data === '\r' ? narrowInput('') : narrowInput('[Pasted text #1 +' + (data.split('\n').length - 1) + ' lines]')))
    for (let i = 0; i < 80; i++) {
      if (rows < 10 && !pane.writes.length) pane.rawOutput('\x1b[1;35H' + (i % 2 ? '⠈' : '⢀'))
      await pane.advance(180)
      pane.settle()
      hub.pump()
    }
    assert.equal(pane.writes.length, 2)
    assert.equal(pane.writes[1], '\r')
  })
}

for (const [footer, sent] of [['  main | 24% context\r\n  ⏵⏵ auto mode on', true], ['  ⏵⏵ auto mode on\r\nuser@host:~$', false]] as const) {
  test('Claude: continue goes out below a status line of the user, not above a shell prompt: ' + sent, async t => {
    const pane = promptPane(t, undefined, { cols: 40, rows: 24 }, 'claude')
    await pane.advance(10_000)
    pane.output(narrowInput('', footer))
    await pane.advance(2000)
    pane.settle()
    pane.onWrite(data => pane.output(narrowInput(data === '\r' ? '' : 'continue', footer)))
    const receipt = pane.manager.continueIdle('p')
    await pane.advance(3000)
    assert.equal(await receipt, sent)
    assert.equal(pane.writes.length, sent ? 2 : 0)
  })
}

test('Claude: a wiped welcome screen is not an idle input, whatever falls on it', async t => {
  const pane = promptPane(t, undefined, { cols: 40, rows: 24 }, 'claude')
  await pane.advance(2000)
  const hub = claudeLead(t, pane)
  pane.output(narrowInput(''))
  pane.rawOutput('\x1b[2J\x1b[H')
  for (let i = 0; i < 40; i++) {
    pane.rawOutput(claudeSnow)
    await pane.advance(150)
    pane.settle()
    hub.pump()
  }
  assert.deepEqual(pane.writes, [])
  assert.equal(hub.memberStates()[0].hold?.kind === 'draft', false)
})

test('Claude: a single key that answers a startup question frees the pane although the snow keeps falling', async t => {
  const pane = promptPane(t, undefined, { cols: 40, rows: 24 }, 'claude')
  await pane.advance(2000)
  pane.output(narrowInput('', '  Enter to confirm · Esc to exit'))
  await pane.advance(2000)
  pane.settle()
  assert.equal(pane.manager.status('p'), 'waiting')
  pane.manager.write('p', '1')
  pane.output(narrowInput(''))
  for (let i = 0; i < 20; i++) {
    pane.rawOutput(claudeSnow)
    await pane.advance(150)
    pane.settle()
  }
  assert.equal(pane.manager.status('p'), 'idle')
})

for (const [name, input, sent] of [
  ['snow', '', true], ['the suggestion', '\x1b[2mTry "fix tests"\x1b[m', true],
  ['the same words typed by the user', 'Try "fix tests"', false], ['a pasted terminal screen', 'notes\r\n' + narrow + '❯\u00a0', false]
] as const) {
  test('a resumed Claude pane under falling snow continues over ' + name + ': ' + sent, async t => {
    const pane = promptPane(t, undefined, { cols: 40, rows: 24 }, 'claude')
    // Time zero would look like an Enter pressed just now.
    await pane.advance(10_000)
    pane.manager.respawn('p', ['--resume', 'testid'])
    pane.output(narrowInput(input))
    pane.onWrite(data => {
      if (data.startsWith('\x1b[200~')) pane.output(narrowInput('continue'))
      if (data === '\r') pane.output(narrowInput(''))
    })
    const receipt = pane.manager.continueResumedPane('p', 'testid')
    for (let i = 0; i < 230; i++) {
      pane.rawOutput(claudeSnow)
      await pane.advance(150)
      pane.settle()
    }
    assert.equal(await receipt, sent)
    assert.deepEqual(pane.writes, sent ? ['\x1b[200~continue\x1b[201~', '\r'] : [])
  })
}

const guarded = { requireEmptyInput: true }
type TestPane = ReturnType<typeof promptPane>

/** Claude's whole input box: half of one is no evidence of an empty input. */
const claudeInput = (text: string): string => ['─'.repeat(80), '❯ ' + text, '─'.repeat(80), '  ? for shortcuts'].join('\r\n')

async function redraw(pane: TestPane, mode: 'quiet' | 'spinner' | 'transient', input: string, duration: number) {
  if (mode === 'transient') {
    pane.output(input.startsWith('─') ? claudeInput('') : input[0] + ' ')
    await pane.advance(150)
  }
  if (mode !== 'spinner') {
    pane.output(input)
    await pane.advance(duration)
    return
  }
  for (let ms = 0; ms < duration; ms += 100) {
    pane.output('Working ' + ms + '\r\n' + input)
    await pane.advance(100)
  }
}

test('O1.1 an empty input settles while Working redraws every 100ms for a minute', async (t) => {
  const pane = promptPane(t)
  const results: [number, boolean, string | undefined][] = []
  let enteredAt = -1
  pane.output('› ')
  pane.onWrite(data => {
    if (data === '\r') enteredAt = Date.now()
    else pane.output('› first')
  })
  pane.manager.sendPrompt('p', 'first', (ok, outcome) => results.push([Date.now(), ok, outcome]), guarded)
  await pane.advance(900)
  assert.ok(enteredAt >= 0)
  await redraw(pane, 'spinner', '› ', 60_000)
  assert.deepEqual(results.map(([, ok, outcome]) => [ok, outcome]), [[true, 'entered']])
  assert.ok(results[0][0] - enteredAt >= 300 && results[0][0] - enteredAt <= 1500)
  pane.manager.sendPrompt('p', 'next', undefined, guarded)
  await pane.advance(100)
  assert.equal(pane.writes.at(-1), '\x1b[200~next\x1b[201~')
})

for (const mode of ['quiet', 'spinner', 'transient'] as const) {
  test('O1.2 typing after the first empty frame does not turn entered into cleared: ' + mode, async (t) => {
    const pane = promptPane(t)
    const r = receipts()
    pane.output('› ')
    pane.onWrite(data => { if (data.includes('task')) pane.output('› task') })
    pane.manager.sendPrompt('p', 'task', r.record, guarded)
    await pane.advance(900)
    assert.equal(pane.writes.at(-1), '\r')
    if (mode === 'transient') await redraw(pane, mode, '› task', 100)
    pane.output('› ')
    await pane.advance(100)
    pane.manager.write('p', '\x1b[D')
    if (mode === 'spinner') await redraw(pane, mode, '› ', 2000)
    else await pane.advance(2000)
    assert.deepEqual(r.outcomes, [[true, 'entered']])
  })

  test('O1.3 stable empty after exhausted retries resolves in_input and releases the pane: ' + mode, async (t) => {
    const pane = promptPane(t)
    const r = receipts()
    pane.output('› ')
    pane.onWrite(data => { if (data.includes('task')) pane.output('› task') })
    pane.manager.sendPrompt('p', 'task', r.record, guarded)
    await pane.advance(900)
    await redraw(pane, mode, '› task', 5000)
    assert.deepEqual(r.outcomes, [[false, 'in_input']])
    await redraw(pane, mode, '› ', 600)
    pane.manager.sendPrompt('p', 'next', undefined, guarded)
    await pane.advance(100)
    pane.manager.kill('p')
    assert.deepEqual(r.outcomes, [[false, 'in_input'], [true, 'entered']])
    assert.equal(pane.writes.at(-1), '\x1b[200~next\x1b[201~')
  })

  test('O1.4 no observed draft means no Enter and no receipt until a real echo comes and clears: ' + mode, async (t) => {
    const pane = promptPane(t)
    const r = receipts()
    const enters = (): number => pane.writes.filter(data => data === '\r').length
    pane.output('› ')
    pane.manager.sendPrompt('p', 'task', r.record, guarded)
    await pane.advance(900)
    await redraw(pane, mode, '› ', 2000)
    assert.deepEqual([enters(), r.outcomes], [0, []])
    // A spinner delays the Enter for a minute at most.
    for (let i = 0; i < 70 && !enters(); i++) await redraw(pane, mode, '› task', 1000)
    assert.deepEqual([enters(), r.outcomes], [1, []])
    await redraw(pane, mode, '› ', 1500)
    assert.deepEqual([enters(), r.outcomes], [1, [[true, 'entered']]])
  })

  test('O1.5 a different Claude paste number with identical length is edited: ' + mode, async (t) => {
    const pane = promptPane(t, undefined, undefined, 'claude')
    const r = receipts()
    pane.output(claudeInput(''))
    pane.manager.sendPrompt('p', 'one\ntwo\nthree', r.record, guarded)
    await pane.advance(50)
    pane.output(claudeInput('[Pasted text #1 +2 lines]'))
    await pane.advance(50)
    await redraw(pane, mode, claudeInput('[Pasted text #2 +2 lines]'), 150)
    pane.manager.write('p', '\r')
    await pane.advance(1500)
    assert.deepEqual(r.outcomes, [[false, 'edited']])
  })

  for (const [what, options, enters] of [['manual Enter: ', guarded, 0], ['one automatic Enter: ', guarded, 1], ['the retries of a broadcast: ', undefined, 4]] as const) {
    const manual = !enters
    test('O1.6 scrolled draft supports ' + what + mode, async (t) => {
      const pane = promptPane(t)
      const r = receipts()
      const task = 'start '.repeat(30) + 'abcdefgh ijklmnop qrstuvwx'
      const tail = '› abcdefgh\r\n  ijklmnop qrstuvwx'
      pane.output('› ')
      pane.onWrite(data => { if (data.includes(task)) pane.output(tail) })
      pane.manager.sendPrompt('p', task, r.record, options)
      await pane.advance(manual ? 50 : 900)
      if (!manual) assert.equal(pane.writes.at(-1), '\r')
      await redraw(pane, mode, tail, manual ? 150 : 5000)
      if (manual) {
        pane.manager.write('p', '\r')
        await pane.advance(1500)
        assert.deepEqual(r.outcomes, [[true, 'manual']])
      } else {
        assert.equal(pane.writes.filter(w => w === '\r').length, enters)
        assert.deepEqual(r.outcomes, [[false, 'in_input']])
      }
    })
  }

  test('O1.8 faint footer separated by a blank line stays outside the draft: ' + mode, async (t) => {
    const pane = promptPane(t)
    await redraw(pane, mode, '› task\r\n\r\n  \x1b[2mcustom status\x1b[0m\r\n  \x1b[90mtokens\x1b[0m', 400)
    assert.deepEqual(pane.manager.composer('p'), { kind: 'draft', text: 'task' })
    pane.output('› task\r\n  \x1b[2mcontinuation\x1b[0m')
    await pane.advance(50)
    assert.deepEqual(pane.manager.composer('p'), { kind: 'draft', text: 'task\ncontinuation' })
  })
}

for (const key of ['\x7f', '\x1b[D', '\x1b', '\x1b[<0;10;5M', 'a']) {
  test('O1.7 silent key blocks an empty input for at most five seconds: ' + JSON.stringify(key), async (t) => {
    const pane = promptPane(t)
    const r = receipts()
    pane.output('› ')
    await pane.advance(20_000)
    pane.manager.write('p', key)
    await pane.advance(4900)
    pane.manager.sendPrompt('p', 'early', r.record, guarded)
    await pane.advance(100)
    assert.deepEqual(r.outcomes, [[false, 'not_pasted']])
    pane.manager.sendPrompt('p', 'retry', undefined, guarded)
    await pane.advance(100)
    assert.deepEqual(pane.writes, [key, '\x1b[200~retry\x1b[201~'])
  })
}


for (const mode of ['quiet', 'spinner', 'transient'] as const) {
  test('O1.7 a redraw cannot bypass a recent key or hide a late draft: ' + mode, async (t) => {
    const pane = promptPane(t)
    const r = receipts()
    pane.output('› ')
    await pane.advance(50)
    pane.manager.write('p', 'a')
    await redraw(pane, mode, '› ', 100)
    pane.manager.sendPrompt('p', 'early', r.record, guarded)
    await pane.advance(100)
    await redraw(pane, mode, '› a', 5100)
    pane.manager.sendPrompt('p', 'late', r.record, guarded)
    await pane.advance(100)
    assert.deepEqual(r.outcomes, [[false, 'not_pasted'], [false, 'not_pasted']])
    assert.deepEqual(pane.writes, ['a'])
  })

  test('O1.1 and O1.3 a late user clear during redraw resolves once: ' + mode, async (t) => {
    const pane = promptPane(t)
    const r = receipts()
    pane.output('› ')
    pane.onWrite(data => { if (data.includes('task')) pane.output('› task') })
    pane.manager.sendPrompt('p', 'task', r.record, guarded)
    await pane.advance(5500)
    pane.manager.write('p', '\x15')
    await redraw(pane, mode, '› ', 600)
    pane.manager.kill('p')
    assert.deepEqual(r.outcomes, [[false, 'in_input'], [false, 'edited']])
    assert.equal(pane.writes.filter(w => w === '\r').length, 1)
  })
}

for (const reset of ['› task', 'Enter to confirm', 'Loading']) {
  test('O1.1 empty interval starts over after ' + reset, async (t) => {
    const pane = promptPane(t)
    const r = receipts()
    pane.output('› ')
    pane.onWrite(data => { if (data.includes('task')) pane.output('› task') })
    pane.manager.sendPrompt('p', 'task', r.record, guarded)
    await pane.advance(900)
    pane.output('› ')
    await pane.advance(200)
    pane.output(reset)
    await pane.advance(50)
    pane.output('› ')
    await pane.advance(200)
    assert.deepEqual(r.outcomes, [])
    await pane.advance(200)
    assert.deepEqual(r.outcomes, [[true, 'entered']])
  })
}

test('O1.5 changed Claude paste number stops Enter retries', async (t) => {
  const pane = promptPane(t, undefined, undefined, 'claude')
  const r = receipts()
  pane.output(claudeInput(''))
  pane.onWrite(data => pane.output(claudeInput(data === '\r' ? '[Pasted text #11 +2 lines]' : '[Pasted text #10 +2 lines]')))
  pane.manager.sendPrompt('p', 'one\ntwo\nthree', r.record, guarded)
  await pane.advance(6000)
  assert.deepEqual(r.outcomes, [[false, 'in_input']])
  assert.equal(pane.writes.filter(data => data === '\r').length, 1)
})

for (const [tail, key] of [['a'.repeat(23), ''], ['a'.repeat(24), '\x1b[D'], ['🪐'.repeat(12), '']]) {
  test('O1.6 short or navigated tail is insufficient: ' + JSON.stringify([tail, key]), async (t) => {
    const pane = promptPane(t)
    const r = receipts()
    pane.output('› ')
    pane.onWrite(data => { if (data.includes('start')) pane.output('› ' + tail) })
    pane.manager.sendPrompt('p', 'start ' + tail, r.record, guarded)
    await pane.advance(100)
    if (key) pane.manager.write('p', key)
    pane.manager.write('p', '\r')
    await pane.advance(1000)
    assert.deepEqual(r.outcomes, [[false, 'edited']])
  })
}

test('O1.1 a settling timer firing one millisecond early cannot strand a silent empty pane', async (t) => {
  const pane = promptPane(t)
  const r = receipts()
  pane.output('› ')
  pane.onWrite(data => { if (data.includes('task')) pane.output('› task') })
  pane.manager.sendPrompt('p', 'task', r.record, guarded)
  await pane.advance(900)
  pane.output('› ')
  await pane.advance(100)
  const now = Date.now
  t.mock.method(Date, 'now', () => now() - 1)
  await pane.advance(200)
  assert.deepEqual(r.outcomes, [])
  await pane.advance(500)
  assert.deepEqual(r.outcomes, [[true, 'entered']])
})

test('O1.1 a redraw pending at the end of the empty interval must be parsed first', async (t) => {
  const pane = promptPane(t)
  const r = receipts()
  pane.output('› ')
  pane.onWrite(data => { if (data.includes('task')) pane.output('› task') })
  pane.manager.sendPrompt('p', 'task', r.record, guarded)
  await pane.advance(900)
  pane.output('› ')
  // Register this before xterm starts the empty interval. At the same deadline
  // output has arrived, but the repaint is queued behind the settling timer.
  setTimeout(() => pane.output('› task'), 350)
  await pane.advance(5000)
  assert.deepEqual(r.outcomes, [[false, 'in_input']])
})

test('O1.4 unguarded legacy sends still acknowledge Enter without a paste echo', async (t) => {
  const pane = promptPane(t)
  const r = receipts()
  pane.output('› ')
  pane.manager.sendPrompt('p', 'hello', r.record)
  await pane.advance(3000)
  assert.deepEqual(pane.writes, ['\x1b[200~hello\x1b[201~', '\r'])
  assert.deepEqual(r.outcomes, [[true, 'entered']])
})

for (const [state, quote] of [
  ['working', 'Do you want to run the tests?'],
  ['idle', 'Fix the "Enter to confirm" button.'],
  ['starting', 'Do you trust the result?']
] as const) {
  test('O1.A quoted approval in ' + state + ' output cannot block the next paste or Enter', async (t) => {
    const pane = taskPane(t)
    pane.session.status = state
    pane.output('• ' + quote + '\r\n\r\n› \r\n  ? for shortcuts')
    await pane.advance(1800)
    pane.settle()
    assert.equal(pane.manager.status('p'), 'idle')
    const r = receipts()
    pane.onWrite(data => pane.output('• ' + quote + '\r\n› ' + (data === '\r' ? '' : quote) + '\r\n  ? for shortcuts'))
    pane.manager.sendPrompt('p', quote, r.record, guarded)
    await pane.advance(3000)
    pane.settle()
    assert.deepEqual(pane.writes, ['\x1b[200~' + quote + '\x1b[201~', '\r'])
    assert.deepEqual(r.outcomes, [[true, 'entered']])
    assert.equal(pane.manager.status('p'), 'idle')
  })
}

test('O1.A waiting clears without user input once the empty composer is visible', async (t) => {
  const pane = await approvalPane(t, false)
  pane.output('Do you want to run the tests?\r\n› \x1b[2mAsk Codex to do anything\x1b[0m')
  await pane.advance(1800)
  pane.settle()
  assert.equal(pane.manager.status('p'), 'idle')
})

test('O1.A a startup mirror releases a ready pane quoting a past trust question', async (t) => {
  const pane = taskPane(t)
  pane.manager.kill('p')
  pane.manager.create({ id: 'p', agent: 'codex', cwd: '.', cols: 80, rows: 24, waitForReady: true })
  pane.output('Do you trust this folder?')
  await pane.advance(1800)
  pane.settle()
  assert.equal(pane.manager.status('p'), 'waiting')
  pane.output('Do you trust this folder?\r\n› \x1b[2mAsk Codex to do anything\x1b[0m\r\n  ? for shortcuts')
  await pane.advance(1800)
  pane.settle()
  assert.equal(pane.manager.status('p'), 'idle')
})

for (const [options, enters] of [[guarded, 1], [undefined, 4]] as const) test(`O1.A an unchanged question in history does not suppress ${options ? 'the Enter' : 'the retries of a broadcast'} for a collapsed draft`, async (t) => {
  const pane = promptPane(t)
  const question = 'Do you want to allow this command?\r\n'
  pane.output(question + '› \r\n? for shortcuts')
  pane.onWrite(() => pane.output(question + '› [Pasted Content 4000 chars]\r\n? for shortcuts'))
  pane.manager.sendPrompt('p', 'x'.repeat(4000), () => undefined, options)
  await pane.advance(10_000)
  assert.equal(pane.writes.filter(w => w === '\r').length, enters)
})

test('O1.A a startup approval replaces the ready input even without a trust or confirm hint', async (t) => {
  const pane = taskPane(t)
  pane.manager.kill('p')
  pane.manager.create({ id: 'p', agent: 'codex', cwd: '.', cols: 80, rows: 24, waitForReady: true })
  pane.output(codexReady + '\r\nDo you want to run the tests?\r\n› 1. Yes, proceed (y)\r\n  2. No')
  await pane.advance(1800)
  pane.settle()
  assert.equal(pane.manager.status('p'), 'waiting')
  assert.deepEqual(pane.writes, [])
})

test('O1.A a real approval even after a short idle burst waits and accepts zero bytes', async (t) => {
  const pane = taskPane(t)
  const r = receipts()
  pane.output('Do you want to run the tests?\r\n› 1. Yes, proceed (y)\r\n  2. No')
  await pane.advance(1800)
  pane.settle()
  assert.equal(pane.manager.status('p'), 'waiting')
  pane.manager.sendPrompt('p', 'next', r.record, guarded)
  await pane.advance(1800)
  assert.deepEqual(r.outcomes, [[false, 'not_pasted']])
  assert.deepEqual(pane.writes, [])
})

// Nobody typed after the paste, so what the CLI counts on its label says nothing about who wrote it. Whether each
// message arrived whole is read from the CLI's transcript, not from this number.
for (const [agent, label, changed, expected] of [
  ['codex', '[Pasted Content 14 chars]', '', 'entered'],
  ['claude', '[Pasted text #1 +5 lines]', '', 'entered'],
  ['claude', '[Pasted text #1 +2 lines]', '[Pasted text #2 +2 lines]', 'entered'],
  ['claude', '[Pasted text #1 +2 lines]', '', 'entered'],
  ['claude', '[Pasted text #1 +3 lines]', '', 'entered'],
  ['codex', '[Pasted Content 13 chars]', '', 'entered'],
  ['codex', 'three', '', 'entered']
] as const) {
  test('O1.B automatic Enter on ' + label + ' ' + changed + ' reports ' + expected, async (t) => {
    const pane = promptPane(t, undefined, undefined, agent)
    const input = (text: string): string => agent === 'codex' ? '› ' + text : claudeInput(text)
    const r = receipts()
    pane.output(input(''))
    pane.onWrite(data => {
      pane.output(input(data === '\r' ? '' : label))
      if (changed && data !== '\r') setTimeout(() => pane.output(input(changed)), 100)
    })
    pane.manager.sendPrompt('p', 'one\ntwo\nthree', r.record, guarded)
    await pane.advance(4000)
    assert.deepEqual(pane.writes, ['\x1b[200~one\ntwo\nthree\x1b[201~', '\r'])
    assert.deepEqual(r.outcomes, [[expected === 'entered', expected]])
  })
}

for (const [options, enters] of [[guarded, 1], [undefined, 4]] as const) test(`a label with another count gets the same ${options ? 'one Enter' : 'retries of a broadcast'}, and a late clear still counts as entered`, async (t) => {
  const pane = promptPane(t)
  const r = receipts()
  pane.output('› ')
  pane.onWrite(data => { if (data !== '\r') pane.output('› [Pasted Content 9 chars]') })
  pane.manager.sendPrompt('p', 'task', r.record, options)
  await pane.advance(8000)
  assert.deepEqual(r.outcomes, [[false, 'in_input']])
  assert.deepEqual(pane.writes, ['\x1b[200~task\x1b[201~', ...Array(enters).fill('\r')])
  await redraw(pane, 'spinner', '› ', 1500)
  pane.manager.kill('p')
  assert.deepEqual(r.outcomes, [[false, 'in_input'], [true, 'entered']])
})

test('a key after the paste makes a label with another count unsure again: no retry, and a manual Enter is edited', async (t) => {
  const pane = promptPane(t)
  const r = receipts()
  pane.output('› ')
  pane.onWrite(data => { if (data.includes('task')) pane.output('› [Pasted Content 9 chars]') })
  pane.manager.sendPrompt('p', 'task', r.record, guarded)
  await pane.advance(100)
  pane.manager.write('p', 'x')
  pane.output('› [Pasted Content 9 chars]')
  await pane.advance(4000)
  assert.deepEqual(pane.writes, ['\x1b[200~task\x1b[201~', 'x'])
  pane.manager.write('p', '\r')
  await pane.advance(10)
  assert.deepEqual(r.outcomes, [[false, 'in_input'], [false, 'edited']])
})

for (const [name, after, expected] of [
  ['a suggestion that is not drawn faintly', 'Summarize recent commits', [[true, 'entered']]],
  ['the end of the prompt itself', 'tests and report the result', [[false, 'in_input']]],
  ['another collapsed paste', '[Pasted Content 890 chars]', [[false, 'in_input']]]
] as const) test('after the Enter the input shows ' + name, async (t) => {
  const pane = promptPane(t)
  const r = receipts()
  pane.output('› ')
  // Every Enter is answered with the same screen, while a spinner keeps drawing above the input.
  pane.onWrite(data => pane.output('› ' + (data === '\r' ? after : '[Pasted Content 4500 chars]')))
  pane.manager.sendPrompt('p', 'Please run the tests and report the result', r.record, guarded)
  await pane.advance(9000)
  assert.deepEqual(r.outcomes, expected)
})

test('text that replaces the prompt after a key press is never taken for a sent prompt', async (t) => {
  const pane = promptPane(t)
  const r = receipts()
  pane.output('› ')
  pane.onWrite(data => { if (data.includes('task')) pane.output('› task') })
  pane.manager.sendPrompt('p', 'task', r.record, guarded)
  await pane.advance(1200)
  assert.ok(pane.writes.includes('\r'))
  pane.manager.write('p', 'mine')
  pane.output('› my own words')
  await pane.advance(5000)
  assert.deepEqual(r.outcomes, [[false, 'in_input']])
})

test('a receipt that throws does not keep the other terminals from closing', async (t) => {
  const pane = promptPane(t)
  const errors = t.mock.method(console, 'error', () => {})
  pane.output('› ')
  pane.manager.sendPrompt('p', 'task', () => { throw new Error('listener failed') }, guarded)
  await pane.advance(50)
  pane.manager.create({ id: 'q', agent: 'codex', cwd: '.', cols: 80, rows: 24 })
  assert.doesNotThrow(() => pane.manager.dispose())
  assert.deepEqual([pane.manager.info('p'), pane.manager.info('q')], [undefined, undefined])
  assert.equal(errors.mock.callCount(), 1)
})

async function heldPrompt(t: TestContext) {
  const pane = taskPane(t)
  const first = receipts()
  pane.output('› ')
  pane.onWrite(data => { if (data.includes('first')) pane.output('› first') })
  pane.manager.sendPrompt('p', 'first', first.record, guarded)
  await pane.advance(6000)
  pane.settle()
  assert.equal(pane.manager.status('p'), 'idle')
  assert.deepEqual(first.outcomes, [[false, 'in_input']])
  await pane.advance(1500) // Past the last automatic Enter's activity window.
  pane.writes.length = 0
  return { ...pane, first }
}

for (const sender of ['legacy', 'broadcast', 'submitTask', 'continueIdle'] as const) {
  test('O1.C ' + sender + ' cannot take over an unresolved draft', async (t) => {
    const pane = await heldPrompt(t)
    const second = receipts()
    // The literal suggestion in normal cells is a draft even though continuationInput accepts it.
    if (sender === 'continueIdle') pane.output(codexReady)
    const result = sender === 'submitTask' ? pane.submit().then(r => r.submitted)
      : sender === 'continueIdle' ? pane.manager.continueIdle('p')
      : pane.manager.sendPrompt('p', 'next', sender === 'legacy' ? second.record : undefined)
    await pane.advance(6000)
    assert.deepEqual(pane.writes, [])
    if (sender === 'legacy') assert.deepEqual(second.outcomes, [[false, 'not_pasted']])
    if (sender === 'broadcast') assert.deepEqual(pane.errors.splice(0), [
      '\r\nCould not deliver prompt: the input still holds an earlier prompt. Send or clear it first.\r\n'
    ])
    if (sender === 'submitTask' || sender === 'continueIdle') assert.equal(await result, false)
    pane.output('› first')
    await pane.advance(100)
    pane.manager.write('p', '\r')
    assert.deepEqual(pane.first.outcomes, [[false, 'in_input'], [true, 'manual']])
  })
}

test('O1.C legacy replacement drains the empty redraw and clears the previous owner before paste', async (t) => {
  const pane = await heldPrompt(t)
  const second = receipts()
  pane.output('› ')
  pane.onWrite(data => {
    assert.deepEqual(pane.first.outcomes, [[false, 'in_input'], [false, 'cleared']])
    pane.output(data === '\r' ? '› ' : '› next')
  })
  pane.manager.sendPrompt('p', 'next', second.record)
  await pane.advance(3000)
  assert.deepEqual(pane.writes, ['\x1b[200~next\x1b[201~', '\r'])
  assert.deepEqual(second.outcomes, [[true, 'entered']])
  assert.deepEqual(pane.first.outcomes, [[false, 'in_input'], [false, 'cleared']])
})

for (const redraw of ['Loading…', 'Do you trust this folder?']) {
  test('O1.C a redraw without an input cannot release the previous prompt: ' + redraw, async (t) => {
    const pane = await heldPrompt(t)
    pane.output(redraw)
    const second = receipts()
    pane.manager.sendPrompt('p', 'next', second.record)
    await pane.advance(3000)
    assert.deepEqual(second.outcomes, [[false, 'not_pasted']])
    assert.deepEqual(pane.writes, [])
    pane.manager.kill('p')
    assert.deepEqual(pane.first.outcomes, [[false, 'in_input'], [false, 'process_gone']])
  })
}

test('O1.C silence after the first broadcast cannot authorize a second paste', async (t) => {
  const pane = promptPane(t)
  pane.manager.sendPrompt('p', 'x'.repeat(4000))
  await pane.advance(2600)
  pane.manager.sendPrompt('p', 'x'.repeat(100_000))
  await pane.advance(6100)
  assert.deepEqual(pane.writes, ['\x1b[200~' + 'x'.repeat(4000) + '\x1b[201~', '\r'])
  assert.match(pane.errors.shift() ?? '', /the input still holds an earlier prompt/)
})

for (const sender of ['submitTask', 'continueIdle']) {
  test('O1.C ' + sender + ' can reuse a newly empty input only after releasing the previous owner', async (t) => {
    const pane = await heldPrompt(t)
    const text = sender === 'submitTask' ? 'task' : 'continue'
    pane.output('› \x1b[2mAsk Codex to do anything\x1b[0m\r\n  ? for shortcuts')
    pane.onWrite(data => {
      assert.deepEqual(pane.first.outcomes, [[false, 'in_input'], [false, 'cleared']])
      if (data !== '\r') pane.output('› ' + text + '\r\n  ? for shortcuts')
    })
    const result = sender === 'submitTask' ? pane.submit().then(r => r.submitted) : pane.manager.continueIdle('p')
    await pane.advance(3000)
    assert.deepEqual(pane.writes, ['\x1b[200~' + text + '\x1b[201~', '\r'])
    assert.equal(await result, true)
  })
}

test('O1.D moving down and up keeps approvals waiting and prevents all automated writes', async (t) => {
  const pane = taskPane(t)
  const choices = ['1. Yes, proceed (y)', '2. No', '3. No, and stop']
  for (const [key, selected] of [['', 0], ['\x1b[B', 1], ['\x1b[B', 2], ['\x1b[A', 1], ['\x1b[A', 0]] as const) {
    if (key) pane.manager.write('p', key)
    const menu = choices.map((choice, i) => (i === selected ? '› ' : '  ') + choice)
    pane.output(['Do you want to run the tests?', ...menu].join('\r\n'))
    await pane.advance(1800)
    pane.settle()
    assert.deepEqual(pane.writes.splice(0), key ? [key] : [])
    const receipt = pane.submit()
    await pane.advance(3000)
    const r = receipts()
    pane.manager.sendPrompt('p', 'next', r.record, guarded)
    await pane.advance(3000)
    const legacy = receipts()
    pane.manager.sendPrompt('p', 'legacy', legacy.record)
    await pane.advance(3000)
    assert.deepEqual(pane.writes, [], 'selection ' + selected)
    assert.deepEqual(legacy.outcomes, [[false, 'not_pasted']])
    assert.equal((await receipt).submitted, false)
    assert.deepEqual(r.outcomes, [[false, 'not_pasted']])
    assert.equal(pane.manager.status('p'), 'waiting')
    assert.equal(pane.manager.composer('p')?.kind, 'dialog')
  }
})

test('O1.E a key during parsing cannot hide the reason for a rejected broadcast', async (t) => {
  const pane = await heldPrompt(t)
  for (const key of ['\x1b[D', 'x']) {
    pane.output('› first')
    pane.manager.sendPrompt('p', 'broadcast')
    // Run the prompt queue up to the xterm drain, leaving parser timers pending.
    await new Promise<void>(resolve => setImmediate(resolve))
    pane.manager.write('p', key)
    await pane.advance(3000)
    assert.deepEqual(pane.writes.splice(0), [key])
    assert.deepEqual(pane.errors.splice(0), [
      '\r\nCould not deliver prompt: the input still holds an earlier prompt. Send or clear it first.\r\n'
    ])
    assert.deepEqual(pane.first.outcomes, [[false, 'in_input']])
  }
})

for (const [name, callback] of [['a sender with a receipt', true], ['a broadcast', false]] as const) {
  test('nothing is pasted into a menu that is on the screen before the status says so: ' + name, async (t) => {
    const pane = promptPane(t)
    const r = receipts()
    pane.output('  Would you like to run the following command?\r\n\r\n  1. Yes, proceed (y)\r\n› 2. No')
    assert.notEqual(pane.manager.status('p'), 'waiting')
    pane.manager.sendPrompt('p', 'next', callback ? r.record : undefined)
    await pane.advance(100)
    assert.deepEqual(pane.writes, [])
    assert.deepEqual(r.outcomes, callback ? [[false, 'not_pasted']] : [])
    assert.deepEqual(pane.errors.splice(0).map(text => /asking something/.test(text)), callback ? [] : [true])
  })
}

// A swarm that stops can no longer take back what is typed: every key after that moment is one too many.
for (const agent of ['codex', 'claude'] as const) {
  for (const [name, at, writes, outcome] of [
    ['before the paste', 0, 0, 'not_pasted'],
    ['between the paste and Enter', 100, 1, 'in_input'],
    ['after an Enter the CLI ignored', undefined, 2, 'in_input']
  ] as const) {
    test(agent + ': a prompt withdrawn ' + name + ' gets no further key', async t => {
      const pane = promptPane(t, undefined, { cols: 80, rows: 24 }, agent)
      await pane.advance(10_000)
      const box = (text: string): string => agent === 'claude' ? claudeInput(text) : '› ' + text
      let wanted = true
      const outcomes: unknown[] = []
      pane.output(box(''))
      pane.onWrite(data => {
        if (data !== '\r') pane.output(box('do the work'))
        else if (at === undefined) wanted = false
      })
      pane.manager.sendPrompt('p', 'do the work', (_ok, result) => outcomes.push(result), { ...guarded, isCurrent: () => wanted })
      if (at !== undefined) {
        if (at) await pane.advance(at)
        assert.equal(pane.writes.length, writes)
        wanted = false
      }
      await pane.advance(60_000)
      assert.equal(pane.writes.length, writes)
      assert.deepEqual(outcomes, [outcome])
      // What was pasted is still there for the user, and nobody types over it.
      if (writes) assert.equal(pane.manager.composer('p')?.kind, 'draft')
    })
  }
}

test('an ignored Enter is repeated only for a broadcast and while the prompt certainly stands there, and never reported as sent', async (t) => {
  const long = 'A long prompt that the CLI folds or scrolls. '.repeat(90)
  const inputs = {
    'one word': ['Summarize', 'Summarize'],
    'two lines': ['Fix the parser\nand its tests', 'Fix the parser\r\n  and its tests'],
    'broken by the CLI': ['Fix the parser and its tests', 'Fix the parser\r\n  and its tests'],
    'only its end': [long + 'Finish with the parser tests.', 'Finish with the parser tests.'],
    'only its end, two lines': [long + 'Finish with the parser\ntests and stop.', 'Finish with the parser\r\n  tests and stop.'],
    'a label': ['x'.repeat(4000), '[Pasted Content 4000 chars]'],
    'a label with another count': [long, '[Pasted Content 4000 chars]'],
    'a faint label': ['x'.repeat(4000), '\x1b[2m[Pasted Content 4000 chars]']
  }
  const known = ['\r\n  ⚠ weekly limit: 18% left', '\r\n  ⚠ weekly limit: 9% left']
  const strange = ['\r\n  2 background terminals', '\r\n  3 background terminals']
  // What stands under the prompt when it is pasted, then after each Enter.
  const under = {
    nothing: ['', '', ''],
    ...Object.fromEntries(Object.entries({ 'a known line': known, 'a strange line': strange }).flatMap(([name, [one, two]]) => [
      [name + ' stays', [one, one, one]], [name + ' appears', ['', one, one]], [name + ' disappears', [one, '', '']],
      [name + ' changes', [one, two, two]], [name + ' comes and goes', ['', one, '']]
    ]))
  }
  const next = {
    ignored: undefined, 'an empty input': '', 'a faint suggestion': '\x1b[2mAsk Codex to do anything\x1b[0m',
    'a suggestion in normal text': 'Summarize recent commits', 'a broken suggestion': 'Summarize\r\n  recent commits'
  }
  for (const [kind, [text, shown]] of Object.entries(inputs)) for (const [line, status] of Object.entries(under)) {
    for (const [reply, suggestion] of Object.entries(next)) for (const options of suggestion === undefined ? [guarded, undefined] : [guarded]) {
      await t.test(`${kind}, ${line}, ${reply}${options ? '' : ' by a broadcast'}`, async (t) => {
        const pane = promptPane(t)
        const r = receipts()
        const ignored = suggestion === undefined
        let enters = 0
        let pastes = 0
        pane.output('› ')
        pane.onWrite(data => {
          if (data === '\r') enters++
          else { pastes++; enters = 0 }
          const below = status[enters && 2 - enters % 2]
          pane.output('\x1b[2J\x1b[H› ' + (enters ? suggestion ?? shown : shown) + below + '\x1b[0m')
        })
        await pane.advance(1000)
        pane.manager.sendPrompt('p', text, r.record, options)
        await pane.advance(ignored ? 14_000 : 8000)
        // A new line that nothing explains may be new text: no Enter is pressed on it.
        const unsure = /strange line (appears|changes|comes)/.test(line)
        // The start of the suggestion is the whole prompt, so the screen alone cannot tell them apart.
        const alike = kind === 'one word' && reply === 'a broken suggestion'
        assert.equal(enters, !options && !unsure ? 4 : 1)
        assert.deepEqual(r.outcomes, ignored || alike ? [[false, 'in_input']] : [[true, 'entered']])
        if ((reply !== 'an empty input' && reply !== 'a faint suggestion') || line.startsWith('a strange')) return
        pane.manager.sendPrompt('p', text, r.record, guarded)
        await pane.advance(8000)
        assert.equal(pastes, 2, 'the input is free again')
        assert.deepEqual(r.outcomes, [[true, 'entered'], [true, 'entered']])
      })
    }
  }
})

test('text that stood in the input before the Enter is no sign that the Enter arrived', async (t) => {
  // The CLI drew the prompt in its own way, so the app cannot recognise it. It stands there unchanged but for the line breaks.
  const one = 'see <file> now'
  const two = 'see <file>\r\n  now'
  for (const [before, after] of [[one, one], [one, two], [two, one], [two, two]]) {
    for (const line of ['', '\r\n  ⚠ weekly limit: 18% left', '\r\n  2 background terminals']) {
      await t.test(JSON.stringify([before, after + line]), async (t) => {
        const pane = promptPane(t)
        const r = receipts()
        pane.output('› ')
        pane.onWrite(data => pane.output('\x1b[2J\x1b[H› ' + (data === '\r' ? after + line : before)))
        await pane.advance(1000)
        pane.manager.sendPrompt('p', 'see @src/main/pty.ts now', r.record, guarded)
        await pane.advance(14_000)
        assert.equal(pane.writes.filter(data => data === '\r').length, 1)
        assert.deepEqual(r.outcomes, [[false, 'in_input']])
      })
    }
  }
})

test('part of the prompt still on screen is no sign that the Enter arrived, whatever the CLI wrote in place of a reference', async (t) => {
  const text = 'Head of the work.\nsee @src/main/pty.ts now\nand stop there.'
  const file = 'see <file> now'
  const below = '2 background terminals'
  // [what stood there before the Enter, what stands there after it]
  const cases = {
    'the head scrolled away': [['Head of the work.', file, 'and stop there.'], [file, 'and stop there.', below]],
    'the head scrolled back': [['and stop there.', below], [file, 'and stop there.']],
    'only written lines remain': [['Head of the work.', file], [file, below]],
    'nothing was drawn before': [[], [file, below]]
  }
  for (const [name, [before, after]] of Object.entries(cases)) await t.test(name, async (t) => {
    const pane = promptPane(t)
    const r = receipts()
    pane.output('› ')
    pane.onWrite(data => pane.output('\x1b[2J\x1b[H› ' + (data === '\r' ? after : before).join('\r\n  ')))
    await pane.advance(1000)
    pane.manager.sendPrompt('p', text, r.record, guarded)
    await pane.advance(14_000)
    // What was not drawn gets no Enter at all.
    assert.equal(pane.writes.filter(data => data === '\r').length, before.length ? 1 : 0)
    assert.deepEqual(r.outcomes, before.length ? [[false, 'in_input']] : [])
  })
  // Lines that could be taken for the end of the prompt although they are not, and other line breaks.
  const ends: Record<string, [string, string[], string[]]> = {
    'a repeated word': ['tests\nsee @src/main/pty.ts tests', ['tests', file + ' tests'], [file + ' tests', below]],
    'a line one character longer': ['see @a @b?', ['see <file>', '<file>?'], ['see', '<file> <file>?']],
    'a reference like the last word': ['@README.md compare @src/main/pty.ts to <file>', ['<file>', 'compare <file> to', '<file>'], ['<file> compare', '<file> to <file>']],
    'the same, with one more line': ['@README.md compare @src/main/pty.ts to <file>', ['<file>', 'compare <file> to', '<file>'], ['compare <file>', 'to <file>', below]],
    'a larger view of the same prompt': ['parser. @README.md 2 @src/main/pty.ts', ['<file>'], ['parser. <file> 2 <file>']],
    'a larger view above a line of the CLI': ['parser. @README.md b? @README.md\nparser. @a Fix a tests', ['tests', '3 agents'], ['parser. <file> b? <file>', 'parser. <file> Fix a tests', '3 agents']],
    'words broken by the CLI': ['Review handlerForInboundRequests @src/main/pty.ts', ['boundRequests <file', '>'], ['ForInboundRequests <file>']],
    'words broken by the CLI above its own line': ['Review handlerForInboundRequests @src/main/pty.ts', ['ForInboundRequests <file>', '3 agents'], ['boundRequests <file', '>', below]],
    'a file name that is also a reference': ['README.md\n@README.md', ['README.md', '<file>'], ['<file>']],
    'a file name, broken, above a line of the CLI': ['README.md\n@README.md', ['READM', 'E.md', '<fil', 'e>', '3 agents'], ['<fil', 'e>', '3 agents']],
    'the same, scrolled': ['@README.md compare @src/main/pty.ts to <file>', ['<file>', 'compare <file> to', '<file>'], ['compare <file> to', below]]
  }
  for (const [name, [prompt, before, after]] of Object.entries(ends)) await t.test(name, async (t) => {
    const pane = promptPane(t)
    const r = receipts()
    pane.output('› ')
    pane.onWrite(data => pane.output('\x1b[2J\x1b[H› ' + (data === '\r' ? after : before).join('\r\n  ')))
    await pane.advance(1000)
    pane.manager.sendPrompt('p', prompt, r.record, guarded)
    await pane.advance(14_000)
    assert.deepEqual(r.outcomes, [[false, 'in_input']])
  })
})

test('new text in the input is a sign that the Enter arrived, also when letters of it occur in the prompt or its label', async (t) => {
  const label = '[Pasted Content 4000 chars]'
  for (const [name, text, before, after] of [
    ['a letter of the label', 'x'.repeat(4000), label, 'Write a test'],
    ['words of a long prompt behind a label', 'Write a parser and a test for it. '.repeat(120), label, 'Write a test'],
    ['a part of a path', 'Review @src/recently.ts', 'Review <file>', 'Summarize recent commits']
  ]) await t.test(name, async (t) => {
    const pane = promptPane(t)
    const r = receipts()
    pane.output('› ')
    pane.onWrite(data => pane.output('\x1b[2J\x1b[H› ' + (data === '\r' ? after : before)))
    await pane.advance(1000)
    pane.manager.sendPrompt('p', text, r.record, guarded)
    await pane.advance(14_000)
    assert.equal(pane.writes.filter(data => data === '\r').length, 1)
    assert.deepEqual(r.outcomes, [[true, 'entered']])
  })
})

test('a line that only looks like a warning of Codex is new text: one Enter', async (t) => {
  for (const line of ['⚠ speedlimit: 18% left · DELETE THIS', '⚠ speed limit: 18% left', '⚠ weekly limit: 18% left · DELETE THIS', '⚠ no weekly limit: 18% left', '⚠ 999h limit: 18% left', '⚠ 0h limit: 18% left', '⚠ weekly limit: 180% left']) {
    await t.test(line, async (t) => {
      const pane = promptPane(t)
      const r = receipts()
      pane.output('› ')
      pane.onWrite(data => pane.output('\x1b[2J\x1b[H› Fix the parser' + (data === '\r' ? '\r\n  ' + line : '')))
      await pane.advance(1000)
      pane.manager.sendPrompt('p', 'Fix the parser', r.record, guarded)
      await pane.advance(14_000)
      assert.equal(pane.writes.filter(data => data === '\r').length, 1)
      assert.deepEqual(r.outcomes, [[false, 'in_input']])
      assert.match(pane.manager.composer('p')?.text ?? '', /limit: 180?% left/)
    })
  }
})

test('a transcript frees the input of a prompt the CLI never drew, and only that prompt', async (t) => {
  const pane = promptPane(t)
  const first = receipts()
  const second = receipts()
  pane.output('› ')
  await pane.advance(1000)
  pane.manager.sendPrompt('p', '[mark 1]\nfirst', first.record, guarded)
  await pane.advance(61_000)
  assert.deepEqual(first.outcomes, [[false, 'in_input']])
  pane.manager.sendPrompt('p', '[mark 2]\nsecond', second.record, guarded)
  await pane.advance(3000)
  assert.deepEqual(second.outcomes, [[false, 'not_pasted']], 'without evidence the input stays taken')
  pane.manager.confirmPrompt('p', '[mark 2]')
  pane.manager.confirmPrompt('p', '')
  assert.equal(first.outcomes.length, 1)
  pane.manager.confirmPrompt('p', '[mark 1]')
  pane.manager.confirmPrompt('p', '[mark 1]')
  assert.deepEqual(first.outcomes, [[false, 'in_input'], [true, 'entered']])
  const third = receipts()
  pane.manager.sendPrompt('p', '[mark 3]\nthird', third.record, guarded)
  await pane.advance(3000)
  assert.equal(pane.writes.filter(data => data.includes('third')).length, 1)
})

test('only prompts are counted: not an Enter on an empty input, not an answer to a question, not a repeated Enter', async (t) => {
  const pane = promptPane(t)
  const ready = '› \x1b[2mAsk Codex to do anything\x1b[0m'
  const count = () => pane.manager.prompts('p')
  pane.output(ready)
  await pane.advance(1000)
  assert.equal(count(), 0)
  pane.manager.write('p', '\r')
  assert.equal(count(), 0, 'nothing was in the input')
  pane.manager.write('p', 'Different task\r')
  assert.equal(count(), 1)
  pane.output('\x1b[2J\x1b[H  Would you like to run the following command?\r\n\r\n› 1. Yes, proceed (y)\r\n  2. No')
  await pane.advance(1000)
  pane.manager.write('p', '\r')
  assert.equal(count(), 1, 'an answer to a question')
  pane.output('\x1b[2J\x1b[H' + ready)
  await pane.advance(1000)
  // The menu has arrived but is not parsed yet when the user answers it.
  pane.output('\x1b[2J\x1b[H  Would you like to run the following command?\r\n\r\n› 1. Yes, proceed (y)\r\n  2. No')
  pane.manager.write('p', '\r')
  await pane.advance(100)
  assert.equal(count(), 1, 'an answer to a question that is still being drawn')
  pane.output('\x1b[2J\x1b[H' + ready)
  await pane.advance(1000)
  const r = receipts()
  pane.onWrite(data => { if (data !== '\r') pane.output('\x1b[2J\x1b[H› task') })
  pane.manager.sendPrompt('p', 'task', r.record)
  await pane.advance(9000)
  assert.ok(pane.writes.filter(data => data === '\r').length > 4, 'the app repeated its Enter')
  assert.equal(count(), 2)
  assert.equal(pane.manager.prompts('gone'), undefined)
})

test('no menu of Claude is answered by the app, with or without a rule under it and an old input above', async (t) => {
  for (const rule of ['', '\r\n' + '─'.repeat(60) + '\r\n  status line']) {
    for (const selected of [0, 1, 2]) {
      await t.test(`${rule ? 'rule' : 'no rule'}, choice ${selected + 1}`, async (t) => {
        const pane = promptPane(t, undefined, undefined, 'claude')
        const r = receipts()
        const old = '─'.repeat(60) + '\r\n❯ earlier request\r\n' + '─'.repeat(60) + '\r\n\r\n'
        pane.output(old + ' Do you want to proceed?\r\n' + ['1. Yes', '2. No', '3. Cancel'].map((c, i) => (i === selected ? ' ❯ ' : '   ') + c).join('\r\n') + rule)
        await pane.advance(100)
        assert.equal(pane.manager.composer('p')?.kind, 'dialog')
        pane.manager.sendPrompt('p', 'next', r.record, guarded)
        pane.manager.sendPrompt('p', 'legacy')
        await pane.advance(3000)
        assert.deepEqual(pane.writes, [])
        assert.deepEqual(r.outcomes, [[false, 'not_pasted']])
        assert.equal(pane.errors.splice(0).length, 1, 'the broadcast says why')
      })
    }
  }
})

for (const marker of ['  ', '› ']) {
  test('no sender answers the usage limit dialog, and the pane stays free for an account switch, marker ' + JSON.stringify(marker), async (t) => {
    const pane = promptPane(t)
    const r = receipts()
    pane.output('› \x1b[2mAsk Codex to do anything\x1b[0m\r\n\r\n  ? for shortcuts')
    await pane.advance(5000)
    pane.settle()
    assert.equal(pane.manager.status('p'), 'idle')
    pane.output(['■ Your workspace is out of credits. Ask your workspace owner to refill in order', 'to continue.', '',
      'Usage limit reached', 'Request a limit increase from your owner to continue using codex. Request', 'increase?', '',
      marker + '1. Yes (y)', '', '  enter select · esc back'].join('\r\n'))
    await pane.advance(5000)
    pane.settle()
    assert.equal(pane.manager.composer('p')?.kind, 'dialog')
    assert.equal(pane.manager.status('p'), 'idle')
    pane.manager.sendPrompt('p', 'next', r.record, { requireEmptyInput: true })
    await pane.advance(4000)
    pane.manager.sendPrompt('p', 'again', r.record)
    await pane.advance(4000)
    pane.manager.sendPrompt('p', 'broadcast')
    await pane.advance(4000)
    const task = pane.manager.submitTask('p', 'a task', 'attempt')
    const resumed = pane.manager.continueIdle('p')
    await pane.advance(40000)
    assert.equal((await task).submitted, false)
    assert.equal(await resumed, false)
    assert.deepEqual(pane.writes, [])
    assert.deepEqual(r.outcomes, [[false, 'not_pasted'], [false, 'not_pasted']])
    assert.equal(pane.errors.splice(0).length, 1)
    assert.ok(!pane.statuses.some(([status]) => status === 'waiting'))
  })
}

// Codex 0.180.0 on Windows: the input between two rules, each row as wide as the pane and without a line break.
const codexFaint = '\x1b[2mAsk Codex to do anything\x1b[m'
function codexBox(rows: string[], cols = 64, height = 9): string {
  const shown = rows.slice(-height)
  if (rows.length > height) shown[0] = shown[0].padEnd(cols - 3) + '\x1b[2m↑\x1b[m'
  const pad = (row: string): string => row + ' '.repeat(Math.max(0, cols - stripAnsi(row).length))
  return '  Local  ctrl+x b cycle\r\n' + '─'.repeat(cols) + shown.map((row, i) => pad((i ? '  ' : '› ') + row)).join('') +
    '─'.repeat(cols) + pad('  GPT-6.3 Astra max fast · D:\\proj') + '  ← for agents' + '⚠ 2 warnings · f2 to view'.padStart(cols - 14)
}
const wrapRows = (text: string, width: number): string[] => text.split('\n').flatMap(line => {
  const rows = ['']
  for (const word of line.split(' ')) {
    if (rows.at(-1) && (rows.at(-1) + ' ' + word).length > width) rows.push(word)
    else rows[rows.length - 1] += (rows.at(-1) ? ' ' : '') + word
  }
  return rows
})
const pasted = (data: string): string | undefined => /^\x1b\[200~([\s\S]*)\x1b\[201~$/.exec(data)?.[1]

test('a Codex 0.180 worker takes a message of the swarm that is higher than its input, once', async t => {
  const pane = promptPane(t, undefined, { cols: 64, rows: 22 })
  const { manager } = pane
  const hub = new SwarmHub({
    status: id => id === 'p' ? manager.status(id) : 'working', screen: id => manager.screenLines(id)?.join('\n') ?? '',
    composer: id => manager.composer(id), sendPrompt: (...args) => manager.sendPrompt(...args),
    write: () => undefined, restart: () => false, lastOutputAt: () => 0,
    emit: () => undefined, save: () => undefined, notify: () => undefined
  })
  manager.addStatusListener((id, status) => hub.onStatus(id, status))
  const swarm = hub.start({ workspaceId: 'w', root: '.', mission: 'check the startup path', members: [
    { paneId: 'lead', name: 'Lead', agent: 'claude', role: 'coordinator' },
    { paneId: 'p', name: 'Atlas', agent: 'codex', role: 'builder' }
  ] })
  t.after(() => hub.stop(swarm.id))
  pane.onWrite(data => {
    const text = pasted(data)
    if (text !== undefined) pane.output(codexBox(wrapRows(text, 61)))
    if (data === '\r') pane.output(codexBox([codexFaint]))
  })
  pane.output(codexBox([codexFaint]))
  await pane.advance(2000)
  pane.settle()
  hub.send(swarm.id, 'user', 'Atlas', 'Read the parser.\n\n' + 'This task has a few lines of details. '.repeat(18))
  for (let i = 0; i < 30; i++) {
    await pane.advance(500)
    pane.settle()
    hub.pump()
  }
  const worker = hub.memberStates().find(member => member.name === 'Atlas')!
  assert.equal(pane.writes.length, 2)
  assert.match(pane.writes[0], /Read the parser/)
  assert.equal(pane.writes[1], '\r')
  assert.equal(worker.pending, 0)
})

test('an interrupted turn of Codex 0.180 is continued', async t => {
  const pane = taskPane(t)
  pane.output(codexBox([codexFaint], 80))
  pane.onWrite(data => { if (pasted(data)) pane.output(codexBox(['continue'], 80)) })
  await pane.advance(100)
  const receipt = pane.manager.continueIdle('p', 'A')
  await pane.advance(3000)
  assert.equal(await receipt, true)
  assert.deepEqual(pane.writes, ['\x1b[200~continue\x1b[201~', '\r'])
})

const mouseMove = (i: number): string => '\x1b[<35;' + (5 + i % 30) + ';7M'

test('a mouse that moves or scrolls over a pane is no key: the prompt still gets its Enter', async t => {
  const pane = promptPane(t)
  const r = receipts()
  pane.output(codexBox([codexFaint], 80))
  await pane.advance(1000)
  pane.onWrite(data => {
    if (pasted(data)) pane.output(codexBox(['Fix the parser'], 80))
    if (data === '\r') pane.output(codexBox([codexFaint], 80))
  })
  const version = pane.manager.inputVersion('p')
  for (let i = 0; i < 20; i++) { pane.manager.write('p', i % 5 ? mouseMove(i) : '\x1b[<65;9;7M'); await pane.advance(50) }
  assert.equal(pane.manager.inputVersion('p'), version)
  pane.manager.sendPrompt('p', 'Fix the parser', r.record, guarded)
  for (let i = 0; i < 100; i++) { pane.manager.write('p', mouseMove(i)); await pane.advance(50) }
  assert.deepEqual(pane.writes.filter(data => !data.startsWith('\x1b[<')), ['\x1b[200~Fix the parser\x1b[201~', '\r'])
  assert.deepEqual(r.outcomes, [[true, 'entered']])
})

test('a click during the paste still holds the Enter, as it can choose from a menu', async t => {
  const pane = promptPane(t)
  const r = receipts()
  pane.output(codexBox([codexFaint], 80))
  await pane.advance(1000)
  pane.onWrite(data => { if (pasted(data)) pane.output(codexBox(['Fix the parser'], 80)) })
  pane.manager.sendPrompt('p', 'Fix the parser', r.record, guarded)
  await pane.advance(200)
  pane.manager.write('p', '\x1b[<0;9;7M')
  await pane.advance(3000)
  assert.ok(!pane.writes.includes('\r'))
  assert.deepEqual(r.outcomes, [[false, 'in_input']])
})

test('a finished Claude pane that repaints under the mouse does not go back to working, a real turn does', async t => {
  const pane = promptPane(t, undefined, { cols: 80, rows: 24 }, 'claude')
  pane.output(claudeInput(''))
  // The mocked clock starts at 0, which reads as an Enter for the first three seconds.
  await pane.advance(4000)
  pane.settle()
  assert.equal(pane.manager.status('p'), 'idle')
  const repaint = async (rounds: number, hover: boolean) => {
    for (let i = 0; i < rounds; i++) {
      if (hover) pane.manager.write('p', mouseMove(i))
      pane.rawOutput('\x1b[1;1H' + '─'.repeat(80) + '\x1b[2;3H')
      await pane.advance(50)
      pane.settle()
    }
  }
  await repaint(80, true)
  assert.equal(pane.manager.status('p'), 'idle')
  await repaint(30, false)
  assert.equal(pane.manager.status('p'), 'working')
})

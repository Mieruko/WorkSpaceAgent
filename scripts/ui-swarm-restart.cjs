// The app is closed while a builder works on a task, opened again, resumed and retried by Lead.
// Main, hub, task engine, storage, preload and renderer are the real ones. Only the CLI process is a stand-in:
// it draws a ready Codex screen and records what the app starts and types.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { createRequire } = require('node:module')

// Codex draws its suggestion faintly; the app reads normal text in the input as somebody's draft.
const READY = '\x1b[2J\x1b[H› \x1b[2mAsk Codex to do anything\x1b[0m\r\n\r\n  ? for shortcuts\r\n'
const SPEC = 'Repair the sample parser.'

module.exports = ({ out, profile, workspaces, again }) => {
  const suite = /^restart-swarm-(delivery|load|mission)-(.+)$/.exec(process.argv[3])
  const delivery = suite ? require('./ui-swarm-' + suite[1] + '.cjs').scenario(suite[2]) : null
  const [w] = workspaces
  const log = path.join(profile, 'typed.jsonl')
  const record = entry => fs.appendFileSync(log, JSON.stringify({ again, ...entry }) + '\n')
  const entries = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : []

  createRequire(path.join(out, 'main', 'index.js'))('@lydell/node-pty').spawn = (_file, args, options) => {
    const listeners = []
    const exits = []
    const emit = data => { for (const listener of listeners) listener(data) }
    const add = (list, listener) => { list.push(listener); return { dispose: () => list.splice(list.indexOf(listener), 1) } }
    let pasted = ''
    let busy
    const work = forever => {
      let turns = 0
      clearInterval(busy)
      busy = setInterval(() => {
        emit(`\r\x1b[K• Working (${++turns}s • esc to interrupt)`)
        if (forever || turns < 16) return
        clearInterval(busy)
        emit(READY)
      }, 120)
    }
    const command = args.join(' ')
    // Each pane has its own model name, which tells the launches apart.
    const pane = command.match(/model-([a-z]+)/)?.[1]
    delivery?.attach(pane, emit, command, options.cols)
    record({ pane, start: command })
    setTimeout(() => {
      if (delivery?.welcome) delivery.welcome(pane)
      else emit(READY)
      if (command.includes('Start Swarm mission')) work(false)
    }, 60)
    return {
      pid: 0, cols: options.cols, rows: options.rows, process: 'codex', handleFlowControl: false,
      onData: listener => add(listeners, listener), onExit: listener => add(exits, listener),
      resize(cols, rows) { delivery?.resize?.(pane, cols, rows) }, clear() {}, pause() {}, resume() {},
      kill() {
        delivery?.detach?.(pane, emit)
        clearInterval(busy)
        for (const listener of [...exits]) listener({ exitCode: 0 })
      },
      write(data) {
        delivery?.write?.(pane, data)
        if (data.startsWith('\x1b[200~')) {
          pasted = data.slice(6, -6)
          if (delivery) delivery.paste(pane, pasted)
          else {
            // The restart fixture must show the pending draft, just like the delivery and load fixtures.
            // Keep recording a prompt only at the actual Enter below.
            const chars = Array.from(pasted.replace(/\r\n?/g, '\n')).length
            emit('\x1b[2J\x1b[H› [Pasted Content ' + chars + ' chars]\r\n\r\n  ? for shortcuts\r\n')
          }
        }
        else if (data === '\r' && pasted) {
          if (delivery) {
            const response = delivery.enter(pane, pasted)
            pasted = ''
            emit(response ?? READY)
            return
          }
          record({ pane, prompt: pasted })
          emit(READY)
          // The builder never finishes, so the first run ends in the middle of its turn.
          work(pasted.includes(SPEC))
          pasted = ''
        }
      }
    }
  }

  const now = Date.now()
  const members = [['lead', 'Captain', 'coordinator'], ['atlas', 'Atlas', 'builder'], ['nova', 'Nova', 'builder']]
    .map(([paneId, name, role]) => ({ paneId, name, role, agent: 'codex', model: 'model-' + paneId }))
  w.panes = members.map(m => ({ id: m.paneId, agent: 'codex', label: m.name, model: m.model, swarmId: 'team' }))
  if (delivery) return delivery.setup({ w, workspaces, members, profile, now, ready: READY })
  if (!again) fs.writeFileSync(path.join(profile, 'swarms.json'), JSON.stringify({
    // What a closed app leaves behind: the swarm and its task are still marked as running.
    swarms: [{ id: 'team', workspaceId: w.id, root: w.path, mission: 'Repair the sample', members, status: 'running', boardSlug: 'swarm-team', createdAt: now - 60000 }],
    members: [], messages: [],
    tasks: [{ id: 'parser', swarmId: 'team', title: 'Repair the parser', spec: SPEC, acceptance: [], files: [], checks: [], dependsOn: [], wants: [],
      status: 'running', execution: 'delegated', agent: 'codex', assignee: 'Atlas', assigneeId: 'atlas', workerId: 'atlas',
      createdBy: 'Captain', createdAt: now - 50000, updatedAt: now - 40000, attempts: 1, version: 2 }]
  }))

  const prompts = (pane, text = '') => entries().filter(e => e.again === again && e.pane === pane && e.prompt?.includes(text))
  const settle = ms => new Promise(resolve => setTimeout(resolve, ms))
  const waitFor = async (check, what) => {
    for (let i = 0; i < 400; i++) {
      if (check()) return
      await settle(100)
    }
    throw Error('Timed out: ' + what + '\n' + entries().map(e => JSON.stringify(e).slice(0, 300)).join('\n'))
  }

  // Lead gets its notice typed, or as the first prompt of a new CLI.
  const told = () => prompts('lead').length + entries().filter(e => e.again === again && e.start?.includes('Start Swarm mission')).length

  const drive = async ({ js, mode, click, until, size }) => {
    await waitFor(() => new Set(entries().filter(e => e.again === again && e.start).map(e => e.pane)).size === 3, 'three restored terminals')
    await mode('Swarm')
    await until('q(".sw-recovery")')
    // Longer than a terminal needs to become idle: a restart alone types nothing.
    await settle(4000)
    assert.deepEqual(entries().filter(e => e.again === again && e.prompt), [], 'Nothing is typed before Resume')
    assert.equal(told(), 0, 'Nor is a terminal started with the mission')
    await click('.sw-recovery button', 'Check again')
    await until('q(".sw-recovery").innerText.includes("Resume connects 3 of 3 members")')
    assert.ok(await js('q(".sw-recovery").innerText.includes("Lead decides on 1 open task.")'))
    for (const [width, height] of [[900, 600], [1366, 768], [1920, 1080]]) await size(width, height, again ? 'restart-again' : 'restart')
    await click('.sw-recovery button', 'Resume swarm')
    await until('q(".sw-state").innerText === "Running"')
    // Lead is told once. No assignment starts by itself.
    await waitFor(() => told() === 1, 'one restart notice for Lead')
    await settle(3000)
    assert.equal(told(), 1)
    assert.equal(prompts('atlas').length + prompts('nova').length, 0, 'Resume alone gives no builder a task')
    if (again) {
      assert.equal(entries().filter(e => e.prompt?.includes(SPEC)).length, 1, 'The assignment was typed once in both runs')
      console.log('PASS Swarm restart: closed again in the middle of the retry, nothing was typed a second time')
      return
    }
    await click('#sw-team-tasks-tab')
    await js('all(".sw-room button").find(b => b.innerText.includes("Repair the parser"))?.click()')
    await click('.sw-room button', 'Retry task')
    await waitFor(() => prompts('atlas', SPEC).length === 1, 'the assignment for Atlas')
    await until('q(".sw-room").innerText.includes("Working")')
    await settle(3000)
    assert.equal(prompts('atlas', SPEC).length, 1)
    assert.equal(prompts('nova').length, 0)
    assert.equal(told(), 1)
    const saved = JSON.parse(fs.readFileSync(path.join(profile, 'swarms.json'), 'utf8')).tasks[0]
    assert.equal(saved.status, 'running', 'The app closes while the builder works')
    console.log('PASS Swarm restart: Resume, one notice for Lead, one retry, one prompt for the original builder')
  }
  return { again, drive }
}

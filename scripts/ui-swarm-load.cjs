// node scripts/ui-swarm-load.cjs [out] [screenshot folder]
// Three Electron processes, one temporary profile. Only the CLI is fake: teammates call
// the app's own loopback MCP endpoint, and the user operates the rendered swarm room.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { setTimeout: wait } = require('node:timers/promises')

const priority = 'USER-731 Check the release before publishing.'
const broadcast = 'BATCH-824 Inspect the release notes.'
const control = 'OTHER-918 Check the index.'
const menu = '\x1b[2J\x1b[HWould you like to run this command?\r\n› 1. Yes, proceed\r\n  2. No\r\nEnter to confirm · esc to cancel\r\n'
const report = i => ['DONE', 'BLOCKED', 'QUESTION', 'REVIEW'][i % 4] + ' RPT-' + String(i).padStart(3, '0') + ' Release notes'
const ids = text => text.match(/RPT-\d+|USER-731/g) ?? []
const workers = ['atlas', 'nova', 'luna', 'orion', 'sage']
const panes = ['lead', ...workers]

async function eventually(test, what, ms = 12000) {
  const end = Date.now() + ms
  do {
    if (await test()) return
    await wait(150)
  } while (Date.now() < end)
  throw Error('Timed out waiting for ' + what)
}

function bridge(profile) {
  const dir = path.join(profile, 'wsa-connections')
  return async (paneId, name, args) => {
    const info = fs.readdirSync(dir).filter(f => f.endsWith('.info.json'))
      .map(f => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))).find(entry => entry.paneId === paneId)
    assert.ok(info, 'Expected a live bridge for ' + paneId)
    const { port, token } = info
    const response = await fetch('http://127.0.0.1:' + port + '/call', {
      method: 'POST', headers: { 'x-wsa-token': token, 'content-type': 'application/json' },
      body: JSON.stringify({ paneId, name, arguments: args })
    })
    const result = await response.json()
    assert.ok(response.ok && !result.isError, name + ': ' + result.text)
    if (name === 'send_message') assert.match(result.text, /^Accepted for /)
  }
}

module.exports.scenario = stage => {
  const terminals = new Map()
  const writes = []
  const starts = []
  const pasted = []
  const prompts = []
  let ready
  const again = stage !== 'send'
  const teamWrites = () => writes.filter(w => panes.includes(w.pane))
  const sent = (pane, token = '') => prompts.filter(p => p.pane === pane && p.text.includes(token))
  const emit = (pane, screen) => terminals.get(pane)(screen)
  return {
    attach(pane, output, command) {
      assert.ok(pane, 'Every fake process must identify its pane')
      terminals.set(pane, output)
      if (command.includes('Start Swarm mission')) starts.push(pane)
    },
    detach(pane, output) {
      if (terminals.get(pane) === output) terminals.delete(pane)
    },
    write(pane, data) {
      writes.push({ pane, data })
      if (data === '\x1b') emit(pane, ready)
    },
    paste(pane, text) {
      pasted.push({ pane, text })
      emit(pane, '\x1b[2J\x1b[H› [Pasted Content ' + text.length + ' chars]\r\n\r\n  ? for shortcuts\r\n')
    },
    enter(pane, text) {
      prompts.push({ pane, text })
      if (text.includes(broadcast) || text.startsWith('[swarm task ')) return ready
      return ready.replace('›', '• Checked release section ' + prompts.length + '.\r\n\r\n›')
    },
    setup({ workspaces, now, profile, ready: screen }) {
      ready = screen
      const swarms = [panes, ['pilot', 'delta']].map((roster, i) => {
        const id = i ? 'control' : 'team'
        const w = workspaces[i]
        const members = roster.map((paneId, j) => ({
          paneId, name: paneId[0].toUpperCase() + paneId.slice(1), role: j ? 'builder' : 'coordinator',
          agent: 'codex', model: 'model-' + paneId
        }))
        w.panes = members.map(m => ({ id: m.paneId, agent: m.agent, label: m.name, model: m.model, swarmId: id }))
        return { id, workspaceId: w.id, root: w.path, mission: i ? 'Check the index' : 'Prepare the release notes',
          members, status: 'running', boardSlug: 'swarm-' + id, createdAt: now - 60000 }
      })
      if (!again) fs.writeFileSync(path.join(profile, 'swarms.json'), JSON.stringify({ swarms, members: [], messages: [], tasks: [] }))

      async function drive({ js, mode, click, until, size, fill }) {
        const call = bridge(profile)
        const snapshot = () => js('window.api.swarm.list()')
        const member = async pane => (await snapshot()).members.find(m => m.paneId === pane)
        const messages = async () => (await snapshot()).messages.filter(m => m.swarmId === 'team')
        const batch = async () => (await messages()).find(m => m.text === broadcast)
        const shots = async page => {
          if (!process.argv[4]) return
          for (const [w, h] of [[1366, 768], [900, 600]]) {
            await size(w, h)
            if (page === 'messages') await js('q(".sw-convo").scrollTop = q(".sw-convo").scrollHeight')
            await size(w, h, 'load-' + page)
          }
        }
        const check = async n => {
          await click('.sw-recovery button', 'Check again')
          await until('q(".sw-recovery").innerText.includes("Resume connects ' + n + ' of ' + n + ' members")')
        }
        const resume = async () => {
          await click('.sw-recovery button', 'Resume swarm')
          await until('q(".sw-state").innerText === "Running"')
        }
        const reports = async (first, count) => {
          // Keep one outstanding call per CLI, with all five senders active at once.
          await Promise.all(workers.map(async (pane, offset) => {
            for (let i = first + offset; i < first + count; i += workers.length) {
              await call(pane, 'send_message', { to: 'Lead', text: report(i) })
            }
          }))
        }
        // Copies, not prompts: two copies in one prompt are two deliveries.
        const copies = (pane, token) => sent(pane).reduce((n, p) => n + p.text.split(token).length - 1, 0)
        const counts = () => {
          for (const pane of ['pilot', 'delta']) assert.equal(copies(pane, broadcast), 0, 'The other team got the broadcast')
          return panes.map(p => copies(p, broadcast))
        }
        function checkInput() {
          // A broadcast's Enter events can race across different terminals.
          for (const pane of terminals.keys()) {
            const keys = writes.filter(w => w.pane === pane && w.data === '\r')
            const pastes = pasted.filter(p => p.pane === pane)
            assert.equal(keys.length, sent(pane).length, pane + ' Enter count')
            assert.equal(pastes.length, keys.length, pane + ' paste count')
            sent(pane).forEach((p, i) => assert.ok(p.text === pastes[i].text, pane + ' prompt ' + i))
          }
        }
        const history = path.join(profile, 'load-counts.json')
        await mode('Swarm')
        await until('q(".sw-recovery")')
        await wait(4000)
        await check(6)
        assert.deepEqual(starts, [], 'No mission at startup')
        assert.equal(writes.length, 0, 'No PTY writes before Resume')
        if (!again) {
          await resume()
          await eventually(() => starts.includes('lead') || sent('lead').length, 'Lead briefing')
          await eventually(async () => (await member('lead')).activity === 'idle', 'Lead ready')
          await call('lead', 'create_tasks', { tasks: ['Check release notes', 'Review links', 'Confirm publication'].map(title => ({ title, spec: title + ' for the sample release.' })) })
          const baseline = teamWrites().length
          const busy = setInterval(() => emit('lead', '\r\x1b[K• Working (' + Date.now() + ' • esc to interrupt)'), 150)
          try {
            await eventually(async () => (await member('lead')).activity === 'working', 'busy Lead')
            await reports(0, 300)
            await click('#sw-team-messages-tab')
            await click('.sw-to__opt', 'Lead')
            await fill('.sw-composer__text', priority)
            await click('.sw-composer__send')
            await eventually(async () => (await member('lead')).pending === 301, '300 reports plus one chat message')
            assert.equal((await member('lead')).activity, 'working')
            await shots('messages')
            await click('#sw-team-tasks-tab')
            await shots('tasks')
          } finally { clearInterval(busy) }
          emit('lead', menu)
          await eventually(async () => (await member('lead')).activity === 'approval', 'approval dialog')
          await wait(2200)
          assert.equal(teamWrites().length, baseline, 'No input while busy or waiting for approval')
          const offset = prompts.length
          await js('window.api.pty.write("lead", "\\x1b")')
          await eventually(() => writes.some(w => w.data === '\x1b'), 'user dismissal')
          assert.deepEqual(teamWrites()[baseline], { pane: 'lead', data: '\x1b' }, 'Something was typed before the user closed the approval')
          await eventually(() => prompts.length > offset, 'first available prompt')
          assert.ok(prompts[offset].text.includes(priority), 'User message missing from first prompt')
          await eventually(() => prompts.slice(offset).flatMap(p => ids(p.text)).length >= 301, 'all report IDs', 35000)
          const received = prompts.slice(offset)
          const expected = Array.from({ length: 300 }, (_, i) => ids(report(i))[0]).concat('USER-731').sort()
          assert.ok(received.every(p => p.pane === 'lead'))
          assert.deepEqual(received.flatMap(p => ids(p.text)).sort(), expected)
          const enterCount = teamWrites().slice(baseline).filter(w => w.data === '\r').length
          assert.equal(enterCount, received.length)
          checkInput()
          console.log('PASS Lead: no writes during work/approval, user in first prompt, 300 unique reports, prompts/Enter:', received.length, enterCount)
          // All six accept Enter, but no answer is drawn. Leave another backlog behind this turn.
          await js('window.api.swarm.send("team", "all", ' + JSON.stringify(broadcast) + ')')
          await eventually(() => counts().every(n => n === 1), 'broadcast accepted by six CLIs', 30000)
          await reports(300, 150)
          await eventually(async () => Object.values((await batch()).deliveries).every(d => ['sent', 'working'].includes(d.state)), 'six in-flight receipts')
          assert.equal((await member('lead')).pending, 150)
          assert.deepEqual(prompts.flatMap(p => ids(p.text)).sort(), expected)
          checkInput()
          // The run ends as a crash does, without the last save of the app. An Enter from right before it would be uncertain.
          const saved = () => JSON.parse(fs.readFileSync(path.join(profile, 'swarms.json'), 'utf8')).messages.find(m => m.text === broadcast)
          await eventually(() => Object.values(saved()?.deliveries ?? {}).filter(d => ['sent', 'working'].includes(d.state)).length === 6, 'saved receipts')
          fs.writeFileSync(history, JSON.stringify({ counts: counts(), enters: writes.filter(w => w.data === '\r').length, id: (await batch()).id }))
          return
        }

        const saved = JSON.parse(fs.readFileSync(history, 'utf8'))
        const original = await batch()
        assert.equal(original.id, saved.id)
        const queued = (await messages()).filter(m => m.deliveries?.lead?.state === 'queued')
        assert.deepEqual(queued.map(m => m.text).sort(), Array.from({ length: 150 }, (_, i) => report(300 + i)).sort())
        for (const pane of panes) {
          assert.equal(original.deliveries[pane].state, 'interrupted')
          assert.ok(original.deliveries[pane].reason)
          assert.equal((await member(pane)).checks, 1)
        }
        assert.equal((await member('lead')).pending, 150)
        await until('q(".sw-recovery").innerText.includes("will not be resent automatically")')
        console.log('PASS', stage, 'reopen: six interrupted deliveries, 150 still queued, total Enter unchanged:', saved.enters)
        if (stage === 'first') {
          await shots('recovery')
          assert.equal(writes.length, 0)
          return
        }
        await click('.tree__main', 'Other')
        await check(2)
        await resume()
        await eventually(() => starts.includes('pilot') || sent('pilot').length, 'control Lead briefing')
        await click('.tree__main', 'Sample')
        emit('lead', menu)
        await wait(2500)
        await check(6)
        assert.equal(teamWrites().length, 0)
        await resume()
        await eventually(async () => (await member('lead')).activity === 'approval', 'Lead approval after resume')
        await click('#sw-team-messages-tab')
        const row = '[data-message="' + saved.id + '"]'
        await click(row + ' summary')
        const buttons = row + ' [data-recipient=atlas] .sw-check button'
        assert.equal(teamWrites().length, 0, 'Resume must not repeat the broadcast')
        await click(buttons, 'Resend')
        await click(buttons, 'Confirm resend')
        await eventually(() => sent('atlas', broadcast).length === 1, 'resend to Atlas')
        assert.deepEqual(counts(), [0, 1, 0, 0, 0, 0])
        assert.deepEqual(prompts.filter(p => panes.includes(p.pane)), sent('atlas'))
        const resent = (await batch()).deliveries
        assert.notEqual(resent.atlas.state, 'interrupted')
        for (const pane of panes.filter(p => p !== 'atlas')) assert.deepEqual(resent[pane], original.deliveries[pane], pane + ' changed by the resend')
        console.log('PASS Resend, total broadcast deliveries by pane:', counts().map((n, i) => n + saved.counts[i]))
        await js('window.phases = []; window.api.swarm.onEvent(e => { if (e.type === "task") phases.push(e.task.status) }); void 0')
        await call('lead', 'create_tasks', { tasks: [{ title: 'Inspect changelog', spec: 'Review sample changes.', assignee: 'Nova',
          files: ['notes.txt'], checks: ['echo unexpected > unexpected-check.txt'] }] })
        await eventually(() => sent('nova', '[swarm task ').length, 'Nova task prompt')
        // Make every other terminal a potential target too. Clear the drafts only after Stop.
        for (const pane of workers) emit(pane, '\x1b[2J\x1b[H› Unsent draft\r\n\r\n  ? for shortcuts\r\n')
        await wait(2000)
        await js('window.api.swarm.send("team", "all", "Hold publication for review.")')
        const held = (await messages()).find(m => m.text === 'Hold publication for review.')
        for (const pane of panes) assert.equal(held.deliveries[pane].state, 'queued')
        const alive = panes.map(pane => terminals.get(pane))
        assert.ok(alive.every(Boolean))
        assert.equal(teamWrites().filter(w => w.pane === 'lead').length, 0)
        const before = teamWrites().length
        await click('button[title^="Stop swarm messaging"]', 'Stop')
        await until('q(".sw-state").innerText === "Stopped"')
        // Stop interrupts an active task once with Ctrl+C. It must not submit or paste anything.
        assert.deepEqual(teamWrites().slice(before), [{ pane: 'nova', data: '\x03' }])
        const stopped = teamWrites().length
        for (const pane of panes) emit(pane, ready.replace('›', '• Finished the sample review.\r\n\r\n›'))
        await call('pilot', 'send_message', { to: 'Delta', text: control })
        await eventually(() => sent('delta', control).length === 1, 'other team delivery', 20000)
        await wait(3500)
        checkInput()
        assert.equal(teamWrites().length, stopped, 'No further input to any stopped pane')
        assert.deepEqual(counts(), [0, 1, 0, 0, 0, 0])
        const state = await snapshot()
        for (const m of [...queued, held]) {
          const after = state.messages.find(item => item.id === m.id)
          for (const pane of Object.keys(m.deliveries)) {
            assert.equal(after.deliveries[pane].state, 'dropped')
            assert.match(after.deliveries[pane].reason, /stopped/i)
          }
        }
        await until('all(".sw-recipient[data-state=dropped] .sw-recipient__reason").filter(e => /stopped/i.test(e.innerText)).length >= 150')
        panes.forEach((pane, i) => assert.equal(terminals.get(pane), alive[i], pane + ' still running'))
        const tasks = state.tasks.filter(t => t.swarmId === 'team')
        assert.equal(tasks.length, 4)
        for (const task of tasks) {
          assert.equal(task.status, 'cancelled')
          assert.ok(!task.checkResult && !task.mergedCommit && !task.integrated)
        }
        const phases = await js('phases')
        assert.ok(phases.includes('running') && phases.includes('cancelled'))
        assert.ok(!phases.some(s => ['checking', 'merging'].includes(s)))
        assert.ok(!fs.existsSync(path.join(workspaces[0].path, 'unexpected-check.txt')))
        assert.equal(state.swarms.find(s => s.id === 'control').status, 'running')
        assert.equal(teamWrites().length, stopped, 'Late input to a stopped pane')
        assert.deepEqual(counts(), [0, 1, 0, 0, 0, 0])
        assert.equal(copies('delta', control), 1)
        console.log('PASS Stop: no new writes, 156 dropped with reasons, six live terminals, no verification/merge, second swarm delivered')
      }
      return { again, drive }
    }
  }
}

if (require.main === module) require('./ui-swarm-delivery.cjs').run('load', ['send', 'first', 'second'])

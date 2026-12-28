// node scripts/ui-swarm-delivery.cjs [out] [screenshots] [--fixture|--before]
// ui-features provides the hidden window, fake agents and driver. Only the renderer benchmark
// stubs swarm IPC. The three launches that follow share a fresh profile and run the real Hub.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { tmpdir } = require('node:os')
const { spawnSync } = require('node:child_process')
const { setTimeout: wait } = require('node:timers/promises')

function run(suite, stages) {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'wsa-delivery-'))
  const env = {}
  for (const key of ['SystemRoot', 'WINDIR', 'ComSpec', 'PATHEXT', 'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'LANG']) {
    if (process.env[key]) env[key] = process.env[key]
  }
  for (const name of ['HOME', 'APPDATA', 'LOCALAPPDATA', 'WSA_USER_DATA', 'TEMP', 'XDG_CONFIG_HOME']) {
    env[name] = path.join(root, name)
    fs.mkdirSync(env[name])
  }
  env.PATH = process.platform === 'win32' ? path.join(env.SystemRoot, 'System32') : '/usr/bin:/bin'
  env.TMPDIR = env.TMP = env.TEMP
  env.USERPROFILE = env.WSA_ACCOUNTS_TEST_HOME = env.HOME
  const [out = 'out', shots] = process.argv.slice(2).filter(a => !a.startsWith('--'))

  const failed = []
  try {
    for (const stage of stages) {
      const result = spawnSync(require('electron'), [path.join(__dirname, 'ui-features.cjs'), path.resolve(out),
        'restart-swarm-' + suite + '-' + stage, ...(shots ? [path.resolve(shots)] : [])],
      { env, windowsHide: true, stdio: 'inherit', timeout: 90000 })
      if (result.error) throw result.error
      // A missing UI cue should not prevent us measuring Enter counts after both reopens.
      if (result.status !== 0) failed.push(stage)
    }
    assert.deepEqual(failed, [], 'Failed swarm ' + suite + ' stages: ' + failed.join(', '))
  } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 }) }
}

function fixture(team, before) {
  const { app, ipcMain } = require('electron')
  const at = Date.UTC(2026, 0, 1, 12)
  const messages = Array.from({ length: 1000 }, (_, i) => ({
    id: 'm' + i, swarmId: 'team', from: 'Atlas', to: 'Captain', at: at + i, text: 'Progress report ' + i,
    delivered: true, deliveries: { lead: { state: 'sent', at, gist: true } }
  }))
  messages[123].from = 'user'
  const last = messages[999]
  Object.assign(last, { from: 'user', to: 'all', text: 'Check the release notes.', status: 'answered', deliveries: {
    lead: { state: 'answered', at }, atlas: { state: 'working', at },
    nova: { state: 'unsent', at, reason: 'Enter failed. Check the input before resending.' }
  } })
  const members = team.members.map(({ paneId, name }) => ({
    name, paneId, swarmId: team.id, activity: 'idle', pending: paneId === 'lead' ? 1 : 0,
    checks: paneId === 'nova' ? 1 : 0,
    hold: paneId === 'atlas' ? { kind: 'draft', at, text: 'Finish editing in the terminal.' } : undefined
  }))
  const calls = []
  app.once('browser-window-created', () => {
    function stub(channel, fn) {
      ipcMain.removeHandler('swarm:' + channel)
      ipcMain.handle('swarm:' + channel, fn)
    }
    stub('list', () => ({ swarms: [{ ...team, recovered: true }], messages, members, tasks: [] }))
    stub('recovery', () => ({ swarmId: team.id, leadTasks: [], questions: [], paused: false, unlinked: 0,
      sessions: members.map(({ paneId }) => ({ paneId, terminal: 'running', session: 'new', attach: false,
        attached: true, taskIds: [], messageIds: [], held: 0, briefing: 'none', checkIds: paneId === 'nova' ? [last.id] : [] })) }))
    stub('resend', (_, ...args) => { calls.push(args); throw Error('Fixture: input is occupied') })
    stub('settle', (event, ...args) => {
      calls.push(args)
      last.deliveries.nova = { state: 'ended', at }
      event.sender.send('swarm:event', { type: 'message', message: last })
      event.sender.send('swarm:event', { type: 'member', state: { ...members[2], checks: 0 } })
    })
  })
  return async ({ wc, js, mode, click, until, size }) => {
    await mode('Swarm')
    await click('#sw-team-messages-tab')
    await until('all(".sw-msg").length === 1000')
    // Every grouped and ungrouped article formats its own time once. Count only the
    // fixture timestamps, excluding clocks elsewhere in the window. No production probe.
    await js('window.renders = []; window.originalISO = Date.prototype.toISOString; Date.prototype.toISOString = function(){ const i = +this - ' + at + '; if(i >= 0 && i < 1000) renders.push(i); return originalISO.call(this) }; void 0')
    wc.send('swarm:event', { type: 'message', message: { ...messages[123], status: 'answered', deliveries: { lead: { at, state: 'answered' } } } })
    await until('q("[data-message=m123]").innerText.includes("Answered")')
    const renders = await js('Date.prototype.toISOString = originalISO; renders')
    for (const ms of await js('all(".sw-group__time").map(t => Date.parse(t.dateTime))')) {
      const index = renders.indexOf(ms - at)
      if (index !== -1) renders.splice(index, 1)
    }
    console.log('Message rows rendered for one update:', renders.length, '/ 1000')
    const capture = async (width, height) => {
      await size(width, height)
      await js('q(".sw-convo").scrollTop = q(".sw-convo").scrollHeight')
      await size(width, height, before ? 'before-chat' : 'after-chat')
    }
    if (before) {
      await capture(900, 600)
      await capture(1366, 768)
      return
    }
    assert.deepEqual(renders, [123])
    const row = '[data-message=m999]'
    assert.equal(await js('q("[data-message=m999] summary").innerText'), '1 answered, 1 working, 1 needs a check')
    assert.ok(await js('q("[data-message=m998]").innerText.includes("Summary only")'))
    assert.ok(!await js('q("[data-message=m999]").innerText.includes("Run again")'))
    await click(row + ' summary')
    await capture(900, 600)
    assert.ok(await js('q(".sw-convo").scrollWidth <= q(".sw-convo").clientWidth'))
    await capture(1366, 768)
    const buttons = row + ' .sw-check button'
    await click(buttons, 'Open terminal')
    await until('q(".pane--focused .pane__index")?.innerText === "3"')
    await mode('Swarm')
    if (!await js('q("[data-message=m999] details").open')) await click(row + ' summary')
    await click(buttons, 'Resend')
    await until('document.activeElement.innerText === "Cancel"')
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' })
    await until('document.activeElement.innerText === "Resend"')
    assert.equal(calls.length, 0)
    await click(buttons, 'Resend')
    await click(buttons, 'Confirm resend')
    await until('q(".sw-check [role=alert]")?.innerText.includes("input is occupied")')
    await click(buttons, 'Cancel')
    await click('#sw-team-team-tab')
    await until('q(".sw-team").innerText.includes("Draft in terminal") && q(".sw-team").innerText.includes("Waiting for Lead")')
    await size(900, 600, 'after-team')
    const update = state => wc.send('swarm:event', { type: 'member', state })
    members.forEach(({ paneId, name }, index) => wc.send('swarm:event', { type: 'task', task: {
      id: 'review-' + index, swarmId: team.id, title: ['Review the release', 'Edit notes', 'Check links'][index],
      spec: 'Check the release.', acceptance: [], files: [], checks: [], dependsOn: [], agent: 'codex',
      status: index === 0 ? 'awaiting_lead' : 'running', assignee: name, workerId: paneId,
      createdBy: 'Captain', createdAt: at, updatedAt: at, attempts: 1, version: 1
    } }))
    await click('#sw-team-tasks-tab')
    for (const signal of ['waiting', 'check', 'draft']) await until('q(".sw-task-item [data-delivery-signal=' + signal + '] svg")')
    await size(900, 600, 'after-tasks')
    update({ ...members[1], activity: 'approval', hold: undefined })
    await until('q(".sw-task-item [data-delivery-signal=approval]")?.innerText === "Awaiting approval"')
    update(members[1])
    await click('#sw-team-recovery-tab')
    await until('q(".sw-recovery").innerText.includes("will not be resent automatically")')
    await size(900, 600, 'after-recovery')
    await click('.sw-recovery button', 'Read message')
    await until('document.activeElement.dataset.message === "m999"')
    await click(buttons, 'Mark resolved')
    await click(buttons, 'Yes, received')
    await until('!q(".sw-check")')
    await until('q(".fleet__count")?.innerText === "1"')
    await click('.fleet')
    await click('[data-event="pane:Sample:atlas"]')
    await until('q(".pane--focused .pane__index")?.innerText === "2"')
    update({ ...members[1], hold: undefined })
    await until('!q(".fleet__count")')
    assert.deepEqual(calls, [['team', last.id, 'nova'], ['team', last.id, 'nova', true]])
    console.log('PASS partial broadcast, confirmation, IPC error, recovery, resolution and render count')
  }
}

module.exports.scenario = stage => {
  const terminals = new Map()
  const token = 'Check release ticket 453.'
  let log
  const record = (pane, action, text) => {
    if (text.includes(token)) fs.appendFileSync(log, JSON.stringify({ stage, pane, action }) + '\n')
  }
  return {
    attach: (pane, emit) => terminals.set(pane, emit),
    paste(pane, text) {
      record(pane, 'paste', text)
      terminals.get(pane)('\x1b[2J\x1b[H› [Pasted Content ' + text.length + ' chars]\r\n\r\n  ? for shortcuts\r\n')
    },
    enter(pane, text) {
      // Fail the PTY write itself, before the fake CLI receives the key.
      if (stage === 'send' && pane === 'nova' && text.includes(token)) {
        record(pane, 'rejected', text)
        throw Error('Fixture: Enter rejected')
      }
      record(pane, 'enter', text)
    },
    setup({ w, members, profile, now, ready }) {
      const team = { id: 'team', workspaceId: w.id, root: w.path, mission: 'Review the release', members,
        status: 'running', boardSlug: 'swarm-team', createdAt: now - 60000 }
      if (stage === 'fixture' || stage === 'before') return { again: false, drive: fixture(team, stage === 'before') }
      log = path.join(profile, 'delivery.jsonl')
      const entries = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : []
      const counts = pane => ['paste', 'rejected', 'enter'].map(action => entries().filter(e => e.pane === pane && e.action === action).length)
      const again = stage !== 'send'
      if (!again) fs.writeFileSync(path.join(profile, 'swarms.json'), JSON.stringify({ swarms: [team], members: [], messages: [], tasks: [] }))
      const drive = async ({ mode, until, click, js, size }) => {
        const issues = []
        const expect = (condition, why) => { if (!condition) issues.push(why) }
        await mode('Swarm')
        await until('q(".sw-recovery")')
        await wait(4000)
        assert.equal(terminals.size, 3)
        assert.equal(entries().filter(e => e.stage === stage).length, 0, 'no delivery at startup')
        await click('.sw-recovery button', 'Check again')
        await until('q(".sw-recovery").innerText.includes("Resume connects 3 of 3 members")')
        if (again) {
          expect(await js('all(".sw-recovery article").some(a => a.innerText.includes("Nova") && a.innerText.includes("453")) && q(".sw-recovery").innerText.includes("will not be resent automatically")'), 'Recovery must flag Nova’s delivery')
          await size(900, 600, 'reopen-' + stage)
        }
        await click('.sw-recovery button', 'Resume swarm')
        await until('q(".sw-state").innerText === "Running"')
        if (!again) {
          terminals.get('atlas')('\x1b[2J\x1b[H› My unfinished draft\r\n\r\n  ? for shortcuts\r\n')
          await wait(1800)
          await js('window.api.swarm.send("team", "all", ' + JSON.stringify(token) + ')')
          await click('#sw-team-team-tab')
          for (let i = 0; i < 100 && !counts('nova')[1]; i++) await wait(150)
          await wait(1500)
          expect(await js('q(".sw-team").innerText.includes("Draft in terminal")'), 'Show Atlas’s draft hold')
          expect(counts('atlas').every(n => n === 0), 'No paste or Enter over a draft')
          expect(counts('nova').join() === '1,1,0', 'One rejected Enter')
          await click('#sw-team-messages-tab')
          expect(await js('all(".sw-delivery summary").some(s => s.innerText.includes("needs a check"))'), 'Broadcast must flag failed Enter')
          terminals.get('atlas')(ready)
          for (let i = 0; i < 120 && !counts('atlas')[2]; i++) await wait(150)
        }
        await wait(5000)
        console.log(stage, 'release ticket, counts [paste, rejected Enter, received Enter]', JSON.stringify({ atlas: counts('atlas'), nova: counts('nova'), lead: counts('lead') }))
        assert.deepEqual(counts('atlas'), [1, 0, 1])
        assert.deepEqual(counts('nova'), [1, 1, 0])
        assert.ok(counts('lead')[2] <= 1, 'no duplicate for Lead')
        assert.deepEqual(issues, [], issues.join(', '))
      }
      return { again, drive }
    }
  }
}

module.exports.run = run
if (require.main === module) {
  const stages = process.argv.includes('--before') ? ['before'] : process.argv.includes('--fixture') ? ['fixture'] : ['fixture', 'send', 'first', 'second']
  run('delivery', stages)
}

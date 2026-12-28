// node scripts/ui-features.cjs out acceptance: three projects with real main, real saved files and no live agent or account,
// then the same profile opened again. Counts follow the table below; nothing may be sent in either run.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { setTimeout: wait } = require('node:timers/promises')

module.exports = ({ stub, workspaces, ipcMain, profile, reopen }) => {
  const file = name => path.join(profile, name)
  const read = name => JSON.parse(fs.readFileSync(file(name), 'utf8'))
  const now = Date.now()
  const [a, b] = workspaces
  const c = { ...b, id: 'Third', name: 'Third', path: path.join(process.env.HOME, 'Third') }
  fs.mkdirSync(c.path, { recursive: true })
  workspaces.push(c)
  for (const w of workspaces) w.panes = Array.from({ length: 4 }, (_, i) => ({ id: w.id + i, agent: 'codex', accountId: w === b ? 'full' : 'free' }))
  const card = { description: '', createdAt: now, updatedAt: now }
  a.tasks = [{ ...card, id: 'send', title: 'Publish notes', status: 'todo', delivery: { state: 'unknown', paneId: 'Sample0', attemptId: 'attempt' } }]
  b.tasks = [{ ...card, id: 'check', title: 'Verify checkout', status: 'review', verification: { status: 'failed', checkedAt: now - 480000, results: [] } }]
  const routine = { id: 'job', name: 'Atlas', workspaceId: a.id, title: 'Audit dependencies', enabled: false, cwd: a.path, createdAt: now,
    nextRunAt: null, schedule: { kind: 'daily', time: '13:00' }, color: 'idle', agent: 'codex', prompt: 'Audit', allowEdits: false }
  const runs = ['first', 'second'].map((id, i) => ({ id, routineId: 'job', status: 'succeeded', reviewed: false, taskAdded: false, trigger: 'schedule',
    exitCode: 0, summary: 'Result ' + id, output: '', outputBytes: 0, startedAt: now - (i + 1) * 900000, finishedAt: now - (i + 1) * 800000 }))
  const team = { id: 'team', mission: 'Release checklist', status: 'running', root: c.path, workspaceId: c.id, boardSlug: 'release', createdAt: now,
    members: [{ paneId: 'Third0', name: 'Lead', role: 'coordinator', agent: 'codex' }] }
  const work = { id: 'release', swarmId: 'team', title: 'Release docs', spec: '', acceptance: [], files: [], checks: [], dependsOn: [], agent: 'codex',
    assignee: 'Lead', status: 'awaiting_lead', createdBy: 'Lead', createdAt: now, updatedAt: now, attempts: 1, version: 1 }
  const swarm = { swarms: [team], messages: [], members: [], tasks: [work] }
  if (!reopen) {
    fs.writeFileSync(file('state.json'), JSON.stringify({ workspaces, activeWorkspaceId: a.id }))
    fs.writeFileSync(file('routines.json'), JSON.stringify({ routines: [routine], runs }))
    fs.writeFileSync(file('swarms.json'), JSON.stringify(swarm))
    // Auto-dispatch is on where the uncertain card lies, with free panes and quota: it must still wait for the user.
    // Main has read quota.json by now, so this is switched on the way the app does it.
    ipcMain.emit('quota:settings:save', {}, { autoDispatch: { [a.id]: true } })
  } else {
    // As if the app was killed after the cards were saved and before the runs were marked as handled:
    // one card with its receipt, and one from before receipts existed.
    const saved = read('routines.json')
    assert.ok(saved.runs.every(r => r.taskAdded))
    fs.writeFileSync(file('routines.json'), JSON.stringify({ ...saved, runs: saved.runs.map(r => ({ ...r, taskAdded: false })) }))
    fs.writeFileSync(file('state.json'), JSON.stringify({ ...read('state.json'), filedRuns: ['second'] }))
  }
  const profiles = ['free', 'full'].map(id => ({ id, agent: 'codex', label: id === 'full' ? 'Studio' : 'Local', dir: a.path }))
  const used = { free: 20, full: 100 }
  const quota = () => profiles.map(account => ({ account, agent: 'codex', source: 'codex-log', observedAt: Date.now(), stale: false, fiveHour: null,
    weekly: { usedPercent: used[account.id], resetsAt: now + 7200000 }, rejected: false }))
  const sent = []
  const created = []

  /** Handlers of main that this scenario replaces, once main has registered its own. */
  function replace() {
    stub('accounts:list', () => Object.fromEntries(['codex', 'claude', 'antigravity'].map(agent =>
      [agent, { agent, supported: true, accounts: agent === 'codex' ? profiles : [], activeId: 'free' }])))
    stub('quota:read', () => ({ claude: { agent: 'claude', source: 'unknown', fiveHour: null, weekly: null }, codex: quota()[0], codexAccounts: quota() }))
    // Main reopens a saved swarm as interrupted, so the running one of the first run is supplied here.
    if (!reopen) stub('swarm:list', () => swarm)
    stub('pty:create', (event, pane) => {
      created.push(pane.id)
      event.sender.send('pty:status', pane.id, pane.id === 'Other2' ? 'waiting' : 'idle')
      return pane.accountId
    })
    stub('agents:detect', () => ({ codex: true }))
    stub('pty:submitTask', (_event, pane, prompt, attemptId) => {
      sent.push(['submit', pane, /Control card/.test(prompt) ? 'Control card' : prompt])
      return { attemptId, submitted: false }
    })
    for (const channel of ['routines:runNow', 'swarm:start', 'swarm:resume', 'swarm:send', 'swarm:retryTask', 'tasks:merge', 'tasks:verify']) {
      stub(channel, () => { sent.push(channel); throw Error('Nothing may be sent') })
    }
    for (const channel of ['pty:write', 'pty:kill']) {
      ipcMain.removeAllListeners(channel)
      ipcMain.on(channel, (_event, id, data) => { sent.push([channel, id, data]) })
    }
  }
  replace()

  // Event id, group, and the place one click opens.
  const table = cards => [
    ['task:Sample:send', 'decide', 'document.activeElement.dataset.task === "send"', 'Sample'],
    ...cards.map(id => ['task:Sample:' + id, 'decide', `q("[data-task='${id}'] dialog[open]")`, 'Sample']),
    ['pane:Other:Other2', 'decide', 'q(".pane--focused .pane__index")?.innerText === "3"', 'Other'],
    ['task:Other:check', 'problem', 'q("[data-task=check] dialog[open]")', 'Other'],
    ...(reopen ? [['team:team', 'problem', 'q(".sw-state--interrupted")', 'Third']] : []),
    ['quota:codex:full', 'problem', 'document.activeElement.dataset.account === "full"', null]
  ]

  return async ({ wc, js, click, top, until, fill, size }) => {
    const key = async name => {
      for (const type of ['keyDown', 'keyUp']) await wc.debugger.sendCommand('Input.dispatchKeyEvent', { type, key: name, code: name, windowsVirtualKeyCode: 27 })
      await wait(70)
    }
    assert.deepEqual((await js('window.api.quota.loadSettings()')).autoDispatch, { Sample: true })
    const total = reopen ? 7 : 6
    await until(`all(".pane").length === 12 && q(".fleet__count")?.innerText === "${total}"`)

    // Two runs with the same title are two cards, filed once each, also after the app was closed.
    const filed = () => read('state.json').workspaces.flatMap(w => w.tasks.map(t => ({ ...t, workspace: w.id }))).filter(t => t.source)
    for (let i = 0; i < 100 && (filed().length < 2 || !read('routines.json').runs.every(r => r.taskAdded)); i++) await wait(50)
    const cards = filed()
    assert.deepEqual(cards.map(t => [t.workspace, t.title, t.status, t.source.runId]).sort(),
      [['Sample', 'Atlas: Audit dependencies', 'review', 'first'], ['Sample', 'Atlas: Audit dependencies', 'review', 'second']])
    assert.ok(read('routines.json').runs.every(r => r.taskAdded))

    const expected = table(cards.map(t => t.id))
    const listed = () => js('all(".ov-pop .ov-row").map(r => [r.dataset.event, r.closest(".ov-group").className.match(/ov-(decide|problem)/)[1]])')
    const bell = async () => { await click('.fleet'); await until('q(".ov-pop")') }
    await bell()
    const rows = await listed()
    assert.equal(new Set(rows.map(r => r[0])).size, rows.length, 'Duplicate rows')
    assert.deepEqual([...rows].sort(), expected.map(r => r.slice(0, 2)).sort())
    await size(1366, 768, reopen ? 'acceptance-reopened' : 'acceptance')
    await key('Escape')

    // One click goes to the exact place, from another project each time.
    for (const [id, , place, project] of expected) {
      await click('.tree__main', project === 'Third' ? 'Sample' : 'Third')
      await bell()
      await click(`[data-event="${id}"]`)
      await until(place)
      if (project) assert.equal(await js('q(".topbar__title").innerText'), project, id)
      // The terminal takes the focus one frame later and would close the list that is opened next.
      await js('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))')
      // In a terminal, Escape would be typed.
      if (!id.startsWith('pane:')) await key('Escape')
    }

    // Work the Lead handles, or that waits for a resume, is shown but is not counted.
    if (!reopen) {
      await bell()
      await click('.ov-pop header button')
      await until('q(".ov-active")?.innerText.includes("Waiting for Lead")')
      await key('Escape')
    }

    // The list follows its causes without a click.
    wc.send('pty:status', 'Other2', 'idle')
    await until(`q(".fleet__count").innerText === "${total - 1}"`)
    wc.send('pty:status', 'Third1', 'waiting')
    await until(`q(".fleet__count").innerText === "${total}"`)
    wc.send('pty:status', 'Third1', 'idle')
    await until(`q(".fleet__count").innerText === "${total - 1}"`)
    // Quota is read again on a project switch; otherwise the background interval is long.
    used.full = 10
    for (const name of ['Other', 'Third', 'Sample', 'Other', 'Sample']) await click('.tree__main', name)
    await until(`q(".fleet__count").innerText === "${total - 2}"`)
    assert.equal(await js('all(".pane").length'), 12)
    assert.deepEqual([...created].sort(), [...new Set(created)].sort(), 'A terminal was started twice')
    assert.equal(created.length, 12)
    assert.deepEqual(sent, [])
    assert.equal(filed().length, 2)
    const delivery = read('state.json').workspaces[0].tasks.find(t => t.id === 'send')
    assert.deepEqual([delivery.status, delivery.delivery.state, delivery.delivery.attemptId], ['todo', 'unknown', 'attempt'])
    if (reopen) {
      // Control: auto-dispatch does run here. It sends the new card, once, and still not the uncertain one.
      await top('Tasks')
      await fill('[aria-label="New task title"]', 'Control card')
      await click('.kb-add-form [type=submit]')
      await until('all("[data-status=todo] .kb-card").some(c => c.innerText.includes("Control card") && c.innerText.includes("Send failed"))')
      await wait(600)
      assert.deepEqual(sent.map(s => [s[0], s[1].slice(0, 6), s[2]]), [['submit', 'Sample', 'Control card']])
    }
    console.log(reopen ? 'PASS Acceptance after reopening: same cards, swarm interrupted, only a new control card is sent' : 'PASS Acceptance: 3 projects, 12 panes, expected table, exact targets, own updates, nothing sent')
  }
}

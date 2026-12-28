// Additional states that normally need a running agent. All launches and messages
// are intercepted in the disposable Electron process owned by ui-features.cjs.
const assert = require('node:assert/strict')
const { ipcMain } = require('electron')

module.exports = async function events({ wc, stub, click, mode, until, js }) {
  const snapshot = await js('window.api.routines.list()')
  const routine = snapshot.routines[0]
  const calls = []
  const run = {
    id: 'sample-run', routineId: routine.id, trigger: 'manual', status: 'succeeded',
    startedAt: Date.now() - 5000, finishedAt: Date.now(), exitCode: 0,
    output: 'Local test', outputBytes: 10, summary: 'Fixture', taskAdded: true, reviewed: false
  }
  for (const name of ['runNow', 'cancel', 'markReviewed', 'getRun']) {
    stub('routines:' + name, (_, target) => {
      calls.push([name, target])
      return name === 'getRun' ? run : { ok: true }
    })
  }
  const runs = status => wc.send('routines:event', { type: 'snapshot', snapshot: {
    ...snapshot, runs: [{ ...run, status }], availability: { claude: true, codex: true, antigravity: false }
  } })
  await mode('Agent')
  runs('succeeded')
  wc.send('routines:event', { type: 'open', workspaceId: 'Sample', routineId: routine.id })
  await click('.rt-drawer [title=Edit]')
  await click('.rt-seg__btn', 'Codex')
  await click('.rt-dialog .btn', 'Cancel')
  await click('.rt-run')
  await click('.rt-drawer button', 'Mark reviewed')
  await click('.rt-drawer button', 'Mark all reviewed')
  await click('.rt-drawer [title="Run now"]')
  runs('running')
  await click('.rt-drawer [title="Cancel this run"]')
  await click('.rt-drawer [title="Close (Esc)"]')
  assert.deepEqual(calls.filter(c => c[0] !== 'getRun'), [
    ['markReviewed', { runId: run.id }], ['markReviewed', { routineId: routine.id }],
    ['runNow', routine.id], ['cancel', run.id]
  ])
  console.log('PASS simulated routine history, review, launch and cancel IPC')

  const panes = []
  stub('pty:create', (_, opts) => { panes.push(opts); return opts.accountId })
  const prompts = []
  ipcMain.removeAllListeners('pty:sendPrompt')
  ipcMain.on('pty:sendPrompt', (_, ...args) => prompts.push(args))
  stub('accounts:switchPane', (_, pane, account) => {
    calls.push(['switch', pane, account])
    return { ok: true, resumed: true, note: 'Fixture switched' }
  })
  await mode('Code')
  await click('.account-chip')
  await click('.ac-tools .ac-btn--primary')
  await until('q(".pane")')
  const pane = panes[0]
  assert.equal(pane.agent, 'codex')
  wc.send('pty:status', pane.id, 'waiting')
  await click('.fleet')
  wc.send('pty:status', pane.id, 'idle')
  const limit = resetsAt => wc.send('accounts:limit', { waitId: require('node:crypto').randomUUID(),
    paneId: pane.id, accountId: pane.accountId, agent: 'codex', resetsAt, at: Date.now(), message: 'Usage limit reached.'
  })
  limit(Date.now() + 120000)
  await click('.ac-card .ac-link')
  await click('.ac-card .ac-btn', 'Resume when ready')
  await click('.ac-card .ac-btn', 'Continue now')
  assert.deepEqual(prompts.splice(0), [[pane.id, 'continue']])
  await until('!q(".ac-card")')
  limit(Date.now() + 120000)
  await click('.ac-card .ac-btn', 'Resume when ready')
  await until('q(".ac-card").innerText.includes("continues automatically once the limits are free")')
  await click('.ac-card .ac-btn', 'Cancel auto-resume')
  await click('.ac-card .ac-btn', 'Choose account')
  await click('.ac-menu__item:last-child')
  await click('.ac-modal [title="Close (Esc)"]')
  await click('.ac-card [title=Dismiss]')
  limit()
  await click('.ac-card .ac-btn', 'Resume')
  assert.deepEqual(prompts, [[pane.id, 'continue']])
  limit()
  await click('.ac-card .ac-btn', 'Choose account')
  await click('.ac-menu__item:not(:disabled):not(:last-child)')
  await until('q(".ac-card")?.innerText.includes("Fixture switched")')
  assert.equal(calls.at(-1)[1], pane.id)
  assert.notEqual(calls.at(-1)[2], pane.accountId)
  await click('.ac-card [title=Dismiss]')
  await click('.pane__backups')
  await js('fill(".ac-backups select", "default")')
  await until('all(".ac-backups__row").length === 1 && !q(".ac-backups select").disabled')
  await js('fill(".ac-backups select", q(".ac-backups select option:last-child").value)')
  await click('.ac-backups [title="Move Renamed up"]')
  await until('q(".ac-backups__row strong").innerText === "Renamed"')
  await click('.ac-backups [title="Move Renamed down"]')
  await until('q(".ac-backups__row strong").innerText === "Default"')
  await click('.ac-backups input')
  await click('.ac-modal [title="Close (Esc)"]')
  await until('q("button.pane__backups")?.dataset.auto === "true"')
  await click('.pane__act--beside')
  await click('.pane__backups[aria-label="Backup accounts for pane 2"]')
  assert.equal(await js('all(".ac-backups__row").length'), 0)
  assert.equal(await js('q(".ac-backups input").checked'), false)
  await click('.ac-modal [title="Close (Esc)"]')
  const before = calls.length
  wc.send('accounts:limit', { waitId: require('node:crypto').randomUUID(), paneId: panes[1].id, accountId: pane.accountId, agent: 'codex', at: Date.now(), message: 'Usage limit reached.' })
  await click('.ac-card [title=Dismiss]')
  assert.equal(calls.length, before)
  const hit = accountId => wc.send('accounts:limit', { waitId: require('node:crypto').randomUUID(), paneId: pane.id, accountId, agent: 'codex', at: Date.now(), message: 'Usage limit reached.' })
  hit(pane.accountId)
  await until('q(".ac-card")?.innerText.includes("Fixture switched")')
  assert.deepEqual(calls.slice(before), [['switch', pane.id, 'default']])
  hit('default')
  await until('q(".ac-card")?.innerText.includes("End of the backup list")')
  await until('q("button.pane__backups").dataset.auto === "false"')
  assert.equal(calls.length, before + 1)
  await click('.ac-card [title=Dismiss]')
  await click('.pane__backups')
  await until('q(".ac-backups input").checked')
  await click('.ac-backups input')
  await click('.ac-backups [title="Remove Renamed from backups"]')
  await click('.ac-modal [title="Close (Esc)"]')
  hit(pane.accountId)
  await click('.ac-card .ac-btn', 'Switch to Default')
  await until('q(".ac-card")?.innerText.includes("Fixture switched")')
  await click('.ac-card [title=Dismiss]')
  console.log('PASS backup order, automatic switch, end of list, manual shortcut')
  await click('.account-chip')
  await click('.ac-row [aria-label^="Sign in to"]')
  await click('.ac-card--notice [title=Dismiss]')
  assert(panes.length >= 2)
  console.log('PASS mocked account launch, waiting pane, limit, arm, cancel, resume, switch and sign-in notice')

  const server = require('node:http').createServer((req, res) => res.end('<title>Loopback only</title>'))
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  try {
    const url = 'http://127.0.0.1:' + server.address().port
    wc.send('pty:data', pane.id, 'Local: ' + url + '/\r\n')
    await click('.br-prompt__main')
    await until('q(".br-tab--active")?.innerText.includes("Loopback only")')
    await click('.br-chip__main')
    await click('button[title="New tab"]')
    await click('.br-start__item')
    await click('.br-chip__close')
    await click('button[title="New tab"]')
    await click('.br-start__item--last')
    await click('button[title="Close preview"]')
    wc.send('pty:data', pane.id, 'Local: http://localhost:' + server.address().port + '/\r\n')
    await click('.br-prompt__close')
    await until('!q(".br-prompt")')
    console.log('PASS detected local server, open, reopen and dismiss')
  } finally {
    server.close()
  }
}

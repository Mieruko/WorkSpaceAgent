/**
 * Run "node scripts/ui-features.cjs [out] [edges|review|overview|acceptance|recovery|restart-swarm|delivery|gallery] [screenshot folder]" after electron-vite build.
 * Isolated smoke test against real main/preload/renderer. Uses the installed Electron,
 * Node 20+ and loopback HTTP. No CLI requests, login, OS launches or paid runs.
 */
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { tmpdir } = require('node:os')
const { spawnSync } = require('node:child_process')
const { setTimeout: wait } = require('node:timers/promises')

if (!process.versions.electron) {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'wsa-ui-'))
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
  const run = mode => spawnSync(require('electron'), [__filename, path.resolve(process.argv[2] || 'out'), mode, ...(process.argv[4] ? [path.resolve(process.argv[4])] : [])], {
    env, windowsHide: true, stdio: 'inherit', timeout: mode === 'gallery' ? 125000 : 90000
  })
  let result = run(process.argv[3] || 'standard')
  if (process.argv[3] === 'delivery' && result.status === 0) {
    // Reopen exactly the state on disk when a receipt could still be lost.
    fs.copyFileSync(path.join(env.WSA_USER_DATA, 'interrupted.json'), path.join(env.WSA_USER_DATA, 'state.json'))
    result = run('restart')
  }
  if (process.argv[3] === 'acceptance' && result.status === 0) result = run('reopen')
  // The first run ends while a builder is still working; the second one opens the same profile.
  if (process.argv[3] === 'restart-swarm' && result.status === 0) result = run('restart-swarm-again')
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 })
  if (result.error) throw result.error
  process.exit(result.status ?? 1)
}

const { app, ipcMain } = require('electron')
const profile = process.env.WSA_USER_DATA
assert(profile && profile === path.join(process.env.HOME, '..', 'WSA_USER_DATA'))
app.setPath('userData', profile)
app.setPath('home', process.env.HOME)
const workspaces = ['Sample', 'Other'].map(name => {
  const dir = path.join(process.env.HOME, name)
  fs.mkdirSync(dir, { recursive: true })
  return { id: name, name, path: dir, panes: [], layout: null, autoArrange: true, tasks: [] }
})
const restart = process.argv[3] === 'restart'
const reopen = process.argv[3] === 'reopen'
const delivery = process.argv[3] === 'delivery' || restart
if (delivery) {
  workspaces[0].panes = ['a', 'b'].map(accountId => ({ id: 'pane-' + accountId, agent: 'codex', accountId }))
  workspaces[0].panes.push({ id: 'pane-control', agent: 'codex', accountId: 'b' })
  workspaces[0].tasks = [{ id: 'task', title: 'Check delivery', description: '', status: 'todo', createdAt: 0, updatedAt: 0 }]
}
const stateFile = path.join(profile, 'state.json')
// Seed settings before the real quota store opens. IPC from a fake sender is intentionally rejected.
if (process.argv[3] === 'acceptance') fs.writeFileSync(path.join(profile, 'quota.json'), JSON.stringify({ settings: { autoDispatch: { Sample: true } } }))
const liveSwarm = process.argv[3]?.startsWith('restart-swarm') ? require('./ui-swarm-restart.cjs')({ out: process.argv[2], profile, workspaces, again: process.argv[3].endsWith('again') }) : null
if (!restart && !reopen && !liveSwarm?.again) fs.writeFileSync(stateFile, JSON.stringify({ workspaces, activeWorkspaceId: 'Sample' }))
const errors = []
app.once('browser-window-created', (_, win) => {
  win.show = () => {}
  const wc = win.webContents
  wc.on('console-message', (_e, level, msg) => { if (level === 3) errors.push(msg) })
  wc.once('did-finish-load', async () => {
    try {
      await wc.executeJavaScript('window.addEventListener("unhandledrejection", e => console.error(String(e.reason)))')
      await exercise(wc, win)
      assert.deepEqual(errors, [])
      console.log('PASS UI')
      app.exit(0)
    } catch (e) {
      console.error(e, errors)
      app.exit(1)
    }
  })
})
require(path.join(process.argv[2], 'main', 'index.js'))
function stub(channel, handle) {
  ipcMain.removeHandler(channel)
  ipcMain.handle(channel, handle)
}
stub('agents:detect', () => ({
  claude: true, codex: true, shell: true, antigravity: false,
  cursor: false, 'gemini-cli': false, copilot: false, aider: false
}))
stub('agents:models', () => ({ models: [{ id: 'fixture', label: 'Fixture', reasoningEfforts: ['low', 'high'], supportsFastMode: true }] }))
for (const channel of ['pty:create', 'swarm:start', 'routines:runNow'].filter(c => !(liveSwarm && c === 'pty:create') && !(liveSwarm?.start && c === 'swarm:start'))) {
  stub(channel, () => { errors.push(channel); throw Error('No agent launches allowed') })
}
const external = {}
for (const channel of ['shell:openPath', 'browser:openExternal']) {
  ipcMain.removeAllListeners(channel)
  ipcMain.on(channel, (_event, target) => { external[channel] = target })
}
stub('quota:read', () => Object.fromEntries(['codex', 'claude', 'antigravity'].map(agent =>
  [agent, { agent, source: 'unknown', fiveHour: null, weekly: null, stale: false, observedAt: null, rejected: false }]
)))
// Scenarios set up their own fixtures before the renderer loads, then drive it.
const scenarios = { gallery: './ui-gallery.cjs', recovery: './ui-recovery.cjs', edges: './ui-boundaries.cjs', review: './ui-review.cjs', overview: './ui-overview.cjs',
  acceptance: './ui-acceptance.cjs', reopen: './ui-acceptance.cjs' }
const scenario = scenarios[process.argv[3]] ? require(scenarios[process.argv[3]])({ stub, workspaces, external, ipcMain, profile, reopen }) : liveSwarm?.drive ?? null
const attempts = []
const submissions = []
let savedBeforeFailure
if (delivery) {
  // On the first run main handles the submission against an absent PTY.
  // After restart, record every call, including any accidental repeat.
  if (restart) stub('pty:submitTask', (_, pane, prompt, attemptId, account) => {
    submissions.push({ pane, prompt, attemptId, account })
    return { attemptId, submitted: false }
  })
  stub('pty:create', (event, pane) => {
    event.sender.send('pty:status', pane.id, 'idle')
    return pane.accountId
  })
  stub('agents:detect', () => ({ codex: true }))
  const quota = (id, usedPercent) => ({
    agent: 'codex', account: { id, label: 'Profile ' + id.toUpperCase() },
    source: 'codex-live', stale: false, rejected: usedPercent === 100, observedAt: Date.now(),
    weekly: { usedPercent, resetsAt: Date.now() + 15 * 3600000 },
    fiveHour: { usedPercent: 8, resetsAt: Date.now() + 3600000 }
  })
  stub('quota:read', () => ({
    claude: { agent: 'claude', source: 'unknown', fiveHour: null, weekly: null },
    codex: quota('a', 100), codexAccounts: [quota('a', 100), quota('b', 20)]
  }))
  ipcMain.on('store:save', (_, state) => {
    const task = state.workspaces[0].tasks[0]
    if (task.delivery?.state === 'failed' && !attempts.some(a => a.state === 'failed')) {
      const snapshot = fs.readFileSync(stateFile)
      savedBeforeFailure = JSON.parse(snapshot.toString()).workspaces[0].tasks[0].delivery
      fs.writeFileSync(path.join(profile, 'interrupted.json'), snapshot)
    }
    if (task.delivery) attempts.push({ ...task.delivery, status: task.status })
  })
}

async function exercise(wc, win) {
  wc.debugger.attach()
  await wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true })
  const js = code => wc.executeJavaScript(code, true)
  const init = () => js(`
    window.q = s => document.querySelector(s)
    window.cancelledDialogs = []
    window.confirm = message => { cancelledDialogs.push(message); return false }
    window.all = s => [...document.querySelectorAll(s)]
    window.by = (s, label) => all(s).find(b => b.innerText.trim() === label)
    window.fill = (s, value) => {
      const e = q(s)
      if (!e) throw Error('Missing field: ' + s)
      e.focus()
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e), 'value').set.call(e, value)
      e.dispatchEvent(new Event(e instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }))
    }
    void 0`)
  await init()
  async function until(expr) {
    for (let i = 0; i < 100; i++) {
      if (await js('Boolean(' + expr + ')')) return
      await wait(40)
    }
    throw Error('Timed out: ' + expr + ' (' + await js('document.body.innerText.slice(-500)') + ')')
  }
  // Sizes are emulated, because the window stays hidden. A hidden window draws nothing, so pictures
  // are only taken on request, from a window placed outside the screen without taking focus.
  if (process.argv[4]) {
    win.setSkipTaskbar(true)
    win.setPosition(-20000, 0)
    win.showInactive()
  }
  const size = async (width, height, name) => {
    await wc.debugger.sendCommand('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })
    await wait(process.argv[3] === 'gallery' ? 125 : 250)
    if (!name || !process.argv[4]) return
    const capture = () => wc.debugger.sendCommand('Page.captureScreenshot', { format: 'png', optimizeForSpeed: process.argv[3] === 'gallery' })
    // A guest WebContents can briefly lose its surface when the host changes size.
    let data
    for (let attempt = 0; ; attempt++) {
      try {
        data = (await capture()).data
        break
      } catch (error) {
        if (process.argv[3] !== 'gallery' || error.message !== 'Internal error' || attempt >= 3) throw error
        await wait(250)
      }
    }
    fs.mkdirSync(process.argv[4], { recursive: true })
    fs.writeFileSync(path.join(process.argv[4], `${name}-${width}x${height}.png`), Buffer.from(data, 'base64'))
  }
  const click = async (selector, label) => {
    const args = JSON.stringify(selector)
    const expr = label ? 'by(' + args + ',' + JSON.stringify(label) + ')' : 'q(' + args + ')'
    await until(expr + '?.offsetWidth && !' + expr + '.disabled')
    await js(expr + '.click()')
    await wait(60)
  }
  const fill = (selector, value) => js('fill(' + JSON.stringify(selector) + ',' + JSON.stringify(value) + ')')
  const mode = name => click('.modes__btn', name)
  await until('q(".modes__btn")')
  const top = name => click('.topbar__tasks[title^=' + (name === 'Tasks' ? 'Task' : name) + ']')
  if (scenario) return scenario({ wc, win, js, init, click, mode, top, until, fill, size })
  if (delivery) {
    await top('Quota')
    await until('q(".qt-task")?.innerText.includes("Profile B")')
    if (restart) {
      await until('q(".qt-task")?.innerText.includes("Delivery unknown")')
      assert(await js('by(".qt-dist .btn", "Run plan").disabled'))
      await js('q(".qt-dist__foot input[type=checkbox]").click()')
      await until('q(".qt-dist__foot input[type=checkbox]").checked')
      await click('.qt-link', 'Check delivery on the task board')
      await until('q("[data-status=todo] .kb-card")?.innerText.includes("Delivery unknown")')
      await fill('[aria-label="New task title"]', 'Control dispatch')
      await click('.kb-add-form [type=submit]')
      await until('all("[data-status=todo] .kb-card").some(c => c.innerText.includes("Control dispatch") && c.innerText.includes("Send failed"))')
      assert.equal(submissions.length, 1)
      assert.match(submissions[0].prompt, /Control dispatch/)
      assert.equal(submissions[0].pane, 'pane-control')
      assert.equal(submissions[0].account, 'b')
      assert.equal(await js('all("[data-status=in_progress] .kb-card").length'), 0)
      const original = JSON.parse(fs.readFileSync(path.join(profile, 'interrupted.json'), 'utf8'))
      const id = original.workspaces[0].tasks[0].delivery.attemptId
      assert.notEqual(submissions[0].attemptId, id)
      assert(attempts.length > 0 && attempts.every(a => a.attemptId === id && a.state === 'unknown' && a.status === 'todo'))
      console.log('PASS Restart: only the control task was submitted by auto-dispatch')
      return
    }
    assert.match(await js('q(".qt-head__text").innerText'), /Profile A.*weekly.*15h/i)
    assert.match(await js('q("[data-agent=codex] .qt-card__verdict").innerText'), /100%/)
    await click('.qt-dist .btn', 'Run plan')
    await top('Tasks')
    await until('q("[data-status=todo] .kb-card")?.innerText.includes("Send failed")')
    assert(await js('q(".kb-card").innerText.includes("Profile B")'))
    assert.equal(await js('all("[data-status=in_progress] .kb-card").length'), 0)
    assert(attempts.length >= 2)
    assert.equal(attempts[0].state, 'sending')
    assert.equal(savedBeforeFailure?.state, 'sending')
    assert.equal(savedBeforeFailure.attemptId, attempts[0].attemptId)
    assert.equal(attempts.at(-1).state, 'failed')
    assert.equal(new Set(attempts.map(a => a.attemptId)).size, 1)
    assert(attempts.every(a => a.status === 'todo' && a.paneId === 'pane-b' && a.accountId === 'b'))
    console.log('PASS Quota and Kanban: Profile B, one durable attempt, closed PTY keeps task in To do')
    return
  }
  const key = (selector, k) => js('q(' + JSON.stringify(selector) + ').dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: ' + JSON.stringify(k) + ' }))')
  const read = selector => js('q(' + JSON.stringify(selector) + ').value')
  const createNote = async title => {
    await click('[title="New note"]')
    await fill('.mem-editor__title', title)
    await fill('.mem-editor__body', 'A note for ' + title + ' [[architecture]]')
    await click('.mem-editor [type=submit]')
    await until('q(".mem-slug")?.innerText.includes(' + JSON.stringify(title.toLowerCase()) + ')')
  }
  await top('Memory')
  await click('.btn', 'Blank note')
  await key('.mem-editor__title', 'Escape')
  await click('.btn', 'Start with an architecture note')
  await until('q(".mem-slug")')
  await click('[title="New note"]')
  await fill('.mem-editor__title', 'Architecture')
  assert(await js('q(".mem-editor [type=submit]").disabled'))
  await key('.mem-editor__title', 'Escape')
  await createNote('Decisions')
  await click('.mem-doc__actions .btn', 'Edit')
  await fill('.mem-editor__body', 'Revised fixture [[architecture]]')
  await js('q(".mem-editor__body").dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key:"s", ctrlKey: true }))')
  await until('q(".mem-doc")?.innerText.includes("Revised fixture")')
  await fill('[type=search]', 'Revised')
  await until('all(".mem-row").length === 1 && q(".mem-row").innerText.includes("Decisions")')
  await fill('[type=search]', 'nothinglikeit')
  await until('q(".mem-side__note")?.innerText.includes("Nothing matches")')
  await fill('[type=search]', '')
  await click('[title="Delete note"]')
  await until('q(".mem-danger")')
  await js('all(".mem-row").find(b => b.innerText.includes("Architecture")).click()')
  await until('q(".mem-slug")?.innerText.includes("architecture")')
  assert.equal(await js('!!q(".mem-danger")'), false, 'Delete confirmation leaked to another note')
  await click('[title="Delete note"]')
  await click('.mem-doc__actions .btn', 'Keep')
  await click('[title="Show on map"]')
  await click('.mem-seg__opt', '2D')
  await click('.mem-seg__opt', '3D')
  await click('.mem-tool[aria-pressed]')
  await click('[title="Reset view"]')
  await click('[aria-label="Notes on the map"] button', 'Open Decisions')
  await until('q(".mem-slug")?.innerText.includes("decisions")')
  await click('.mem-doc .md-wiki')
  await until('q(".mem-slug")?.innerText.includes("architecture")')
  await js('all(".mem-row").find(b => b.innerText.includes("Decisions")).click()')
  await click('.mem-linkrow[title="Open Architecture"]')
  await until('q(".mem-slug")?.innerText.includes("architecture")')
  await click('.mem-toc__link')
  await click('.mem-switch__opt', 'Map')
  await click('.mem-switch__opt', 'Notes')
  await click('.tree__main', 'Other')
  await until('q(".mem-empty__mark")')
  await createNote('Other')
  for (const [project, slug] of [['Sample','architecture'], ['Other','other'], ['Sample','architecture']]) {
    await click('.tree__main', project)
    await until('q(".mem-slug")?.innerText.includes("' + slug + '")')
  }
  console.log('PASS Memory: seed, validation, cancel, create, edit, Ctrl+S, search, delete isolation, maps, two projects')

  await click('.account-chip')
  await click('.ac-tab')
  await click('.ac-tab:nth-child(3)')
  await click('.ac-tab:nth-child(2)')
  await click('.ac-btn', 'Add account')
  await fill('.ac-add input', 'Canceled')
  await click('.ac-btn', 'Cancel')
  await click('.ac-btn', 'Add account')
  assert.equal(await read('.ac-add input'), '')
  await fill('.ac-add input', 'Test profile')
  await click('.ac-btn', 'Add')
  await until('!q(".ac-add") && q(".ac-list").innerText.includes("Test profile")')
  await click('.ac-row [title=Rename]')
  await until('q(".ac-input--sm")')
  await fill('.ac-input--sm', 'Mistake')
  await key('.ac-input--sm', 'Escape')
  await click('.ac-row [title=Rename]')
  assert.equal(await read('.ac-input--sm'), 'Test profile')
  await fill('.ac-input--sm', 'Renamed')
  await js('q(".ac-input--sm").blur()')
  await until('q(".ac-list").innerText.includes("Renamed")')
  await click('.ac-row [aria-label="Auto-assign Renamed"]')
  await click('.ac-btn', 'Prefer')
  await until('q(".ac-row--active").innerText.includes("Renamed")')
  await click('.ac-row--active [title="Open folder"]')
  assert.equal(external['shell:openPath'], await js('q(".ac-row--active .ac-row__dir").title'))
  await click('.ac-row [title=Remove]')
  await click('.ac-row__confirm button', 'Cancel')
  await click('.ac-modal [title="Close (Esc)"]')
  console.log('PASS Accounts: tabs, cancel, create fake profile, rename, Escape, rotation, prefer, cancel removal, close')

  await mode('Agent')
  await click('.btn', 'Create your first routine')
  assert(await js('q(".rt-dialog [type=submit]").disabled'))
  await click('.rt-dialog [title=Close]')
  await click('.rt-template')
  await click('.rt-dialog .rt-template:nth-child(2)')
  await fill('.rt-field--name input', 'Fixture')
  await click('.rt-swatch:nth-child(2)')
  for (const name of ['Daily', 'Weekdays', 'Weekly', 'Every N hours']) await click('.rt-seg__btn', name)
  await fill('.rt-inline input', '12')
  await click('.rt-seg__btn', 'Every N hours')
  assert.equal(await read('.rt-inline input'), '12')
  await fill('.rt-inline input', '')
  assert.equal(await read('.rt-inline input'), '')
  assert(await js('q(".rt-dialog [type=submit]").disabled'))
  await fill('.rt-inline input', '12')
  await click('.rt-dialog [type=submit]')
  await click('.rt-drawer [title="Pause schedule"]')
  await click('.rt-drawer [title="Delete"]')
  assert.match(await js('cancelledDialogs.at(-1)'), /Delete Fixture/)
  await click('.rt-drawer [title="Resume schedule"]')
  await click('.rt-drawer [title=Edit]')
  assert.equal(await read('.rt-inline input'), '12')
  await fill('.rt-inline input', '13')
  await click('.rt-dialog [type=submit]')
  await click('.rt-drawer [title="Close (Esc)"]')
  await click('.rt-timeline__dot')
  await click('.rt-drawer [title="Pause schedule"]')
  await click('.rt-drawer [title="Close (Esc)"]')
  await click('.rt-new')
  await click('.rt-dialog .btn', 'Cancel')
  console.log('PASS Routines: templates, create, validation, schedule modes, interval, edit/save, pause/resume, timeline, cancel')

  await mode('Swarm')
  await click('.sw-example')
  const mission = await read('.sw-mission')
  await fill('.sw-budget input', '5')
  await click('.tree__main', 'Other')
  assert.equal(await read('.sw-mission'), '', 'Mission leaked across projects')
  assert.equal(await read('.sw-budget input'), '')
  await fill('.sw-mission', 'Other draft')
  await click('.tree__main', 'Sample')
  assert.equal(await read('.sw-mission'), mission)
  assert.equal(await read('.sw-budget input'), '5')
  await click('.sw-preset:nth-child(2)')
  await until('all(".sw-member").length === 6')
  await click('.sw-preset')
  await click('.sw-add')
  await until('all(".sw-member").length === 4')
  await click('.sw-member:last-child .sw-member__remove')
  await until('all(".sw-member").length === 3')
  await click('.sw-refresh')
  await click('.sw-member:first-child .sw-agent__opt[data-agent=codex]')
  await until('q(".sw-member select[aria-label^=Model]")?.innerText.includes("Fixture")')
  await fill('.sw-member select[aria-label^=Model]', 'fixture')
  await fill('[aria-label="Reasoning effort for Lead"]', 'high')
  await fill('[aria-label="Speed for Lead"]', 'normal')
  assert.equal(await read('[aria-label="Reasoning effort for Lead"]'), 'high')
  assert.equal(await read('[aria-label="Speed for Lead"]'), 'normal')
  await fill('[aria-label="Name of member 2"]', 'Lead')
  await fill('.sw-budget input', '1e999')
  // Duplicate names guarantee invalid submission. No team can be launched.
  await click('.sw-launch [type=submit]')
  await until('q(".sw-problems")?.innerText.includes("unique")')
  await until('q(".sw-problems")?.innerText.includes("positive")')
  await fill('.sw-budget input', '5')
  await fill('[aria-label="Name of member 2"]', 'Tester')
  await until('!q(".sw-launch [type=submit]").disabled')
  console.log('PASS Swarm: preset, example, mission isolation, add/remove members, model, refresh, name/budget validation')

  await top('Quota')
  await click('.qt-dist .btn', 'Open task board')
  await click('.kb-button', 'Add details')
  await fill('[aria-label="New task title"]', 'First')
  await fill('[aria-label="New task description"]', 'Smoke coverage')
  await fill('.kb-add-form textarea[placeholder^=Works]', 'Looks good')
  await click('.kb-button', 'Hide details')
  await click('.kb-add-form [type=submit]')
  await click('[aria-label="Edit task"]')
  await fill('[aria-label="Task title"]', 'Abandoned')
  await click('.kb-card .kb-button', 'Cancel')
  await until('q(".kb-card-title").innerText === "First"')
  await click('[aria-label="Edit task"]')
  await fill('[aria-label="Task title"]', 'One')
  await click('.kb-card .kb-button', 'Save')
  await click('.kb-send-button')
  await until('q(".kb-card").innerText.includes("No panes available")')
  await key('.kb-send-button', 'Escape')
  await click('[aria-label="Delete task"]')
  assert.match(await js('cancelledDialogs.at(-1)'), /Delete task/)
  await fill('[aria-label="New task title"]', 'Second')
  await click('.kb-button', 'Add details')
  await click('.kb-add-form .kb-dependencies input')
  await click('.kb-add-form [type=submit]')
  await until('all(".kb-card").length === 2')
  await click('[aria-label=One] [aria-label="Edit task"]')
  await click('.kb-card .kb-dependencies input')
  await click('.kb-card .kb-button', 'Save')
  await until('q(".kb-card .kb-error")')
  await click('.kb-card .kb-button', 'Cancel')
  async function drop(status) {
    await js(`{
      const dataTransfer = new DataTransfer()
      q('.kb-card[aria-label=One]').dispatchEvent(new DragEvent('dragstart', { dataTransfer, bubbles: true }))
      q('[data-status=' + ${JSON.stringify(status)} + ']').dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true }))
    }`)
    await wait(80)
  }
  await drop('in_progress')
  await until('q(".kb-board-error")?.innerText.includes("Send to agent")')
  await click('.kb-board-error button')
  await drop('review')
  await until('by(".kb-card .kb-button", "Mark Done")?.disabled')
  await click('.kb-button', 'Review changes & checks')
  await click('.kb-review-dialog .kb-button', 'Run checks')
  await click('.kb-review-dialog input[type=checkbox]')
  await click('.kb-review-dialog .kb-button', 'Close')
  await click('.kb-card .kb-button', 'Mark Done')
  await until('q("[data-status=done] .kb-card")')
  console.log('PASS Tasks: add, details, edit/cancel, empty pane menu, dependencies, cycle guard, drag guards, review, checklist, Done')

  await top('Quota')
  await click('.btn', 'Refresh')
  const usage = '[aria-label="Claude assumed usage"]'
  for (const n of [40, 135, 200, 25]) {
    await fill(usage, String(n))
    await key(usage, 'Enter')
    await until('q(".qt-card").innerText.includes("' + Math.min(n, 100) + '% used")')
    assert.equal(await read(usage), String(Math.min(n, 100)))
  }
  await fill('[aria-label="Claude plan size"]', '2')
  await js('document.activeElement.blur()')
  await click('.qt-mini')
  await fill('.qt-dist__settings input', '12')
  const sizes = '.qt-dist__settings input[type=checkbox]'
  if (!await js('q("' + sizes + '").checked')) await click(sizes)
  await click('.qt-seg__btn', 'L')
  await until('q(".qt-seg__btn--on")?.innerText === "L"')
  await until('!q(".qt-select option[value=claude]").disabled')
  await fill('.qt-select', 'claude')
  await until('q(".qt-select--override")')
  await fill('.qt-select', '')
  await click('[title="Use the reading again"]')
  await until('q(".qt-card").innerText.includes("unknown")')
  console.log('PASS Quota: refresh, manual usage, bounds, plan size, reserve, task size, assignment override/reset, clear')

  // Real embedded Chromium and only loopback pages, including browser history.
  let failRequest = false
  const server = require('node:http').createServer((req, res) => {
    if (failRequest && req.url === '/retry') return res.destroy()
    res.setHeader('Content-Type', 'text/html')
    res.end('<title>' + (req.url === '/two' ? 'Second' : 'First') + '</title><p>Preview fixture</p>')
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  try {
    const origin = 'http://127.0.0.1:' + server.address().port
    const navigate = async url => {
      await fill('.br-url__input', url)
      await js('q(".br-url").requestSubmit()')
    }
    await click('[title="Show browser preview"]')
    await click('button[title="New tab"]')
    await navigate('file:///blocked')
    await until('q(".br-url__input--invalid")')
    await navigate(origin)
    await until('q(".br-tab--active").innerText.includes("First")')
    // Exercise both branches without opening a visible developer window.
    await js(`{
      const view = q("webview")
      window.devtoolsOpen = false
      view.isDevToolsOpened = () => window.devtoolsOpen
      view.openDevTools = () => { window.devtoolsOpen = true }
      view.closeDevTools = () => { window.devtoolsOpen = false }
      void 0
    }`)
    await click('[title="Developer tools"]')
    assert.equal(await js('window.devtoolsOpen'), true)
    await click('[title="Developer tools"]')
    assert.equal(await js('window.devtoolsOpen'), false)
    await navigate(origin + '/two')
    await until('q(".br-tab--active").innerText.includes("Second")')
    await click('button[title=Back]')
    await until('q(".br-tab--active").innerText.includes("First")')
    await click('button[title=Forward]')
    await until('q(".br-tab--active").innerText.includes("Second")')
    await click('button[title=Reload]')
    for (const size of ['mobile', 'tablet', 'desktop']) {
      await click('.br-seg__btn[title^=' + size + ' i]')
      await until('q(".br-frame--' + size + '")')
    }
    await until('q(".br-tab--active").innerText.includes("Second")')
    await click('button[title="New tab"]')
    await until('all(".br-tab").length === 2')
    await click('.br-tab__title')
    await until('q(".br-tab--active").innerText.includes("Second")')
    await click('.br-tab:not(.br-tab--active) .br-tab__close')
    await click('button[title="Close preview"]')
    await click('[title="Show browser preview"]')
    await until('q(".br-tab--active")?.innerText.includes("Second")')
    await click('button[title="Open in external browser"]')
    assert.equal(external['browser:openExternal'], origin + '/two')
    console.log('Simulating an offline server. Electron should report ERR_EMPTY_RESPONSE on /retry.')
    failRequest = true
    await navigate(origin + '/retry')
    await until('q(".br-error")')
    failRequest = false
    await click('.br-error button', 'Try again')
    await until('!q(".br-error") && q(".br-tab--active").innerText.includes("First")')
    await click('.br-tab--active .br-tab__close')
    await click('button[title="Close preview"]')
  } finally {
    server.close()
  }
  console.log('PASS Browser: new tab, invalid URL, loopback pages, history, reload, 3 viewports, tabs, close/reopen, external IPC, retry')

  win.setSize(900, 600)
  await until('window.innerWidth <= 900')
  await click('[title="Show browser preview"]')
  await top('Memory')
  await until('q(".mem-slug")')
  const fits = selector => until('all("' + selector + '").length && all("' + selector +
    '").every(el => el.scrollWidth <= el.clientWidth + 1)')
  await until('q(".mem-main").clientWidth >= 290')
  await fits('.mem-main, .mem-page')
  await click('.mem-doc__actions .btn', 'Edit')
  await fits('.mem-editor')
  await click('.mem-editor .btn', 'Cancel')
  await mode('Swarm')
  await fits('.sw-launch, .sw-launch__foot, .sw-presets')
  await top('Quota')
  await fits('.qt-cards, .qt-card, .qt-task')
  await mode('Agent')
  await fits('.rt-grid')
  await click('button[title="Close preview"]')
  console.log('PASS 900x600 split view: Memory/document/editor, Swarm, Quota and Routines')

  // Switching views and projects must not discard the board's final state.
  const saved = JSON.parse(fs.readFileSync(path.join(profile, 'state.json'), 'utf8'))
  const first = saved.workspaces.find(w => w.id === 'Sample')
  assert.equal(first.tasks.find(t => t.title === 'One')?.status, 'done')
  assert.equal(saved.workspaces.find(w => w.id === 'Other').tasks.length, 0)
  win.setSize(1500, 940)
  await require('./swarm-room.cjs')({ wc, stub, root: first.path, click, mode, js, until, fill })
  await require('./ui-events.cjs')({ wc, stub, click, mode, until, js })
}

// Run after npm run build. Isolate all settings, use real PTYs and local CLI stand-ins.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { tmpdir } = require('node:os')
const { spawnSync } = require('node:child_process')
const { setTimeout: wait } = require('node:timers/promises')
const windows = process.platform === 'win32'
const commands = ['cursor-agent', 'gemini', 'copilot', 'aider']
const ids = ['cursor', 'gemini-cli', 'copilot', 'aider']

if (!process.versions.electron) {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'wsa Code '))
  const env = { WSA_TEST_NODE: process.execPath }
  for (const key of ['SystemRoot', 'WINDIR', 'ComSpec', 'PATHEXT', 'DISPLAY', 'XDG_RUNTIME_DIR', 'LANG']) {
    if (process.env[key]) env[key] = process.env[key]
  }
  for (const name of ['HOME', 'APPDATA', 'LOCALAPPDATA', 'WSA_USER_DATA', 'TEMP', 'XDG_CONFIG_HOME']) {
    env[name] = path.join(root, name)
    fs.mkdirSync(env[name])
  }
  env.USERPROFILE = env.WSA_ACCOUNTS_TEST_HOME = env.HOME
  env.TMPDIR = env.TMP = env.TEMP
  env.PATH = [env.HOME, windows ? path.join(env.SystemRoot, 'System32') : '/usr/bin:/bin'].join(path.delimiter)
  const project = name => {
    const dir = path.join(root, name)
    fs.mkdirSync(dir)
    return { id: name, name, path: dir, panes: [], layout: null, autoArrange: true, tasks: [] }
  }
  const state = path.join(env.WSA_USER_DATA, 'state.json')
  fs.writeFileSync(state, JSON.stringify({ workspaces: [project('Alpha'), project('Beta')], activeWorkspaceId: 'Alpha' }))
  fs.writeFileSync(path.join(env.HOME, 'fixture.cjs'), [
    "const fs = require('node:fs')",
    "const log = process.argv[2] + '.log'",
    "fs.appendFileSync(log, 'ready\\n')",
    "console.log('fixture ready')",
    "process.stdin.setRawMode(true)",
    "process.stdin.on('data', chunk => {",
    "  fs.appendFileSync(log, chunk)",
    // An assigned task is worked on for a while, then the terminal is quiet again.
    "  if (!String(chunk).includes('\\r') || !/_assignment/.test(fs.readFileSync(log, 'utf8'))) return",
    "  let step = 0",
    "  const work = setInterval(() => step++ < 40 ? console.log('working on step ' + step) : clearInterval(work), 60)",
    "})"
  ].join('\n'))
  try {
    const result = spawnSync(require('electron'), [__filename], { env, windowsHide: true, stdio: 'inherit', timeout: 90000 })
    if (result.error) throw result.error
    assert.equal(result.status, 0)
    const saved = JSON.parse(fs.readFileSync(state, 'utf8'))
    assert.equal(saved.activeWorkspaceId, 'Beta')
    assert.deepEqual(saved.launchPresets.find(p => p.name === 'Local team').agents, ids)
    assert.deepEqual(saved.workspaces[1].panes.map(p => p.agent), ids)
    console.log('PASS close immediately after switching workspace')
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 })
  }
  process.exit(0)
}

const { app, ipcMain } = require('electron')
const home = process.env.HOME
assert.equal(process.env.WSA_USER_DATA, path.join(home, '..', 'WSA_USER_DATA'))
app.setPath('home', home)
app.setPath('userData', process.env.WSA_USER_DATA)
function install(name) {
  const cli = path.join(home, name + (windows ? '.cmd' : ''))
  fs.writeFileSync(cli, windows ? '@echo off\r\n"%WSA_TEST_NODE%" "%HOME%\\fixture.cjs" ' + name + '\r\n'
    : '#!/bin/sh\nexec "$WSA_TEST_NODE" "$HOME/fixture.cjs" ' + name + '\n', { mode: 0o755 })
}
commands.slice(0, 3).forEach(install)
app.once('browser-window-created', (_, win) => {
  win.show = () => {}
  const wc = win.webContents
  const errors = []
  const send = wc.send.bind(wc)
  wc.send = (channel, ...args) => {
    if (channel === 'pty:status' && args[2] && trace.at(-1) !== args[1]) trace.push(args[1])
    send(channel, ...args)
  }
  wc.on('console-message', (_e, level, msg) => { if (level === 3) errors.push(msg) })
  wc.once('did-finish-load', async () => {
    try {
      await check(wc, win)
      assert.deepEqual(errors, [])
      app.quit()
    } catch (err) {
      console.error(err, errors, await wc.executeJavaScript('document.body.innerText.slice(-800)'))
      app.exit(1)
    }
  })
})
// What main reports about a task, in order. The answer to a submission can be held back until the work is over.
const trace = []
let holdReceipt = false
const handle = ipcMain.handle.bind(ipcMain)
ipcMain.handle = (channel, listener) => handle(channel, channel !== 'pty:submitTask' ? listener : async (...args) => {
  const receipt = await listener(...args)
  for (let i = 0; holdReceipt && i < 200 && !trace.includes('idle'); i++) await wait(50)
  trace.push('receipt ' + receipt.submitted)
  return receipt
})
require('../out/main/index.js')
ipcMain.removeHandler('quota:read')
ipcMain.handle('quota:read', () => ({}))
const opened = []
ipcMain.removeAllListeners('shell:openPath')
ipcMain.on('shell:openPath', (_event, dir) => opened.push(dir))
ipcMain.removeHandler('dialog:pickFolder')
ipcMain.handle('dialog:pickFolder', () => null)

async function check(wc, win) {
  const js = expr => wc.executeJavaScript(expr, true)
  await js([
    'window.all=s=>[...document.querySelectorAll(s)].filter(e=>e.offsetWidth)',
    'window.q=s=>all(s)[0]',
    'window.fill=(s,v)=>{const e=q(s); Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e),"value").set.call(e,v); e.dispatchEvent(new Event(e.tagName==="SELECT"?"change":"input",{bubbles:true}))}',
    'window.keys=code=>window.dispatchEvent(new KeyboardEvent("keydown",{code, ctrlKey:true,shiftKey:true,cancelable:true}))',
    'void 0'
  ].join(';'))
  const until = async expr => {
    for (let i = 0; i < 180; i++) {
      if (await js('Boolean(' + expr + ')')) return
      await wait(60)
    }
    throw Error('Timeout ' + expr)
  }
  const click = async (s, index = 0) => {
    const item = 'all(' + JSON.stringify(s) + ')[' + index + ']'
    await until(item + ' && !' + item + '.disabled')
    await js(item + '.click()')
    await wait(45)
  }
  const fill = (s,v) => js('fill(' + JSON.stringify(s) + ',' + JSON.stringify(v) + ')')
  const steps = name => '[aria-label="More ' + name + ' agents"]'
  // The pane count shares this position with the close button. A DOM click bypasses hit testing.
  const clickWorkspaceClose = async () => {
    const point = await js(`(() => {
      const r = q(".tree__close").getBoundingClientRect()
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
    })()`)
    wc.sendInputEvent({ type: 'mouseMove', ...point })
    await until('q(".tree__row--ws").matches(":hover")')
    const hit = await js(`document.elementFromPoint(${point.x}, ${point.y}).closest("button, span")?.className`)
    assert.match(hit, /tree__close/)
    wc.sendInputEvent({ type: 'mouseDown', ...point, button: 'left', clickCount: 1 })
    wc.sendInputEvent({ type: 'mouseUp', ...point, button: 'left', clickCount: 1 })
    await until('window.cancelledDialog')
  }
  await until('all(".la-agent-card").length===8')
  await js('window.confirm=msg=>{window.cancelledDialog=msg;return false};void 0')
  await clickWorkspaceClose()
  assert.match(await js('cancelledDialog'), /Close workspace "Alpha"/)
  await click('[aria-label="Open project folder"]')
  await click('.statusbar__path')
  await click('[aria-label="Open Alpha in file manager"]')
  assert.deepEqual(opened, Array(2).fill(path.join(home, '..', 'Alpha')))
  assert.ok(await js('q(' + JSON.stringify(steps('Aider')) + ').disabled'))
  install('aider')
  await click('.statusbar__refresh')
  win.setSize(900, 600)
  await wait(180)
  assert.ok(await js('q(".la-pad").scrollWidth<=q(".la-pad").clientWidth && document.body.scrollWidth<=innerWidth'))
  win.setSize(1480, 920)
  for (const name of ['Gemini CLI', 'GitHub Copilot', 'Aider']) await click(steps(name))
  await click(steps('Shell'))
  await click('[aria-label="Fewer Shell agents"]')
  assert.equal(await js('q(".la-launch").innerText'), 'Launch 4 agents')
  assert.deepEqual(await js('all(".la-agent-card-on").map(c=>c.querySelector(".la-card-label").innerText.trim())'),
    ['Cursor Agent', 'Gemini CLI', 'GitHub Copilot', 'Aider'])
  await click('.la-launch')
  await until('all(".pane--idle").length===4')
  assert.deepEqual(await js('all(".pane").map(p=>p.dataset.agent)'), ids)
  await js('window.cancelledDialog = null')
  await clickWorkspaceClose()
  assert.match(await js('cancelledDialog'), /Close workspace "Alpha".*4 agents/)
  assert.equal(await js('all(".pane").length'), 4)
  const log = name => fs.readFileSync(path.join(home, '..', 'Alpha', name + '.log'), 'utf8')
  for (const cmd of commands) assert.match(log(cmd), /ready/)
  console.log('PASS discovery, rescan, compact launcher, steppers and four real PTYs')
  await fill('.broadcast__target', 'idle')
  await fill('.broadcast__input', 'Hello_local')
  await click('.broadcast__send')
  await wait(1400)
  for (const cmd of commands) {
    assert.match(log(cmd), /Hello_local.*\r/)
    assert.doesNotMatch(log(cmd), /memory_context/)
  }
  await click('.la-menu-anchor:nth-child(3) > button')
  await click('.la-save button')
  await fill('.la-input', 'Local team')
  await click('.la-save button')
  await click('.la-menu-anchor:nth-child(3) > button')
  await click('.la-delete')
  assert.match(await js('cancelledDialog'), /Delete preset/)
  await click('.la-menu-anchor:nth-child(3) > button')
  await click('.la-caret')
  assert.equal(await js('all(".la-menu-item").length'), 8)
  await js('document.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))')
  await until('!q(".la-menu")')
  for (const open of ['.la-new', '.la-chip[title="Launch Cursor Agent"]', '.la-menu-item']) {
    if (open === '.la-menu-item') {
      await click('.la-caret')
      await click(open, 6)
    } else {
      if (open === '.la-new') assert.match(await js('q(".la-new").title'), /Aider|Cursor|Copilot|Gemini/)
      await click(open)
    }
    await until('all(".pane--idle").length===5')
    await click('.pane__actions .icon-btn--danger', 4)
    await until('all(".pane").length===4')
  }
  await click('.tree__row--pane')
  await click('.pane__act--max')
  await until('all(".pane").length===1')
  await js('keys("Digit2")')
  await until('all(".pane").length===4')
  await click('.pane__act--beside')
  await until('all(".pane--idle").length===5')
  await click('.la-tidy')
  await click('.pane__act--restart', 4)
  await until('all(".pane--idle").length===5')
  await fill('.broadcast__target', await js('q(".broadcast__target").options[6].value'))
  await fill('.broadcast__input', 'Alpha draft')
  await click('.pane__actions .icon-btn--danger', 4)
  await until('all(".pane").length===4 && q(".broadcast__send").disabled')
  await js('q(".broadcast__input").dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true}))')
  assert.equal(await js('q(".broadcast__input").value'), 'Alpha draft')
  await click('.tree__twisty')
  await click('.tree__twisty')
  await click('[aria-label="Hide workspaces"]')
  await click('[aria-label="Show workspaces"]')
  await click('.tree__row--ws .tree__main', 1)
  await until('q(".la-pad")')
  await click('.tree__row--ws .tree__main')
  await until('q(".broadcast__input")?.value==="Alpha draft"')
  console.log('PASS broadcast and draft isolation, save preset, chooser, maximize, focus, split, tidy, restart, close, sidebar')
  await click('[title^="Task board"]')
  await fill('[aria-label="New task title"]', 'Local_assignment')
  await click('.kb-add-form [type=submit]')
  await click('.kb-send-button')
  await click('.kb-pane-option')
  await click('.kb-pane-chip')
  assert.match(log('cursor-agent'), /Local_assignment/)
  assert.doesNotMatch(log('cursor-agent'), /memory_context/)
  console.log('PASS shared task to Cursor via PTY, pane link, file manager targets, dropdown and quick launch')

  // The events of the real app: a task ends in Review after one Enter, also when the answer to the submission is late.
  const column = title => js('all("[data-status]").find(c=>[...c.querySelectorAll(".kb-card")].some(e=>e.innerText.includes(' + JSON.stringify(title) + ')))?.dataset.status')
  const finish = async (title, order) => {
    for (let i = 0; i < 200 && await column(title) !== 'review'; i++) await wait(60)
    assert.equal(await column(title), 'review', title + ': ' + trace)
    assert.deepEqual(trace, order)
  }
  const enters = () => log('cursor-agent').split('\r').length - 1
  await click('[title^="Task board"]')
  await finish('Local_assignment', ['receipt true', 'working', 'idle'])
  const sent = enters()
  trace.length = 0
  holdReceipt = true
  await fill('[aria-label="New task title"]', 'Late_assignment')
  await click('.kb-add-form [type=submit]')
  await js('all("[data-status=todo] .kb-send-button")[0].click()')
  await click('.kb-pane-option')
  await finish('Late_assignment', ['working', 'idle', 'receipt true'])
  await wait(1200)
  assert.equal(enters() - sent, 1)
  assert.equal(log('cursor-agent').split('Local_assignment').length, 2)
  console.log('PASS task events of the app: receipt first and receipt last both end in Review after one Enter')
  await click('.kb-pane-chip')
  await click('.tree__row--ws .tree__main', 1)
  await js('all(".la-preset-card").find(e=>e.innerText.includes("Local team")).click()')
  await until('all(".pane--idle").length===4')
  await js('all(".tree__row--ws .tree__main")[0].click()')
  await wait(450)
  await js('all(".tree__row--ws .tree__main")[1].click()')
}

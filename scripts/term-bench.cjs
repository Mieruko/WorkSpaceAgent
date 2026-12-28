// Windows. npm run build, then node scripts/term-bench.cjs [out] [repeats] [pane count].
// Pass two comma-separated build directories to alternate order (AB, BA, AB...).
// The last build must pass the resize and hidden-output regressions.
// Reports and isolated profiles live under .codex-tmp. Only fake Node CLIs.
// Summary units: streamed working set MiB, CPU % of all logical cores (including
// PTY children), received bytes and chunks per second per pane, p50 milliseconds.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { execFile, spawnSync } = require('node:child_process')
const { setTimeout: wait } = require('node:timers/promises')
const { promisify } = require('node:util')
const root = path.resolve(__dirname, '../.codex-tmp/term-bench')
const median = values => {
  const sorted = [...values].sort((a, b) => a - b)
  return +((sorted[Math.floor((values.length - 1) / 2)] + sorted[Math.floor(values.length / 2)]) / 2).toFixed(3)
}

function fake() {
  process.stdin.setRawMode(true)
  process.stdout.write('READY\r\n')
  let timer, marker = 'xxxx'
  process.stdin.on('data', data => {
    for (const key of data.toString()) {
      if (key === '!') {
        // Four 63-byte lines every 50 ms. Keep the last echo visible even if
        // more than a screenful scrolls by between two xterm rendering frames.
        let next = performance.now() + 50
        function tick() {
          process.stdout.write(('\x1b[36m' + marker + 'x'.repeat(48) + '\x1b[0m\r\n').repeat(4))
          next += 50
          timer = setTimeout(tick, Math.max(1, next - performance.now()))
        }
        timer = setTimeout(tick, 50)
      } else if (key === '#') {
        clearTimeout(timer)
        for (let i = 0; i < 60; i++) {
          process.stdout.write('\x1b[' + (i % 2 ? 32 : 31) + 'mROW' + (100 + i) + '\x1b[0m\r\n')
        }
      } else if (/^[a-i]$/.test(key)) {
        marker = 'KEY' + key
        process.stdout.write(marker + '\r\n')
      }
    }
  })
  setTimeout(() => process.exit(), 60000).unref()
}

function run() {
  assert.equal(process.platform, 'win32')
  fs.mkdirSync(root, { recursive: true })
  const dir = fs.mkdtempSync(path.join(root, 'run-'))
  console.log(dir)
  const results = {}
  const builds = (process.argv[2] || 'out').split(',')
  for (let i = 0; i < Number(process.argv[3] || 3); i++) {
    for (const n of process.argv[4] ? [Number(process.argv[4])] : [1, 4, 8, 16]) {
      const order = [...builds.entries()]
      if (i % 2) order.reverse()
      for (const [j, build] of order) {
        // Regression assertions target the last build. Keep repeated timing runs short.
        const candidate = j === builds.length - 1
        const profile = fs.mkdtempSync(path.join(dir, 'profile-'))
        const env = { NODE_BIN: process.execPath }
        for (const key of ['SystemRoot', 'WINDIR', 'ComSpec', 'PATHEXT']) env[key] = process.env[key]
        for (const key of ['HOME', 'APPDATA', 'LOCALAPPDATA', 'WSA_USER_DATA', 'TEMP']) fs.mkdirSync(env[key] = path.join(profile, key))
        env.PATH = path.join(env.SystemRoot, 'System32')
        env.TMPDIR = env.TMP = env.TEMP
        env.USERPROFILE = env.WSA_ACCOUNTS_TEST_HOME = env.HOME
        const file = path.join(dir, [j, n, i].join('-') + '.json')
        const child = spawnSync(require('electron'), [__filename, path.resolve(build), String(n), file, candidate ? (i === 0 ? 'check' : 'candidate') : 'measure'],
          { env, cwd: profile, windowsHide: true, stdio: 'inherit', timeout: 65000 })
        if (child.status !== 0) throw child.error || Error('Electron exited ' + child.status)
        if (!process.env.TERM_BENCH_KEEP_PROFILES) fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3 })
        const row = JSON.parse(fs.readFileSync(file)).summary
        console.log(build, n, i, JSON.stringify(row))
        const k = build + '/' + n
        if (!results[k]) results[k] = []
        results[k].push(row)
      }
    }
  }
  const summary = {}
  for (const [k, rows] of Object.entries(results)) {
    summary[k] = Object.fromEntries(Object.keys(rows[0]).map(col => [col, median(rows.map(row => row[col]))]))
  }
  console.table(summary)
  fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify(summary, null, 2))
}

// Aggregate CPU as percent of machine capacity. Avoid Electron's occasional
// negative CPU deltas and keep both JS event loops running during the sample.
async function sample(app, live) {
  const processes = new Map(app.getAppMetrics().map(m => [m.pid, m.type]))
  for (const t of live) processes.set(t.pid, 'PTY')
  const ids = [...processes.keys()].join(',')
  const command = '$p=Get-Process -Id ' + ids + '; $sw=[Diagnostics.Stopwatch]::StartNew(); ' +
    '$a=$p | ForEach-Object {$_.TotalProcessorTime.TotalMilliseconds}; Start-Sleep -Milliseconds 1300; ' +
    '$i=0; $p | ForEach-Object {$_.Refresh(); [pscustomobject]@{pid=$_.Id;mb=$_.WorkingSet64/1MB;' +
    'cpu=100*($_.TotalProcessorTime.TotalMilliseconds-$a[$i])/$sw.Elapsed.TotalMilliseconds};$i++} | ConvertTo-Json -Compress'
  const { stdout } = await promisify(execFile)(path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoProfile', '-Command', command], { windowsHide: true })
  const cores = os.cpus().length
  const rows = JSON.parse(stdout).map(m => ({ ...m, type: processes.get(m.pid), cpu: m.cpu / cores }))
  assert.equal(rows.length, processes.size)
  const sum = (key, type) => +rows.reduce((s, r) => s + (!type || type === r.type ? r[key] : 0), 0).toFixed(3)
  return { rows, total: sum('cpu'), main: sum('cpu', 'Browser'), renderer: sum('cpu', 'Tab'),
    mb: ['Browser', 'Tab', 'GPU', 'PTY'].map(type => sum('mb', type)) }
}

async function switchWorkspaces(count, target) {
  const times = []
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
  for (let i = 0; i < count; i++) {
    const el = document.querySelectorAll('.tree__main')[target]
    const start = performance.now()
    el.click()
    await frame()
    await frame()
    if (el.getAttribute('aria-current') !== 'true') throw Error('Workspace switch failed')
    times.push(performance.now() - start)
    target = 1 - target
  }
  return times
}

function observeEcho(key) {
  const area = document.querySelector('.xterm-helper-textarea')
  const rows = document.querySelector('.xterm-rows')
  area.focus()
  window.echo = new Promise(resolve => {
    let start
    area.addEventListener('keydown', () => { start = performance.now() }, { once: true })
    const observer = new MutationObserver(() => {
      if (!rows.textContent.includes('KEY' + key)) return
      observer.disconnect()
      clearTimeout(timer)
      resolve(performance.now() - start)
    })
    const timer = setTimeout(() => { observer.disconnect(); resolve(-1) }, 3000)
    observer.observe(rows, { childList: true, subtree: true, characterData: true })
  })
}

async function checkHidden(win, live, switches, js, countResizes) {
  const dimensions = () => js("Array.from(document.querySelectorAll('.xterm-rows'), rows => [parseFloat(rows.firstChild.style.width), rows.childElementCount])")
  const initial = await dimensions()
  const before = [...live].map(t => [t.cols, t.rows])
  const oldCount = countResizes()
  // A is hidden. Deliver more than a viewport and let the real xterm parser run.
  assert.equal(await js("document.querySelectorAll('.pane--working').length"), live.size)
  await js(`window.notices = []
    document.hasFocus = () => false
    window.Notification = class {
      constructor(title, { body }) { window.notices.push(body) }
    }
    true`)
  for (const term of live) term.write('#')
  for (let i = 0; i < 50 && await js("document.querySelectorAll('.pane--idle').length") < live.size; i++) await wait(100)
  assert.equal(await js("document.querySelectorAll('.pane--idle').length"), live.size)
  assert.equal(await js('new Set(window.notices).size'), live.size)
  assert.equal(await js('window.notices.length'), live.size)
  await js('delete document.hasFocus')
  assert.equal(countResizes(), oldCount)
  await switches(1, 0)
  await wait(350)
  const scroll = async offset => js('(' + (async offset => {
    const viewport = document.querySelector('.xterm-viewport')
    const rows = document.querySelector('.xterm-rows')
    if (offset) viewport.scrollTop -= offset * rows.firstChild.getBoundingClientRect().height
    for (let i = 0; i < 4; i++) await new Promise(resolve => requestAnimationFrame(resolve))
    return [...rows.children].map(row => [row.textContent.trim(), getComputedStyle(row.firstElementChild || row).color])
  }) + ')(' + offset + ')')
  const bottom = await scroll(0)
  assert.equal(bottom.at(-2)[0], 'ROW159')
  const lines = [...bottom.slice(0, -1)]
  while (lines.length < 60) {
    const page = await scroll(bottom.length)
    lines.unshift(...page)
  }
  for (const [i, [label, color]] of lines.slice(-60).entries()) {
    assert.equal(label, 'ROW' + (100 + i))
    assert.equal(color, i % 2 ? 'rgb(76, 195, 138)' : 'rgb(239, 111, 108)')
  }
  await switches(1, 1)
  const hiddenCount = countResizes()
  win.setContentSize(1580, 924)
  await wait(350)
  assert.equal(countResizes(), hiddenCount)
  await switches(1, 0)
  await wait(650)
  const sizes = await dimensions()
  assert.equal(sizes.length, live.size)
  for (const [i, term] of [...live].entries()) {
    assert.equal(term.rows, sizes[i][1])
    assert.notDeepEqual([term.cols, term.rows], before[i])
    const cellWidth = initial[i][0] / before[i][0]
    assert(Math.abs(term.cols * cellWidth - sizes[i][0]) < 2, 'columns match the xterm screen')
  }
}

function electron() {
  const { app, ipcMain } = require('electron')
  const [, , build, count, file] = process.argv
  const n = Number(count)
  assert(Number.isInteger(n) && n >= 1 && n <= 16)
  const env = process.env
  assert(env.HOME.startsWith(root + path.sep) && env.WSA_USER_DATA === path.resolve(env.HOME, '../WSA_USER_DATA'))
  app.setPath('userData', env.WSA_USER_DATA)
  app.setPath('home', env.HOME)
  const workspaces = ['A', 'B'].map((id, i) => {
    const cwd = path.join(env.HOME, id)
    fs.mkdirSync(cwd)
    return { id, name: id, path: cwd, tasks: [], layout: null, autoArrange: true,
      panes: Array.from({ length: i ? 0 : n }, (_, j) => ({ id: 'term' + j, agent: 'shell' })) }
  })
  fs.writeFileSync(path.join(env.WSA_USER_DATA, 'state.json'), JSON.stringify({ workspaces, activeWorkspaceId: 'A' }))
  const pty = require('@lydell/node-pty')
  const spawn = pty.spawn
  const live = new Set(), ready = new Set()
  let creates = 0, kills = 0, ipc = 0, native = 0, unchanged = 0, bytes = 0, chunks = 0
  pty.spawn = (_, args, opts) => {
    assert.equal(opts.cwd, workspaces[0].path)
    const t = spawn(env.NODE_BIN, [__filename, '--fake'], opts)
    creates++
    live.add(t)
    const resize = t.resize.bind(t)
    t.resize = (cols, rows) => {
      native++
      if (cols === t.cols && rows === t.rows) unchanged++
      resize(cols, rows)
    }
    t.onData(s => {
      bytes += Buffer.byteLength(s)
      chunks++
      if (s.includes('READY')) ready.add(t.pid)
    })
    t.onExit(() => live.delete(t))
    return t
  }
  ipcMain.on('pty:resize', () => ipc++)
  ipcMain.on('pty:kill', () => kills++)
  app.once('browser-window-created', (_, win) => {
    win.show = () => {}
    win.setPosition(-5000, -5000)
    win.setOpacity(0)
    win.showInactive()
    win.setContentSize(1366, 768)
    const wc = win.webContents
    wc.setBackgroundThrottling(false)
    const js = code => wc.executeJavaScript(code)
    const switches = (count, target) => js('(' + switchWorkspaces + ')(' + count + ',' + target + ')')
    const cdp = (method, params) => wc.debugger.sendCommand(method, params)
    async function snapshot() {
      await cdp('HeapProfiler.collectGarbage')
      const dom = await cdp('Memory.getDOMCounters')
      return {
        dom: dom.jsEventListeners, listeners: ipcMain.eventNames().reduce((s, e) => s + ipcMain.listenerCount(e), 0),
        electron: app.getAppMetrics().map(m => m.pid).sort(), ptys: [...live].map(t => t.pid),
        creates, kills, ipc, native, unchanged
      }
    }
    wc.once('did-finish-load', async () => {
      try {
        for (let j = 0; j < 150 && ready.size < n; j++) await wait(100)
        assert.equal(ready.size, n)
        wc.debugger.attach('1.3')
        await cdp('Emulation.setFocusEmulationEnabled', { enabled: true })
        await wait(1600)
        const idle = await sample(app, live)
        for (const t of live) t.write('!')
        await wait(1100)
        const start = performance.now(), b = bytes, c = chunks
        const stream = await sample(app, live)
        const seconds = (performance.now() - start) / 1000
        const rate = (bytes - b) / seconds / n
        const hz = (chunks - c) / seconds / n
        assert(rate > 1000)
        const echo = [], dom = []
        for (const key of 'abcdefghi') {
          await js('(' + observeEcho + ')("' + key + '")')
          const listeners = [...live].map(t => t.onData(s => {
            if (s.includes('KEY' + key) && echo.length === dom.length) echo.push(performance.now() - sent)
          }))
          const sent = performance.now()
          await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key, text: key })
          await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key })
          dom.push(await js('window.echo'))
          for (const listener of listeners) listener.dispose()
          assert(dom.at(-1) > 0, 'Missing DOM echo ' + key)
          assert.equal(echo.length, dom.length)
        }
        await js(`(() => {
          const el = document.querySelector('.broadcast__input')
          Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(el, 'nháp')
          el.dispatchEvent(new Event('input', { bubbles: true }))
        })()`)
        const before = await snapshot()
        const times = await switches(40, 1)
        await wait(400)
        const after = await snapshot()
        assert.equal(await js("document.querySelector('.broadcast__input').value"), 'nháp')
        await switches(1, 1)
        await wait(250)
        const hidden = await sample(app, live)
        const [main, renderer, gpu, ptyMB] = stream.mb
        const summary = { main, renderer, gpu, ptyMB, idle: idle.total, stream: stream.total, hidden: hidden.total,
          mainCPU: stream.main, tabCPU: stream.renderer, rate: Math.round(rate), hz: +hz.toFixed(2),
          echo: median(echo), dom: median(dom), hide: median(times.filter((_, i) => !(i % 2))), show: median(times.filter((_, i) => i % 2)),
          ipc: after.ipc - before.ipc, native: after.native - before.native, same: after.unchanged - before.unchanged,
          domDelta: after.dom - before.dom, listeners: after.listeners, procs: after.electron.length + after.ptys.length }
        fs.writeFileSync(file, JSON.stringify({ summary, idle, stream, hidden, echo, dom, times, before, after }, null, 2))
        for (const key of ['electron', 'ptys', 'creates', 'kills', 'listeners']) assert.deepEqual(after[key], before[key], key)
        assert.equal(creates, n)
        assert.equal(kills, 0)
        assert(after.dom <= before.dom, 'DOM listener count increased')
        if (process.argv[5] === 'check') {
          await checkHidden(win, live, switches, js, () => ipc)
          // Commit one Vietnamese composition through Chromium to the focused PTY.
          const writes = []
          const capture = (_, id, text) => writes.push([id, text])
          ipcMain.on('pty:write', capture)
          await js("document.querySelector('.xterm-helper-textarea').focus()")
          await cdp('Input.imeSetComposition', { text: 'ê', selectionStart: 1, selectionEnd: 1 })
          await cdp('Input.insertText', { text: 'ế' })
          await wait(200)
          ipcMain.removeListener('pty:write', capture)
          // ConPTY may enable xterm's focus-in report (CSI I).
          assert.deepEqual(writes.filter(([, text]) => text !== '\x1b[I'), [['term0', 'ế']])
          // Simulate a session left at a different size by a previous window.
          // After reload a same-size hide/show won't send a corrective IPC.
          const [first] = live
          const expected = [first.cols, first.rows]
          assert.notDeepEqual(expected, [140, 38])
          for (const hidden of [false, true]) {
            if (hidden) await switches(1, 1)
            await js("window.api.pty.resize('term0', 140, 38)")
            for (let i = 0; i < 50 && (first.cols !== 140 || first.rows !== 38); i++) await wait(20)
            assert.deepEqual([first.cols, first.rows], [140, 38])
            const previous = native
            const active = hidden ? 'B' : 'A'
            for (let i = 0; i < 50 && await js("window.api.store.load().then(s => s.activeWorkspaceId)") !== active; i++) await wait(50)
            const loaded = new Promise(resolve => wc.once('did-finish-load', resolve))
            wc.reload()
            await loaded
            for (let i = 0; i < 100 && await js("document.querySelectorAll('.xterm-rows').length") !== n; i++) await wait(50)
            assert.equal(await js("document.querySelectorAll('.xterm-rows').length"), n)
            if (hidden) {
              await wait(300)
              assert.equal(await js("document.querySelectorAll('.tree__main')[1].getAttribute('aria-current')"), 'true')
              assert.deepEqual([first.cols, first.rows], [140, 38])
              assert.equal(native, previous)
              await switches(1, 0)
            }
            await switches(2, 1)
            await wait(250)
            assert(live.has(first))
            assert.equal(creates, n)
            assert.equal(kills, 0)
            assert.deepEqual([first.cols, first.rows], expected)
            assert.equal(native - previous, 1)
          }
        }
        if (process.argv[5] !== 'measure') {
          assert.equal(summary.ipc, 0)
          assert.equal(summary.native, 0)
        }
      } catch (err) {
        console.error(err)
        process.exitCode = 1
      } finally {
        for (const t of live) t.kill()
        for (let j = 0; j < 30 && live.size; j++) await wait(50)
        app.exit(process.exitCode || 0)
      }
    })
  })
  require(path.join(build, 'main/index.js'))
  ipcMain.removeHandler('agents:detect')
  ipcMain.handle('agents:detect', () => ({ shell: true }))
}

if (process.versions.electron) electron()
else if (process.argv[2] === '--fake') fake()
else run()

/** Windows integration test. Real Electron, PTY and IPC with a fake Codex: an armed pane continues only on a fresh, free reading. */
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const { setTimeout: wait } = require('node:timers/promises')

const account = 'aaaaaaaa'
const sessions = { p: '11111111-1111-4111-8111-111111111111', q: '22222222-2222-4222-8222-222222222222' }
const relative = pane => path.join('sessions', '2026', '12', '15', 'rollout-test-' + sessions[pane] + '.jsonl')
const file = name => path.join(process.env.WSA_USER_DATA, name)
const lines = name => fs.existsSync(file(name)) ? fs.readFileSync(file(name), 'utf8').trim().split('\n') : []

if (process.argv[2] === 'fixture') {
  // {used, resetsAt} as the provider reports it now. The scenario rewrites it.
  const provider = () => JSON.parse(fs.readFileSync(file('provider.json'), 'utf8'))
  if (process.argv[3] === 'app-server') {
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const req = JSON.parse(line)
      if (req.method === 'initialized') return
      if (req.method === 'initialize') return console.log(JSON.stringify({ id: req.id, result: {} }))
      if (req.method !== 'account/rateLimits/read') process.exit(3)
      const { used, resetsAt } = provider()
      fs.appendFileSync(file('reads'), Date.now() + ' ' + used + '\n')
      console.log(JSON.stringify({ id: req.id, result: { rateLimits: { limitId: 'codex',
        primary: { usedPercent: used, windowDurationMins: 300, resetsAt } } } }))
    })
  } else {
    const pane = Object.keys(sessions).find(id => process.argv.includes(sessions[id]))
    const rollout = path.join(process.env.CODEX_HOME, relative(pane))
    const event = payload => fs.appendFileSync(rollout, JSON.stringify({ timestamp: new Date().toISOString(), type: 'event_msg', payload }) + '\n')
    const ready = () => console.log('› Ask Codex to do anything')
    ready()
    fs.appendFileSync(file('starts'), pane + '\n')
    process.stdin.setRawMode?.(true)
    let typed = ''
    process.stdin.on('data', data => {
      typed += data.toString()
      if (!typed.includes('\r')) {
        if (typed.includes('continue')) console.log('› continue')
        return
      }
      const message = typed.replace(/\x1b\[20[01]~/g, '').replace(/\x1b\[[?>\d;]*[a-zA-Z]/g, '').split('\r')[0]
      typed = ''
      fs.appendFileSync(file('messages'), pane + ' ' + Date.now() + ' ' + message + '\n')
      event({ type: 'task_started', turn_id: 'turn-' + Date.now() })
      if (message.includes('continue')) return console.log('Working on fixture')
      const { used, resetsAt } = provider()
      event({ type: 'token_count', rate_limits: { primary: { used_percent: used, window_minutes: 300, resets_at: resetsAt } } })
      event({ type: 'task_complete', turn_id: 'turn-' + Date.now(), error: { codex_error_info: 'usage_limit_exceeded', message: 'limit' } })
      console.log("■ You've hit your usage limit.")
      ready()
    })
    setInterval(() => {}, 5000)
  }
} else if (!process.versions.electron) {
  if (process.platform !== 'win32') process.exit(0)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wsa-armed-'))
  const env = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, ComSpec: process.env.ComSpec, PATHEXT: process.env.PATHEXT }
  for (const key of ['HOME', 'APPDATA', 'LOCALAPPDATA', 'WSA_USER_DATA', 'TEMP']) {
    env[key] = path.join(root, key)
    fs.mkdirSync(env[key])
  }
  env.TMP = env.TEMP
  env.USERPROFILE = env.WSA_ACCOUNTS_TEST_HOME = env.HOME
  env.PATH = [root, path.join(env.SystemRoot, 'System32')].join(';')
  fs.writeFileSync(path.join(root, 'codex.cmd'), '@echo off\r\n"' + process.execPath + '" "' + __filename + '" fixture %*\r\n')
  const result = spawnSync(require('electron'), [__filename, path.resolve(process.argv[2] || 'out')], {
    env, windowsHide: true, stdio: 'inherit', timeout: 95000
  })
  const resolved = fs.realpathSync(root)
  assert.equal(path.dirname(resolved), fs.realpathSync(os.tmpdir()))
  assert.match(path.basename(resolved), /^wsa-armed-[a-zA-Z0-9]+$/)
  fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 })
  if (result.error) throw result.error
  process.exit(result.status ?? 1)
} else {
  const { app } = require('electron')
  const profile = process.env.WSA_USER_DATA
  assert.equal(profile, path.join(process.env.HOME, '..', 'WSA_USER_DATA'))
  app.setPath('userData', profile)
  app.setPath('home', process.env.HOME)
  const cwd = path.join(process.env.HOME, 'fixture')
  fs.mkdirSync(cwd)
  const save = (name, value) => fs.writeFileSync(file(name + '.json'), JSON.stringify(value))
  const inSeconds = s => Math.floor(Date.now() / 1000) + s
  const configDir = path.join(profile, 'accounts', account)
  for (const pane of Object.keys(sessions)) {
    fs.mkdirSync(path.dirname(path.join(configDir, relative(pane))), { recursive: true })
    fs.writeFileSync(path.join(configDir, relative(pane)), JSON.stringify({ type: 'session_meta', payload: { id: sessions[pane], cwd } }) + '\n')
  }
  save('provider', { used: 40, resetsAt: inSeconds(9000) })
  save('accounts', { accounts: [{ id: account, label: 'Work', agent: 'codex' }], active: { codex: account } })
  save('pane-sessions', Object.fromEntries(Object.entries(sessions).map(([id, sessionId]) =>
    [id, { agent: 'codex', cwd, sessionId, configDir, updatedAt: Date.now() }])))
  save('state', { activeWorkspaceId: 'w', workspaces: [{ id: 'w', name: 'Test', path: cwd, tasks: [],
    panes: Object.keys(sessions).map(id => ({ id, agent: 'codex', accountId: account })) }] })
  app.once('browser-window-created', (_, win) => {
    win.show = () => {}
    const wc = win.webContents
    const js = code => wc.executeJavaScript(code, true)
    const until = async (check, reason) => {
      for (let i = 0; i < 200; i++) {
        if (await check()) return
        await wait(100)
      }
      throw Error(reason)
    }
    // Cards are in the order in which the panes reported their limit.
    const card = i => js(`document.querySelectorAll('.ac-card--limit')[${i}]?.innerText ?? ''`)
    const press = (i, text) => js(`Array.from(document.querySelectorAll('.ac-card--limit')[${i}].querySelectorAll('button')).find(b=>b.innerText.trim()===${JSON.stringify(text)}).click()`)
    const messages = pane => lines('messages').filter(l => l.startsWith(pane + ' '))
    const continued = pane => messages(pane).filter(l => l.includes('continue'))
    wc.once('did-finish-load', async () => {
      try {
        await until(() => lines('starts').length === 2, 'both panes started')
        await wait(2500)
        const first = inSeconds(14)
        save('provider', { used: 100, resetsAt: first })
        await js('window.api.pty.write("p","build it\\r")')
        await until(async () => (await card(0)).includes('Resets'), 'first limit')
        await js('window.api.pty.write("q","test it\\r")')
        await until(async () => (await card(1)).includes('Resets'), 'second limit')
        await wait(1700) // both terminals settle to idle
        await press(0, 'Resume when ready')
        await press(1, 'Resume when ready')
        // The provider answers after that reset, but another window is used up until later.
        const second = first + 9
        save('provider', { used: 100, resetsAt: second })
        // The user goes on typing in the second pane, without sending it.
        await js('window.api.pty.write("q","my draft")')
        const before = lines('reads').length
        assert((await card(0)).includes('continues automatically once the limits are free'), await card(0))
        await until(() => Date.now() > first * 1000 && lines('reads').length > before, 'a reading after the reset')
        await until(async () => (await card(0)).includes('Resets'), 'it waits for the later reset now')
        await wait(1500)
        assert.deepEqual([continued('p'), continued('q')], [[], []], 'the reset time alone, or a used-up reading, sends nothing')
        console.log('PASS nothing sent at the reset time while the provider still reports 100%')
        save('provider', { used: 3, resetsAt: inSeconds(18000) })
        await until(() => continued('p').length, 'continue in the first pane')
        const at = Number(continued('p')[0].split(' ')[1])
        const fresh = lines('reads').map(l => l.split(' ').map(Number)).find(([, used]) => used === 3)
        assert(fresh && at > fresh[0] && at >= second * 1000, 'only after a reading that shows room, past the second reset')
        await until(async () => (await card(0)).includes('Not continued: this terminal got new input'), 'the second pane explains itself')
        await wait(3000)
        assert.equal(continued('p').length, 1)
        assert.equal(messages('p').length, 2)
        assert.equal(messages('q').length, 1, 'the draft was neither sent nor extended')
        assert.equal(lines('starts').length, 2)
        console.log('PASS continued exactly once after a fresh free reading; a pane with a new draft was left alone')
        win.close()
      } catch (error) {
        console.error(error, lines('messages'), lines('reads'), await js('document.querySelector(".ac-stack")?.innerText'))
        process.exitCode = 1
        win.once('closed', () => app.exit(1))
        win.close()
      }
    })
  })
  require(path.join(process.argv[2], 'main', 'index.js'))
}

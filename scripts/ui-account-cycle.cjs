/** Windows integration test. Real Electron, PTY, session copy and IPC with an isolated fake Codex executable. */
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const { setTimeout: wait } = require('node:timers/promises')

const sessionId = '11111111-1111-4111-8111-111111111111'
const relative = path.join('sessions', '2026', '12', '15', 'rollout-test-' + sessionId + '.jsonl')
const ids = ['aaaaaaaa', 'bbbbbbbb', 'cccccccc']
if (process.argv[2] === 'fixture') {
  const home = process.env.CODEX_HOME
  const id = path.basename(home)
  const log = name => fs.appendFileSync(path.join(process.env.WSA_USER_DATA, name), id + '\n')
  if (process.argv[3] === 'app-server') {
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const req = JSON.parse(line)
      if (req.method === 'initialized') return
      if (req.method === 'initialize') return console.log(JSON.stringify({id:req.id,result:{}}))
      if (req.method !== 'account/rateLimits/read') process.exit(3)
      log('reads')
      const usedPercent = (ids.indexOf(id) + 1) * 20
      console.log(JSON.stringify({id:req.id,result:{rateLimits:{limitId:'codex',primary:{usedPercent, windowDurationMins:300}}}}))
    })
  } else {
    assert(process.argv.includes('resume') && process.argv.includes(sessionId))
    const file = path.join(home, relative)
    assert(fs.existsSync(file))
    log('starts')
    const limit = '■ Your workspace is out of credits. Ask your workspace owner to refill in order to continue.'
    const event = payload => fs.appendFileSync(file, JSON.stringify({timestamp:new Date().toISOString(),type:'event_msg',payload})+'\n')
    const fail = () => event({type:'task_complete',turn_id:id,error:{codex_error_info:'usage_limit_exceeded',message:limit}})
    const working = () => event({type:'token_count',rate_limits:{primary:{used_percent:46}}})
    console.log(limit)
    console.log('› Ask Codex to do anything')
    if (id === ids[2]) {
      assert(!process.argv.includes('continue'))
      process.stdin.once('data', () => {
        event({type:'task_started',turn_id:id})
        working()
        console.log('\r\n' + limit + '\r\nWorking on fixture')
        log('redraw')
        setTimeout(() => {
          console.log('\r\n' + limit)
          setTimeout(fail, 650)
        }, 4500)
      })
    } else {
      assert.equal(process.argv.filter(a => a === 'continue').length, 1)
      log('prompts')
      console.log('› continue')
      event({type:'task_started',turn_id:id})
      event({type:'item_completed',item:{type:'UserMessage',content:[{type:'text',text:'continue'}]}})
      if (id === ids[0]) fail()
      else {
        working()
        setTimeout(() => console.log(limit + '\r\nStill working'), 1200)
      }
      console.log(id === ids[0] ? limit : 'Working on fixture')
    }
    setInterval(() => {}, 5000)
  }
} else if (!process.versions.electron) {
  if (process.platform !== 'win32') process.exit(0)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wsa-cycle-'))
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
  assert.match(path.basename(resolved), /^wsa-cycle-[a-zA-Z0-9]+$/)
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
  const save = (name, value) => fs.writeFileSync(path.join(profile,name+'.json'), JSON.stringify(value))
  const lines = name => fs.existsSync(path.join(profile,name)) ? fs.readFileSync(path.join(profile,name),'utf8').trim().split('\n') : []
  const configDir = path.join(profile,'accounts',ids[2])
  const source = path.join(configDir,relative)
  fs.mkdirSync(path.dirname(source),{recursive:true})
  fs.writeFileSync(source,JSON.stringify({type:'session_meta',payload:{id:sessionId,cwd}})+'\n')
  save('accounts',{accounts:ids.map(id=>({id,label:id,agent:'codex'})),active:{codex:ids[2]}})
  save('pane-sessions',{p:{agent:'codex',cwd,sessionId,configDir,updatedAt:Date.now()}})
  const pane = {id:'p',agent:'codex',accountId:ids[2],fallback:{order:ids,automatic:true}}
  save('state',{activeWorkspaceId:'w', workspaces:[{id:'w',name:'Test',path:cwd,panes:[pane],tasks:[]}]})
  app.once('browser-window-created', (_,win)=>{
    win.show=()=>{}
    const wc=win.webContents
    const js=code=>wc.executeJavaScript(code,true)
    const until=async (check, reason)=>{
      for(let i=0;i<150;i++) {
        if(await check()) return
        await wait(150)
      }
      throw Error(reason)
    }
    wc.once('did-finish-load',async()=>{
      try {
        await until(()=>lines('starts').length,'first launch')
        await wait(1600)
        assert.deepEqual(lines('starts'),[ids[2]],'old errors must not trigger a switch')
        await js('window.api.pty.write("p","fixture\\r")')
        await until(()=>lines('redraw').length,'running turn')
        await wait(3500)
        assert.deepEqual(lines('starts'),[ids[2]],'a repaint during an active turn must not restart it')
        console.log('PASS historical credit error redrawn during an active turn at 46% usage')
        await until(()=>lines('prompts').length===2,'both continuations')
        await until(()=>js('document.querySelector(".pane__account")?.textContent==="bbbbbbbb"'),'account display')
        assert.deepEqual(lines('starts'),[ids[2],ids[0],ids[1]])
        assert.deepEqual(lines('prompts'),ids.slice(0,2))
        console.log('PASS old errors ignored, two consecutive limits, same session, exactly one continue per account')
        await js('document.querySelector(".topbar__tasks[title^=Quota]").click()')
        await until(()=>js('document.querySelector(".qt-codex-accounts")?.innerText.includes("from Codex account")'),'live quota')
        for(const [i,id] of ids.entries()){
          const text=await js('document.querySelector(\'.qt-group[aria-label="Codex account '+id+'"]\').innerText')
          assert(text.includes((100-(i+1)*20)+'% left'),text)
        }
        const advance = async (ms, focus = false) => {
          const initial=lines('reads').length
          await js('window.testOffset=(window.testOffset||0)+'+ms+';window.testClock??=Date.now;Date.now=()=>window.testClock()+window.testOffset;void 0')
          if (focus) await js('window.dispatchEvent(new Event("focus"))')
          await until(()=>lines('reads').length>=initial+4,'automatic recheck after '+ms)
          await wait(600)
        }
        await advance(61000)
        await advance(23*3600000,true)
        await js('Array.from(document.querySelectorAll(".modes__btn")).find(b=>b.innerText.trim()==="Code").click()')
        await until(()=>js('!document.querySelector(".qt-view")'),'leaving Quota')
        await advance(301000)
        console.log('PASS live usage per profile, one minute, wake after 23 hours, and five minutes in Code')
        assert.deepEqual(lines('starts'),[ids[2],ids[0],ids[1]])
        win.close()
      } catch(error) {
        console.error(error, lines('starts'), lines('prompts'), lines('reads'), await js('document.body.innerText.slice(-500)'))
        process.exitCode = 1
        win.once('closed', () => app.exit(1))
        win.close()
      }
    })
  })
  require(path.join(process.argv[2],'main','index.js'))
}

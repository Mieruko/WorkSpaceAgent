// node scripts/ui-features.cjs OUT gallery FOLDER
// The same IPC fixtures work with 9680150. Record all failures before returning a nonzero exit code.
const fs = require('node:fs')
const path = require('node:path')
const { once } = require('node:events')
const http = require('node:http')
const assert = require('node:assert/strict')

function audit() {
  const issues = new Set()
  const label = el => el.tagName.toLowerCase() + '.' + [...el.classList].join('.') + ' ' + (el.title || el.innerText || '').trim().slice(0, 42)
  const visible = el => el.checkVisibility({ visibilityProperty: true, contentVisibilityAuto: true })
  if (document.documentElement.scrollWidth > innerWidth || document.body.scrollWidth > innerWidth) issues.add('page overflow')
  for (const el of document.querySelectorAll('button, [role=button], a[href], input, textarea, select, summary, [tabindex="0"]')) {
    if (!visible(el) || el.matches('.xterm-helper-textarea')) continue
    if (el.matches('button,[role=button]')) {
      const refs = (el.getAttribute('aria-labelledby') || '').split(/\s+/)
      const name = refs.some(id => document.getElementById(id)?.textContent.trim()) || el.getAttribute('aria-label')?.trim()
        || el.title?.trim() || el.innerText.trim() || el.querySelector('img[alt]')?.alt.trim()
      if (!name) issues.add('unnamed ' + label(el))
    }
    // The canvas alternative is intentionally hidden until it receives keyboard focus.
    if (el.closest('.sr-only')) continue
    const r = el.getBoundingClientRect()
    if (!r.width || !r.height) issues.add('zero size ' + label(el))
    // Controls in scrollable content may be below the fold. Check that scrolling can bring them into view.
    for (const axis of ['X', 'Y']) {
      const horizontal = axis === 'X'
      const start = horizontal ? 'left' : 'top'
      const end = horizontal ? 'right' : 'bottom'
      const limit = horizontal ? innerWidth : innerHeight
      let lo = r[start], hi = r[end]
      for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
        if (p.matches(':modal') || getComputedStyle(p).position === 'fixed') break
        const overflow = getComputedStyle(p)['overflow' + axis]
        if (overflow === 'visible') continue
        const rect = p.getBoundingClientRect()
        if (/auto|scroll/.test(overflow)) {
          const offset = horizontal ? p.scrollLeft : p.scrollTop
          const range = horizontal ? p.scrollWidth - p.clientWidth : p.scrollHeight - p.clientHeight
          lo += offset
          hi -= range - offset
        }
        if (lo < rect[start] - 1 || hi > rect[end] + 1) {
          issues.add('clipped ' + axis + ' ' + label(el) + ' in ' + p.className)
          break
        }
      }
      if (lo < -1 || hi > limit + 1) issues.add('outside ' + axis + ' ' + label(el))
    }
  }
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
  while (walker.nextNode()) {
    const node = walker.currentNode
    const el = node.parentElement
    if (!node.data.trim() || !(el instanceof HTMLElement) || el.closest('option,script,style,.sr-only,.kb-sr-only') || !visible(el)) continue
    const r = el.getBoundingClientRect()
    if (r.height && r.width <= 1) issues.add('zero width ' + label(el))
  }
  return [...issues]
}

module.exports = ({ stub, workspaces }) => {
  const [ws] = workspaces
  for (const project of workspaces) project.path = 'C:/Sample/' + project.id
  stub('browser:load', () => ({ workspaces: {} }))
  stub('tasks:worktreeSupport', () => ({ usable: true }))
  const now = Date.now()
  const long = 'Đối chiếu kết quả kiểm thử và bản bàn giao cho nhóm phát triển ứng dụng tiếng Việt trên nhiều nền tảng'
  let state = 'normal'
  const title = text => state === 'long' ? long : text
  const empty = () => state === 'empty'
  const names = ['Lead', 'Pike', 'Quill', 'Vega']
  const members = names.map((name, i) => ({ paneId: 'p' + i, name, role: i ? 'builder' : 'coordinator', agent: 'codex' }))
  stub('store:load', () => {
    ws.name = title('Sample')
    ws.panes = empty() ? [] : members.map(({ paneId: id, agent }) => ({ id, agent, accountId: 'studio' }))
    ws.tasks = empty() ? [] : ['todo', 'todo', 'review', 'done'].map((status, i) => ({
      id: 'task' + i, title: title(['Cập nhật tài liệu', 'Tối ưu tìm kiếm', 'Kiểm tra bộ lọc', 'Đồng bộ dữ liệu'][i]),
      description: 'Kiểm tra các trường hợp biên và ghi lại kết quả.', status, createdAt: now, updatedAt: now,
      ...(state === 'missing' && i === 0 && { paneId: 'removed' }),
      ...(state === 'error' && i === 0 && { runError: 'Could not send task. The terminal is offline.' }),
      ...(state === 'error' && i === 2 && { verification: { status: 'failed', checkedAt: now, results: [] } }),
      ...(i === 2 && { isolated: true, worktree: { path: ws.path + '/job', branch: 'wsa/filter', repositoryPath: ws.path,
        baseBranch: 'main', baseCommit: 'a'.repeat(40) }, checkCommands: ['npm test'], checklist: [{ id: 'check', text: 'Lọc theo tên', done: true }] })
    }))
    return { workspaces, activeWorkspaceId: ws.id }
  })
  stub('pty:create', (e, p) => {
    e.sender.send('pty:status', p.id, ['working', 'waiting', 'idle', 'working'][+p.id[1]])
    e.sender.send('pty:data', p.id, '$ npm test\r\n  ✓ Bộ lọc dự án\r\n  ✓ Tìm kiếm theo tên\r\n')
    return p.accountId
  })
  const held = []
  function delayWhileLoading(read) {
    return () => state === 'loading' ? new Promise(resolve => held.push(() => resolve(read()))) : read()
  }
  const profiles = () => empty() ? [] : ['studio', 'local'].map((id, i) => ({ id, label: i ? 'Local' : title('Studio'), agent: 'codex', dir: ws.path }))
  let accountsOffline = false
  const accounts = () => Object.fromEntries(['codex', 'claude', 'antigravity'].map(agent =>
      [agent, { agent, supported: true, accounts: agent === 'codex' ? profiles() : [], activeId: 'studio' }]))
  stub('accounts:list', delayWhileLoading(() => {
    if (accountsOffline) throw Error('Error: Account list offline')
    return accounts()
  }))
  stub('quota:read', delayWhileLoading(() => {
    if (state === 'error') throw Error('Usage offline')
    const readings = profiles().map((account, i) => ({ account, agent: 'codex', source: 'codex-log', observedAt: now,
      stale: false, rejected: false, fiveHour: { usedPercent: 38, resetsAt: now + 3600000 }, weekly: { usedPercent: i ? 100 : 62, resetsAt: now + 86400000 } }))
    const unknown = agent => ({ agent, source: 'unknown', fiveHour: null, weekly: null })
    return { codex: readings[0] || unknown('codex'), codexAccounts: readings, claude: unknown('claude'), antigravity: unknown('antigravity') }
  }))
  const routine = { id: 'job', name: 'Atlas', workspaceId: ws.id, enabled: false, cwd: ws.path, createdAt: now,
    nextRunAt: null, schedule: { kind: 'daily', time: '13:00' }, color: 'idle', agent: 'codex', prompt: 'Kiểm tra tài liệu' }
  const run = { id: 'daily', routineId: 'job', status: 'succeeded', reviewed: true, taskAdded: true, trigger: 'schedule', exitCode: 0,
    summary: 'Đã kiểm tra tài liệu.', output: 'Passed', outputBytes: 6, startedAt: now - 900000, finishedAt: now - 800000 }
  const orphan = { ...run, id: 'orphan', routineId: 'deleted', taskWorkspaceId: 'removed',
    taskTitle: 'Kiểm tra tài liệu', taskAdded: false, reviewed: false }
  stub('routines:list', delayWhileLoading(() => ({
    routines: empty() ? [] : [{ ...routine, title: title('Kiểm tra tài liệu') }],
    runs: empty() ? [] : state === 'missing' ? [run, orphan] : [run],
    availability: { codex: true }
  })))
  stub('routines:getRun', delayWhileLoading(() => run))
  stub('routines:save', () => { throw Error('Could not save routine. Folder unavailable.') })
  const job = { id: 'job', swarmId: 'room', spec: 'Kiểm tra bộ lọc dự án', acceptance: ['Lọc theo tên', 'Giữ lựa chọn'],
    files: ['src'], checks: ['npm test'], dependsOn: [], agent: 'codex', execution: 'delegated', assignee: 'Pike', reviewer: 'Quill',
    status: 'awaiting_lead', version: 3, createdAt: now, updatedAt: now, createdBy: 'Lead', attempts: 1,
    checkResult: { passed: true, output: 'Passed', revision: 'rev-1' },
    evidence: { revision: 'rev-1', changed: 'src', checked: 'npm test', limitations: '', complete: true, report: 'Đã kiểm tra bộ lọc.' } }
  stub('swarm:list', () => ({ swarms: [{ id: 'room', workspaceId: ws.id, root: ws.path, mission: title('Nâng cấp tìm kiếm'),
    boardSlug: 'architecture', status: 'running', createdAt: now, members }],
    members: members.map(({ paneId, name }, i) => ({ swarmId: 'room', paneId, name, pending: 0,
      activity: ['working', 'approval', 'idle', 'working'][i] })),
    messages: empty() ? [] : [{ id: 'msg', swarmId: 'room', from: 'Pike', to: 'Lead', at: now, delivered: true, text: title('Đã cập nhật bộ lọc.') }],
    tasks: empty() ? [] : [{ ...job, title: title('Bộ lọc dự án') }] }))
  stub('swarm:inspectTask', () => ({ evidence: { version: 3, revision: 'rev-1', evidenceCurrent: true, checksCurrent: true, reviewCurrent: false } }))
  const patch = '@@ -1 +1 @@\n-old\n+new'
  const changes = () => {
    if (state === 'error') throw Error('Could not read changes')
    return { revision: 'rev-1', source: 'worktree', base: 'a'.repeat(40), head: 'a'.repeat(40),
      files: [{ path: 'src/filter.ts', status: 'modified', added: 1, removed: 1 }], omitted: 0 }
  }
  stub('tasks:review', delayWhileLoading(() => {
    if (state === 'error') return changes()
    return { diff: patch, revision: 'rev-1', stat: '1 file changed' }
  }))
  stub('tasks:changes', delayWhileLoading(changes))
  stub('tasks:fileDiff', () => ({ path: 'src/filter.ts', patch }))
  const notes = () => ['architecture', 'search', 'filters', 'release'].map((slug, i, list) => ({
    slug, title: i ? ['','Tìm kiếm','Bộ lọc','Phát hành'][i] : title('Kiến trúc ứng dụng'), tags: ['sample'], kind: 'note',
    links: [list[(i + 1) % list.length]], updatedAt: now - i * 60000, size: 32, body: 'Tài liệu về bộ lọc và [[search]].'
  }))
  stub('memory:graph', () => {
    const nodes = empty() ? [] : notes()
    return { nodes, edges: nodes.map(n => ({ from: n.slug, to: n.links[0] })) }
  })
  stub('memory:list', delayWhileLoading(() => {
    if (listError) throw Error('Could not read notes')
    return empty() || emptyList ? [] : notes()
  }))
  let listError = false, readError = false, emptyList = false, searchError = false
  stub('memory:search', () => {
    if (searchError) throw Error('Search offline')
    return [{ ...notes()[1], snippet: 'Tìm kiếm theo tên' }]
  })
  stub('memory:read', (_, root, slug) => {
    if (readError) throw Error('Could not read note')
    return state === 'missing' ? null : notes().find(n => n.slug === slug)
  })
  stub('memory:backlinks', () => [])
  stub('swarm:skills', () => [])

  async function gallery({ wc, js, init, click, mode, top, until, size, fill }, origin) {
    const folder = process.argv[4]
    assert(folder, 'Provide a gallery folder')
    const report = { pictures: {}, skipped: [] }
    const waitForSample = async () => {
      await until('q(".br-tab--active")?.innerText.includes("Sample") && !q(".br-progress")')
      const body = await js(`q('webview').executeJavaScript(\`
        new Promise(resolve => {
          const painted = () => document.fonts.ready.then(() =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve(document.body.innerText))))
          if (document.readyState === 'complete') painted()
          else addEventListener('load', painted, { once: true })
        })
      \`)`)
      assert.match(body, /Bộ lọc dự án/)
    }
    // Verify the composited PNG too. A loaded guest can lose its surface on resize.
    const guestPainted = async file => {
      const image = require('electron').nativeImage.createFromPath(file)
      const rect = await js(`(() => {
        const r = q('.br-viewport').getBoundingClientRect()
        return { x: Math.ceil(r.x) + 5, y: Math.ceil(r.y) + 5, width: Math.floor(r.width) - 10, height: Math.floor(r.height) - 10 }
      })()`)
      const pixels = image.crop(rect).toBitmap()
      let dark = 0, text = 0
      for (let i = 0; i < pixels.length; i += 4) {
        if (pixels[i] < 45 && pixels[i + 1] < 45 && pixels[i + 2] < 45) dark++
        if (pixels[i + 1] > 145) text++
      }
      return dark > rect.width * rect.height / 2 && text > 25
    }
    const snap = async screen => {
      const name = screen + '-' + state
      const browser = screen.endsWith('-browser')
      if (browser) {
        if (state === 'error') await until('q(".br-error")')
        else if (state === 'loading') await until('q(".br-progress")')
        else await waitForSample()
      }
      for (const [w, h] of [[900, 600], [1366, 768], [1920, 1080]]) {
        const showError = name === 'routines-error'
        if (showError) {
          await size(w, h)
          await js('q(".rt-dialog [role=alert]").scrollIntoView({ block: "center" })')
          await until('q(".rt-dialog [role=alert]").getBoundingClientRect().bottom <= innerHeight')
        }
        await size(w, h, name)
        const file = name + '-' + w + 'x' + h + '.png'
        const issues = await js('(' + audit + ')()')
        if (browser) {
          const target = path.join(folder, file)
          for (let retry = 0; !await guestPainted(target); retry++) {
            if (retry === 3) {
              issues.push('guest page was not painted')
              break
            }
            await size(w, h, name)
          }
        }
        // Also check Chromium's computed accessible names (including aria-hidden descendants).
        const { nodes } = await wc.debugger.sendCommand('Accessibility.getFullAXTree')
        for (const node of nodes) {
          if (!node.ignored && node.role?.value === 'button' && !node.name?.value.trim()) {
            issues.push('unnamed button in accessibility tree #' + node.backendDOMNodeId)
          }
        }
        report.pictures[file] = issues
      }
    }
    const overview = await js('!!q(".fleet[aria-haspopup]")')
    if (!overview) report.skipped.push('bell list', 'overview')
    for (const variant of ['normal', 'long', 'empty', 'loading', 'error', 'missing']) {
      console.log('Gallery', variant)
      state = variant
      readError = false
      listError = accountsOffline = state === 'error'
      if (state !== 'normal') {
        const ready = once(wc, 'did-finish-load')
        wc.reload()
        await ready
        await init()
        await until('q(".modes__btn")')
      }
      const full = ['normal', 'long', 'empty'].includes(state)
      if (full) {
        if (!empty()) await until('all(".pane").length === 4')
        await snap('code')
        if (overview && !empty()) {
          // One armed pane still before its reset, and one of another account past it whose limits cannot be read.
          for (const [i, resetsIn, accountId] of [[2, 3600000, 'local'], [0, 1500, 'studio']]) {
            wc.send('accounts:limit', { paneId: 'p' + i, waitId: 'w' + i, agent: 'codex', accountId, message: 'limit', at: Date.now(), resetsAt: Date.now() + resetsIn })
            await click('.ac-card--limit .ac-btn', 'Resume when ready')
          }
          await until('q(".ac-stack").innerText.includes("Next check in")')
          await snap('limit-armed')
          await js('all(".ac-card--limit [title=Dismiss]").forEach(b => b.click())')
          await until('!q(".ac-card--limit")')
        }
        if (state === 'normal' || state === 'long') {
          await click('.tree__twisty')
          await snap('code-collapsed')
          await click('.tree__twisty')
        }
      }
      if (state !== 'missing') {
        // Dismiss the startup notification so it does not cover unrelated error screens.
        const dismissNotices = async () => {
          await js('all(".ac-card--notice [title=Dismiss]").forEach(b => b.click())')
          await until('!q(".ac-card--notice")')
        }
        if (state === 'error') await dismissNotices()
        await click('[title="Show browser preview"]')
        const navigate = async route => {
          await fill('.br-url__input', origin + '/' + route)
          await js('q(".br-url").requestSubmit()')
        }
        if (state === 'loading') {
          // Keep the last fully painted page visible during a pending navigation.
          await navigate('normal')
          await waitForSample()
        }
        await navigate(state)
        await snap('code-browser')
        await click('[title="Close preview"]')
        if (overview) {
          await click('.fleet')
          await snap('bell')
          await click('.ov-pop header button')
          await snap('overview')
        }
        await click('.account-chip')
        if (overview && accountsOffline) {
          await until('q(".ac-modal [role=alert]")')
          assert.equal(await js('q(".ac-modal [role=alert]").innerText.trim()'), 'Could not load accounts. Account list offline Retry')
        }
        await snap('accounts')
        await click('.ac-modal [title="Close (Esc)"]')
        if (state === 'error') {
          accountsOffline = false
          await dismissNotices()
        }
        await top('Quota')
        await snap('quota')
        if (state === 'normal') {
          await click('[title="Show browser preview"]')
          await snap('quota-browser')
          await click('[title="Close preview"]')
        }
        await top('Tasks')
        if (state !== 'loading') await snap('tasks')
        if (state === 'normal') {
          await click('[title="Show browser preview"]')
          await snap('tasks-browser')
          await click('[title="Close preview"]')
        }
        if (!empty()) {
          await click('.kb-card button', 'Review changes & checks')
          await snap('review')
          await click('.kb-review-dialog button', 'Close')
        }
      }
      if (state === 'missing') {
        if (overview) {
          await click('.fleet')
          // The usage window resets between displaying a row and following its link.
          const expire = async panel => {
            await until('q("' + panel + ' [data-kind=quota]")')
            await js(`(() => {
              const clock = Date.now
              try {
                Date.now = () => clock() + 2 * 86400000
                q('${panel} [data-kind=quota]').click()
              } finally { Date.now = clock }
            })()`)
            await until('q("' + panel + ' [role=alert]")')
          }
          await expire('.ov-pop')
          await snap('bell')
          await click('.ov-pop header button')
          await expire('.ov-page')
          await snap('overview')
          await click('.ov-page [data-kind=quota]')
          await until('q(".ac-modal [data-account=local]")')
          const next = accounts()
          next.codex.accounts.pop()
          wc.send('accounts:changed', next)
          await until('q(".ac-modal [role=alert]")')
          await snap('accounts')
          await click('.ac-modal [title="Close (Esc)"]')
        } else report.skipped.push('account arrival from overview')
        await top('Tasks')
        await until('q(".kb-pane-removed")')
        await snap('tasks')
      }
      await top('Memory')
      if (full && !empty()) await until('q(".mem-doc")')
      if (state === 'error') {
        await until('q(".mem-error")')
        assert(!await js('!!q(".ac-card--notice")'))
      }
      if (state === 'missing' && overview) await until('q(".mem-empty")?.innerText.includes("no longer available")')
      await snap('memory')
      if (state === 'error') {
        listError = false
        readError = true
        await top('Tasks')
        await top('Memory')
        await until('q(".mem-error")?.innerText.includes("Could not read note")')
        await snap('memory-read')
        if (overview) {
          assert(!await js('document.body.innerText.includes("There is no note")'))
          readError = false
          await click('.mem-error button', 'Retry')
          await until('q(".mem-doc")')
          readError = true
        }
        emptyList = true
        wc.send('memory:event', { root: ws.path })
        await until('q(".mem-side__foot").innerText.includes("0 notes") && q(".mem-error")')
        if (overview) assert(await js('!!by(".mem-main .mem-error button", "Retry") && !q(".mem-empty__actions")'))
        await snap('memory-read-empty')
        emptyList = false
        readError = false
        if (overview) await click('.mem-error button', 'Retry')
        else wc.send('memory:event', { root: ws.path })
        await until('q(".mem-doc") && q(".mem-side__foot").innerText.includes("4 notes")')
        searchError = true
        await fill('.mem-search input', 'tìm kiếm')
        await until(overview ? 'q(".mem-side [role=alert]")' : 'q(".mem-side__note")')
        if (overview) assert(await js('q(".mem-side [role=alert]")?.innerText.includes("Search offline") && !q(".mem-side").innerText.includes("Nothing matches")'))
        await snap('memory-search')
        searchError = false
        if (overview) {
          await click('.mem-side .mem-error button', 'Retry')
          await until('q(".mem-row")?.innerText.includes("Tìm kiếm") && document.activeElement === q(".mem-search input")')
        }
      }
      for (const release of held.splice(0)) release()
      if (full) {
        if (state === 'normal') {
          await click('[title="Show browser preview"]')
          await snap('memory-browser')
          await click('[title="Close preview"]')
        }
        await click('.mem-switch__opt', 'Map')
        await snap('map')
        if (state === 'normal') {
          await click('[title="Show browser preview"]')
          await snap('map-browser')
          await click('[title="Close preview"]')
        }
        await mode('Swarm')
        await until('q("#sw-room-tasks-tab")')
        await snap('swarm')
        await click('#sw-room-tasks-tab')
        await snap('swarm-tasks')
        if (!empty()) {
          await click('.sw-task-item')
          await click('#task-job-evidence')
          await snap('swarm-evidence')
        }
        await click('#sw-room-messages-tab')
        await snap('swarm-messages')
      }
      await mode('Agent')
      if (state === 'error') {
        await click('.rt-card [title=Edit]')
        await click('.rt-dialog [type=submit]')
        await until('q(".rt-dialog [role=alert]")')
      } else if (state === 'missing') {
        if (!await js('!!q(".rt-pending")')) {
          report.skipped.push('pending result from a removed project')
          continue
        }
      } else if (!empty()) {
        await click('.rt-card')
        await until('q(".rt-drawer")')
      }
      await snap('routines')
      for (const release of held.splice(0)) release()
    }
    fs.writeFileSync(path.join(folder, 'checks.json'), JSON.stringify(report, null, 2))
    const failed = Object.values(report.pictures).filter(items => items.length)
    console.log(Object.keys(report.pictures).length, 'pictures. Skipped:', report.skipped)
    assert.equal(failed.length, 0, failed.length + ' pictures have issues. See checks.json')
  }
  return async helpers => {
    const server = http.createServer((req, res) => {
      if (req.url === '/loading') return
      if (req.url === '/error') return res.destroy()
      res.setHeader('Content-Type', 'text/html; charset=utf-8')
      res.end('<title>Sample</title><style>body{font:15px system-ui;max-width:32ch;background:#10141b;color:white;padding:18px}small{color:#59dbef}</style>' +
        '<small>Sample / 04</small><h2>' + title('Kết quả kiểm thử') + '</h2><p>✓ Bộ lọc dự án</p><p>✓ Tìm kiếm theo tên</p>')
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    try {
      await gallery(helpers, 'http://127.0.0.1:' + server.address().port)
    } finally {
      server.close()
      server.closeAllConnections()
    }
  }
}

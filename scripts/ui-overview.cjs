// node scripts/ui-features.cjs out overview — isolated Electron, no live agent or account.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { setTimeout: wait } = require('node:timers/promises')

module.exports = ({ stub, workspaces }) => {
  const [a, b] = workspaces
  const c = { ...b, id: 'Third', name: 'Third', path: path.join(process.env.HOME, 'Third') }
  fs.mkdirSync(c.path)
  workspaces.push(c)
  const now = Date.now()
  for (const ws of workspaces) {
    ws.panes = Array.from({ length: 4 }, (_, i) => ({ id: ws.id + i, agent: 'codex', accountId: ws === b ? 'full' : 'free' }))
  }
  const card = { status: 'review', title: 'Audit dependencies', description: '', createdAt: now, updatedAt: now }
  const source = runId => ({ kind: 'routine', routineId: 'job', runId })
  a.tasks = [
    { ...card, id: 'send', title: 'Publish notes', status: 'todo', delivery: { state: 'unknown', paneId: 'Sample0', attemptId: 'attempt' } },
    { ...card, id: 'temp', title: 'Temporary task', status: 'todo' },
    { ...card, id: 'edit', title: 'Draft only', status: 'todo' },
    { ...card, id: 'one', source: source('first') },
    { ...card, id: 'two', source: source('second') }
  ]
  b.tasks = [{ ...card, id: 'check', title: 'Verify checkout', verification: { status: 'failed', checkedAt: now - 480000, results: [] } }]
  c.tasks = Array.from({ length: 14 }, (_, i) => ({ ...card, id: 'done' + i, status: 'done', title: 'Finished ' + i }))
  const routine = { id: 'job', name: 'Atlas', workspaceId: a.id, title: card.title, enabled: false, cwd: a.path,
    createdAt: now, nextRunAt: null, schedule: { kind: 'daily', time: '13:00' }, color: 'idle', agent: 'codex', prompt: 'Audit' }
  const runs = ['first', 'second'].map((id, i) => ({
    id, routineId: 'job', status: 'succeeded', reviewed: false, taskAdded: true, trigger: 'schedule', exitCode: 0,
    summary: 'Local check', output: '', outputBytes: 0, startedAt: now - (i + 1) * 900000, finishedAt: now - (i + 1) * 800000
  }))
  const snapshot = { routines: [routine], runs, availability: { codex: true } }
  const team = { id: 'team', mission: 'Release checklist', status: 'running', root: c.path, workspaceId: c.id,
    boardSlug: 'release', createdAt: now, members: [{ paneId: 'Third0', name: 'Lead', role: 'coordinator', agent: 'codex' }] }
  const task = { id: 'release', swarmId: 'team', title: 'Release docs', spec: '', acceptance: [], files: [], checks: [],
    dependsOn: [], agent: 'codex', assignee: 'Lead', status: 'awaiting_lead', createdBy: 'Lead', createdAt: now, updatedAt: now, attempts: 1 }
  const profiles = ['free', 'full'].map(id => ({ id, agent: 'codex', label: id === 'full' ? 'Studio' : 'Local', dir: a.path }))
  const readings = profiles.map(account => ({ account, agent: 'codex', source: 'codex-log', observedAt: now, stale: false,
    fiveHour: null, weekly: { usedPercent: account.id === 'full' ? 100 : 20, resetsAt: now + 7200000 }, rejected: false }))
  const calls = []
  stub('store:load', () => ({ workspaces, activeWorkspaceId: a.id }))
  const accounts = (rows = profiles) => Object.fromEntries(['codex', 'claude', 'antigravity'].map(agent =>
    [agent, { agent, supported: true, accounts: agent === 'codex' ? rows : [], activeId: 'free' }]))
  stub('accounts:list', () => accounts())
  stub('quota:read', () => ({ claude: { agent: 'claude', source: 'unknown', fiveHour: null, weekly: null },
    codex: readings[0], codexAccounts: readings }))
  stub('routines:list', () => snapshot)
  stub('routines:getRun', (_, id) => snapshot.runs.find(r => r.id === id))
  stub('swarm:list', () => ({ swarms: [team], messages: [], members: [], tasks: [task] }))
  stub('pty:create', (e, p) => { e.sender.send('pty:status', p.id, p.id === 'Other2' ? 'waiting' : 'idle'); return p.accountId })
  for (const channel of ['pty:submitTask', 'routines:markReviewed', 'routines:markTaskAdded', 'routines:runNow',
    'swarm:send', 'swarm:resume', 'swarm:retryTask', 'swarm:setBudget', 'tasks:merge', 'tasks:verify']) {
    stub(channel, () => { calls.push(channel) })
  }

  return async ({ wc, js, click, top, until, fill, size }) => {
    const key = async key => {
      const code = { Enter: 13, Escape: 27, Tab: 9 }[key]
      for (const type of ['keyDown', 'keyUp']) {
        await wc.debugger.sendCommand('Input.dispatchKeyEvent', {
          type, key, code: key, windowsVirtualKeyCode: code, text: type === 'keyDown' && key === 'Enter' ? '\r' : ''
        })
      }
      await wait(70)
    }
    const ring = async (selector, inset = false) => {
      await js('q(' + JSON.stringify(selector) + ').focus()')
      const style = await js(`(() => {
        const el = q(${JSON.stringify(selector)}), css = getComputedStyle(el)
        let parent = el.parentElement
        while (parent.parentElement && getComputedStyle(parent).backgroundColor === 'rgba(0, 0, 0, 0)') parent = parent.parentElement
        const r = el.getBoundingClientRect(), bounds = el.parentElement.getBoundingClientRect()
        const edge = parseFloat(css.outlineWidth) + parseFloat(css.outlineOffset)
        const fits = r.top - edge >= bounds.top && r.bottom + edge <= bounds.bottom &&
          r.left - edge >= bounds.left && r.right + edge <= bounds.right
        return { fits, focused: el.matches(':focus-visible'), solid: css.outlineStyle === 'solid',
          width: parseFloat(css.outlineWidth), offset: parseFloat(css.outlineOffset),
          color: css.outlineColor, surface: getComputedStyle(parent).backgroundColor }
      })()`)
      const luminance = rgb => rgb.match(/[0-9.]+/g).slice(0, 3)
        .map(v => v / 255).map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
        .reduce((sum, value, i) => sum + value * [0.2126, 0.7152, 0.0722][i], 0)
      const [dark, light] = [style.color, style.surface].map(luminance).sort((a, b) => a - b)
      assert(style.focused && style.solid && style.width >= 2 && (inset ? style.fits : style.offset >= 1) && (light + 0.05) / (dark + 0.05) >= 3,
        selector + ' needs a visible outline: ' + JSON.stringify(style))
    }
    const composing = async (key, selector) => {
      for (const event of [{ isComposing: true }, { keyCode: 229 }]) {
        const init = JSON.stringify({ key, bubbles: true, cancelable: true, ...event })
        await js('document.activeElement.dispatchEvent(new KeyboardEvent("keydown", ' + init + '))')
        await wait(30)
        assert(await js('!!q(' + JSON.stringify(selector) + ')'), selector + ' closed while composing')
      }
    }
    const page = async () => { await click('.fleet'); await click('.ov-pop header button'); await until('q(".ov-page")') }
    const expected = ['task:Sample:send', 'task:Sample:one', 'task:Sample:two', 'pane:Other:Other2', 'task:Other:check', 'quota:codex:full']
    await until('all(".pane").length === 12 && q(".fleet__count")?.innerText === "6"')
    await key('Tab')
    await ring('.la-new')
    await fill('.broadcast__input', 'Kiểm thử tiếng Việt')
    await composing('Enter', '.broadcast__input')
    assert.equal(await js('q(".broadcast__input").value'), 'Kiểm thử tiếng Việt')
    await fill('.broadcast__input', '')
    await js('q(".account-chip").focus()')
    await key('Enter')
    await until('q(".ac-modal")?.contains(document.activeElement)')
    await click('.ac-btn', 'Add account')
    await composing('Escape', '.ac-add')
    await composing('Enter', '.ac-add')
    await ring('.ac-add [type=submit]')
    await js('q(".ac-modal header button").focus()')
    await composing('Escape', '.ac-add')
    await key('Escape')
    await until('!q(".ac-add") && document.activeElement === by(".ac-btn", "Add account")')
    await click('.ac-row [title=Remove]')
    await js('q(".ac-tab").focus()')
    await composing('Escape', '.ac-row__confirm')
    await key('Escape')
    await until('!q(".ac-row__confirm") && document.activeElement === q(".ac-row [title=Remove]")')
    // A name that could not be saved stays open. Escape puts away only that field, wherever the focus is.
    stub('accounts:rename', () => { throw Error('Folder locked') })
    await click('.ac-row [title=Rename]')
    await fill('.ac-input--sm', 'Other name')
    await js('q(".ac-tab").focus()')
    await until('q(".ac-row .ac-error")?.innerText.includes("Folder locked")')
    await key('Escape')
    await until('!q(".ac-input--sm") && document.activeElement === q(".ac-row [title=Rename]")')
    wc.send('accounts:changed', accounts(profiles.slice(1)))
    await until('document.activeElement.dataset.account === "full"')
    wc.send('accounts:changed', accounts([]))
    await until('document.activeElement === by(".ac-btn", "Add account")')
    wc.send('accounts:changed', accounts())
    await key('Escape')
    await until('!q(".ac-modal") && document.activeElement === q(".account-chip")')
    await click('.la-toolbar [aria-haspopup=dialog]:not(.la-caret)')
    await click('.la-save button')
    await composing('Escape', '.la-input')
    await key('Escape')
    await until('!q(".la-input") && document.activeElement === q(".la-save button")')
    await key('Escape')
    await until('!q(".la-menu") && document.activeElement.closest(".la-menu-anchor")')
    await size(900, 600)
    await until('q(".broadcast__input").placeholder.includes("Shift+Enter")')
    await click('[title="Show browser preview"]')
    await until('document.activeElement === q(".br-url__input") && q(".broadcast__input").placeholder === "Prompt…"')
    await composing('Escape', '.br-url__input')
    await key('Escape')
    await until('document.activeElement.title === "Close preview"')
    await key('Escape')
    assert(await js('!!q(".br-panel") && document.activeElement.title === "Close preview"'))
    assert.equal(await js('all(".la-quick button").length'), 2)
    await ring('.la-quick button:first-child', true)
    await ring('.la-quick button:last-child', true)
    await js(`q('.br-panel [title="Close preview"]').focus()`)
    await key('Enter')
    await until('!q(".br-panel") && document.activeElement.title === "Show browser preview"')
    await until('q(".broadcast__input").placeholder.includes("Shift+Enter")')
    for (const [width, height] of [[900, 600], [1366, 768], [1920, 1080]]) {
      await size(width, height)
      await js('q(".fleet").focus()')
      await key('Enter')
      await until('q(".ov-pop")?.contains(document.activeElement)')
      await ring('.ov-pop header button')
      await composing('Escape', '.ov-pop')
      assert.deepEqual(await js('all(".ov-pop .ov-row").map(r => r.dataset.event)'), expected)
      assert.ok(await js('q(".ov-pop").getBoundingClientRect().bottom <= innerHeight && q(".fleet").getBoundingClientRect().right <= innerWidth'))
      await size(width, height, 'bell')
      await key('Escape')
      await until('!q(".ov-pop") && document.activeElement === q(".fleet")')
      await key('Enter')
      await key('Enter')
      await until('document.activeElement === q(".ov-filters input")')
      assert.deepEqual(await js('all(".ov-page .ov-row").slice(0,6).map(r => r.dataset.event)'), expected)
      assert.ok(await js('q(".ov-active").innerText.includes("Waiting for Lead") && q(".ov-page").scrollWidth <= q(".ov-page").clientWidth'))
      await size(width, height, 'overview')
      await composing('Escape', '.ov-page')
      await key('Escape')
      await until('!q(".ov-page") && document.activeElement === q(".fleet")')
    }
    await page()
    await js('q(".ov-page [data-kind=input]").focus()')
    wc.send('pty:status', 'Other2', 'idle')
    await until('!q(".ov-page [data-kind=input]") && document.activeElement === q(".ov-filters input")')
    await click('.fleet')
    await key('Escape')
    await until('!q(".ov-pop") && !!q(".ov-page") && document.activeElement === q(".fleet")')
    await key('Escape')
    await until('!q(".ov-page") && document.activeElement === q(".fleet")')
    wc.send('pty:status', 'Other2', 'waiting')
    await until('q(".fleet__count").innerText === "6"')
    await click('.fleet')
    await js('q(".ov-pop [data-kind=input]").focus()')
    wc.send('pty:status', 'Other2', 'idle')
    await until('!q(".ov-pop [data-kind=input]") && document.activeElement === q(".ov-pop [data-kind=check]")')
    wc.send('pty:status', 'Other2', 'waiting')
    await until('q(".ov-pop [data-kind=input]")')
    await js('document.body.dispatchEvent(new PointerEvent("pointerdown",{bubbles:true}))')
    await until('!q(".ov-pop")')
    await top('Tasks')
    await js(`(() => {
      q('[data-task=temp] [title=Delete]').focus()
      const original = window.confirm
      window.confirm = text => { window.confirm = original; return text.includes('Temporary task') }
    })()`)
    await key('Enter')
    await until('!q("[data-task=temp]") && document.activeElement === q("[data-task=edit]")')
    for (const button of ['[aria-label="Move task"]', '.kb-send-button']) {
      const selector = JSON.stringify('[data-task="edit"] ' + button)
      await js('q(' + selector + ').focus()')
      await key('Enter')
      await until('q(' + selector + ').ariaExpanded === "true"')
      await key('Escape')
      await until('document.activeElement === q(' + selector + ') && document.activeElement.ariaExpanded === "false"')
    }
    await fill('[aria-label="New task title"]', 'Đề xuất mới')
    await composing('Enter', '.kb-add-form')
    await ring('.kb-add-form [type=submit]')
    await click('[data-task="edit"] [title="Edit"]')
    await fill('[aria-label="Task title"]', 'Chưa lưu')
    await page()
    await key('Escape')
    await until('q(".kb-edit-form") && document.activeElement === q(".fleet")')
    assert.equal(await js('q(".kb-edit-form input").value'), 'Chưa lưu')
    await page()
    await fill('.ov-filters input', 'audit')
    await fill('.ov-filters [aria-label=Project]', 'Sample')
    await fill('.ov-filters [aria-label=Type]', 'review')
    await until('all(".ov-page .ov-row").length === 2')
    await click('[data-event="task:Sample:two"]')
    await until('q("[data-task=two] dialog[open]")')
    await key('Escape')
    await until('!q("dialog[open]")')
    assert.deepEqual(await js('all(".kb-add-form input, .kb-edit-form input").map(i => i.value).filter(v => v.includes("Đề") || v.includes("Chưa"))'), ['Đề xuất mới', 'Chưa lưu'])
    await page()
    assert.deepEqual(await js('all(".ov-filters input,.ov-filters select").map(e => e.value)'), ['audit', 'Sample', 'review'])
    await click('.ov-filters button')
    // From the page, closing the account panel returns to the row, so Escape still leaves the page.
    await js('q(".ov-page [data-kind=quota]").focus()')
    await key('Enter')
    await until('document.activeElement.dataset.account === "full"')
    await key('Escape')
    await until('!q(".ac-modal") && document.activeElement.dataset.kind === "quota"')
    await js('q(".ov-page .ov-scroll").scrollTop=230')
    await click('[data-event="task:Sample:send"]')
    await until('document.activeElement.dataset.task === "send"')
    await page()
    assert.equal(await js('q(".ov-page .ov-scroll").scrollTop'), 230)
    await click('[data-kind=input]')
    await until('q(".topbar__title").innerText === "Other" && q(".pane--focused .pane__index")?.innerText === "3"')
    // The terminal takes the focus one frame later, which a hidden window may draw late. That would close the bell list.
    await js('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))')
    await until('document.activeElement.closest(".pane--focused")')
    wc.send('pty:status', 'Other2', 'idle')
    await until('q(".fleet__count").innerText === "5"')
    await click('.fleet')
    await click('[data-kind=quota]')
    await until('document.activeElement.dataset.account === "full"')
    await key('Escape')
    await until('!q(".ac-modal") && document.activeElement === q(".fleet")')
    await click('.fleet')
    await click('[data-kind=check]')
    await until('q("[data-task=check] dialog[open]")')
    await key('Escape')
    await page()
    await click('[data-event="swarm:team:release"]')
    await until('q(".topbar__title").innerText === "Third" && q(".modes__btn--active").innerText === "Swarm"')
    await until('q(".sw-task-detail h2")?.innerText === "Release docs"')
    // A question is listed although its chat was never opened, and goes away once the user has answered.
    const message = { id: 'ask', swarmId: 'team', from: 'Lead', to: 'user', text: 'QUESTION: release today', at: Date.now(), delivered: true }
    const say = message => wc.send('swarm:event', { type: 'message', message })
    say(message)
    await until('q(".fleet__count").innerText === "6"')
    // Long threads open at the end; the question itself must be shown and focused.
    for (let i = 0; i < 30; i++) say({ ...message, id: 'later' + i, text: 'Progress ' + i + '\n\nStill working.' })
    await click('.fleet')
    await click('[data-event="message:ask"]')
    await until('document.activeElement.dataset.message === "ask" && q(".sw-thread__title").innerText === "You"')
    assert.ok(await js('(() => { const m = document.activeElement.getBoundingClientRect(), b = q(".sw-convo").getBoundingClientRect(); return m.top >= b.top - 1 && m.bottom <= b.bottom + 1 })()'))
    say({ ...message, id: 'reply', from: 'user', to: 'Lead', text: 'Yes' })
    await until('q(".fleet__count").innerText === "5"')
    snapshot.runs.push({ ...runs[0], id: 'failure', status: 'failed', taskAdded: false, exitCode: 1 })
    wc.send('routines:event', { type: 'snapshot', snapshot })
    await click('.fleet')
    await click('[data-kind=routine]')
    await until('q(".topbar__title").innerText === "Sample" && q(".modes__btn--active").innerText === "Agent"')
    // The failed run itself is open, not the latest one of its routine.
    await until('q(".rt-drawer")')
    const chosen = () => js('q(".rt-drawer .rt-output__status").innerText')
    assert.match(await chosen(), /Failed/i)
    // The same alert opens the same run again after the user looked at another one.
    await js('q(".rt-drawer .rt-run--succeeded").click()')
    assert.doesNotMatch(await chosen(), /Failed/i)
    await click('.fleet')
    await click('[data-kind=routine]')
    await wait(150)
    assert.match(await chosen(), /Failed/i)
    assert.deepEqual(calls, [])
    console.log('PASS attention table, keyboard, navigation, drafts, filters, scroll')

    await key('Escape')
    const alpha = { slug: 'alpha', title: 'Alpha', body: 'Original text [[beta]]', kind: 'note', tags: [], links: ['beta'], updatedAt: now }
    const beta = { ...alpha, slug: 'beta', title: 'Beta', links: [], body: 'Keep this text' }
    let notes = [alpha, beta]
    let failRead = false
    const writes = []
    stub('memory:write', (_, root, slug, draft) => { writes.push({ slug, body: draft.body }) })
    const firstList = Promise.withResolvers()
    stub('memory:list', () => firstList.promise)
    const readNote = (_, root, slug) => {
      if (failRead) throw Error('Read offline')
      return notes.find(n => n.slug === slug) ?? null
    }
    stub('memory:read', readNote)
    stub('memory:backlinks', () => [])
    stub('memory:search', () => notes.map(n => ({ ...n, snippet: n.body })))
    const refresh = () => wc.send('memory:event', { type: 'changed', root: a.path, slugs: ['alpha', 'beta'] })
    const enterResult = async title => {
      const row = '.mem-row[title="' + title + '"]'
      await until('q(' + JSON.stringify(row) + ')')
      await js('q(' + JSON.stringify(row) + ').focus()')
      await key('Enter')
      // Reproduce the accidental Save against a recording stub only.
      if (await js('!!q(".mem-editor [type=submit]:enabled")')) await click('.mem-editor [type=submit]')
      assert.deepEqual(writes, [], 'Opening a search hit must never submit an empty note')
    }
    await top('Memory')
    await fill('.mem-search input', 'text')
    await enterResult('Beta')
    await until('q(".mem-doc")?.innerText.includes("Keep this text")')
    firstList.reject(Error('List offline'))
    await until('q(".mem-error--banner")?.innerText.includes("List offline")')
    await enterResult('Alpha')
    await until('q(".mem-doc")?.innerText.includes("Original text")')
    assert(await js('!!q(".mem-error--banner button") && !q(".mem-editor")'))
    assert.equal(await js('q(".mem-doc .md-wiki").title'), 'Open beta', 'Without a list nobody knows that a linked note is missing')
    assert.equal(await js('q(".mem-linkrow").title'), 'Open beta', 'The list of links must not guess either')
    failRead = true
    await enterResult('Beta')
    await until('q(".mem-empty.mem-error")?.innerText.includes("Read offline")')
    assert(await js('!!q(".mem-error--banner button") && !q(".mem-editor") && !q(".mem-empty__actions")'))
    // Without a list and a search there is no row to return to.
    await fill('.mem-search input', '')
    await until('!q(".mem-row")')
    await js('q(".mem-empty.mem-error button").focus()')
    await key('Enter')
    await until('q(".mem-empty.mem-error")?.innerText.includes("Read offline")')
    assert(await js('document.activeElement !== document.body'), 'Retry must not lose the focus')
    await fill('.mem-search input', 'text')
    await until('q(".mem-row")')
    failRead = false
    await click('.mem-empty.mem-error button', 'Retry')
    await until('q(".mem-doc")?.innerText.includes("Keep this text")')

    // A pending list retry cannot decide whether a slug exists either.
    let releaseList
    stub('memory:list', () => new Promise(resolve => { releaseList = resolve }))
    await click('.mem-error--banner button')
    await enterResult('Alpha')
    await until('q(".mem-doc")?.innerText.includes("Original text")')
    await click('.mem-doc .md-wiki')
    await until('q(".mem-doc")?.innerText.includes("Keep this text")')
    assert(await js('!!q(".mem-error--banner button") && !q(".mem-editor")'))
    stub('memory:list', () => notes)
    stub('memory:search', () => notes.map(n => ({ ...n, snippet: 'Refreshed' })))
    releaseList(notes)
    await until('!q(".mem-error--banner") && q(".mem-row__snippet")?.innerText === "Refreshed"')
    console.log('PASS Memory: search and links read existing notes independently of list failures and retries')

    // Hold the next search across a live update, then move the focused slug in the results.
    const pending = Promise.withResolvers()
    const started = Promise.withResolvers()
    stub('memory:search', () => { started.resolve(); return pending.promise })
    await js('q(".mem-row[title=Alpha]").focus()')
    refresh()
    await Promise.race([started.promise, wait(4000).then(() => assert.fail('Search did not refresh'))])
    assert(await js('document.activeElement.matches(".mem-row[title=Alpha]") && !!q(".mem-row__snippet")'), 'Lost focus during live search')
    pending.resolve([beta, { ...alpha, title: 'Renamed' }])
    await until('q(".mem-row[title=Renamed]")')
    assert(await js('document.activeElement.matches(".mem-row[title=Renamed]")'), 'Focus must follow the slug')
    stub('memory:search', () => [beta])
    refresh()
    await until('all(".mem-row").length === 1')
    assert(await js('document.activeElement === q(".mem-search input")'), 'Removed hit must return focus to search')
    await js('q(".mem-side__new").focus()')
    notes = [alpha]
    stub('memory:search', () => notes)
    refresh()
    await until('q(".mem-row[title=Alpha]") && !q(".mem-doc") && q(".mem-empty")?.innerText.includes("beta")')
    assert(await js('document.activeElement === q(".mem-side__new") && !q(".mem-editor")'))
    // Restored while the list is still on its way: the note opens, not an empty editor over it.
    const heldList = Promise.withResolvers()
    stub('memory:list', () => heldList.promise)
    notes = [alpha, beta]
    refresh()
    await click('.mem-empty button')
    await until('q(".mem-doc")?.innerText.includes("Keep this text") || q(".mem-editor")')
    assert(await js('!q(".mem-editor")'), 'Create must not offer an empty note over one that exists')
    notes = [alpha]
    stub('memory:list', () => notes)
    heldList.resolve(notes)
    refresh()
    await until('!q(".mem-doc") && q(".mem-empty")?.innerText.includes("beta")')
    // Another writer may restore the note between the confirmed miss and Save.
    await click('.mem-empty button')
    await until('q(".mem-editor")')
    notes.push(beta)
    await click('.mem-editor [type=submit]')
    await until('q(".mem-editor .mem-error")?.innerText.includes("already exists")')
    assert.deepEqual(writes, [])
    console.log('PASS Memory: live search focus, remote deletion and no empty writes')

    // A failed live search keeps the last results and the focus. Only an answer can remove a result.
    await click('.mem-editor .btn', 'Cancel')
    await until('document.activeElement === q(".mem-side__new")')
    refresh()
    await until('q(".mem-row[title=Beta]")')
    await js('q(".mem-row[title=Beta]").focus()')
    stub('memory:search', () => { throw Error('Index offline') })
    refresh()
    await until('q(".mem-side [role=alert]")?.innerText.includes("Index offline")')
    assert(await js('document.activeElement.matches(".mem-row[title=Beta]")'), 'A failed search must not remove results')
    stub('memory:search', () => notes)
    await click('.mem-side [role=alert] button')
    await until('!q(".mem-side [role=alert]") && q(".mem-row[title=Beta]")')

    // An edit never replaces unseen changes silently, and the draft survives them.
    const edit = async text => {
      await click('.mem-row[title=Beta]')
      await until('q(".mem-doc")?.innerText.includes("Keep this text") || q(".mem-doc")?.innerText.includes("Newer text")')
      await click('.mem-doc__actions .btn', 'Edit')
      await fill('.mem-editor__body', text)
    }
    const draft = () => js('q(".mem-editor__body")?.value')
    await edit('My draft')
    notes = [alpha, { ...beta, body: 'Newer text', updatedAt: now + 1000 }]
    refresh()
    await wait(150)
    assert.equal(await draft(), 'My draft')
    await click('.mem-editor [type=submit]')
    await until('q(".mem-editor .mem-error")?.innerText.includes("changed")')
    assert.deepEqual(writes, [])
    assert.equal(await draft(), 'My draft')
    await click('.mem-editor [type=submit]')
    await until('!q(".mem-editor")')
    assert.deepEqual(writes.splice(0), [{ slug: 'beta', body: 'My draft' }], 'Saving again is a decision, and it is sent once')
    await edit('Second draft')
    notes = [alpha]
    refresh()
    await wait(150)
    assert.equal(await draft(), 'Second draft', 'A note deleted elsewhere must not take the draft with it')
    await click('.mem-editor [type=submit]')
    await until('q(".mem-editor .mem-error")?.innerText.includes("deleted")')
    assert.deepEqual(writes, [])
    await click('.mem-editor .btn', 'Cancel')

    // Leaving the editor while its last check is on its way: Cancel writes nothing, any other view stays open and the text is kept.
    notes = [alpha, beta]
    refresh()
    const holdSave = async text => {
      await edit(text)
      const answer = Promise.withResolvers()
      stub('memory:read', async (...args) => { await answer.promise; return readNote(...args) })
      await click('.mem-editor [type=submit]')
      return async () => { stub('memory:read', readNote); answer.resolve(); await wait(150) }
    }
    const onMap = () => js('q(".mem-switch__opt:nth-child(2)").getAttribute("aria-selected") === "true"')
    let release = await holdSave('Given up')
    await click('.mem-editor .btn', 'Cancel')
    await release()
    assert.deepEqual(writes, [], 'Cancel also ends a save that is still being checked')
    release = await holdSave('Kept text')
    await click('.mem-switch__opt', 'Map')
    await release()
    assert.deepEqual(writes.splice(0), [{ slug: 'beta', body: 'Kept text' }])
    assert(await onMap(), 'A late save must not take the user back')
    release = await holdSave('Text before a new note')
    await click('.mem-side__new')
    await until('q(".mem-editor__title")?.value === ""')
    await click('.mem-editor .btn', 'Cancel')
    await release()
    assert.deepEqual(writes.splice(0), [{ slug: 'beta', body: 'Text before a new note' }], 'Cancel ends only the save of its own editor')
    release = await holdSave('Late text')
    await click('.mem-switch__opt', 'Map')
    notes = [alpha, { ...beta, updatedAt: now + 5000 }]
    await release()
    assert.deepEqual(writes, [])
    assert.match(await js('q(".mem-error--banner").innerText'), /beta.*not saved/i)
    assert(await onMap())
    await click('.mem-error--banner button', 'Discard')
    await until('!q(".mem-error--banner")')
    // The same in another project: the text waits where it was written.
    notes = [alpha, beta]
    refresh()
    stub('memory:list', (_, root) => root === a.path ? notes : [])
    release = await holdSave('Text of this project')
    await click('.tree__main', 'Other')
    await until('q(".topbar__title").innerText === "Other"')
    failRead = true
    await release()
    failRead = false
    await click('.tree__main', 'Sample')
    await until('q(".mem-error--banner")?.innerText.includes("Read offline")')
    await click('.mem-error--banner button', 'Continue editing')
    assert.equal(await draft(), 'Text of this project')
    assert(await js('!q(".mem-error--banner")'))
    await click('.mem-editor [type=submit]')
    await until('!q(".mem-editor")')
    assert.deepEqual(writes.splice(0), [{ slug: 'beta', body: 'Text of this project' }])
    stub('memory:list', () => notes)

    // An answer for an earlier visit of the same missing note opens nothing.
    notes = [alpha]
    refresh()
    await click('.mem-row[title=Alpha]')
    await until('q(".mem-doc")?.innerText.includes("Original text")')
    await click('.mem-doc .md-wiki')
    await until('by(".mem-empty button", "Create “beta”")')
    const visit = Promise.withResolvers()
    stub('memory:read', async () => { stub('memory:read', readNote); await visit.promise; return null })
    await click('.mem-empty button')
    await click('.mem-row[title=Alpha]')
    await until('q(".mem-doc")?.innerText.includes("Original text")')
    await click('.mem-doc .md-wiki')
    await until('by(".mem-empty button", "Create “beta”")')
    visit.resolve()
    await wait(150)
    assert(await js('!q(".mem-editor")'), 'Create belongs to the visit in which it was pressed')

    await click('.mem-row[title=Alpha]')
    await until('q(".mem-doc")?.innerText.includes("Original text")')
    stub('memory:remove', () => { throw Error('File locked') })
    await click('.mem-doc__actions [title="Delete note"]')
    await click('.mem-doc__actions .btn', 'Delete')
    await until('q(".mem-error--banner")?.innerText.includes("File locked")')
    refresh()
    await wait(150)
    assert(await js('!!q(".mem-error--banner")'), 'Only the user puts an error away, not an unrelated change')
    await click('.mem-error--banner button', 'Refresh notes')
    await until('!q(".mem-error--banner")')

    // While a search runs, the full list must not look like its result.
    stub('memory:search', () => { throw Error('Index offline') })
    await fill('.mem-search input', 'zzz')
    await until('q(".mem-side [role=alert]")')
    stub('memory:search', () => new Promise(() => {}))
    await click('.mem-side [role=alert] button')
    await until('!q(".mem-side [role=alert]")')
    assert(await js('!q(".mem-row") && q(".mem-side__list").innerText.includes("Searching")'))
    stub('memory:search', () => notes)

    // The starter of an empty memory gives way to a note that was written meanwhile.
    notes = []
    await fill('.mem-search input', '')
    await click('.tree__main', 'Other')
    await until('q(".topbar__title").innerText === "Other" && q(".mem-empty__actions")')
    notes = [{ ...alpha, slug: 'architecture', title: 'Architecture', body: 'Written by an agent' }]
    await click('.mem-empty__actions .btn', 'Start with an architecture note')
    await until('q(".mem-doc")?.innerText.includes("Written by an agent")')
    assert.deepEqual(writes, [])
    console.log('PASS Memory: conflicting edits, deleted drafts and the starter keep what others wrote')
  }
}

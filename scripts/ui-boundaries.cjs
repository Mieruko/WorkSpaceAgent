// Restored workspace fixtures for UI controls that usually require an active team,
// a Git worktree, usage events or a new profile. No real CLI or merge is invoked.
const assert = require('node:assert/strict')
const { once } = require('node:events')
const { ipcMain } = require('electron')
const { setTimeout: wait } = require('node:timers/promises')
module.exports = ({ stub, workspaces, external }) => {
  const ws = workspaces[0]
  const now = Date.now()
  let restored = false
  const calls = []
  const worktree = { path: ws.path, branch: 'fixture', repositoryPath: ws.path, baseBranch: 'main', baseCommit: 'base' }
  const item = { createdAt: now, updatedAt: now, description: 'Local test', status: 'todo' }
  ws.tasks = [
    { ...item, id: 'board', title: 'Board', status: 'review', isolated: true, worktree },
    { ...item, id: 'missing', title: 'Missing', dependsOn: ['gone'] },
    ...Array.from({ length: 6 }, (_, i) => ({ ...item, id: 'todo' + i, title: 'Pending ' + i }))
  ]
  ws.panes = [{ id: 'author', agent: 'codex', swarmId: 'room' }, { id: 'free', agent: 'claude' }]
  const swarm = {
    id: 'room', workspaceId: ws.id, root: ws.path, mission: 'Restored team', boardSlug: 'architecture',
    members: [{ paneId: 'author', agent: 'codex', name: 'Lead', role: 'coordinator' }],
    status: 'running', createdAt: now
  }
  const task = { id: 'draft', swarmId: 'room', title: 'Local draft', spec: 'Review', acceptance: [],
    files: [], checks: [], dependsOn: [], agent: 'codex', execution: 'lead', assignee: 'Lead', status: 'running',
    createdAt: now, updatedAt: now, createdBy: 'Lead', attempts: 1 }
  const message = i => ({ id: 'm' + i, swarmId: 'room', from: 'Lead', to: 'user', text: 'Local message ' + i, at: now + i, delivered: true })
  const reading = agent => ({ agent, source: 'unknown', stale: false, fiveHour: { usedPercent: 10, resetsAt: now + 60000 }, weekly: null, observedAt: now - 10000, rejected: false })
  const codex = { ...reading('codex'), account: { id: 'account', label: 'Fixture' } }
  stub('quota:read', () => ({ claude: reading('claude'), codex, codexAccounts: [codex], antigravity: reading('antigravity') }))
  stub('swarm:list', () => ({ swarms: [swarm], messages: Array.from({ length: 50 }, (_, i) => message(i)), members: [], tasks: [task] }))
  stub('store:load', () => restored ? { workspaces, activeWorkspaceId: ws.id } : { workspaces: [] })
  stub('dialog:pickFolder', () => ws.path)
  stub('pty:create', (_, opts) => { calls.push(['create', opts.id]); return undefined })
  let confirmSubmit
  stub('pty:submitTask', (_, id, prompt, attemptId) => {
    calls.push(['send', id, prompt, attemptId])
    if (id !== 'free') return { attemptId, submitted: false }
    return new Promise(resolve => { confirmSubmit = () => resolve({ attemptId, submitted: true }) })
  })
  stub('tasks:changes', () => { calls.push(['changes']); return { source: 'worktree', base: 'a'.repeat(40), head: 'a'.repeat(40), revision: 'fixture-1', files: [{ path: 'src/local.ts', status: 'modified', added: 1, removed: 0 }], omitted: 0 } })
  stub('tasks:fileDiff', (_e, _root, _request, path) => ({ path, patch: '@@ -1,0 +1,1 @@\n+local change' }))
  stub('tasks:merge', (_, root, tree, title, revision) => { calls.push(['merge', title, revision]); return { mergedCommit: 'fake-commit', taskCommit: 'fake-task-commit' } })
  stub('tasks:prepare', () => { throw new Error('Unexpected checkout creation') })
  return async ({ wc, win, js, click, mode, top, until }) => {
    await click('.empty button')
    await until('q(".la-pad")?.innerText.includes("Sample")')
    await js('window.api.memory.write(' + JSON.stringify(ws.path) + ',"tasks/board",{body:"# Board\\nFixture"})')
    restored = true
    const loaded = once(wc, 'did-finish-load')
    wc.reload()
    await loaded
    await js('window.q=s=>document.querySelector(s);window.all=s=>[...document.querySelectorAll(s)];window.by=(s,l)=>all(s).find(b=>b.innerText.trim()===l);void 0')
    await until('all(".pane").length===2')
    await click('.la-menu-anchor:nth-child(3) > button')
    await click('.la-preset-launch')
    await until('all(".pane").length===4')
    await top('Tasks')
    await click('.kb-card[aria-label=Missing] [aria-label="Edit task"]')
    await click('.kb-card button', 'Remove deleted prerequisites')
    await click('.kb-card button', 'Save')
    await click('.kb-card button', 'Review changes & checks')
    await click('.kb-review-dialog button', 'Refresh diff')
    await click('.kb-review-dialog button', 'Open folder')
    assert.equal(external['shell:openPath'], ws.path)
    await click('.kb-review-dialog button', 'Commit & merge')
    await until('q(".kb-review-dialog")?.innerText.includes("Merged")')
    assert.equal(calls.filter(c => c[0] === 'changes').length >= 2, true)
    assert.deepEqual(calls.find(c => c[0] === 'merge'), ['merge', 'Board', 'fixture-1'])
    await click('.mem-knowledge button')
    await until('q(".mem-slug")?.innerText.includes("board")')
    await js('Object.defineProperty(navigator,"clipboard",{value:{writeText:async value=>{window.copied=value}}});void 0')
    await click('.mem-slug')
    assert.equal(await js('window.copied'), '[[tasks/board]]')
    console.log('PASS empty state, preset, broken dependency, simulated diff and merge IPC, task note, mocked clipboard')

    await mode('Swarm')
    await click('.sw-mate')
    await until('q(".modes__btn--active").innerText.includes("Code")')
    await mode('Swarm')
    await click('#sw-room-tasks-tab')
    win.setSize(900, 620)
    await until('window.innerWidth<=900')
    await click('.sw-task-item')
    await click('.sw-task-back')
    await click('.sw-task-item')
    await click('.sw-task-detail button', 'Open terminal')
    await mode('Swarm')
    await click('.sw-task-item')
    await click('.sw-task-detail button', 'Task memory')
    await click('.mem-empty--quiet button')
    await until('q(".mem-editor")')
    win.setSize(1440, 880)
    await mode('Swarm')
    await click('#sw-room-messages-tab')
    await until('q(".sw-convo")?.scrollTop>0')
    await wait(300)
    await js('q(".sw-convo").scrollTop=0;q(".sw-convo").dispatchEvent(new Event("scroll"))')
    await wait(180)
    wc.send('swarm:event', { type: 'message', message: message(51) })
    await click('.sw-fresh')
    await until('!q(".sw-fresh") && q(".sw-convo").scrollTop>0')
    console.log('PASS member and task terminal, mobile detail navigation, missing note and new messages')

    await top('Quota')
    await until('q(".qt-group")')
    wc.send('quota:limit-hit', 'claude')
    wc.send('quota:limit-hit', 'codex', 'account')
    await click('.qt-card[data-agent=claude] button', 'Clear limit flag')
    await click('.qt-group button', 'Clear limit flag')
    await click('.qt-dist__foot button', 'Run plan')
    await click('.qt-dist__foot .qt-btn:not(.btn--primary)')
    await until('!q(".qt-dist__foot .qt-btn:not(.btn--primary)")')
    await top('Tasks')
    wc.send('pty:status', 'free', 'idle')
    await click('.kb-card[aria-label=Missing] .kb-send-button')
    await click('.kb-card[aria-label=Missing] .kb-pane-option:enabled')
    for (let i = 0; !confirmSubmit && i < 100; i++) await wait(40)
    assert.ok(confirmSubmit, 'Expected a submission after saving the attempt')
    await until('q("[data-status=todo] [aria-label=Missing]")?.innerText.includes("Sending")')
    assert.equal(await js('q("[data-status=in_progress] [aria-label=Missing]") === null'), true)
    const sends = calls.filter(c => c[0] === 'send' && c[1] === 'free')
    assert.equal(sends.length, 1)
    assert.match(sends[0][2], /Missing/)
    assert.ok(sends[0][3])
    confirmSubmit()
    await until('q("[data-status=in_progress] [aria-label=Missing]")?.innerText.includes("Submitted")')
    await click('.kb-card button', 'Return to To do')
    await until('q("[data-status=todo] [aria-label=Missing]")')
    assert.equal(calls.filter(c => c[0] === 'send' && c[1] === 'free').length, 1)
    console.log('PASS simulated agent and account limit flags, plan, cancel queue, manual send and return to To do')
  }
}

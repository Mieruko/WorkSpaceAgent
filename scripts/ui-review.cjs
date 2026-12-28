// Review screens with controlled IPC: late answers, edits after checks, incomplete lists. No Git, CLI or real merge.
const assert = require('node:assert/strict')
const { setTimeout: wait } = require('node:timers/promises')

module.exports = ({ stub, workspaces }) => {
  const ws = workspaces[0]
  const now = Date.now()
  const tree = id => ({ path: ws.path + '/' + id, branch: 'wsa/task-' + id, repositoryPath: ws.path, baseBranch: 'main', baseCommit: 'a'.repeat(40) })
  const card = (id, extra) => ({ id, title: 'Card ' + id, description: 'Goal of ' + id, status: 'review', createdAt: now, updatedAt: now, isolated: true, worktree: tree(id),
    checkCommands: ['npm test'], checklist: [{ id: 'c', text: 'Sign-in works', done: true }], ...extra })
  ws.tasks = [card('slow'), card('fast'), { ...card('shared'), isolated: false, worktree: undefined, checkCommands: [] },
    ...['lost', 'branch', 'removed'].map(id => card(id, { status: 'todo', delivery: { attemptId: 'a', paneId: 'gone', accountId: 'acc-7', state: 'unknown' } }))]
  const swarm = { id: 'room', workspaceId: ws.id, root: ws.path, mission: 'Review fixture', boardSlug: 'architecture', status: 'running', createdAt: now,
    members: [{ paneId: 'lead', agent: 'codex', name: 'Lead', role: 'coordinator' }, { paneId: 'quill', agent: 'codex', name: 'Quill', role: 'reviewer' }] }
  const swarmTask = { id: 'job', swarmId: 'room', title: 'Swarm job', spec: 'Build it in ' + ws.path, acceptance: ['Criterion one', 'Criterion two'], files: ['src'], checks: ['npm test'],
    dependsOn: [], agent: 'codex', execution: 'delegated', assignee: 'Quill', reviewer: 'Quill', status: 'awaiting_lead', version: 3, createdAt: now, updatedAt: now, createdBy: 'Lead', attempts: 1,
    checkResult: { passed: true, output: 'terminal output', revision: 'rev-1' }, review: { status: 'valid', approved: true, notes: 'Looks fine', revision: 'rev-0' },
    evidence: { revision: 'rev-1', changed: 'src', checked: 'npm test', limitations: '', complete: true, report: 'Worker words' } }
  let revision = 'rev-1'
  let onDisk = 'listed'
  let hold
  const merges = []
  stub('store:load', () => ({ workspaces, activeWorkspaceId: ws.id }))
  stub('swarm:list', () => ({ swarms: [swarm], messages: [], members: [], tasks: [swarmTask] }))
  stub('swarm:inspectTask', () => ({ evidence: { version: 3, revision, evidenceCurrent: revision === 'rev-1', checksCurrent: revision === 'rev-1', reviewCurrent: false } }))
  stub('tasks:verify', () => ({ status: 'passed', results: [{ command: 'npm test', exitCode: 0, output: 'ok', durationMs: 5 }], revision, checkedAt: Date.now() }))
  stub('tasks:merge', (_e, _root, _tree, title, rev) => { merges.push([title, rev]); return { mergedCommit: 'c'.repeat(40), taskCommit: 'b'.repeat(40) } })
  const files = name => [
    { path: 'src/' + name + '.ts', status: 'modified', added: 2, removed: 1, version: 'listed' },
    { path: 'assets/logo.png', status: 'added', binary: true },
    { path: 'docs/tên rất dài '.padEnd(120, 'x') + '.md', status: 'added', added: 1, removed: 0 }
  ]
  stub('tasks:changes', async (_e, _root, request) => {
    if (!request.worktree) return request.files
      ? { source: 'workspace', base: 'a'.repeat(40), head: 'a'.repeat(40), revision, files: files('job'), omitted: 7 }
      : { missing: 'no-git', revision, files: [], omitted: 0 }
    const name = request.worktree.path.split('/').pop()
    if (name === 'slow') await new Promise(resolve => { hold = resolve })
    if (name === 'removed') return { missing: 'no-branch', files: [], omitted: 0 }
    if (name === 'branch' || request.worktree.mergedCommit) return { source: 'branch', base: 'a'.repeat(40), head: 'b'.repeat(40), files: files(name), omitted: 0 }
    return { source: 'worktree', base: 'a'.repeat(40), head: 'a'.repeat(40), revision, files: files(name), omitted: 0 }
  })
  stub('tasks:fileDiff', (_e, _root, _request, path) => path.endsWith('.png') ? { path, patch: '', binary: true }
    : { path, patch: '@@ -1,2 +1,3 @@\n same\n-old line\n+new line in ' + path + '\n+' + onDisk, version: onDisk, truncated: path.startsWith('docs/') || undefined })

  return async ({ js, click, top, mode, until, size }) => {
    const sizes = [[900, 600], [1366, 768], [1920, 1080]]
    const text = selector => js('q(' + JSON.stringify(selector) + ')?.innerText ?? ""')
    // Rows of the hidden test window are not laid out (content-visibility), so read their text directly.
    const fileList = () => js('q(".rv-files")?.textContent ?? ""')
    const review = async id => { await click('.kb-card[aria-label="Card ' + id + '"] button', 'Review changes & checks'); await until('q(".kb-review-dialog")') }
    const merge = 'by(".kb-review-dialog button", "Commit & merge")'
    await top('Tasks')

    // The slow card answers after another card was opened. Its files must not appear there.
    await review('slow')
    await until('q(".rv-summary")?.innerText.includes("Reading changes")')
    while (!hold) await wait(20)
    await click('.kb-review-dialog button', 'Close')
    await review('fast')
    await until('q(".rv-diff")?.innerText.includes("src/fast.ts")')
    hold()
    await wait(150)
    assert.match(await fileList(), /fast\.ts/)
    assert.doesNotMatch(await text('.kb-review-dialog'), /slow/)
    console.log('PASS Review: a late answer never replaces the open task')

    assert.match(await text('.rv-summary'), /3 files · \+3 −1 · 1 without a line count/)
    assert.match(await text('.rv-source'), /not a commit/)
    // An edit after the list was read is shown as such; undoing it and reading again shows the first text.
    onDisk = 'edited'
    await click('.rv-file[title^="assets/logo.png"]')
    await click('.rv-file[title^="src/fast.ts"]')
    await until('q(".rv-diff")?.innerText.includes("changed after the list was read")')
    onDisk = 'listed'
    await click('.rv-diff button', 'Read the changes again')
    await until('q(".rv-diff")?.innerText.includes("+listed") || q(".rv-patch")?.textContent.includes("listed")')
    assert.doesNotMatch(await text('.rv-diff'), /changed after the list was read/)
    await js('q(".rv-file[aria-selected=true]").focus()')
    await js('q(".rv-list").dispatchEvent(new KeyboardEvent("keydown",{key:"End",bubbles:true}))')
    await until('q(".rv-diff")?.innerText.includes("too large to show in full")')
    assert.equal(await js('document.activeElement.classList.contains("rv-file")'), true)
    await click('.rv-file[title^="assets/logo.png"]')
    await until('q(".rv-diff")?.innerText.includes("Binary file")')
    console.log('PASS Review: file list, keyboard, binary and cut-off files')

    assert.equal(await js(merge + '.disabled'), true)
    assert.match(await text('.kb-review-foot'), /Before merging: Checks have not passed yet/)
    await click('.kb-review-dialog button', 'Run checks')
    await until('q(".kb-review-dialog .rv-fresh")?.innerText.includes("Matches current files")')
    await until('!' + merge + '.disabled')
    revision = 'rev-2'
    await click('.kb-review-dialog button', 'Refresh diff')
    await until('q(".kb-review-dialog .rv-fresh")?.innerText.includes("check again")')
    assert.equal(await js(merge + '.disabled'), true)
    assert.match(await text('.kb-review-dialog'), /Passed on older files/)
    for (const [width, height] of sizes) await size(width, height, 'review')
    await js('Object.defineProperty(navigator,"clipboard",{configurable:true,value:{writeText:async value=>{window.copied=value}}});void 0')
    await click('.rv-handoff button', 'Preview report')
    assert.match(await js('q(".rv-report").value'), /Run the checks on the current files/)
    assert.match(await text('.kb-review-foot'), /Files changed after the checks, run them again/)
    await click('.rv-handoff button', 'Copy Markdown')
    await until('q(".rv-handoff [role=status]").innerText === "Copied."')
    assert.equal(await js('window.copied === q(".rv-report").value'), true)
    await click('.kb-review-dialog button', 'Run checks')
    await until('!' + merge + '.disabled')
    // The open preview follows the checks, so an old report cannot be copied unnoticed.
    await until('q(".rv-report").value.includes("Matches current files")')
    assert.match(await text('.rv-handoff [role=status]'), /changed after you copied/)
    await click('.kb-review-dialog button', 'Commit & merge')
    await until('q(".rv-source")?.innerText.includes("Commits on the task branch")')
    assert.deepEqual(merges, [['Card fast', 'rev-2']])
    assert.match(await text('.kb-review-dialog'), /Covers the merged files/)
    await click('.kb-review-dialog button', 'Close')
    console.log('PASS Review: an edit after passing checks blocks merging until they run again')

    await review('shared')
    await until('q(".rv-changes")?.innerText.includes("no Git repository")')
    assert.doesNotMatch(await text('.rv-changes'), /No changes/)
    await click('.kb-review-dialog button', 'Close')

    // Nobody saw whether this task arrived and its pane is gone: the facts and both answers are where the user lands.
    await review('lost')
    await until('q(".rv-summary")?.innerText.includes("3 files")')
    assert.match(await text('.kb-review-delivery'), /Delivery unknown[\s\S]*pane this task was sent to is gone\. Account: acc-7\.[\s\S]*checkout is still here/)
    await size(900, 600, 'review-lost')
    await click('.kb-review-delivery button', 'I found completed work · review')
    await until('!q(".kb-review-delivery") && q(".kb-review-dialog")?.open')
    assert.match(await text('.kb-review-foot'), /Before merging: Checks have not passed yet/)
    await click('.kb-review-dialog button', 'Close')
    // A saved path is no proof that the checkout still exists.
    for (const [id, found] of [['branch', /checkout is gone\. The changes below are only what was committed/], ['removed', /checkout was not found, so the changes cannot show/]]) {
      await review(id)
      await until('q(".kb-review-delivery")?.innerText.includes("checkout ' + (id === 'branch' ? 'is gone' : 'was not found') + '")')
      assert.match(await text('.kb-review-delivery'), found)
      assert.equal(await js('!!by(".kb-review-dialog button", "Open project folder") && !by(".kb-review-dialog button", "Open folder")'), true)
      await click('.kb-review-delivery button', 'I checked · task was not received')
      await until('!q(".kb-review-dialog")')
      await until('q(".kb-card[aria-label=\\"Card ' + id + '\\"]")?.innerText.includes("Delivery reviewed")')
    }
    console.log('PASS Review: an unknown delivery with a lost pane is settled in the review itself, with or without its checkout')

    revision = 'rev-1'
    await mode('Swarm')
    await click('#sw-room-tasks-tab')
    await click('.sw-task-item')
    await click('#task-job-evidence')
    await until('q(".sw-evidence-grid")?.innerText.includes("Matches current files")')
    assert.match(await text('.sw-evidence-grid'), /Not accepted/)
    assert.match(await text('#task-job-evidence-content'), /0\/2/)
    assert.match(await text('.rv-changes'), /at least \+3 −1[\s\S]*7 more changed\. This is not the complete list/)
    // The diff must stay readable in the smallest window the app allows.
    for (const [width, height] of sizes) {
      await size(width, height)
      // Tall windows scroll the evidence below a fixed header, short ones the whole reader below its tabs.
      await js(`(() => {
        const pane = q('.sw-task-detail'), body = q('.sw-task-detail__body:not([hidden])')
        const [box, top] = body.scrollHeight > body.clientHeight + 1 && getComputedStyle(body).overflowY === 'auto'
          ? [body, body.getBoundingClientRect().top] : [pane, pane.getBoundingClientRect().top + q('.sw-task-detail__tabs').offsetHeight]
        box.scrollTop += q('.rv-split').getBoundingClientRect().top - top
      })()`)
      await size(width, height, 'swarm-evidence')
      const { diff, seen } = await js(`(() => {
        const box = q('.rv-diff').getBoundingClientRect(), pane = q('.sw-task-detail').getBoundingClientRect()
        return { diff: box.width, seen: Math.min(box.bottom, pane.bottom, innerHeight) - Math.max(box.top, pane.top) }
      })()`)
      assert(diff >= 400 && seen >= 150, `diff ${Math.round(diff)} px wide, ${Math.round(seen)} px visible at ${width}x${height}`)
    }
    revision = 'rev-2'
    await click('.sw-inspection button')
    await until('all(".sw-evidence-grid .rv-fresh").every(e => e.innerText.includes("check again"))')
    await click('.rv-handoff button', 'Preview report')
    const report = await js('q(".rv-report").value')
    assert.match(report, /2 of 2 still need evidence/)
    assert.match(report, /Build it in <project>/)
    assert.doesNotMatch(report, /terminal output|Worker words/)
    console.log('PASS Swarm evidence: freshness, missing criteria, partial list and safe report')
  }
}

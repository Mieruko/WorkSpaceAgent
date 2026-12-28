// Isolated Electron renderer with fake sessions. No CLI is launched.
const assert = require('node:assert/strict')

module.exports = ({ workspaces, stub }) => {
  const [w] = workspaces
  const now = Date.now()
  const team = { id: 'room', mission: 'Release checklist', workspaceId: w.id, root: w.path,
    boardSlug: 'room', status: 'stopped', interrupted: true, createdAt: now - 3600000, members: [
      { paneId: 'a', name: 'Captain', role: 'coordinator', agent: 'codex' },
      { paneId: 'b', name: 'Atlas with a very long display name', role: 'builder', agent: 'claude' }
    ] }
  const task = { id: 'docs', swarmId: team.id, title: 'Review the changelog', spec: 'Check docs', acceptance: [], files: [],
    checks: [], dependsOn: [], status: 'awaiting_lead', agent: 'claude', createdBy: 'Captain', createdAt: now, updatedAt: now,
    attempts: 1, summary: 'Verified docs', checkResult: { revision: 'old', passed: true, output: '' } }
  const plan = { swarmId: team.id, leadTasks: ['docs'], questions: [], paused: false, unlinked: 0,
    sessions: [
      { paneId: 'a', terminal: 'running', session: 'new', attach: true, attached: false, taskIds: [], messageIds: ['m'], held: 0, briefing: 'full' },
      { paneId: 'b', terminal: 'missing', session: 'unknown', attach: false, attached: false, hold: 'missing', taskIds: ['docs'], messageIds: [], held: 0, briefing: 'none' }
    ] }
  const routine = { id: 'r', name: 'Scout', workspaceId: w.id, title: 'Release notes', enabled: true, cwd: w.path,
    createdAt: now, nextRunAt: now + 86400000, schedule: { kind: 'daily', time: '13:00' }, color: 'idle', agent: 'codex', prompt: 'List changes' }
  const runs = ['latest', 'older'].map((id, index) => ({ id, routineId: routine.id, trigger: 'catch-up', status: 'succeeded',
    reviewed: false, taskAdded: true, startedAt: now - 60000 - index * 60000, finishedAt: now - 2000, scheduledFor: now - 86400000,
    summary: 'Verified release notes', output: '', outputBytes: 0, exitCode: 0 }))
  w.tasks = [...runs].reverse().map(r => ({ id: 'card-' + r.id, title: routine.title, status: 'review',
    description: '', createdAt: now, updatedAt: now, source: { kind: 'routine', routineId: 'r', runId: r.id } }))
  stub('store:load', () => ({ workspaces, activeWorkspaceId: w.id }))
  stub('routines:list', () => ({ routines: [routine], runs, availability: { codex: true } }))
  stub('routines:getRun', (_, id) => runs.find(r => r.id === id))
  stub('swarm:list', () => ({ swarms: [team], messages: [], members: [], tasks: [task] }))
  let inspections = 0
  let holdInspection
  stub('swarm:inspectTask', async () => {
    inspections++
    if (holdInspection) await new Promise(resolve => { holdInspection.release = resolve })
    return { evidence: { task, revision: 'new', version: 0 } }
  })
  let finishCheck
  let attempts = 0
  stub('swarm:recovery', () => {
    if (++attempts === 1) return new Promise((_, reject) => { finishCheck = () => reject(Error('Session unavailable')) })
    return plan
  })
  let resumes = 0
  stub('swarm:resume', (event, id, actual) => {
    assert.equal(id, team.id)
    assert.deepEqual(actual, plan)
    resumes++
    Object.assign(team, { status: 'running', interrupted: false, recovered: true })
    event.sender.send('swarm:event', { type: 'swarm', swarm: team })
    return team
  })

  return async ({ wc, js, mode, click, until, size }) => {
    const capture = async name => {
      for (const [width, height] of [[900, 600], [1366, 768], [1920, 1080]]) {
        await size(width, height, name)
        assert.ok(await js('document.body.scrollWidth <= innerWidth'))
      }
    }
    await mode('Swarm')
    await until('q(".sw-recovery [role=status]")')
    await until('by(".sw-recovery button","Resume swarm")?.disabled')
    finishCheck()
    await until('q(".sw-recovery [role=alert]")?.innerText.includes("Session unavailable")')
    await click('.sw-recovery button', 'Check again')
    await until('q(".sw-recovery")?.innerText.includes("missing")')
    assert.ok(await js('q(".sw-recovery").innerText.includes("Captain")'))
    assert.equal(resumes, 0)
    await capture('swarm')
    await size(900, 600)
    assert.ok(await js('q(".sw-room-nav").scrollWidth <= q(".sw-room-nav").clientWidth'), 'All six tabs fit')
    assert.ok(await js('q(".sw-recovery article strong").innerText === "Captain"'))
    assert.ok(await js('q(".sw-recovery").innerText.includes("Terminal running, new CLI session. Gets the full briefing and 1 message")'))
    assert.ok(await js('q(".sw-recovery").innerText.includes("Terminal missing. Can be connected once its terminal is back. Was working on “Review the changelog”.")'))
    assert.ok(await js('!q(".sw-recovery").innerText.includes("Time unknown")'))
    await size(900, 600)
    await click('[title="Show browser preview"]')
    await until('q(".sw-recovery")?.offsetWidth && q(".br-url")')
    assert.ok(await js('q(".sw-recovery").scrollWidth <= q(".sw-recovery").clientWidth'))
    await click('button[title="Close preview"]')
    assert.ok(await js('all(".sw-recovery article strong").some(e => e.innerText === "Review the changelog")'), 'A task is named by its title')
    await js('by(".sw-recovery button","Check evidence").click(); by(".sw-recovery button","Check evidence")?.click()')
    await until('q(".sw-recovery").innerText.includes("checks passed · stale")')
    assert.equal(inspections, 1, 'A double click checks once')
    // An answer that arrives after the sessions were read again belongs to the old view.
    holdInspection = {}
    await click('.sw-recovery button', 'Check evidence')
    await until('by(".sw-recovery button","Checking…")')
    wc.send('swarm:event', { type: 'swarm', swarm: { ...team, interrupted: false, recovered: true, status: 'running' } })
    await until('q(".sw-state").innerText === "Running" && !by(".sw-recovery button","Checking…")')
    holdInspection.release()
    holdInspection = undefined
    wc.send('swarm:event', { type: 'swarm', swarm: team })
    await until('by(".sw-recovery button","Resume swarm") && !by(".sw-recovery button","Resume swarm").disabled')
    assert.ok(await js('q(".sw-recovery").innerText.includes("not compared with current files")'))
    await js('by(".sw-recovery button","Resume swarm").click(); by(".sw-recovery button","Resume swarm")?.click()')
    await until('q(".sw-state").innerText === "Running"')
    assert.equal(resumes, 1)
    await until('q(".sw-recovery")')
    // Another swarm is on screen: "Open recovery" still lands on the sessions of the right one.
    wc.send('swarm:event', { type: 'swarm', swarm: { ...team, id: 'next', mission: 'Newer mission', recovered: false, createdAt: now,
      members: [{ paneId: 'c', name: 'Forge', role: 'coordinator', agent: 'codex' }] } })
    await until('all(".sw-tab").length === 2')
    await js('all(".sw-tab").find(t => t.innerText.includes("Newer mission")).click()')
    await until('q(".sw-room__mission").innerText === "Newer mission"')
    await mode('Code')
    await click('.fleet')
    await click('[data-event="session:room:a"]')
    await until('q(".sw-room__mission")?.innerText === "Release checklist" && q(".sw-recovery")')
    await mode('Agent')
    await until('q(".rt-card")')
    await capture('routine')
    assert.ok(await js('q(".rt-card").innerText.includes("Catch-up") && q(".rt-card .rt-review-link") !== null'))
    await size(900, 600)
    await js('q(".rt-card button").dispatchEvent(new KeyboardEvent("keydown", {key:"Enter", bubbles:true}))')
    assert.equal(await js('!!q(".rt-drawer")'), false)
    await js('q(".rt-card").focus(); q(".rt-card").dispatchEvent(new KeyboardEvent("keydown", {key:"Enter", bubbles:true}))')
    await until('document.activeElement === q(".rt-drawer [title*=Close]")')
    for (const reverse of [false, true]) {
      await js(reverse
        ? 'q(".rt-drawer button").focus()'
        : 'q(".rt-drawer .rt-review-link").focus()')
      for (const type of ['keyDown', 'keyUp']) await wc.debugger.sendCommand('Input.dispatchKeyEvent', {
        type, key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, modifiers: reverse ? 8 : 0
      })
      assert.ok(await js('q(".rt-drawer").contains(document.activeElement)'), 'Tab escaped the drawer')
    }
    assert.ok(await js('!document.activeElement.dispatchEvent(new KeyboardEvent("keydown", {key:"Escape", isComposing:true, bubbles:true, cancelable:true}))'))
    await until('q(".rt-drawer")')
    for (const type of ['keyDown', 'keyUp']) await wc.debugger.sendCommand('Input.dispatchKeyEvent', {
      type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27
    })
    await until('!q(".rt-drawer") && document.activeElement === q(".rt-card")')
    await click('.rt-card')
    await until('q(".rt-drawer")')
    await capture('run')
    await click('.rt-drawer .rt-review-link')
    await until('q("[data-task=card-latest] dialog[open]")')
    assert.equal(resumes, 1)
  }
}

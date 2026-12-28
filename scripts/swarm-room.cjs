// Invoked only inside the temporary Electron profile created by ui-features.
const assert = require('node:assert/strict')

module.exports = async function checkRoom({ wc, stub, root, click, mode, js, until, fill }) {
  const calls = []
  // The inspection must describe the same files as the change list, so it reports their real fingerprint.
  const { revision } = await js(`window.api.tasks.changes(${JSON.stringify(root)}, {})`)
  assert.match(revision, /^[0-9a-f]{64}$/)
  for (const name of ['stop', 'resume', 'remove', 'retryTask', 'cancelTask', 'setBudget', 'send', 'inspectTask', 'skills']) {
    stub('swarm:' + name, (_, ...args) => {
      calls.push([name, ...args])
      if (name === 'inspectTask') return { evidence: { revision, version: 0, evidenceCurrent: true } }
      if (name === 'skills') return []
    })
  }
  const plan = { swarmId: 'past', paused: false, leadTasks: [], questions: [], unlinked: 0,
    sessions: ['p1', 'p2'].map(paneId => ({ paneId, terminal: 'running', session: 'resumed',
      attach: true, attached: false, taskIds: [], messageIds: [], held: 0, briefing: paneId === 'p1' ? 'notice' : 'none' })) }
  stub('swarm:recovery', (_, id) => {
    calls.push(['recovery', id])
    return plan
  })
  const emit = data => wc.send('swarm:event', data)
  const now = Date.now()
  const swarm = {
    id: 'demo', root, workspaceId: 'Sample', status: 'running', mission: 'Local demo',
    boardSlug: 'architecture', createdAt: now, budget: { usd: 5 },
    members: [
      { agent: 'codex', paneId: 'p1', name: 'Lead', role: 'coordinator' },
      { agent: 'claude', paneId: 'p2', name: 'Writer', role: 'builder' }
    ]
  }
  await mode('Swarm')
  await until('q(".sw-launch")')
  emit({ type: 'swarm', swarm })
  const overview = () => click('#sw-demo-overview-tab')
  await click('.sw-overview-stat')
  await overview()
  await click('.sw-team-preview header button')
  await until('q("#sw-demo-team-tab").ariaSelected==="true"')
  await overview()
  await click('.sw-mission-panel button')
  await until('q("#sw-demo-board-tab").ariaSelected==="true"')
  await click('.sw-board [title="Open in Memory"]')
  await until('q(".mem-slug")?.innerText.includes("architecture")')
  await mode('Swarm')
  await click('#sw-demo-tasks-tab')
  await click('.sw-section-empty button')
  await until('q("#sw-demo-messages-tab").ariaSelected==="true"')
  emit({ type: 'swarm', swarm: { ...swarm, paused: true } })
  await click('.sw-room-notice button')
  await click('.sw-spend__row button')
  await click('.sw-spend__edit button', 'Cancel')
  await click('.sw-spend__row button')
  await fill('.sw-spend__edit input', '0')
  await click('.sw-spend__edit button', 'Save')
  await until('q(".sw-spend__error")')
  assert(!calls.some(c => c[0] === 'setBudget'))
  await fill('.sw-spend__edit input', '8')
  await click('.sw-spend__edit button', 'Save')
  assert.deepEqual(calls.find(c => c[0] === 'setBudget'), ['setBudget', 'demo', { usd: 8 }])
  await click('.sw-spend__row button')
  await click('.sw-spend__edit button', 'Remove limit')
  assert.deepEqual(calls.filter(c => c[0] === 'setBudget').at(-1), ['setBudget', 'demo', null])
  emit({ type: 'swarm', swarm })
  const task = {
    id: 'attempt', swarmId: swarm.id, createdAt: now, updatedAt: now, createdBy: 'Lead',
    title: 'Sample retry', spec: 'Test', status: 'failed', execution: 'delegated', assignee: 'Writer',
    agent: 'claude', attempts: 1, acceptance: [], files: [], checks: [], dependsOn: [],
    evidence: { revision, changed: '', checked: '', limitations: '', complete: false, report: '' }
  }
  emit({ type: 'task', task })
  await click('.sw-recent-tasks button')
  await click('.sw-task-filterbar button[data-group]')
  await click('.sw-task-filterbar button')
  await fill('.sw-task-search input', 'no result')
  await click('.sw-task-no-results button')
  await fill('.sw-task-search input', 'retry')
  await click('.sw-task-search button')
  await click('.sw-task-item')
  await click('#task-attempt-evidence')
  await click('.sw-inspection button')
  await until('q(".sw-inspection")?.innerText.includes("' + revision.slice(0, 10) + '")')
  await until('q(".sw-evidence-grid .rv-fresh")?.innerText.includes("Matches current files")')
  await click('#task-attempt-activity')
  await click('#task-attempt-overview')
  await click('.sw-task-detail button', 'Retry task')
  await click('[aria-label="Dismiss task feedback"]')
  await click('.sw-task-detail button', 'Cancel task')
  for (const action of ['retryTask', 'cancelTask']) assert.deepEqual(calls.find(c => c[0] === action), [action, 'demo', task.id])
  await click('.sw-direction__head button')
  await click('.sw-direction__actions button', 'Close')
  await click('.sw-direction__head button')
  await fill('.sw-direction textarea', 'Check local text')
  await click('.sw-direction [type=submit]')
  assert(calls.some(c => c[0] === 'send' && c[2] === 'Lead' && c[3].includes('Check local text')))
  await overview()
  await click('[aria-label="Recent tasks"] header button')
  await overview()
  emit({ type: 'message', message: { id: 'msg', swarmId: 'demo', from: 'user', to: 'Lead', text: 'Hello', delivered: true, at: now } })
  await click('.sw-overview__intro button')
  await click('.sw-group')
  await click('.sw-msg__act', 'Run again')
  await click('.sw-msg__act', 'Save as /command')
  await click('.sw-msg__act', 'Cancel')
  await click('.sw-msg__act', 'Save as /command')
  await fill('.sw-msg__name', 'localcmd')
  await click('.sw-msg__act', 'Save')
  await click('.sw-to__opt')
  await fill('.sw-composer textarea', 'Test compose')
  await click('.sw-composer__send')
  assert(calls.some(c => c[0] === 'send' && c[3] === 'Test compose'))
  await fill('.sw-composer textarea', '/')
  await click('.sw-pop__link')
  await click('.sw-pop__icon[title=Rename]')
  await fill('.sw-pop__input', 'renamed')
  await js('q(".sw-pop__input").dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))')
  await click('.sw-pop__link', 'Back')
  await click('.sw-pop__link')
  await click('.sw-pop__icon[title=Delete]')
  await until('!q(".sw-pop__icon[title=Rename]")')
  await click('.sw-room__actions button', 'New swarm')
  await click('.sw-launch [aria-label=Cancel]')
  await click('.sw-room__actions button', 'Stop')
  emit({ type: 'swarm', swarm: { ...swarm, id: 'past', mission: 'Old demo', status: 'stopped', interrupted: true } })
  await click('.sw-history summary')
  await click('.sw-past__row')
  await until('q(".sw-recovery")?.innerText.includes("Gets a restart notice")')
  assert(calls.some(c => c[0] === 'recovery' && c[1] === 'past'))
  assert(!calls.some(c => c[0] === 'resume'))
  await click('.sw-recovery button', 'Resume swarm')
  await click('.sw-room__actions button', 'Stop')
  assert.deepEqual(calls.filter(c => c[0] === 'resume'), [['resume', 'past', plan]])
  assert.deepEqual(calls.filter(c => c[0] === 'stop').map(c => c[1]), ['demo', 'past'])
  await click('.sw-tab')
  await click('.sw-history summary')
  await click('.sw-past__row')
  await click('.sw-room-menu summary')
  await click('.sw-room-menu button')
  assert(calls.some(c => c[0] === 'remove' && c[1] === 'past'))
  await click('.sw-room__actions button', 'Terminals')
  await until('q(".la-pad")')
  console.log('PASS Swarm room: mocked history, stop/resume, spending, evidence, filters, retry, cancel, direction, chat and saved commands')
}

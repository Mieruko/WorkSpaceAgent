// node scripts/ui-swarm-mission.cjs [out] [screenshot directory] [--before|--fixture|--reassigned|--hub|--cli]
// The fixture drives renderer events independently of the hub. The CLI run uses the real
// IPC, hub and PTY manager with one stand-in terminal per case, all running concurrently.
const assert = require('node:assert/strict')
const { setTimeout: wait } = require('node:timers/promises')
const { run } = require('./ui-swarm-delivery.cjs')

function fixture(w, members, before) {
  const { app, ipcMain } = require('electron')
  const at = Date.now()
  const team = { id: 'team', workspaceId: w.id, root: 'Sample', mission: 'Review the release notes',
    members, status: 'running', boardSlug: 'swarm-team', createdAt: at }
  const captain = { swarmId: team.id, paneId: 'lead', name: 'Captain', activity: 'idle', pending: 0 }
  const phases = [
    ['not_pasted', 'Mission not pasted', 'A draft is open. Clear it when you are ready.'],
    ['pasted', 'Mission pasted · Enter unconfirmed', 'The terminal has not confirmed the Enter key.'],
    ['sent', 'Mission sent · Waiting for a reply', 'Captain has not started working yet.']
  ]
  const state = ([stage, , text]) => ({ ...captain,
    mission: { stage, text, at }, hold: { kind: 'unconfirmed', text: 'Check delivery', at },
    warning: { at, text: 'The mission is still waiting for the Lead terminal. Open Terminals and check the CLI.' }
  })
  const task = { id: 'review', swarmId: team.id, title: 'Check release dates', spec: 'Read the changelog.',
    acceptance: [], files: [], checks: [], dependsOn: [], agent: 'codex', status: 'awaiting_lead',
    createdBy: 'Captain', createdAt: at, updatedAt: at, attempts: 1, version: 1 }
  let calls = 0
  let requests = 0
  app.once('browser-window-created', () => {
    const stub = (name, fn) => {
      ipcMain.removeHandler('swarm:' + name)
      ipcMain.handle('swarm:' + name, fn)
    }
    stub('recovery', () => ({ swarmId: team.id, leadTasks: [], questions: [], paused: false, unlinked: 0,
      sessions: members.map(({ paneId }) => ({ paneId, terminal: 'running', session: 'new', attach: false,
        attached: true, taskIds: [], messageIds: [], held: 0, briefing: 'none', checkIds: paneId === 'lead' ? ['request'] : [] })) }))
    stub('skills', () => [{ name: 'review', source: 'codex-skill', agents: ['codex'], scope: 'project' }])
    stub('send', (event, swarmId, to, text) => {
      requests++
      const at = Date.now()
      event.sender.send('swarm:event', { type: 'message', message: { id: 'request', swarmId, to, text, at,
        from: 'user', delivered: false, deliveries: { lead: { state: 'unknown', at, reason: 'Check delivery before you send again.' } } } })
      return 'request'
    })
    stub('list', () => ({ swarms: [team], messages: [], members: [state(phases[1])], tasks: [task] }))
    stub('stop', async (event, id) => {
      assert.equal(id, team.id)
      calls++
      await wait(120)
      // A failed response alone must work even without the corresponding event.
      if (calls === 1) return { saved: false, reason: 'Disk full.' }
      if (calls === 2) {
        event.sender.send('swarm:event', { type: 'swarm', swarm: { ...team, status: 'stopped',
          interrupted: true, unsaved: { at, text: 'Write failed.' } } })
        return { saved: false, reason: 'Write failed.' }
      }
      event.sender.send('swarm:event', { type: 'swarm', swarm: { ...team, status: 'stopped' } })
      return { saved: true }
    })
  })
  return { again: false, drive: async ({ wc, mode, until, js, click, size, fill }) => {
    const update = state => wc.send('swarm:event', { type: 'member', state })
    // Keep the host profile path out of evidence screenshots.
    await js('q(".statusbar__path span").textContent = "Sample"')
    await mode('Swarm')
    await until('q(".sw-team")')
    if (w.panes[1].swarmId === 'other') {
      const available = selector => js('all(' + JSON.stringify(selector) + ').filter(b => !b.disabled && b.innerText.includes("Open terminal")).length')
      assert.equal(await available('[data-mission] button'), 0)
      assert.ok(await js('q(".sw-mate").disabled'), 'Cannot open a reassigned Lead pane from Overview')
      await click('#sw-team-team-tab')
      assert.ok(await js('q(".sw-room-page--team .sw-mate").disabled'))
      await click('#sw-team-tasks-tab')
      await click('.sw-task-item')
      assert.equal(await available('.sw-task-workspace button'), 0)
      wc.send('swarm:event', { type: 'swarm', swarm: { ...team, recovered: true } })
      wc.send('swarm:event', { type: 'message', message: { id: 'request', swarmId: team.id, from: 'user', to: captain.name,
        text: 'Checking a message.', at, delivered: false, deliveries: { lead: { state: 'unknown', at, reason: 'Send again.' } } } })
      await click('#sw-team-messages-tab')
      await until('q(".sw-check")')
      assert.equal(await available('.sw-check button'), 0)
      await click('#sw-team-recovery-tab')
      await until('q(".sw-recovery")?.innerText.includes("Checking a message.")')
      assert.equal(await available('.sw-recovery button'), 2, 'Only Atlas and Nova are available')
      await mode('Code')
      const header = 'all(".pane__header").find(h => h.querySelector(".pane__index").innerText === "2")'
      await until(header)
      const checkOwner = async () => {
        assert.doesNotMatch(await js(header + '.querySelector(".pane__agent").title'), /Captain/)
        assert.doesNotMatch(await js(header + '.innerText'), /Mission pasted|Enter unconfirmed|Check delivery/i)
      }
      await checkOwner()
      const other = { ...team, id: 'other', members: [{ ...members[0], name: 'Delta' }] }
      wc.send('swarm:event', { type: 'swarm', swarm: other })
      const owner = { ...captain, swarmId: other.id, name: 'Delta', activity: 'working' }
      wc.send('swarm:event', { type: 'updates', messages: [], members: [owner, state(phases[1])] })
      await until(header + '.querySelector(".pane__agent").title.includes("Delta") && ' + header + '.innerText.includes("Working")')
      await checkOwner()
      console.log('PASS reassigned pane in mission, overview, team, task, chat, recovery and Code')
      return
    }
    if (before) {
      await until('q(".sw-team").innerText.includes("Check delivery") && q(".sw-team").innerText.includes("still waiting")')
      await size(1100, 740, 'before-swarm')
      await click('#sw-team-tasks-tab')
      await size(1100, 740, 'before-tasks')
      return
    }
    for (const phase of phases) {
      const [stage, label, reason] = phase
      update(state(phase))
      await until('q("[data-mission=' + stage + ']")')
      for (const page of ['overview', 'tasks', 'messages']) {
        await click('#sw-team-' + page + '-tab')
        const text = await js('q(".sw-room").innerText')
        for (const expected of [label, reason, 'Captain', 'Pane 2']) assert.ok(text.includes(expected), text)
        assert.equal(text.split(reason).length, 2)
        assert.doesNotMatch(text, /Check delivery|still waiting for the Lead|resend|send again/i)
        if (page !== 'messages') await size(1100, 740, 'after-' + page + '-' + stage)
      }
      await click('.fleet')
      const item = '.ov-pop [data-event="mission:team"]'
      await until('q(' + JSON.stringify(item) + ')')
      const row = await js('q(' + JSON.stringify(item) + ').innerText')
      assert.ok(row.includes(label) && row.includes(reason) && row.includes('Pane 2'), row)
      assert.equal(await js('all(".ov-pop .ov-row").length'), 1)
      await size(900, 600, 'after-needs-you-' + stage)
      if (stage === 'pasted') await click(item)
      else if (stage === 'sent') {
        await click('.ov-pop header button', 'Open overview')
        await click('.ov-page [data-event="mission:team"]')
      } else {
        await click('.fleet')
        await js('q("[data-mission] button").focus()')
        for (const type of ['keyDown', 'keyUp']) await wc.debugger.sendCommand('Input.dispatchKeyEvent', {
          type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: type === 'keyDown' ? '\r' : ''
        })
      }
      await until('q(".pane--focused .pane__index")?.innerText === "2"')
      await until('q(".pane--focused .sw-member-signal")?.title === ' + JSON.stringify(reason))
      await mode('Swarm')
    }
    for (const [stage, reason] of [
      ['not_pasted', 'The mission was removed from the input. It goes along with your next message to Captain.'],
      ['pasted', 'The CLI ended before Enter. It goes along with your next message to Captain.']
    ]) {
      update({ ...captain, mission: { stage, text: reason, at } })
      await until('q("[data-mission=' + stage + '] p")?.innerText === ' + JSON.stringify(reason))
      assert.doesNotMatch(await js('q(".sw-room").innerText'), /resend|send again|automatically|by itself/i)
      assert.equal(await js('!!q(".fleet__count")'), stage === 'pasted')
    }
    update(captain)
    await until('!q("[data-mission]") && !q(".fleet__count")')
    // One broadcast, two independent terminals. Count only checks outside the mission.
    const broadcast = (atlas, lead = 'unknown', nova = 'sent') => {
      wc.send('swarm:event', { type: 'message', message: { id: 'broadcast', swarmId: team.id, at, from: 'user',
        to: 'all', text: '/review dates', command: { skill: 'review', args: 'dates', source: 'codex-skill' },
        delivered: true, deliveries: { lead: { state: lead, at }, atlas: { state: atlas, at }, nova: { state: nova, at } } } })
    }
    const stage = state(phases[1])
    stage.mission.messageIds = ['broadcast']
    update(stage)
    broadcast('sent')
    const summary = 'q("[data-message=broadcast] summary")'
    await until('q("[data-message=broadcast] [data-recipient=lead]")?.textContent.includes("Included with the mission")')
    const readSummary = () => js('[' + summary + '.innerText, ' + summary + '.classList.contains("sw-delivery__check")]')
    const first = await readSummary()
    await size(1100, 740, 'after-broadcast')
    broadcast('unknown')
    await until('q("[data-message=broadcast] [data-recipient=atlas]")?.dataset.state === "unknown"')
    assert.deepEqual([first, await readSummary()], [['2 sent', false], ['1 sent, 1 needs a check', true]])
    await click('[data-message=broadcast] summary')
    assert.ok(await js('!!by("[data-message=broadcast] [data-recipient=atlas] button", "Resend")'))
    broadcast('answered', 'ended', 'read')
    await until('q("[data-message=broadcast] [data-recipient=atlas]")?.dataset.state === "answered"')
    const repeat = '!!by("[data-message=broadcast] button", "Run again")'
    assert.ok(!await js(repeat), 'a settled receipt cannot override a pasted mission')
    const sent = state(phases[2])
    sent.mission.messageIds = ['broadcast']
    update(sent)
    await until('q("[data-mission=sent]")')
    assert.ok(!await js(repeat), 'a settled receipt cannot override a sent mission')
    broadcast('answered', 'sent', 'read')
    await until('q("[data-message=broadcast] [data-recipient=lead]")?.dataset.state === "sent"')
    await click('[data-message=broadcast] button', 'Save as /command')
    await fill('.sw-msg__name', 'repeatDates')
    await click('.sw-msg__save button', 'Save')
    await fill('.sw-composer__text', '/')
    await until('by(".sw-pop__name", "/review")')
    assert.doesNotMatch(await js('q(".sw-pop__list").innerText'), /repeatDates|review dates/i)
    await fill('.sw-composer__text', '/review dates')
    await until('q(".sw-composer__send").disabled && q(".sw-composer [role=status]")')
    await js('q(".sw-composer__text").dispatchEvent(new KeyboardEvent("keydown", {key: "Enter", bubbles: true}))')
    await js('q(".sw-composer").requestSubmit()')
    await size(1100, 740, 'after-skill')
    assert.equal(requests, 0, 'Enter and form submission cannot bypass the disabled button')
    assert.equal(await js('q(".sw-composer__text").value'), '/review dates')
    broadcast('answered', 'ended', 'read')
    update(captain)
    await until(repeat)
    await until('!q(".sw-composer__send").disabled')
    await fill('.sw-composer__text', '/')
    await until('by(".sw-pop__name", "/repeatDates") && q(".sw-pop__desc--text")')
    await fill('.sw-composer__text', '')
    console.log('PASS broadcast counts, warning style, separate Atlas action and settled Run again')
    // A message can have an open resend confirmation when a mission enters the pasted stage.
    const message = { id: 'earlier', swarmId: team.id, at, from: 'user', to: captain.name,
      text: 'Check the changelog.', delivered: false, deliveries: { lead: {
        state: 'unknown', at, reason: 'Check the terminal before resending.' } } }
    wc.send('swarm:event', { type: 'message', message })
    await click('.sw-check button', 'Resend')
    await until('by(".sw-check button", "Confirm resend")')
    update(state(phases[1]))
    await until('q("[data-mission=pasted]") && !by(".sw-check button", "Confirm resend")')
    assert.doesNotMatch(await js('q(".sw-room").innerText'), /resend|send again/i)
    update(captain)
    await until('by(".sw-check button", "Resend")')
    wc.send('swarm:event', { type: 'message', message: { ...message, delivered: true, deliveries: { lead: { state: 'answered', at } } } })
    // Send a real Task Monitor request. Its receipt and chat row outlive the mission change.
    wc.send('swarm:event', { type: 'swarm', swarm: { ...team, recovered: true } })
    await click('#sw-team-tasks-tab')
    await click('.sw-task-item')
    await click('.sw-direction button', 'Request a change')
    await fill('.sw-direction textarea', 'Check the dates.')
    await click('.sw-direction button', 'Send request to Captain')
    await until('q(".sw-task-feedback")?.innerText.includes("send again")')
    await click('.sw-direction button', 'Request a change')
    await fill('.sw-direction textarea', 'Check the dates.')
    await click('.sw-direction button', 'Send request to Captain')
    await until('q(".sw-direction [role=alert]")?.textContent.includes("still pending")')
    assert.equal(requests, 1)
    await click('.sw-direction button', 'Close')
    update(state(phases[1]))
    await until('q("[data-mission=pasted]")')
    const safe = async selector => {
      const text = await js('q(' + JSON.stringify(selector) + ').innerText')
      assert.doesNotMatch(text, /resend|send again/i, selector)
      assert.equal(text.split(phases[1][2]).length, 2, selector + ' should show one mission reason')
    }
    await safe('.sw-room')
    for (const page of ['messages', 'overview', 'recovery']) {
      await click('#sw-team-' + page + '-tab')
      if (page === 'recovery') await until('q(".sw-recovery")?.innerText.includes("Check the dates.")')
      await safe('.sw-room')
    }
    update(captain)
    await click('#sw-team-tasks-tab')
    await until('q(".sw-task-feedback")?.innerText.includes("send again")')
    update(state(phases[1]))
    await until('q("[data-mission=pasted]")')
    await click('.fleet')
    await until(`q('.ov-pop [data-event="mission:team"]')`)
    await safe('.ov-pop')
    // An older unconfirmed request remains separate until the hub identifies the shared Enter.
    const deliveries = 'all(".ov-pop [data-kind=delivery]")'
    assert.equal(await js(deliveries + '.length'), 1)
    const bundled = state(phases[1])
    bundled.mission.messageIds = ['request']
    update(bundled)
    await until(deliveries + '.length === 0')
    await until('q(".sw-task-feedback")?.innerText.includes("Included with the mission")')
    wc.send('swarm:event', { type: 'message', message })
    await until(deliveries + '.length === 1')
    assert.equal(await js(deliveries + '[0].querySelector(".ov-reason").innerText'), 'Check delivery')
    await safe('.ov-pop')
    await click('.ov-pop header button', 'Open overview')
    await until(`q('.ov-page [data-event="mission:team"]')`)
    await safe('.ov-page')
    await mode('Swarm')
    await click('#sw-team-recovery-tab')
    await until('q(".sw-recovery")?.innerText.includes("Connected")')
    assert.doesNotMatch(await js('q(".sw-recovery").innerText'), /Check the dates|Check delivery/i)
    update(captain)
    wc.send('swarm:event', { type: 'message', message: { ...message, delivered: true, deliveries: { lead: { state: 'answered', at } } } })
    wc.send('swarm:event', { type: 'message', message: { ...message, id: 'request', delivered: true, deliveries: { lead: { state: 'answered', at } } } })
    assert.deepEqual(await js(`
      const stopButton = by(".sw-room__actions button", "Stop")
      stopButton.click()
      stopButton.click()
      Promise.resolve().then(() => [stopButton.disabled, stopButton.innerText.trim()])
    `), [true, 'Saving…'])
    await until('q("[data-stop]")?.innerText.includes("Disk full")')
    const checkStop = async () => {
      assert.equal(await js('all("[data-stop] [role=alert]").length'), 1)
      assert.equal(await js('q(".sw-state").innerText'), 'Stop not saved')
      assert.doesNotMatch(await js('q(".sw-room").innerText'), /Resume swarm|Connect members|Stopped\./)
      assert.match(await js('q("[data-stop]").innerText'), /this session.*not saved.*interrupted/s)
    }
    await checkStop()
    assert.equal(calls, 1)
    await click('[data-stop] button', 'Retry save')
    await until('q("[data-stop]")?.innerText.includes("Write failed")')
    await checkStop()
    await size(900, 600, 'after-stop')
    await click('[data-stop] button', 'Retry save')
    await until('!q("[data-stop]") && q(".sw-state").innerText === "Stopped" && !q(".fleet__count")')
    assert.equal(calls, 3)
    console.log('PASS mission progression, focus on second pane, Stop failure, duplicate click and retry')
  } }
}

// Inject faults at the hub's sendPrompt boundary. The hub generates the actual mission,
// receipt and hold, including the wording displayed in Code and all room tabs.
function hubFailure(failure, { w, members }) {
  const { app, ipcMain } = require('electron')
  const source = require('node:path').resolve(process.argv[2], '../src/main/features/swarm.ts')
  const { SwarmHub } = require('tsx/cjs/api').require(source, __filename)
  console.log('Testing', failure, 'with', source)
  let clock = Date.now()
  let status = 'starting'
  let attempts = 0
  let receipt
  let send = () => {}
  const hub = new SwarmHub({
    now: () => clock, lastOutputAt: () => clock, status: () => status,
    screen: () => '› Ask Codex to do anything\n  ? for shortcuts',
    sendPrompt: (_pane, _text, done) => {
      attempts++
      if (failure === 'write') throw Error('EPIPE')
      receipt = done // no callback until the user submits manually
    },
    write() {}, notify() {}, save() {}, emit: e => send(e), restart: () => false,
    timing: { coalesceMs: 0 }
  })
  const team = hub.start({ workspaceId: w.id, root: w.path, mission: 'Review the release notes', members })
  for (const p of w.panes) p.swarmId = team.id
  const message = hub.send(team.id, 'user', 'Captain', 'Check release dates.')
  status = 'idle'
  clock += 1500
  hub.pump()
  const delivery = () => hub.snapshot().messages.find(m => m.id === message.id).deliveries.lead.state
  const leadMission = () => hub.memberStates().find(m => m.paneId === 'lead').mission
  app.once('browser-window-created', () => {
    ipcMain.removeHandler('swarm:list')
    ipcMain.handle('swarm:list', () => hub.snapshot())
  })
  return { again: false, drive: async ({ wc, js, until, click, mode, size, fill }) => {
    send = event => wc.send('swarm:event', event)
    await js('q(".statusbar__path span").textContent = "Sample"')
    await mode('Swarm')
    await until('q("[data-mission=pasted]")')
    await click('#sw-' + team.id + '-messages-tab')
    const noRepeat = async () => assert.ok(!await js('!!by(".sw-msg__actions button", "Run again")'), 'Run again during ' + delivery())
    if (failure === 'timeout') {
      assert.equal(delivery(), 'sending')
      assert.deepEqual(leadMission().messageIds, [message.id])
      await until('q(".sw-recipient")?.dataset.state === "sending"')
      await noRepeat()
      await fill('.sw-composer__text', '/')
      await until('q(".sw-pop__list")')
      assert.doesNotMatch(await js('q(".sw-pop__list").innerText'), /Check release dates/)
      await fill('.sw-composer__text', '@Captain Check release dates.')
      await until('q(".sw-composer__send").disabled && q(".sw-composer [role=status]")')
      await fill('.sw-composer__text', '@Captain A different question')
      await until('!q(".sw-composer__send").disabled')
      await fill('.sw-composer__text', '')
      console.log('PASS before timeout: no Run again, recent shortcut or identical send to Captain')
      clock += 180000
      hub.pump()
    }
    const mission = leadMission()
    assert.equal(attempts, 1)
    assert.equal(mission.stage, 'pasted')
    assert.deepEqual(mission.messageIds, [message.id])
    assert.match(mission.text, failure === 'timeout' ? /3 minutes/ : /writing.*failed/i)
    assert.equal(delivery(), 'unknown')
    await until('q(".sw-recipient")?.dataset.state === "unknown"')
    await noRepeat()
    const check = async selector => {
      const text = await js('q(' + JSON.stringify(selector) + ').innerText')
      assert.doesNotMatch(text, /resend|send(?:ing)? (?:it )?again/i, selector)
      assert.equal(text.split(mission.text).length, 2, text)
    }
    for (const tab of ['overview', 'tasks', 'messages']) {
      await click('#sw-' + team.id + '-' + tab + '-tab')
      await check('.sw-room')
    }
    await until('q(".sw-recipient")?.innerText.includes("Included with the mission")')
    await mode('Code')
    await until('q(".pane__header .sw-member-signal")?.title === ' + JSON.stringify(mission.text))
    await check('.pane__header')
    await click('.fleet')
    await until('q(".ov-pop [data-event^=mission]")')
    assert.equal(await js('all(".ov-pop .ov-row").length'), 1)
    await check('.ov-pop')
    await size(1100, 740, 'hub-' + failure)
    await click('.ov-pop header button', 'Open overview')
    await until('q(".ov-page [data-event^=mission]")')
    await check('.ov-page')
    assert.equal(await js('all(".ov-page [data-event^=delivery]").length'), 0)
    if (failure === 'timeout') {
      receipt(true, 'manual')
      hub.pump()
      await until('!q(".fleet__count") && !q(".ov-page [data-event^=delivery]")')
      await mode('Swarm')
      await until('q("[data-mission=sent]") && !q(".sw-check")')
      await noRepeat()
      assert.equal(attempts, 1)
      console.log('PASS manual Enter cleared both alerts for a single prompt')
    }
    console.log('PASS', failure, mission.text, 'in Swarm, Tasks, Messages, Code and Overview')
  } }
}

module.exports.scenario = stage => stage === 'cli' ? claude() : {
  attach() {},
  setup({ w, members }) {
    if (stage === 'write' || stage === 'timeout') return hubFailure(stage, { w, members })
    // Lead deliberately occupies the second pane.
    if (stage === 'reassigned') Object.assign(w.panes[0], { swarmId: 'other', label: 'Delta' })
    w.panes = [w.panes[1], w.panes[0], w.panes[2]]
    return fixture(w, members, stage === 'before')
  }
}

if (require.main === module) {
  const only = ['before', 'fixture', 'reassigned', 'cli'].find(name => process.argv.includes('--' + name))
  const hub = ['timeout', 'write']
  run('mission', only ? [only] : process.argv.includes('--hub') ? hub : ['fixture', 'reassigned', ...hub, 'cli'])
}

// Full-width rules are adjacent to the prompt and footer, as observed through ConPTY.
// Resizes repaint at the new column count, including while snow redraws continue.
function claude() {
  const ids = ['idle', 'draft', 'dialog', 'swallowed', 'narrow', 'hint', 'frozen', 'login']
  const terminals = new Map()
  const animated = id => !['hint', 'swallowed', 'login', 'frozen'].includes(id)
  const hint = 'Try "fix tests"'
  const token = 'Sample release · kiểm thử 雪'
  const snow = '\x1b[?25l\x1b[1;40H⠈ \x1b[2;32H✻\x1b[4;3H\x1b[?25h'
  const menu = '\x1b[2J\x1b[HDo you trust this folder?\r\n❯ 1. Yes, proceed\r\n  2. No\r\nEnter to confirm · esc to cancel'
  const screen = t => {
    if (t.dialog) return menu
    const rule = '─'.repeat(t.cols)
    const status = t.frozen ? '✻ Working… (esc to interrupt)\r\n' : ''
    const frame = '\x1b[2J\x1b[H  Claude Code v2.1.358\r\n\r\n' + status + rule + '❯\u00a0' + t.input + '\r\n' + rule + '  ⏵⏵ auto mode on'
    // A fresh login menu follows the old composer. Text above a live composer can be scrollback.
    return t.login ? frame + '\r\nSelect login method:\r\n  1. Claude account\r\n  2. Console\r\n' + rule : frame
  }
  const counts = () => Object.fromEntries([...terminals].map(([id, t]) =>
    [id, [t.pastes.length, t.keys, t.received, t.frames, [...t.widths]]]))
  const eventually = async (test, ms = 12000) => {
    const end = Date.now() + ms
    while (Date.now() < end) {
      if (await test()) return true
      await wait(120)
    }
    return false
  }
  return {
    attach(id, emit, command, cols) {
      assert.ok(ids.includes(id), 'unexpected CLI ' + id)
      assert.ok(!terminals.has(id))
      terminals.set(id, { emit, cols, widths: new Set([cols]), dialog: id === 'dialog', frozen: id === 'frozen', frames: 0,
        input: id === 'draft' ? hint : id === 'hint' ? '\x1b[2m' + hint + '\x1b[m' : '',
        keys: 0, pastes: [], received: 0 })
    },
    welcome(id) {
      const t = terminals.get(id)
      t.ready = true
      t.emit(screen(t))
      if (animated(id)) t.timer = setInterval(() => {
        if (t.dialog) return
        t.frames++
        t.emit(snow)
      }, 150)
    },
    resize(id, cols) {
      const t = terminals.get(id)
      t.widths.add(cols)
      t.cols = cols
      if (t.ready) t.emit(screen(t))
    },
    detach(id) { clearInterval(terminals.get(id).timer) },
    write(id, data) {
      if (data !== '\r') return
      const t = terminals.get(id)
      t.keys++
      // The mock ignores automatic Enter, leaving the exact paste in the composer.
      if (t.manual && t.input) {
        t.received++
        t.input = ''
        t.emit(screen(t))
      }
    },
    paste(id, text) {
      const t = terminals.get(id)
      t.pastes.push(text)
      t.login = id === 'login'
      t.input = '[Pasted text #1 +' + (text.split('\n').length - 1) + ' lines]'
      t.emit(screen(t))
    },
    enter(id) {
      const t = terminals.get(id)
      if (id !== 'swallowed') {
        t.received++
        t.input = ''
      }
      // Swallowed Enter: write succeeded but the text remains. No simulated reply.
      return screen(t)
    },
    setup({ w }) {
      w.panes = ids.map(id => ({ id, label: id, agent: 'claude', model: 'model-' + id }))
      return { again: false, start: true, drive: async ({ js, mode, until, click }) => {
        assert.ok(await eventually(() => ids.every(id => terminals.get(id)?.ready)), 'mock terminals missing: ' + [...terminals.keys()])
        await js('window.api.pty.resize("narrow", 94, 22)')
        const teams = ids.map(id => ({ workspaceId: w.id, root: w.path, mission: token + ' ' + id,
          members: [{ paneId: id, name: 'Captain', agent: 'claude', role: 'coordinator', model: 'model-' + id }] }))
        // A confirmed mission may disappear before list() if the first activity follows Enter.
        await js(`
          window.missionTrail = {}
          window.stopMissionTrail = window.api.swarm.onEvent(event => {
            const members = event.type === 'member' ? [event.state] : event.type === 'updates' ? event.members : []
            for (const m of members) {
              const stages = window.missionTrail[m.paneId] ??= []
              const stage = m.mission?.stage ?? 'cleared'
              if (stages.at(-1) !== stage) stages.push(stage)
            }
          })
          void 0`)
        await js('Promise.all(' + JSON.stringify(teams) + '.map(team => window.api.swarm.start(team)))')
        await js('window.api.pty.resize("narrow", 44, 22)')
        await mode('Swarm')
        await wait(3500)
        const snapshot = () => js('window.api.swarm.list().then(s => Object.fromEntries(s.members.map(m => [m.paneId, m.mission])))')
        const held = await snapshot()
        console.log('Blocked [pastes, Enter writes, CLI receipts, snow frames, widths]', counts(), held)
        await click('.sw-tab[title$=" frozen"]')
        await until('q("[data-mission=not_pasted]")?.innerText.includes("Waiting for the current turn to finish")')
        assert.equal(await js('q("[data-mission] p").innerText'), held.frozen.text)
        for (const id of ['draft', 'dialog', 'frozen']) {
          const t = terminals.get(id)
          assert.deepEqual([t.pastes.length, t.keys], [0, 0], id)
          // The simulated user clears the draft or dismisses the dialog without app keystrokes.
          t.dialog = false
          t.frozen = false
          t.input = ''
          t.emit(screen(t))
        }
        await eventually(() => ids.every(id => id === 'login' || terminals.get(id).keys > 0))
        await wait(4500) // Cover the entire four-attempt Enter window.
        const final = await snapshot()
        console.log('After release [pastes, Enter writes, CLI receipts, snow frames, widths]', counts(), final)
        for (const id of ids) {
          const t = terminals.get(id)
          assert.equal(t.pastes.length, 1, id + ' paste')
          assert.ok(t.pastes[0].includes(token + ' ' + id), id + ' must receive its own Unicode mission')
          if (id === 'swallowed') assert.ok(t.keys >= 1 && t.keys <= 4, 'Enter retries require an intact paste')
          else assert.equal(t.keys, id === 'login' ? 0 : 1, id + ' Enter writes')
          assert.equal(t.received, id === 'swallowed' || id === 'login' ? 0 : 1, id + ' submissions')
          if (animated(id)) assert.ok(t.frames >= 5, id)
        }
        assert.ok([94, 44].every(n => terminals.get('narrow').widths.has(n)), 'real PTY resize at startup')
        console.log('PASS fake Claude. Login after paste received no Enter. Frozen turn released once.')
        await click('.sw-tab[title$=" swallowed"]')
        await until('q("[data-mission=pasted]")')
        assert.equal(await js('q("[data-mission] p").innerText'), final.swallowed.text)
        assert.doesNotMatch(await js('q(".sw-room").innerText'), /resend|send again/i)
        assert.ok(!await js('window.missionTrail.swallowed.includes("sent")'), 'no false confirmation before manual Enter')
        const swallowed = terminals.get('swallowed')
        const automatic = swallowed.keys
        swallowed.manual = true
        await js('window.api.pty.write("swallowed", "\\r")')
        assert.ok(await eventually(() => swallowed.received === 1), 'the user submits the existing paste')
        await until('!q("[data-mission=pasted]")')
        assert.deepEqual([swallowed.pastes.length, swallowed.keys, swallowed.received], [1, automatic + 1, 1])
        console.log('Manual Enter [pastes, Enter writes, CLI receipts]', [swallowed.pastes.length, swallowed.keys, swallowed.received])
        // Require the actual hub field, even if the renderer fixture passed.
        for (const id of ['draft', 'dialog', 'frozen']) {
          assert.equal(held[id]?.stage, 'not_pasted', id + ' mission stage while blocked')
          assert.ok(held[id].text.trim())
        }
        assert.equal(final.login?.stage, 'pasted')
        assert.equal(final.swallowed?.stage, 'pasted')
        const trail = await js('window.stopMissionTrail(); window.missionTrail')
        console.log('Mission events from IPC', trail)
        assert.ok(trail.hint.includes('sent'), 'the CLI accepted the mission before activation')
        assert.deepEqual(trail.login, ['not_pasted', 'pasted'])
        assert.ok(trail.swallowed.includes('sent') && trail.swallowed.at(-1) !== 'pasted')
        assert.notEqual((await snapshot()).swallowed?.stage, 'pasted')
        console.log('PASS simulated Claude 2.1.358. Manual Enter cleared the alert. No model or reply.')
      } }
    }
  }
}

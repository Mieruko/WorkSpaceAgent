import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Swarm, SwarmMemberState, SwarmMessage, SwarmTask } from '@shared/features/swarm'
import { recoveryOverview } from './recovery'
import { directionDelivery, directionMessage, memberAssignment, memberSignals, taskControls, taskLabel, taskView } from './task-monitor'

const swarm: Swarm = {
  id: 's', workspaceId: 'w', root: '.', mission: 'Build', boardSlug: 'swarm-s', createdAt: 1, status: 'running',
  members: [
    { name: 'Captain', paneId: 'lead', agent: 'claude', role: 'coordinator' },
    { name: 'Atlas', paneId: 'worker', agent: 'codex', role: 'builder' },
    { name: 'Nova', paneId: 'reviewer', agent: 'claude', role: 'reviewer' }
  ]
}
const task = (id: string, patch: Partial<SwarmTask> = {}): SwarmTask => ({
  id, swarmId: 's', title: `${id} Task`, spec: 'Implement', acceptance: ['Works'], files: [], checks: [], dependsOn: [],
  agent: 'codex', assignee: 'Atlas', status: 'queued', createdBy: 'Captain', createdAt: 1, updatedAt: 2, attempts: 1, version: 3, ...patch
})
const member = (paneId: string, activity: SwarmMemberState['activity']): SwarmMemberState => ({
  swarmId: 's', paneId, name: paneId, activity, pending: 0
})
const accepted: NonNullable<SwarmTask['accepted']> = { by: 'Captain', at: 10, revision: 'r', integratedRevision: 'root-r', evidence: [{ criterion: 'Works', evidence: 'Verified flow' }], limitations: [] }

test('worker evidence, passing checks and advisory approval never count as Lead acceptance', () => {
  const t = task('W1', { status: 'awaiting_lead', workerId: 'worker', reviewerId: 'reviewer',
    checkResult: { passed: true, output: '', revision: 'r' }, review: { status: 'valid', approved: true, notes: 'OK' } })
  const view = taskView(t, { swarm, tasks: [t], members: [] })
  assert.equal(view.group, 'lead')
  assert.equal(view.owner, 'Captain')
  assert.equal(view.paneId, 'lead', 'a review result must direct attention back to Lead')
  assert.equal(memberAssignment(swarm.members[0], { swarm, tasks: [t], members: [] }), '1 task awaiting Lead')
  assert.equal(memberAssignment(swarm.members[1], { swarm, tasks: [t], members: [] }), undefined)
})

test('idle terminals cannot silently finish work; approvals and exited workers expose a blocker', () => {
  const t = task('W1', { status: 'running', workerId: 'worker' })
  const context = { swarm, tasks: [t], members: [member('worker', 'idle')] }
  assert.equal(taskView(t, context).group, 'active')
  context.members = [member('worker', 'approval')]
  assert.equal(taskView(t, context).phase, 'Needs input')
  context.members = [member('worker', 'left')]
  assert.equal(taskView(t, context).phase, 'Member unavailable')
  assert.equal(taskView(t, context).paneId, undefined)
})

test('a historical approval note is a fallback only when live member state is unavailable', () => {
  const t = task('W1', { status: 'running', workerId: 'worker', note: 'Waiting for approval in its terminal.' })
  const view = (...members: SwarmMemberState[]) => taskView(t, { swarm, tasks: [t], members })
  assert.equal(view().phase, 'Needs input')
  for (const activity of ['working', 'idle'] as const) {
    const current = view(member('worker', activity))
    assert.equal(current.group, 'active')
    assert.equal(current.signal, undefined)
    assert.doesNotMatch(current.reason, /approval/i)
  }
  assert.equal(view(member('worker', 'left')).phase, 'Member unavailable')
  assert.equal(view(member('worker', 'approval')).phase, 'Needs input')
})

test('prerequisites need accepted completion, including missing, cancelled and failed tasks', () => {
  for (const status of ['running', 'awaiting_lead', 'failed', 'cancelled'] as const) {
    const predecessor = task('W1', { status })
    const dependent = task('W2', { dependsOn: [predecessor.id] })
    assert.equal(taskView(dependent, { swarm, tasks: [predecessor, dependent], members: [] }).group, 'blocked')
  }
  const dependent = task('W2', { dependsOn: ['missing'] })
  assert.match(taskView(dependent, { swarm, tasks: [dependent], members: [] }).reason, /Missing prerequisite/)
  dependent.dependsOn = ['W1']
  assert.equal(taskView(dependent, { swarm, tasks: [task('W1', { status: 'done', accepted }), dependent], members: [] }).group, 'queued')
})

test('legacy done claims and Lead-owned tasks do not masquerade as accepted worker results', () => {
  const legacy = task('W1', { status: 'done', workerId: 'worker' })
  const context = { swarm, tasks: [legacy], members: [] }
  assert.equal(taskView(legacy, context).group, 'lead')
  assert.equal(taskView({ ...legacy, accepted }, context).owner, 'Captain')
  assert.equal(taskView({ ...legacy, accepted }, context).paneId, 'lead')
  const direct = task('W2', { status: 'awaiting_lead', execution: 'lead' })
  assert.equal(taskView(direct, context).phase, 'Lead-owned work')
  assert.ok(!taskView(direct, context).reason.includes('Execution finished'))
})

test('budget pauses block new dispatch but do not mislabel ongoing execution as stopped', () => {
  const paused = { ...swarm, paused: true }
  const queued = task('W1')
  assert.equal(taskView(queued, { swarm: paused, tasks: [queued], members: [] }).phase, 'Budget paused')
  const running = task('W2', { status: 'running' })
  assert.equal(taskView(running, { swarm: paused, tasks: [running], members: [] }).group, 'active')
  assert.equal(taskView(running, { swarm: { ...swarm, status: 'stopped', interrupted: true }, tasks: [running], members: [] }).phase, 'Interrupted')
})

test('checks belong to the app; review ownership follows the reviewer and ignores another swarm', () => {
  const t = task('W1', { status: 'reviewing', workerId: 'worker', reviewerId: 'reviewer', reviewer: 'Nova' })
  const context = { swarm, tasks: [t], members: [{ ...member('reviewer', 'approval'), swarmId: 'another-swarm' }] }
  assert.equal(taskView(t, context).owner, 'Nova')
  assert.equal(taskView({ ...t, execution: 'lead', assignee: 'Captain' }, context).paneId, 'reviewer')
  assert.equal(taskView(t, context).group, 'active')
  assert.match(memberAssignment(swarm.members[2], context)!, /Advisory review/)
  assert.equal(memberAssignment(swarm.members[1], context), undefined, 'old worker IDs are not current ownership')
  t.status = 'checking'
  assert.equal(taskView(t, context).owner, 'App')
  assert.equal(taskView(t, context).paneId, undefined)
})

test('integration cannot be cancelled or redirected; Lead-owned work cannot be retried as a worker', () => {
  assert.deepEqual(taskControls(task('W1', { status: 'merging' }), swarm), { cancel: false, retry: false, direct: false })
  assert.equal(taskControls(task('W1', { status: 'awaiting_lead' }), swarm).cancel, true)
  assert.equal(taskControls(task('W1', { status: 'failed', execution: 'lead' }), swarm).retry, false)
  assert.equal(taskControls(task('W1', { status: 'failed' }), { ...swarm, status: 'stopped' }).retry, false)
  assert.equal(taskControls(task('W1', { status: 'failed' }), swarm).retry, true)
})

test('direction requests retain the exact task identity/version and do not impersonate acceptance', () => {
  const t = task('W1')
  const before = structuredClone(t)
  const text = directionMessage(t, 'reassign', 'Need frontend expertise', 'Pixel')
  assert.match(text, /Task ID: W1; observed state: queued; version: 3/)
  assert.match(text, /Requested member: Pixel/)
  assert.match(text, /does not change task ownership, execution or acceptance/)
  assert.deepEqual(t, before)
  assert.throws(() => directionMessage(t, 'context', ' '), /Explain/)
  assert.throws(() => directionMessage(t, 'reassign', 'Move it'), /Choose a member/)
})

test('a successful send tracks delivery independently from applying a Lead decision', () => {
  const receipt = { text: 'Please assess W1', to: 'Captain', since: 100 }
  const message: SwarmMessage = { id: 'm', swarmId: 's', from: 'user', to: 'Captain', text: receipt.text, at: 101, delivered: false, status: 'queued' }
  assert.match(directionDelivery(receipt, swarm, [{ ...message, at: 99 }], []), /Waiting for a delivery update/)
  assert.match(directionDelivery(receipt, swarm, [{ ...message, swarmId: 'other' }], []), /Waiting for a delivery update/)
  assert.match(directionDelivery(receipt, swarm, [message], []), /Queued for Lead/)
  const exact = { ...receipt, messageId: 'confirmed', since: message.at + 10 }
  assert.match(directionDelivery(exact, swarm, [{ ...message, id: 'confirmed' }], []), /Queued for Lead/)
  assert.match(directionDelivery(exact, swarm, [{ ...message, id: 'another', at: exact.since + 1 }], []), /Waiting for a delivery update/)
  assert.match(directionDelivery(receipt, { ...swarm, status: 'stopped', interrupted: true }, [message], []), /resumed for delivery/)
  assert.equal(directionDelivery(receipt, { ...swarm, status: 'stopped' }, [message], []), 'Messaging stopped.')
  assert.match(directionDelivery(receipt, swarm, [{ ...message, status: 'delivered', delivered: true }], []), /Delivered to Lead/)
  assert.match(directionDelivery(receipt, swarm, [{ ...message, status: 'processing' }], []), /processing/)
  assert.match(directionDelivery(receipt, swarm, [{ ...message, status: 'answered' }], []), /Check the task state and chat/)
})

test('task handles preserve Lead prefixes and give unprefixed tasks stable list labels', () => {
  assert.deepEqual(taskLabel({ title: 'W4 World storage' }, 8), { label: 'W4', title: 'World storage' })
  assert.deepEqual(taskLabel({ title: 'Fix storage' }, 3), { label: '#4', title: 'Fix storage' })
})

test('recovery groups are scoped by ids, with unknown freshness until inspection', () => {
  const tasks = [
    task('a', { status: 'awaiting_lead', summary: 'done', evidence: { revision: 'r', report: '', checked: '', changed: '', complete: true, limitations: '' },
      checkResult: { passed: true, output: '', revision: 'old' }, review: { status: 'valid', approved: true, notes: '' } }),
    task('b', { dependsOn: ['missing'] }), task('ignored', { swarmId: 'elsewhere', summary: 'ignore' })
  ]
  const snapshot = { swarms: [{ ...swarm, interrupted: true, status: 'stopped' as const, paused: true }], tasks, messages: [], members: [] }
  const rows = recoveryOverview(snapshot, 's')
  assert.equal(rows.evidence.length, 1)
  assert.match(rows.evidence[0].reason, /checks passed · not compared with current files/i)
  assert.equal(rows.sessions[0].since, undefined)
  assert.match(rows.sessions[0].reason, /unknown/)
  assert.equal(rows.waiting.find(r => r.taskId === 'a')?.owner, 'Captain')
  assert.ok(rows.waiting.some(r => r.reason.includes('missing')))
  assert.ok(rows.waiting.some(r => /budget/i.test(r.reason)))
  const checked = recoveryOverview(snapshot, 's', undefined, { a: { revision: 'r', version: 3 } })
  assert.equal(checked.evidence[0].reason,
    'Awaiting Lead · report · version unknown, evidence · current, review valid · version unknown, checks passed · stale')
  assert.deepEqual(recoveryOverview(snapshot, 'other').waiting, [])
})

test('a waiting task names its prerequisites by title, and by id only when they are gone', () => {
  const tasks = [task('a', { status: 'awaiting_lead' }), task('b', { dependsOn: ['a', 'gone'] })]
  const snapshot = { swarms: [swarm], tasks, messages: [], members: [] }
  assert.equal(recoveryOverview(snapshot, 's').waiting.find(r => r.taskId === 'b')?.reason, 'Prerequisite pending or missing · “a Task”, gone')
})

test('Task monitor distinguishes delivery checks, drafts and approval without treating sent as activity', () => {
  const t = task('B1', { status: 'running', workerId: 'worker' })
  const live = { ...member('worker', 'working'), current: { messageId: 'm', from: 'user', text: 'Do it' } }
  const m: SwarmMessage = { id: 'm', swarmId: 's', from: 'user', to: 'Atlas', text: 'Do it', at: 1, delivered: true,
    status: 'processing', deliveries: { worker: { state: 'sent', at: 3 } } }
  const view = (patch: Partial<SwarmMemberState>) => taskView(t, { swarm, tasks: [t], members: [{ ...live, ...patch }], messages: [m] })
  assert.equal(view({}).phase, 'Sent')
  assert.equal(view({ activity: 'approval' }).signal, 'approval')
  const draft = { kind: 'draft' as const, text: 'Keep my draft', at: 4 }
  assert.equal(view({ hold: draft }).signal, 'draft')
  assert.equal(view({ checks: 1 }).tone, 'bad')
  assert.deepEqual(memberSignals({ ...live, checks: 1, hold: draft }, false).map(s => s.signal), ['check', 'draft'])
  const limit = { kind: 'limit' as const, text: 'Usage limit reached. Opens at 14:00.', at: 3 }
  assert.deepEqual([view({ hold: limit }).signal, view({ hold: limit }).group, view({ hold: limit }).reason], ['limit', 'blocked', limit.text])
  assert.deepEqual(memberSignals({ ...live, pending: 2, hold: limit }, true).map(s => s.phase), ['Usage limit reached'])
  m.deliveries!.worker.state = 'working'
  assert.equal(view({}).phase, 'Working')
})

test('Lead reports and requests use recipient evidence and the right task version', () => {
  const t = task('B1', { status: 'awaiting_lead' })
  const live = { ...member('lead', 'idle'), pending: 2 }
  const report: SwarmMessage = { id: 'm', swarmId: 's', from: 'user', to: 'Captain', text: 'Check', at: 1, delivered: true,
    status: 'answered', task: { id: 'B1', version: 3 }, deliveries: { lead: { state: 'unsent', at: 3, reason: 'Enter rejected' } } }
  const view = () => taskView(t, { swarm, tasks: [t], members: [live], messages: [report] })
  const receipt = () => directionDelivery({ text: 'Check', since: 1, to: 'Captain' }, swarm, [report], [live])
  assert.equal(view().signal, 'check')
  assert.equal(receipt(), 'Enter rejected')
  report.task!.version = 2
  assert.equal(view().signal, 'waiting')
  report.task!.version = 3
  report.deliveries!.lead.state = 'sent'
  assert.equal(view().phase, 'Sent')
  assert.match(receipt(), /^Sent to Lead/)
})

test('a pasted mission suppresses stale instructions only for its own Lead, including a dismissed request', () => {
  const request = { text: 'Check', since: 1, to: 'Captain' }
  const message: SwarmMessage = { id: 'm', swarmId: 's', from: 'user', to: 'Captain', text: request.text, at: 1, delivered: false,
    deliveries: { lead: { state: 'unknown', at: 2, reason: 'Check delivery before resending.' } } }
  const lead = { ...member('lead', 'idle'), mission: { stage: 'pasted' as const, at: 3, text: 'Enter uncertain.' } }
  const receipt = (state: SwarmMemberState) => directionDelivery(request, swarm, [message], [state])
  for (const status of ['unknown', 'unsent', 'dropped'] as const) {
    message.deliveries!.lead.state = status
    assert.doesNotMatch(receipt(lead), /resend|send again|check delivery/i)
    assert.match(receipt({ ...lead, swarmId: 'other' }), /resending/)
    assert.match(receipt({ ...lead, paneId: 'worker' }), /resending/)
    assert.match(receipt(member('lead', 'idle')), /resending/)
  }
})

test('a request sharing the mission Enter needs no second check in the Task Monitor', () => {
  const request = { text: 'Check', since: 1, to: 'Captain' }
  const message: SwarmMessage = { id: 'm', swarmId: swarm.id, from: 'user', to: request.to, text: request.text, at: 1,
    delivered: false, deliveries: { lead: { state: 'unknown', at: 2, reason: 'Check delivery.' } } }
  for (const stage of ['pasted', 'sent'] as const) {
    const mission = { stage, at: 2, text: 'One prompt.', messageIds: ['m'] }
    const lead = { ...member('lead', 'idle'), mission }
    const receipt = () => directionDelivery(request, swarm, [message], [lead])
    assert.equal(receipt(), 'Included with the mission.')
    mission.messageIds = ['other']
    assert.match(receipt(), /check/i)
  }
})

test('Lead mission supersedes legacy warnings even with an approval and a pending message', () => {
  const state = { ...member('lead', 'approval'), pending: 1, hold: { kind: 'unconfirmed' as const, text: 'Check delivery', at: 1 } }
  const t = task('T', { status: 'awaiting_lead' })
  for (const stage of ['not_pasted', 'pasted', 'sent'] as const) {
    const live = { ...state, mission: { stage, text: 'Current reason', at: 2 } }
    const signals = memberSignals(live, true)
    assert.equal(signals.length, 1)
    const view = taskView(t, { swarm, tasks: [t], members: [live] })
    assert.equal(view.phase, signals[0].phase)
    assert.equal(view.reason, 'Current reason')
    assert.equal(view.paneId, 'lead')
    assert.doesNotMatch(view.phase, /resend|check delivery/i)
  }
})

test('an unsaved Stop never suggests resuming a queued request', () => {
  const request = { text: 'Check', since: 1, to: 'Captain' }
  const message: SwarmMessage = { id: 'm', swarmId: swarm.id, from: 'user', to: request.to, text: request.text, at: 1,
    delivered: false, deliveries: { lead: { state: 'queued', at: 2 } } }
  const stopped: Swarm = { ...swarm, status: 'stopped', interrupted: true, unsaved: { text: 'Disk full.', at: 3 } }
  const receipt = directionDelivery(request, stopped, [message], [])
  assert.doesNotMatch(receipt, /resum/i)
  assert.match(receipt, /stop/i)
})

test('a frozen turn is waiting, not a draft or error, including before a mission paste', () => {
  const live = member('lead', 'idle')
  // Inject the newer hub's event into the older renderer contract.
  Object.assign(live, { hold: { kind: 'busy', text: 'A turn is running.', at: 1 } })
  for (const mission of [undefined, { stage: 'not_pasted' as const, at: 2, text: 'Waiting on the current turn.' }]) {
    const [signal] = memberSignals({ ...live, mission }, true)
    assert.equal(signal.signal, 'waiting')
    assert.match(signal.phase, /turn/i)
    assert.equal(signal.reason, mission?.text ?? live.hold?.text)
  }
})

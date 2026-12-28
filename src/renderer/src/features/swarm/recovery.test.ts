import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import type { SwarmRecovery, SwarmSnapshot } from '@shared/features/swarm'
import { recoveryOverview } from './recovery'

test('separate recovery checks for each recipient, including stale plans and missing message data', () => {
  const snapshot: SwarmSnapshot = {
    swarms: [{ id: 's', mission: 'Test', root: '.', workspaceId: 'w', status: 'stopped', interrupted: true, createdAt: 1,
      boardSlug: 'board', members: [
        { name: 'Captain', paneId: 'lead', role: 'coordinator', agent: 'codex' },
        { name: 'Atlas', paneId: 'atlas', role: 'builder', agent: 'codex' }
      ] }],
    members: [], tasks: [], messages: [
      { id: 'm', swarmId: 's', at: 1, from: 'user', to: 'all', text: 'Review notes', delivered: true,
        deliveries: { lead: { state: 'silent', at: 2 }, atlas: { state: 'unknown', at: 3, reason: 'Process exited.' } } }
    ]
  }
  const plan: SwarmRecovery = {
    swarmId: 's', paused: false, questions: [], unlinked: 0, leadTasks: [],
    sessions: ['lead', 'atlas'].map(paneId => ({
      paneId, terminal: 'running', session: 'new', attach: true, attached: false, taskIds: [], briefing: 'none',
      messageIds: [], held: 0, checkIds: ['m', 'm']
    }))
  }
  const rows = () => recoveryOverview(snapshot, 's', plan).checks
  assert.deepEqual(rows().map(r => [r.owner, r.messageId]), [['Captain', 'm'], ['Atlas', 'm']])
  assert.equal(rows()[1].reason, 'Process exited.')
  assert.equal(rows()[1].paneId, 'atlas')
  assert.deepEqual(rows()[1].actions, ['Read message', 'Open terminal'])
  snapshot.messages[0].deliveries!.lead.state = 'ended'
  assert.deepEqual(rows().map(r => r.owner), ['Atlas'])
  snapshot.messages = []
  assert.deepEqual(rows()[1].actions, ['Check again'])
  plan.swarmId = 'other'
  assert.deepEqual(rows(), [])
})

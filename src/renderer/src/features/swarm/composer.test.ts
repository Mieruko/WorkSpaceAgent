import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { SwarmMember, SwarmMessage, SwarmSkill } from '@shared/features/swarm'
import {
  activeTrigger, allMentions, commandNameError, groupSkills, leadingMentions, parseSlash, planSend, rank,
  recentMessages, replaceToken, sourceFor, supportedBy, withLeadingMentions
} from './composer'

const member = (name: string, agent: string, role = 'builder'): SwarmMember => ({ name, agent, role, paneId: name } as unknown as SwarmMember)
const members = [member('Lead', 'claude', 'coordinator'), member('Atlas', 'codex'), member('Nova', 'claude', 'reviewer')]
const names = members.map((m) => m.name)

const skills = groupSkills([
  { name: 'review', source: 'claude-skill', agents: ['claude'], scope: 'project' },
  { name: 'review', source: 'codex-skill', agents: ['codex'], scope: 'user' },
  { name: 'ship', source: 'claude-command', agents: ['claude'], scope: 'user' }
] as SwarmSkill[])

test('leading mentions are parsed case-insensitively and stripped', () => {
  assert.deepEqual(leadingMentions('@atlas @Nova fix it @Lead', names), { targets: ['Atlas', 'Nova'], rest: 'fix it @Lead' })
  assert.deepEqual(leadingMentions('@nobody hi', names), { targets: [], rest: '@nobody hi' })
  assert.deepEqual(leadingMentions('@all go', names).targets, ['all'])
})

test('mentions anywhere count as recipients, emails do not', () => {
  assert.deepEqual(allMentions('ask @Atlas about x@Lead.com and @nova', names), ['Atlas', 'Nova'])
})

test('trigger detection', () => {
  assert.deepEqual(activeTrigger('hi @At', 6, names), { kind: 'mention', query: 'At', start: 3, end: 6 })
  assert.equal(activeTrigger('a@At', 4, names), undefined)
  assert.deepEqual(activeTrigger('/rev', 4, names), { kind: 'slash', query: 'rev', start: 0, end: 4 })
  assert.equal(activeTrigger('/rev', 4, names)?.kind, 'slash')
  assert.equal(activeTrigger('@Atlas /re', 10, names)?.kind, 'slash')
  assert.equal(activeTrigger('do /re', 6, names), undefined)
})

test('rank puts prefixes before substrings', () => {
  assert.deepEqual(rank(['preview', 'review', 'Reviewer', 'x'], 're', (s) => s), ['review', 'Reviewer', 'preview'])
  assert.deepEqual(rank(['a', 'b'], '', (s) => s), ['a', 'b'])
})

test('replaceToken inserts and keeps the rest', () => {
  const t = activeTrigger('hi @At there', 6, names)!
  assert.deepEqual(replaceToken('hi @At there', t, '@Atlas '), { text: 'hi @Atlas there', caret: 10 })
})

test('withLeadingMentions swaps the leading mentions', () => {
  assert.equal(withLeadingMentions('@Lead do it', names, ['Atlas']), '@Atlas do it')
  assert.equal(withLeadingMentions('@Lead do it', names, []), 'do it')
})

test('skills with one name are one row with badges', () => {
  assert.equal(skills.length, 2)
  const review = skills.find((g) => g.name === 'review')!
  assert.deepEqual(review.agents, ['claude', 'codex'])
  assert.deepEqual(review.scopes, ['project', 'user'])
  assert.equal(sourceFor(review, 'codex'), 'codex-skill')
  assert.equal(sourceFor(review, 'antigravity'), undefined)
  assert.equal(supportedBy(skills.find((g) => g.name === 'ship')!, [members[1]]), false)
  assert.equal(supportedBy(skills.find((g) => g.name === 'ship')!, [members[1], members[0]]), true)
})

test('recent messages are the last distinct user messages', () => {
  const msg = (id: string, at: number, text: string, from = 'user', to = 'Lead'): SwarmMessage => ({ id, swarmId: 's', from, to, text, at, delivered: true })
  const list = [msg('1', 1, 'a'), msg('2', 2, 'b'), msg('3', 3, 'a'), msg('4', 4, 'x', 'Lead', 'user'), msg('5', 5, 'c', 'user', 'all')]
  assert.deepEqual(recentMessages(list, 's').map((r) => r.text), ['c', 'a', 'b'])
  assert.equal(recentMessages(list, 's', 2).length, 2)
  assert.equal(recentMessages(list, 'other').length, 0)
})

test('command names', () => {
  const saved = [{ id: '1', name: 'Deploy', text: 'x' }]
  assert.equal(commandNameError('deploy', saved) !== undefined, true)
  assert.equal(commandNameError('deploy', saved, '1'), undefined)
  assert.equal(commandNameError('bad name', saved) !== undefined, true)
  assert.equal(commandNameError('', saved) !== undefined, true)
})

test('parseSlash', () => {
  assert.deepEqual(parseSlash('@Atlas /review src/a.ts', names), { name: 'review', args: 'src/a.ts' })
  assert.equal(parseSlash('hello /review', names), undefined)
})

test('plain message: fallback, mentions, everyone', () => {
  const plan = (text: string, fallback = 'Lead') => planSend({ text, fallback, members, skills })
  assert.deepEqual(plan('hello'), [{ to: 'Lead', text: 'hello' }])
  assert.deepEqual(plan('@Atlas @Nova hello'), [{ to: 'Atlas', text: 'hello' }, { to: 'Nova', text: 'hello' }])
  assert.deepEqual(plan('@Lead @Atlas @Nova hello'), [{ to: 'all', text: 'hello' }])
  assert.deepEqual(plan('@all hello'), [{ to: 'all', text: 'hello' }])
  assert.deepEqual(plan('tell @Atlas hi'), [{ to: 'Atlas', text: 'tell @Atlas hi' }])
})

test('skills pick the source of each recipient', () => {
  const plan = (text: string, fallback = 'Lead') => planSend({ text, fallback, members, skills })
  assert.deepEqual(plan('/review a.ts'), [{ to: 'Lead', text: '/review a.ts', command: { skill: 'review', source: 'claude-skill', args: 'a.ts' } }])
  assert.deepEqual(plan('@Atlas /review'), [{ to: 'Atlas', text: '/review', command: { skill: 'review', source: 'codex-skill' } }])
  // Mixed agents under "all" are sent per member.
  assert.deepEqual(plan('/review x', 'all').map((p) => [p.to, p.command?.source]), [
    ['Lead', 'claude-skill'], ['Atlas', 'codex-skill'], ['Nova', 'claude-skill']
  ])
  // Same source for everyone keeps one send.
  assert.deepEqual(planSend({ text: '/ship', fallback: 'all', members: [members[0], members[2]], skills }).map((p) => p.to), ['all'])
  // Unsupported by the agent: still carries an invocation (main falls back to an instruction).
  assert.equal(plan('@Atlas /ship')[0].command?.source, 'claude-command')
})

test('carried command is used while the text still starts with it', () => {
  const carried = { skill: 'deploy', source: 'claude-command' as const }
  const base = { fallback: 'Lead', members, skills }
  assert.deepEqual(planSend({ ...base, text: '/deploy now', carried })[0].command, { skill: 'deploy', source: 'claude-command', args: 'now' })
  assert.equal(planSend({ ...base, text: 'deploy now', carried })[0].command, undefined)
})

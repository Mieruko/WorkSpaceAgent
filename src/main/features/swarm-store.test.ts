import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { swarmStore } from './swarm-store'
import type { SwarmMessage, SwarmSnapshot } from '../../shared/features/swarm'

const msg = (seq: number, extra: Partial<SwarmMessage> = {}): SwarmMessage =>
  ({ id: `m${seq}`, swarmId: 's', seq, from: 'Echo', to: 'Lead', text: `text ${seq}\nline`, at: seq, delivered: false, ...extra })
const state = (...messages: SwarmMessage[]): SwarmSnapshot => ({ swarms: [], members: [], messages })

function folder(t: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'wsa-store-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, 'swarms.json')
}

test('an accepted message and a read one survive a crash before the next full save', (t) => {
  const file = folder(t)
  const store = swarmStore(file)
  assert.equal(store.load(), undefined)
  store.save(state(msg(1)))
  store.journal([msg(2), msg(3)])
  store.journal([msg(1, { deliveries: { lead: { state: 'read', at: 9 } } })])
  const after = swarmStore(file).load()!
  assert.deepEqual(after.messages!.map((m) => m.seq), [1, 2, 3])
  assert.equal(after.messages![0].deliveries!.lead.state, 'read')
  assert.deepEqual(after.replayed, ['s'])
  store.save(state(msg(1)))
  assert.equal(swarmStore(file).load()!.replayed, undefined)
})

test('a journal left behind by a crash during a save never undoes the newer state', (t) => {
  const file = folder(t)
  const store = swarmStore(file)
  store.save(state())
  store.journal([msg(1)])
  copyFileSync(`${file}.journal`, `${file}.old`)
  store.save(state(msg(1, { deliveries: { lead: { state: 'answered', at: 9 } } })))
  assert.equal(existsSync(`${file}.journal`), false)
  copyFileSync(`${file}.old`, `${file}.journal`)
  const next = swarmStore(file)
  assert.equal(next.load()!.messages![0].deliveries!.lead.state, 'answered')
  // The restarted app goes on in the same journal; only its own lines count.
  next.journal([msg(2)])
  assert.deepEqual(swarmStore(file).load()!.messages!.map((m) => [m.seq, m.deliveries?.lead.state]), [[1, 'answered'], [2, undefined]])
})

test('a line cut off by a crash hides neither the lines before nor those after it', (t) => {
  const file = folder(t)
  const store = swarmStore(file)
  store.save(state())
  store.journal([msg(1)])
  // Two messages accepted together stay together: here the first one is complete.
  appendFileSync(`${file}.journal`, `\n${JSON.stringify({ generation: 1, messages: [msg(2), msg(4)] }).slice(0, -15)}`)
  store.journal([msg(3)])
  assert.deepEqual(swarmStore(file).load()!.messages!.map((m) => m.seq), [1, 3])
})

test('saves from before the journal load as they are; an unreadable one is kept aside', (t) => {
  const file = folder(t)
  writeFileSync(file, JSON.stringify(state(msg(1))))
  assert.deepEqual(swarmStore(file).load()!.messages!.map((m) => m.seq), [1])
  writeFileSync(file, '{"swarms": [')
  t.mock.method(console, 'error', () => undefined)
  assert.equal(swarmStore(file).load(), undefined)
  assert.equal(readFileSync(`${file}.unreadable`, 'utf8'), '{"swarms": [')
})

test('messages accepted before the very first save are kept', (t) => {
  const file = folder(t)
  swarmStore(file).journal([msg(1)])
  assert.deepEqual(swarmStore(file).load()!.messages!.map((m) => m.seq), [1])
})

test('what cannot be stored is not accepted', (t) => {
  const file = folder(t)
  writeFileSync(join(file, '..', 'blocked'), '')
  const store = swarmStore(join(file, '..', 'blocked', 'swarms.json'))
  assert.throws(() => store.journal([msg(1)]))
  assert.throws(() => store.save(state()))
})

test('the journal makes its folder when it is missing and reports every other failure', (t) => {
  const file = join(folder(t), 'new', 'folder', 'swarms.json')
  const store = swarmStore(file)
  store.journal([msg(1)])
  store.journal([msg(2)])
  assert.deepEqual(swarmStore(file).load()!.messages!.map((m) => m.seq), [1, 2])
  rmSync(`${file}.journal`)
  mkdirSync(`${file}.journal`)
  assert.throws(() => store.journal([msg(3)]))
})

test('Stop never persists its warning or replays cancelled deliveries from the previous generation', t => {
  const file = folder(t)
  const store = swarmStore(file)
  const swarm = { id: 's', workspaceId: 'w', root: '.', mission: 'test', members: [], boardSlug: 's', createdAt: 0 }
  store.save({ ...state(), swarms: [{ ...swarm, status: 'running' }] })
  store.journal([msg(1, { deliveries: { lead: { state: 'queued', at: 1 } } })])
  const line = readFileSync(file + '.journal')
  const stopped = { ...swarm, status: 'stopped' as const, unsaved: { at: 1, text: 'retry' } }
  store.save({ ...state(msg(1, { deliveries: { lead: { state: 'dropped', at: 2 } } })), swarms: [stopped] })
  writeFileSync(file + '.journal', line)
  assert.ok(stopped.unsaved)
  assert.doesNotMatch(readFileSync(file, 'utf8'), /"unsaved"/)
  assert.equal(swarmStore(file).load()!.messages![0].deliveries!.lead.state, 'dropped')
})

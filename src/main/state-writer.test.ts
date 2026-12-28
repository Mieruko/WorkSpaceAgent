import { test } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { replaceState, StateWriter } from './state-writer'

test('a delivery checkpoint reports failed saves, then permits a later successful save', async (t) => {
  const folder = await fs.mkdtemp(join(tmpdir(), 'wsa-checkpoint-'))
  t.after(() => fs.rm(folder, { recursive: true, force: true }))
  const file = join(folder, 'new', 'state.json')
  const writer = new StateWriter(() => file)
  t.mock.method(console, 'error', () => {})
  writer.save({ attempt: 'one' })
  await writer.flush()
  await assert.rejects(writer.flush(true), /ENOENT/)
  await fs.mkdir(join(folder, 'new'))
  writer.save({ attempt: 'two' })
  await writer.flush(true)
  assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).attempt, 'two')
})

test('immediate close flushes the latest edit even while the previous layout is saving', async (t) => {
  const folder = await fs.mkdtemp(join(tmpdir(), 'wsa-state-'))
  t.after(() => fs.rm(folder, { recursive: true, force: true }))
  const file = join(folder, 'state.json')
  const writer = new StateWriter(() => file)
  writer.save({ revision: 1 })
  void writer.flush()
  writer.save({ revision: 2 })
  writer.save({ revision: 3 })
  await writer.flush()
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), { revision: 3 })
  assert.deepEqual(await fs.readdir(folder), ['state.json'])
})

test('transient locks retry, unrelated errors fail immediately', async (t) => {
  const codes = ['EPERM', 'EBUSY', undefined, 'ENOENT']
  const rename = t.mock.method(fs, 'rename', async () => {
    const code = codes.shift()
    if (code) throw Object.assign(new Error(code), { code })
  })
  await replaceState('tmp', 'state')
  assert.equal(rename.mock.callCount(), 3)
  await assert.rejects(replaceState('tmp', 'state'), /ENOENT/)
  assert.equal(rename.mock.callCount(), 4)
})

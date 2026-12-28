import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileArchive } from './swarm-archive'
import type { SwarmMessage } from '../../shared/features/swarm'

const msg = (seq: number, text = `DONE: ${seq}\nđủ dấu • 漢字`, swarmId = 's1'): SwarmMessage => ({ id: `m${seq}`, swarmId, from: 'Orbit', to: 'Lead', text, at: seq, seq, delivered: true })

test('archived originals are found by number, survive a cut-off line, and go with their swarm', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wsa-archive-'))
  t.after(() => rmSync(dir, { recursive: true }))
  const a = fileArchive(join(dir, 'archive'))
  assert.deepEqual(a.find('s1', [1]), [])
  a.append('s1', [msg(1), msg(2)])
  appendFileSync(join(dir, 'archive', 's1.jsonl'), '\n{"id":"m3","swarmId":"s1","se')
  a.append('s1', [msg(4)])
  a.append('s2', [msg(1, 'other', 's2')])
  assert.deepEqual(fileArchive(join(dir, 'archive')).find('s1', [4, 1, 3, 99]), [msg(1), msg(4)])
  // The same message archived twice, e.g. when the app closed before its state was saved, is one message.
  a.append('s1', [msg(2)])
  assert.equal(a.find('s1', [2]).length, 1)
  a.remove('s1')
  assert.deepEqual(a.find('s1', [1, 2, 4]), [])
  assert.equal(a.find('s2', [1])[0].text, 'other')
  a.remove('missing')
})

test('reading page by page takes in only what was added, and notices another file', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wsa-archive-'))
  t.after(() => rmSync(dir, { recursive: true }))
  const a = fileArchive(dir), path = join(dir, 's1.jsonl')
  // Two writes can fall into one tick of the clock of the file system.
  let written = 1_900_000_000
  const rewrite = (text: string): void => {
    writeFileSync(path, text)
    utimesSync(path, ++written, written)
  }
  a.append('s1', [msg(1), msg(2)])
  assert.deepEqual(a.find('s1', [2]), [msg(2)])
  a.append('s1', [msg(3), msg(1, 'DONE: later')])
  assert.deepEqual(a.find('s1', [3, 1, 3]), [msg(1, 'DONE: later'), msg(3)])
  const other = [msg(7, 'x'), msg(2, 'other')].map((m) => `\n${JSON.stringify(m)}`).join('')
  rewrite(other)
  assert.deepEqual(a.find('s1', [2, 3]), [msg(2, 'other')])
  // As large as the one that is known.
  rewrite(other.replace('"seq":7', '"seq":8'))
  assert.deepEqual(a.find('s1', [8]), [msg(8, 'x')].map((m) => ({ ...m, id: 'm7', at: msg(7).at })))
  // The same size again, and what was asked for is still in it, but not alone.
  const line = (m: SwarmMessage): string => `\n${JSON.stringify(m)}`
  rewrite(line(msg(1, 'AAA')) + line({ ...msg(1, 'BBB'), seq: 2 }))
  assert.equal(a.find('s1', [1])[0].text, 'AAA')
  rewrite(line(msg(1, 'AAA')) + line(msg(1, 'CCC')))
  assert.deepEqual(a.find('s1', [1, 2]), [msg(1, 'CCC')])
  rewrite(line(msg(1, 'AAA')) + line({ ...msg(1, 'BBB'), seq: 2 }))
  assert.equal(a.find('s1', [1])[0].text, 'AAA')
  rewrite(line(msg(1, 'AAA')) + line(msg(1, 'CCC')) + line(msg(5)))
  assert.deepEqual(a.find('s1', [1, 5]), [msg(1, 'CCC'), msg(5)])
  // Larger than the known one, and yet another.
  rewrite(line(msg(3, 'x')) + line(msg(1, 'DDD')) + line(msg(4, 'longer than before')))
  assert.deepEqual(a.find('s1', [1, 2]), [msg(1, 'DDD')])
  // Written over in place with more, and the known end is still where it was.
  const end = line(msg(3, 't'.repeat(140)))
  rewrite(line(msg(1, 'AAA')) + line({ ...msg(1, 'BBB'), seq: 2 }) + end)
  assert.equal(a.find('s1', [1])[0].text, 'AAA')
  rewrite(line({ ...msg(1, 'BBB'), seq: 2 }) + line(msg(1, 'AAA')) + end + line(msg(4)))
  assert.deepEqual(a.find('s1', [1, 4]), [msg(1, 'AAA'), msg(4)])
  // The places still fit, but one of the messages has a later version.
  rewrite(line(msg(1, 'AAA')) + line({ ...msg(1, 'BBB'), seq: 2 }) + end)
  assert.equal(a.find('s1', [1])[0].text, 'AAA')
  rewrite(line(msg(1, 'AAA')) + line(msg(1, 'CCC')) + end + line(msg(4)))
  assert.deepEqual(a.find('s1', [1, 4]), [msg(1, 'CCC'), msg(4)])
  // Another file of the same size and end, and the app goes on writing to it.
  rewrite(line(msg(1, 'AAA')) + line({ ...msg(1, 'BBB'), seq: 2 }) + end)
  assert.equal(a.find('s1', [1])[0].text, 'AAA')
  rewrite(line({ ...msg(1, 'BBB'), seq: 2 }) + line(msg(1, 'AAA')) + end)
  a.append('s1', [msg(4)])
  assert.deepEqual(a.find('s1', [1, 4]), [msg(1, 'AAA'), msg(4)])
  // The same with another end, and with another size.
  for (const more of ['', end + line(msg(4))]) {
    rewrite(line(msg(1, 'AAA')) + line({ ...msg(1, 'BBB'), seq: 2 }) + (more && end))
    assert.equal(a.find('s1', [1])[0].text, 'AAA')
    rewrite(line(msg(1, 'AAA')) + line(msg(1, 'CCC')) + more)
    a.append('s1', [msg(5)])
    assert.deepEqual(a.find('s1', [1, 5]), [msg(1, 'CCC'), msg(5)])
  }
  // Another file with the same size, the same end and a later version, and the app adds to it before it reads again.
  for (const reads of [false, true]) {
    rewrite(line(msg(1, 'AAA')) + line({ ...msg(1, 'BBB'), seq: 2 }) + end)
    assert.equal(a.find('s1', [1])[0].text, 'AAA')
    a.append('s1', [msg(6)])
    if (reads) a.find('s1', [6])
    rewrite(line(msg(1, 'AAA')) + line(msg(1, 'CCC')) + end + line(msg(6)))
    a.append('s1', [msg(4)])
    a.append('s1', [msg(5)])
    assert.deepEqual(a.find('s1', [1, 4, 5]), [msg(1, 'CCC'), msg(4), msg(5)])
  }
  const many = Array.from({ length: 3000 }, (_, i) => msg(i + 10, `DONE: ${i} ${'đ'.repeat(900)}`))
  a.append('s1', many)
  a.find('s1', [10])
  const { parse } = JSON
  let parsed = 0
  JSON.parse = (...args) => { parsed++; return parse(...args) }
  try {
    assert.deepEqual(a.find('s1', [2500, 11]), [many[1], many[2490]])
    assert.equal(parsed, 2)
    // Adding to it is no reason to read all of it again: the new line, and the two that are asked for.
    a.append('s1', [msg(5000)])
    assert.deepEqual(a.find('s1', [2500, 5000]), [many[2490], msg(5000)])
    assert.equal(parsed, 5)
  } finally {
    JSON.parse = parse
  }
})

test('a failed write is reported and names outside the folder are refused', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wsa-archive-'))
  t.after(() => rmSync(dir, { recursive: true }))
  writeFileSync(join(dir, 'file'), '')
  assert.throws(() => fileArchive(join(dir, 'file')).append('s1', [msg(1)]))
  assert.throws(() => fileArchive(dir).append('../s1', [msg(1)]), /Invalid swarm id/)
})

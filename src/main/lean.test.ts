import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { clipNote, READ_CHARS } from './features/memory-tools'
import { isLean, leanArgs, markLean, prepareLeanSettings } from './lean'

test('lean panes get capped tool output and earlier compaction; other panes get nothing', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'wsa-lean-')), 'lean.json')
  prepareLeanSettings(file)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { bashOutputMaxChars: 12000, autoCompactWindow: '200k' })
  assert.deepEqual(leanArgs('codex', 'p1'), [])
  markLean('p1')
  assert.ok(isLean('p1'))
  assert.deepEqual(leanArgs('codex', 'p1'), ['-c', 'tool_output_token_limit=6000', '-c', 'model_auto_compact_token_limit=160000'])
  assert.deepEqual(leanArgs('claude', 'p1'), ['--settings', file])
  assert.deepEqual(leanArgs('antigravity', 'p1'), [])
  markLean('p1', false)
  assert.deepEqual(leanArgs('claude', 'p1'), [])
})

test('a long memory note is read as its start and its latest part', () => {
  const short = 'x'.repeat(READ_CHARS)
  assert.equal(clipNote(short), short)
  const body = `PLAN${'a'.repeat(30_000)}LATEST`
  const clipped = clipNote(body)
  assert.ok(clipped.startsWith('PLAN'))
  assert.ok(clipped.endsWith('LATEST'))
  assert.ok(clipped.length < READ_CHARS + 200)
  assert.match(clipped, /\[… 18010 characters in the middle omitted\. Use memory_search/)
})

test('simultaneous Claude members keep independent speeds and the same lean limits on respawn', () => {
  const base = join(mkdtempSync(join(tmpdir(), 'wsa-speed-')), 'lean.json')
  prepareLeanSettings(base)
  markLean('lead')
  markLean('worker')
  try {
    const fast = leanArgs('claude', 'lead', 'fast')
    const normal = leanArgs('claude', 'worker', 'normal')
    const plain = leanArgs('claude', 'other', 'normal')
    for (const args of [fast, normal, plain]) {
      assert.equal(args[0], '--settings')
      assert.equal(args.length, 2)
    }
    assert.deepEqual(leanArgs('claude', 'lead', 'fast'), fast)
    assert.deepEqual(JSON.parse(readFileSync(fast[1], 'utf8')), { bashOutputMaxChars: 12000, autoCompactWindow: '200k', fastMode: true })
    assert.deepEqual(JSON.parse(readFileSync(normal[1], 'utf8')), { bashOutputMaxChars: 12000, autoCompactWindow: '200k', fastMode: false })
    assert.deepEqual(JSON.parse(readFileSync(plain[1], 'utf8')), { fastMode: false })
    assert.equal(JSON.parse(readFileSync(base, 'utf8')).fastMode, undefined)
  } finally {
    markLean('lead', false)
    markLean('worker', false)
  }
})

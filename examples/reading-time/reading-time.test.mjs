import assert from 'node:assert/strict'
import test from 'node:test'
import { readingMinutes } from './reading-time.mjs'

test('a short paragraph takes one minute', () => {
  assert.equal(readingMinutes('A short\n\nparagraph.'), 1)
})

test('rounds up only after the 200th word', () => {
  assert.equal(readingMinutes('word '.repeat(200)), 1)
  assert.equal(readingMinutes('word '.repeat(201)), 2)
})

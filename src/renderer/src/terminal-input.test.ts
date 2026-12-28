import test from 'node:test'
import assert from 'node:assert/strict'
import { formatPath, formatPaths } from './terminal-input'

test('plain path is left alone', () => assert.equal(formatPath('C:\\a\\b.png'), 'C:\\a\\b.png'))
test('path with spaces is quoted', () => assert.equal(formatPath('C:\\My Files\\a.png'), '"C:\\My Files\\a.png"'))
test('shell-special characters are quoted', () => assert.equal(formatPath('C:\\a&b.png'), '"C:\\a&b.png"'))
test('multiple paths are space separated', () =>
  assert.equal(formatPaths(['C:\\a.png', 'C:\\b c.png']), 'C:\\a.png "C:\\b c.png"'))

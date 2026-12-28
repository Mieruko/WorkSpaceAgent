import { strict as assert } from 'node:assert'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { PaneBridge } from './pane-bridge'
import { pasteStore, safeExtension } from './paste-store'

function directory(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'wsa-security-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('bridge only dispatches requests for the credential owner and rotates on relaunch', async t => {
  const dir = directory(t)
  const bridge = new PaneBridge(dir)
  const calls: string[] = []
  const server = createServer(bridge.listener(async pane => {
    calls.push(pane)
    return { text: 'received' }
  }))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    bridge.close()
    server.close()
    server.closeAllConnections()
  })
  const port = (server.address() as AddressInfo).port
  const first = bridge.issue('first', port)
  const second = bridge.issue('second', port)
  const send = async (paneId: string, token: string, body?: string, extra?: Record<string, string>) => {
    const response = await fetch('http://127.0.0.1:' + port + '/call', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-wsa-token': token, ...extra },
      body: body ?? JSON.stringify({ paneId, name: 'status' })
    })
    await response.text()
    return response.status
  }
  assert.notEqual(first.token, second.token)
  if (process.platform !== 'win32') {
    assert.equal(statSync(dir).mode & 0o777, 0o700)
    assert.equal(statSync(first.info).mode & 0o777, 0o600)
  }
  assert.equal(await send('first', first.token), 200)
  assert.equal(await send('second', first.token), 403)
  assert.equal(await send('first', first.token, undefined, { origin: 'https://example.org' }), 403)
  assert.equal(await send('first', first.token, '{'), 400)
  assert.equal(await send('first', first.token, JSON.stringify({ paneId: 'first', name: 'status', arguments: [] })), 400)
  const next = bridge.issue('first', port)
  assert.equal(existsSync(first.info), false)
  assert.equal(await send('first', first.token), 403)
  assert.equal(await send('first', next.token), 200)
  writeFileSync(next.config, '{}')
  bridge.revoke('first')
  assert.equal(existsSync(next.config), false)
  assert.equal(await send('first', next.token), 403)
  assert.equal(await send('second', second.token), 200)
  bridge.close()
  assert.equal(await send('second', second.token), 403)
  assert.deepEqual(calls, ['first', 'first', 'second'])
})

test('pasted files are private and cleanup only removes owned, expired files', async t => {
  const dir = directory(t)
  const store = pasteStore(dir, 1)
  const unrelated = join(dir, 'unrelated.png')
  writeFileSync(unrelated, 'user file')
  const image = await store.save(Buffer.from('image'), 'photo.png', 'paste')
  const file = await store.save(Buffer.from('file'), 'file.txt', 'drop')
  assert.equal(readFileSync(image, 'utf8'), 'image')
  assert.equal(safeExtension('name.verylongextension'), '.bin')
  await assert.rejects(store.save(Buffer.alloc(0), 'empty.bin', 'drop'))
  if (process.platform !== 'win32') {
    assert.equal(statSync(image).mode & 0o777, 0o600)
    assert.equal(statSync(dir).mode & 0o777, 0o700)
  }
  await store.clean()
  assert.ok(existsSync(image) && existsSync(file))
  await store.clean(Date.now() + 3601_000)
  assert.ok(!existsSync(image) && !existsSync(file))
  assert.equal(readFileSync(unrelated, 'utf8'), 'user file')
})

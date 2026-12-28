import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import type { BrowserWindow, IpcMain } from 'electron'
import { inheritedEnv } from './env'
import { rendererPolicy, trustedIpc, validLaunch, validSize } from './renderer-security'

const file = resolve('app with spaces', 'index.html')
const local = pathToFileURL(file).href
const dev = 'http://localhost:5173/'

test('a packaged renderer only loads its own document even with a development URL', () => {
  const policy = rendererPolicy(true, file, dev)
  assert.equal(policy.url, local)
  assert.ok(policy.accepts(local + '#code'))
  assert.ok(!policy.accepts(dev))
  assert.ok(!policy.accepts(pathToFileURL(join(file, '..', 'preview.html')).href))
  assert.ok(!policy.accepts('about:blank'))
  assert.ok(!policy.accepts(''))
  assert.ok(!policy.accepts(local + '?different'))
})

test('development mode accepts the selected local server and no other document', () => {
  const policy = rendererPolicy(false, file, dev)
  assert.ok(policy.accepts(dev))
  assert.ok(!policy.accepts('http://localhost:5174/'))
  assert.ok(!policy.accepts(dev + 'other'))
  assert.throws(() => rendererPolicy(false, file, 'https://example.org'))
  assert.equal(rendererPolicy(false, file).url, local)
})

test('events and invocations require the current window, main frame and expected URL', () => {
  const frame = { url: local }
  const sender = { isDestroyed: () => false, mainFrame: frame }
  const win = { isDestroyed: () => false, webContents: sender }
  let current: BrowserWindow | null = win as unknown as BrowserWindow
  type Event = { sender: typeof sender; senderFrame: typeof frame | null }
  const callbacks = new Map<string, (event: Event, value: string) => unknown>()
  const bind = callbacks.set.bind(callbacks)
  const ipc = trustedIpc({ handle: bind, on: bind } as unknown as IpcMain, () => current, rendererPolicy(true, file).accepts)
  let signals = 0
  ipc.on('signal', () => signals++)
  ipc.handle('query', (_, label) => label)
  const main = { sender, senderFrame: frame }
  const checkDenied = (ev: Event) => {
    callbacks.get('signal')!(ev, '')
    assert.throws(() => callbacks.get('query')!(ev, ''), /Untrusted/)
    assert.equal(signals, 1)
  }
  callbacks.get('signal')!(main, '')
  assert.equal(callbacks.get('query')!(main, 'ok'), 'ok')
  checkDenied({ sender: { ...sender }, senderFrame: frame })
  checkDenied({ sender, senderFrame: { ...frame } })
  checkDenied({ sender, senderFrame: null })
  frame.url = dev
  checkDenied(main)
  frame.url = local
  current = null
  checkDenied(main)
})

test('terminal launch validates workspace, pane, tool and dimensions including hidden panes', () => {
  const opts = { id: 'p-1', agent: 'shell' as const, cwd: resolve('.'), cols: 0, rows: 0 }
  assert.ok(validLaunch(opts))
  assert.ok(validSize(120, 30))
  assert.ok(!validLaunch({ ...opts, cwd: 'relative' }))
  assert.ok(!validLaunch({ ...opts, id: '' }))
  assert.ok(!validLaunch({ ...opts, agent: 'unknown' as never }))
  assert.ok(!validSize(-1, 20))
  assert.ok(!validSize(Infinity, 20))
})

test('agent environment filters credentials and respects explicit named opt-ins per account', () => {
  const source = { PATH: 'bin', OPENAI_API_KEY: 'fixture', aws_secret_access_key: 'fixture',
    GH_TOKEN: 'fixture', DATABASE_URL: 'fixture', WSA_BRIDGE_INFO: 'old', WSA_PANE_ID: 'old',
    WSA_ENV_ALLOW_CODEX: 'OPENAI_API_KEY', WSA_ENV_ALLOW_CODEX_BACKUP: 'GH_TOKEN,WSA_BRIDGE_INFO' }
  assert.deepEqual(inheritedEnv('claude', source), { PATH: 'bin' })
  assert.deepEqual(inheritedEnv('codex', source, 'default'), { PATH: 'bin', OPENAI_API_KEY: 'fixture' })
  assert.deepEqual(inheritedEnv('codex', source, 'other'), { PATH: 'bin' })
  assert.deepEqual(inheritedEnv('codex', source, null), { PATH: 'bin' })
  assert.deepEqual(inheritedEnv('codex', source, 'backup'), { PATH: 'bin', GH_TOKEN: 'fixture' })
  assert.equal(inheritedEnv('shell', source).GH_TOKEN, 'fixture')
  assert.equal(inheritedEnv('shell', source).WSA_PANE_ID, undefined)
})

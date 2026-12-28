import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import nativePackages from '../build/platform-after-pack.cjs'

const [executablePath] = process.argv.slice(2)
assert(executablePath, 'Usage: node scripts/platform-smoke.mjs <packaged executable>')
const executable = resolve(executablePath)
const isWindows = process.platform === 'win32'
const resourceDir = process.platform === 'darwin' ? '../Resources' : 'resources'
const archive = resolve(dirname(executable), resourceDir, 'app.asar')
const profile = await mkdtemp(join(tmpdir(), 'wsa-platform-'))
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(WSA_|ELECTRON_RUN_AS_NODE$|ELECTRON_RENDERER_URL$)/i.test(key)))
Object.assign(env, {
  WSA_USER_DATA: profile,
  HOME: profile,
  XDG_CONFIG_HOME: profile,
  XDG_DATA_HOME: profile,
  XDG_CACHE_HOME: profile,
  CLAUDE_CONFIG_DIR: profile
})
if (isWindows) Object.assign(env, { USERPROFILE: profile, APPDATA: profile, LOCALAPPDATA: profile })
else env.SHELL = '/bin/bash'

const logs = []
let app
let closed
let socket

async function waitFor(description, check) {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    const value = await check()
    if (value) return value
    await delay(200)
  }
  throw new Error(`Timed out waiting for ${description}`)
}

async function connect(url, rendererErrors) {
  socket = new WebSocket(url)
  const timeout = AbortSignal.timeout(5_000)
  await new Promise((resolve, reject) => {
    timeout.addEventListener('abort', () => reject(timeout.reason), { once: true })
    socket.addEventListener('open', resolve, { once: true })
    socket.addEventListener('error', reject, { once: true })
  })

  let id = 0
  const pending = new Map()
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data)
    if (message.method === 'Runtime.exceptionThrown') {
      const details = message.params.exceptionDetails
      rendererErrors.push(details.exception?.description ?? details.text)
    }
    if (Number.isSafeInteger(message.id) && pending.has(message.id)) {
      const receive = pending.get(message.id)
      receive(message)
    }
  })

  return (method, params = {}) => new Promise((resolve, reject) => {
    const requestId = ++id
    const timer = setTimeout(() => {
      pending.delete(requestId)
      reject(new Error(`Timed out waiting for ${method}`))
    }, 20_000)
    pending.set(requestId, (message) => {
      clearTimeout(timer)
      pending.delete(requestId)
      if (message.error) reject(new Error(message.error.message))
      else resolve(message.result)
    })
    socket.send(JSON.stringify({ id: requestId, method, params }))
  })
}

try {
  await promisify(execFile)(executable, ['-e', `
    const assert = require('node:assert/strict');
    const { createRequire } = require('node:module');
    const { join } = require('node:path');
    const { pathToFileURL } = require('node:url');
    const appRequire = createRequire(join(process.argv[1], 'package.json'));
    const sdk = appRequire.resolve('@anthropic-ai/claude-agent-sdk');
    import(pathToFileURL(sdk).href).then(({ query }) => assert.equal(typeof query, 'function'));
  `, archive], { cwd: profile, env: { ...env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true, timeout: 20_000 })
  const claude = nativePackages.claudeBinary(archive, process.platform, process.arch)
  const { stdout: version } = await promisify(execFile)(claude, ['--version'], {
    cwd: profile, env, windowsHide: true, timeout: 20_000
  })
  assert.match(version, /\d+\.\d+\.\d+.*Claude Code/i)

  app = spawn(executable, ['--remote-debugging-port=0', `--user-data-dir=${profile}`], {
    cwd: profile, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
  })
  let launchError
  app.on('error', (error) => { launchError = error })
  closed = new Promise((resolve) => {
    app.once('exit', resolve)
    app.once('error', resolve)
  })
  app.stdout.on('data', (data) => logs.push(data))
  app.stderr.on('data', (data) => logs.push(data))

  const target = await waitFor('the packaged renderer debugger', async () => {
    if (launchError) throw launchError
    if (app.exitCode !== null || app.signalCode) throw new Error(`App exited: ${app.exitCode ?? app.signalCode}`)
    try {
      const portFile = await readFile(join(profile, 'DevToolsActivePort'), 'utf8')
      const port = Number(portFile.split('\n')[0])
      const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1_000) })
      return (await response.json()).find((page) => page.type === 'page' && page.url.startsWith('file:'))
    } catch (error) {
      if (!['ENOENT', 'EBUSY', 'ECONNREFUSED'].includes(error.code ?? error.cause?.code) && error.name !== 'TimeoutError') throw error
    }
  })

  const rendererErrors = []
  const cdp = await connect(target.webSocketDebuggerUrl, rendererErrors)
  await cdp('Runtime.enable')
  const evaluate = async (expression) => {
    const response = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text)
    return response.result.value
  }
  await waitFor('the renderer and preload', () => evaluate('Boolean(document.querySelector("#root > *") && window.api?.pty)'))
  assert.deepEqual(await evaluate('window.api.store.load().then(state => state.workspaces ?? [])'), [])

  const command = isWindows ? "Write-Output ('WSA_PLATFORM_' + 'PTY_OK')\r" : "printf '%s%s\\n' 'WSA_PLATFORM_' 'PTY_OK'\r"
  await evaluate(`(async () => {
    const { pty } = window.api;
    const id = 'platform-smoke';
    const stop = [];
    let timer;
    try {
      await new Promise((resolve, reject) => {
        let output = '';
        let receivedMarker = false;
        timer = setTimeout(() => reject(new Error('No PTY marker in: ' + JSON.stringify(output.slice(-1000)))), 12_000);
        stop.push(pty.onData((pane, data) => {
          if (pane !== id) return;
          output += data;
          if (!receivedMarker && output.includes('WSA_PLATFORM_PTY_OK')) {
            receivedMarker = true;
            pty.write(id, ${JSON.stringify('exit\r')});
          }
        }));
        stop.push(pty.onExit((pane, code) => {
          if (pane !== id) return;
          if (receivedMarker && code === 0) resolve();
          else reject(new Error('Shell did not complete the smoke command: ' + code));
        }));
        stop.push(pty.onStatus((pane, status) => {
          if (pane === id && status === 'idle') pty.write(id, ${JSON.stringify(command)});
        }));
        pty.create({ id, cwd: ${JSON.stringify(profile)}, agent: 'shell', cols: 100, rows: 24 }).catch(reject);
      });
    } finally {
      clearTimeout(timer);
      stop.forEach(unsubscribe => unsubscribe());
      pty.kill(id);
    }
  })()`)
  assert.deepEqual(rendererErrors, [], 'Unexpected renderer exceptions')
  socket.send(JSON.stringify({ id: 0, method: 'Browser.close' }))
} catch (error) {
  console.error(Buffer.concat(logs).toString())
  throw error
} finally {
  if (closed) {
    await Promise.race([closed, delay(3_000, undefined, { ref: false })])
    if (app.exitCode === null && !app.signalCode) app.kill()
    await Promise.race([closed, delay(3_000, undefined, { ref: false })])
  }
  socket?.close()
  app?.stdout.destroy()
  app?.stderr.destroy()
  await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}

console.log(`${process.platform}-${process.arch}: packaged renderer, preload, shell PTY, Claude SDK import and Claude CLI passed`)

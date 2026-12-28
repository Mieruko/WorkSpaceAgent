import assert from 'node:assert/strict'
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createServer } from 'node:http'
import { createInterface } from 'node:readline'
import type { AddressInfo } from 'node:net'
import { BRIDGE_ENV, bridgeSource, codexBridgeArgs, refreshGeneratedBridge, MCP_SERVER_NAME } from './delegate-bridge'
import { EXTRA_TOOLS } from './mcp-tools'
import { MemoryStore } from './memory'
import { loadMemoryContext } from './memory-context'
import { createMemoryToolHandler } from './memory-tools'
import type { MainContext } from '../context'
import { detectAgents, shellCommandFor } from '../agents'

test('only the packaged Electron fallback needs Node mode for the Codex bridge', () => {
  const flag = `mcp_servers.${MCP_SERVER_NAME}.env.ELECTRON_RUN_AS_NODE="1"`
  assert.ok(codexBridgeArgs('WorkSpaceAgent', ['bridge.cjs'], true).includes(flag))
  assert.ok(!codexBridgeArgs('node', ['bridge.cjs']).includes(flag))
})

test('Windows shell launch preserves Codex MCP arrays through the npm launcher', { skip: process.platform !== 'win32' }, async (t) => {
  if (!(await detectAgents()).codex) return t.skip('Codex CLI is not installed')
  const root = await fs.mkdtemp(join(tmpdir(), 'wsa-codex-quoting-'))
  try {
    {
      const node = 'C:\\Program Files\\nodejs\\node.exe'
      const bridge = ["C:\\Users\\O'Brien\\AppData\\Roaming\\workspace-agent\\wsa-bridge.cjs", 'pane-id', 'C:\\Bridge Info\\info.json']
      const launch = shellCommandFor('codex', [...codexBridgeArgs(node, bridge), 'mcp', 'get', MCP_SERVER_NAME, '--json'])
      // Use the production shell command without keeping its terminal open after the CLI exits.
      for (const shell of new Set([launch.file, 'powershell.exe'])) {
        const { stdout } = await promisify(execFile)(shell, launch.args.filter((arg) => arg !== '-NoExit'), {
          env: { ...process.env, CODEX_HOME: root }, windowsHide: true, timeout: 20_000
        })
        const config = JSON.parse(stdout)
        assert.equal(config.transport.command, node)
        assert.deepEqual(config.transport.args, bridge)
      }
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

/** Starts the generated bridge, asks for its tools and instructions, and stops it. */
async function listTools(args: string[], env: Record<string, string> = {},
  bootstrap?: (paneId: string, args: Record<string, unknown>) => Promise<{ text: string; isError?: boolean }>, readAfterInit = false
): Promise<{ tools: string[]; instructions: string; read?: string }> {
  const dir = await fs.mkdtemp(join(tmpdir(), 'wsa-bridge-'))
  const script = join(dir, 'bridge.cjs')
  await fs.writeFile(script, bridgeSource(), 'utf8')
  const clean = { ...process.env }
  for (const k of Object.values(BRIDGE_ENV)) delete clean[k]
  const server = bootstrap ? createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', async () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      assert.equal(body.name, 'memory_context')
      res.end(JSON.stringify(await bootstrap(body.paneId, body.arguments)))
    })
  }) : null
  if (server) {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const infoFile = join(dir, 'info.json')
    await fs.writeFile(infoFile, JSON.stringify({ port: (server.address() as AddressInfo).port, token: 'test-only' }))
    if (args.length) args = [args[0], infoFile, ...args.slice(2)]
    else env = { ...env, [BRIDGE_ENV.info]: infoFile }
  }
  const child = spawn(process.execPath, [script, ...args], { env: { ...clean, ...env }, stdio: ['pipe', 'pipe', 'inherit'] })
  try {
    const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
    let id = 0
    const request = async (method: string, params = {}): Promise<any> => {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n')
      return JSON.parse((await replies.next()).value!).result
    }
    const init = await request('initialize')
    const list = await request('tools/list')
    const read = readAfterInit ? (await request('tools/call', { name: 'memory_context', arguments: {} })).content[0].text : undefined
    return { tools: list.tools.map((t: { name: string }) => t.name), instructions: init.instructions, read }
  } finally {
    child.kill()
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()))
    await fs.rm(dir, { recursive: true, force: true })
  }
}

test('grid panes retain memory and swarm tools without child delegation', async () => {
  const { tools, instructions } = await listTools(['pane-1', 'info.json'])
  for (const name of ['memory_search', 'task_note', 'send_message']) assert.ok(tools.includes(name), name)
  for (const name of ['spawn_agent', 'list_agents', 'read_agent', 'wait_agent', 'send_to_agent', 'stop_agent']) assert.ok(!tools.includes(name), name)
  assert.ok(!instructions.includes('spawn_agent'))
})

test('Codex can execute authorized WSA writes with approval_policy=never, without trusting other servers or weakening the shell sandbox', () => {
  const args = codexBridgeArgs('C:\\Program Files\\nodejs\\node.exe', ['C:\\O\'Brien\\wsa-bridge.cjs', 'lead-pane', 'bridge-info.json'])
  const overrides = new Map<string, string>()
  for (let i = 0; i < args.length; i += 2) {
    assert.equal(args[i], '-c')
    const at = args[i + 1].indexOf('=')
    overrides.set(args[i + 1].slice(0, at), args[i + 1].slice(at + 1))
  }
  const prefix = `mcp_servers.${MCP_SERVER_NAME}`
  for (const tool of ['create_tasks', 'send_message', 'update_quality', 'decide_task', 'cancel_tasks', 'retry_task', 'memory_write', 'memory_append', 'task_note']) {
    assert.equal(overrides.get(`${prefix}.tools.${tool}.approval_mode`), "'approve'", tool)
  }
  assert.equal(overrides.get(`${prefix}.required`), 'true', 'missing bridge must be a visible startup failure')
  assert.equal(overrides.get(`${prefix}.command`), "'C:\\Program Files\\nodejs\\node.exe'")
  assert.equal(overrides.get(`${prefix}.args`), "['''C:\\O'Brien\\wsa-bridge.cjs''','lead-pane','bridge-info.json']")
  assert.ok([...overrides.keys()].every((key) => key.startsWith(`${prefix}.`)))
  assert.ok(!args.some((arg) => /dangerously|sandbox_mode|approval_policy|default_tools_approval_mode/.test(arg)))
  const expected = new Set(EXTRA_TOOLS.map((t) => t.name))
  const approved = [...overrides.keys()].filter((key) => key.endsWith('.approval_mode')).map((key) => key.split('.').at(-2))
  assert.deepEqual(new Set(approved), expected, 'new unknown tools are not approved through a server-wide wildcard')
})

test('Antigravity panes name themselves in the environment', async () => {
  const env = { [BRIDGE_ENV.pane]: 'agy-pane', [BRIDGE_ENV.info]: 'info.json' }
  assert.deepEqual(new Set((await listTools([], env)).tools), new Set(EXTRA_TOOLS.map((tool) => tool.name)))
})

test('started outside WorkSpaceAgent, the bridge offers nothing', async () => {
  assert.deepEqual((await listTools([])).tools, [])
})

test('CLI initialization auto-reads real notes for grid and Antigravity sessions without a model tool call', async () => {
  const root = await fs.mkdtemp(join(tmpdir(), 'wsa-memory-bridge-'))
  const store = new MemoryStore()
  try {
    await store.write(root, 'architecture', { body: 'Shared fact: agents coordinate through the mission board.' })
    let calls = 0
    const bootstrap = async (paneId: string) => {
      assert.ok(['pane-1', 'agy-pane'].includes(paneId))
      calls++
      return { text: (await loadMemoryContext(root, '', undefined, store)).text }
    }
    const grid = await listTools(['pane-1', 'unused'], {}, bootstrap)
    const agy = await listTools([], { [BRIDGE_ENV.pane]: 'agy-pane' }, bootstrap)
    for (const result of [grid, agy]) {
      assert.match(result.instructions, /Shared fact: agents coordinate through the mission board/)
      assert.ok(result.tools.includes('memory_context'))
    }
    assert.equal(calls, 2)
  } finally {
    store.dispose()
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('a failed bootstrap remains explicit and keeps read tools available for retry', async () => {
  const result = await listTools(['pane-1', 'unused'], {}, async () => ({ text: 'Memory root unavailable.', isError: true }))
  assert.match(result.instructions, /Automatic memory loading failed/)
  assert.match(result.instructions, /Memory root unavailable/)
  assert.ok(result.tools.includes('memory_read'))
})

test('Swarm MCP instructions contain no note payload, even before registration; an explicit read delivers it once on either transport', async () => {
  const root = await fs.mkdtemp(join(tmpdir(), 'wsa-bridge-swarm-'))
  const store = new MemoryStore()
  try {
    await store.write(root, 'conventions', { body: 'Preserve the display precision for saved formula results.' })
    const calls: Record<string, unknown>[] = []
    const handle = createMemoryToolHandler({ workspace: async (id) => ({ root, workspaceId: 'w', author: id,
      pane: { id, agent: 'codex', swarmId: 'pending-launch' } }), store, scope: () => undefined })
    const serve = async (pane: string, args: Record<string, unknown>) => {
      calls.push(args)
      return (await handle({} as MainContext, pane, 'memory_context', args))!
    }
    for (const result of [await listTools(['pane', 'info'], {}, serve, true),
      await listTools([], { [BRIDGE_ENV.pane]: 'agy' }, serve, true)]) {
      assert.doesNotMatch(result.instructions, /Preserve the display precision/)
      assert.match(result.read!, /Preserve the display precision/)
    }
    assert.deepEqual(calls.map((call) => call._initialize), [true, false, true, false])
    assert.ok(calls[0]._session && calls[0]._session === calls[1]._session)
    assert.notEqual(calls[0]._session, calls[2]._session)
  } finally {
    store.dispose()
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('previews upgrade only an app-generated bridge and preserve custom scripts', async () => {
  const root = await fs.mkdtemp(join(tmpdir(), 'wsa-bridge-upgrade-'))
  try {
    const file = join(root, 'wsa-bridge.cjs')
    const custom = '// User custom MCP bridge\n'
    await fs.writeFile(file, custom)
    assert.equal(await refreshGeneratedBridge(file), false)
    assert.equal(await fs.readFile(file, 'utf8'), custom)
    await fs.writeFile(file, "'use strict'\n// Generated by WorkSpaceAgent; rewritten on every start. MCP stdio server\n// older version")
    assert.equal(await refreshGeneratedBridge(file), true)
    assert.equal(await fs.readFile(file, 'utf8'), bridgeSource())
    assert.equal(await refreshGeneratedBridge(join(root, 'unrelated.cjs')), false)
  } finally {
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

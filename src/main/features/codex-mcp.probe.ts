// Isolated Codex permission regression probe. Local scripted model/MCP only; no real model or team work.
import assert from 'node:assert/strict'
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createServer } from 'node:http'
import { promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import type { AddressInfo } from 'node:net'
import { bridgeSource, codexBridgeArgs } from './delegate-bridge'

async function main(): Promise<void> {
  const root = await fs.mkdtemp(join(tmpdir(), 'wsa-codex-approval-'))
  let mode = 'baseline', requests = 0
  const reached: Record<string, string[]> = { baseline: [], fixed: [] }
  const mcp = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString())
      if (body.name !== 'memory_context') reached[mode].push(body.name)
      res.end(JSON.stringify({ text: body.name === 'memory_context' ? 'Isolated permission probe; no real project or teammates.' : `PROBE_OK ${body.name}` }))
    })
  })
  const provider = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      if (!req.url?.includes('responses')) { res.writeHead(404).end(); return }
      const first = requests++ === 0
      const calls = [
        { name: 'create_tasks', args: { tasks: [{ title: 'Probe', spec: 'No real execution; intercepted by local test MCP.' }] } },
        { name: 'send_message', args: { to: 'Atlas', text: 'ASSIGN: isolated protocol probe, no real recipients' } },
        { name: 'update_quality', args: { expected_version: 0, reason: 'Protocol probe only', criteria: [{ id: 'probe', requirement: 'MCP call reaches loopback', status: 'unverified' }] } }
      ]
      const items = !first ? [{ type: 'message', id: 'msg_probe', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Permission probe finished.', annotations: [] }] }]
        : [{ type: 'custom_tool_call', id: 'ctc_probe', call_id: 'call_probe', status: 'completed', name: 'exec', input: calls.map((c) => `text(await tools.mcp__workspace_agent__${c.name}(${JSON.stringify(c.args)}));`).join('\n') }]
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      const event = (x: any): void => { res.write(`data: ${JSON.stringify(x)}\n\n`) }
      event({ type: 'response.created', response: { id: `resp_${requests}`, status: 'in_progress', output: [] } })
      items.forEach((item, output_index) => {
        event({ type: 'response.output_item.added', output_index, item })
        event({ type: 'response.output_item.done', output_index, item })
      })
      event({ type: 'response.completed', response: { id: `resp_${requests}`, status: 'completed', output: items, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } })
      res.end()
    })
  })
  const listen = (s: ReturnType<typeof createServer>): Promise<number> => new Promise((done) => s.listen(0, '127.0.0.1', () => done((s.address() as AddressInfo).port)))
  try {
    const mcpPort = await listen(mcp), providerPort = await listen(provider)
    const script = join(root, 'bridge.cjs'), info = join(root, 'info.json')
    await fs.writeFile(script, bridgeSource())
    await fs.writeFile(info, JSON.stringify({ port: mcpPort, token: 'isolated-test-token' }))
    const bridge = [script, 'probe-lead', info]
    const fixed = codexBridgeArgs(process.execPath, bridge)
    // Remove -c pairs as pairs, not individual tokens.
    const baseline: string[] = []
    for (let i = 0; i < fixed.length; i += 2) if (!fixed[i + 1].includes('.approval_mode=')) baseline.push(...fixed.slice(i, i + 2))
    // An empty CODEX_HOME isolates the probe from real accounts, plugins, sessions and user config.
    // WSA_CODEX_CLI_JS supports other npm prefixes; on Unix resolve the installed npm symlink.
    const codex = process.env.WSA_CODEX_CLI_JS ?? (process.platform === 'win32'
      ? join(process.env.APPDATA!, 'npm/node_modules/@openai/codex/bin/codex.js')
      : await fs.realpath((await promisify(execFile)('which', ['codex'])).stdout.trim()))
    await fs.access(codex)
    for (mode of ['baseline', 'fixed']) {
      requests = 0
      const home = join(root, mode)
      await fs.mkdir(home)
      const args = [codex, ...(mode === 'fixed' ? fixed : baseline),
        '-c', 'approval_policy="never"', '-c', 'sandbox_mode="workspace-write"',
        '-c', 'model_provider="permission_probe"',
        '-c', `model_providers.permission_probe={name="Local scripted permission probe",base_url="http://127.0.0.1:${providerPort}/v1",wire_api="responses",requires_openai_auth=false}`,
        'exec', '--ignore-rules', '--skip-git-repo-check', '--ephemeral', '--json', '-C', root, '-m', 'gpt-6.1-sol', 'Run the supplied local permission probe only. No real agents or files.']
      const child = spawn(process.execPath, args, { env: { ...process.env, CODEX_HOME: home }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
      let output = ''
      child.stdout.on('data', (d) => { output += d.toString() })
      child.stderr.on('data', (d) => { output += d.toString() })
      const timer = setTimeout(() => {
        if (process.platform === 'win32' && child.pid) spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
        else child.kill('SIGKILL')
      }, 60_000)
      const code = await new Promise<number | null>((done, fail) => { child.on('close', done); child.on('error', fail) }).finally(() => clearTimeout(timer))
      assert.equal(code, 0, output.slice(-3500))
      const events = output.split('\n').flatMap((line) => { try { return [JSON.parse(line)] } catch { return [] } })
      const calls = events.filter((event) => event.type === 'item.completed' && event.item?.type === 'mcp_tool_call')
      assert.equal(calls.length, 3, output.slice(-3500))
      for (const event of calls) {
        assert.equal(event.item.status, mode === 'fixed' ? 'completed' : 'failed')
        if (mode === 'baseline') assert.match(event.item.error.message, /MCP tool call requires approval, but approval policy is never/)
        else assert.equal(event.item.error, null)
      }
      console.log(`PASS ${mode}: ${calls.map((event) => `${event.item.tool}=${event.item.status}`).join(', ')}`)
    }
    assert.deepEqual(reached.baseline, [])
    assert.deepEqual(reached.fixed, ['create_tasks', 'send_message', 'update_quality'])
    console.log('PASS: actual Codex approval_policy=never denies baseline and dispatches all three WSA calls with scoped tool approval. No real model invoked.')
  } finally {
    mcp.closeAllConnections(); provider.closeAllConnections()
    await Promise.all([new Promise<void>((r) => mcp.close(() => r())), new Promise<void>((r) => provider.close(() => r()))])
    assert.ok(resolve(root).startsWith(resolve(tmpdir()) + sep) && root.includes('wsa-codex-approval-'))
    await fs.rm(root, { recursive: true, force: true })
  }
}
main().catch((e) => { console.error(e); process.exitCode = 1 })

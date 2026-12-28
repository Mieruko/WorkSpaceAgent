import assert from 'node:assert/strict'
import { test } from 'node:test'
import { promises as fs } from 'node:fs'
import { join, delimiter } from 'node:path'
import { tmpdir } from 'node:os'
import { desktopPath, detectAgents, launchArgsFor, launchEnvFor, modelArgsFor, resolvedAgentPath, setLaunchArgsProvider, setLaunchEnvProvider, shellCommandFor } from './agents'
import { reviveLegacyAgent } from '../shared/types'

test('desktop search paths keep user precedence and include Homebrew only on macOS', () => {
  const mac = desktopPath('/custom:/usr/bin', '/home/test', 'darwin').split(':')
  assert.equal(mac[0], '/custom')
  assert.equal(mac.filter(p => p === '/usr/bin').length, 1)
  assert.ok(mac.includes('/home/test/.local/bin') && mac.includes('/opt/homebrew/bin'))
  assert.ok(!desktopPath('', '/home/test', 'linux').includes('homebrew'))
  assert.equal(desktopPath('C:\\one;C:\\two', '', 'win32'), 'C:\\one;C:\\two')
})

test('legacy and current Gemini panes and presets coexist', () => {
  assert.deepEqual(JSON.parse('{"name":"gemini","prompt":"gemini","overrides":{"task":"gemini"}}', reviveLegacyAgent),
    { name: 'gemini', prompt: 'gemini', overrides: { task: 'antigravity' } })
  const data = { panes: [{ agent: 'gemini' }, { agent: 'gemini-cli' }], agents: ['gemini', 'gemini-cli'] }
  assert.deepEqual(JSON.parse(JSON.stringify(data), reviveLegacyAgent), {
    panes: [{ agent: 'antigravity' }, { agent: 'gemini-cli' }], agents: ['antigravity', 'gemini-cli']
  })
})

test('local CLI discovery, aliases, quoting, capability boundaries and refresh', async (t) => {
  const dir = await fs.mkdtemp(join(tmpdir(), "wsa O'Brien "))
  const prev = process.env.PATH
  t.after(async () => {
    process.env.PATH = prev
    setLaunchArgsProvider(() => [])
    setLaunchEnvProvider(() => ({}))
    await fs.rm(dir, { recursive: true, force: true })
  })
  process.env.PATH = ['.', dir].join(delimiter)
  const windows = process.platform === 'win32'
  const path = (name: string) => join(dir, name + (windows ? '.cmd' : ''))
  await fs.mkdir(path('cursor-agent'))
  for (const name of ['agent', 'gemini', 'copilot', 'aider']) await fs.writeFile(path(name), '', { mode: 0o755 })
  const scan = detectAgents()
  assert.equal(detectAgents(), scan)
  const found = await scan
  assert.equal(found.shell, true)
  assert.equal(resolvedAgentPath('cursor'), path('agent'))
  setLaunchArgsProvider(() => ['--mcp-config'])
  setLaunchEnvProvider(() => ({ WSA_PANE: 'x' }))
  for (const kind of ['cursor', 'gemini-cli', 'copilot', 'aider'] as const) {
    assert.ok(found[kind])
    assert.deepEqual(launchArgsFor(kind, 'x'), [])
    assert.deepEqual(launchEnvFor(kind, 'x'), {})
    assert.deepEqual(modelArgsFor(kind, 'custom', { reasoningEffort: 'high' }), [])
    const command = shellCommandFor(kind)
    if (windows) {
      assert.match(command.args.at(-1)!, /O''Brien/)
      assert.ok(!command.args.includes('-NoExit'))
    } else assert.equal(command.file, resolvedAgentPath(kind))
  }
  await fs.rmdir(path('cursor-agent'))
  await fs.writeFile(path('cursor-agent'), '', { mode: 0o755 })
  await fs.unlink(path('gemini'))
  if (windows) await fs.writeFile(join(dir, 'gemini.ps1'), '')
  else await fs.writeFile(path('gemini'), '', { mode: 0o644 })
  assert.equal((await detectAgents())['gemini-cli'], false)
  assert.equal(resolvedAgentPath('cursor'), path('cursor-agent'))
  assert.equal(resolvedAgentPath('gemini-cli'), undefined)
  assert.throws(() => shellCommandFor('gemini-cli'), /not found/)
})

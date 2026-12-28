import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { AgentStatus, PtyCreateOptions } from '@shared/types'
import type { PtyManager, ResumeProvider } from '../pty'
import { claudeProjectFolder, findCodexSession } from './accounts-sessions'
import { PaneSessions, type PaneSession } from './sessions'

const A = '11111111-1111-4111-8111-111111111111'
const B = '22222222-2222-4222-8222-222222222222'
const C = '33333333-3333-4333-8333-333333333333'

/** Process-free PTY boundary; launch selection, transcript lookup and persistence remain real. */
class Panes {
  submissions = new Map<string, number>()
  lastSubmission(id: string): number { return this.submissions.get(id) ?? 0 }
  provider!: ResumeProvider
  starts: Array<(id: string) => void> = []
  statuses: Array<(id: string, status: AgentStatus) => void> = []
  prompts: Array<(id: string, text: string) => void> = []
  panes = new Map<string, { options: PtyCreateOptions; startedAt: number; env: Record<string, string>; args: string[]; resumed: boolean }>()
  setResumeProvider(provider: ResumeProvider): void { this.provider = provider }
  addStartListener(listener: (id: string) => void): void { this.starts.push(listener) }
  addStatusListener(listener: (id: string, status: AgentStatus) => void): void { this.statuses.push(listener) }
  addPromptListener(listener: (id: string, text: string) => void): void { this.prompts.push(listener) }
  info(id: string) {
    const pane = this.panes.get(id)
    return pane && { agent: pane.options.agent, cwd: pane.options.cwd, startedAt: pane.startedAt, resumed: pane.resumed }
  }
  launchInfo(id: string) {
    const pane = this.panes.get(id)
    return pane && { env: pane.env, extraArgs: pane.args }
  }
  start(id: string, agent: PtyCreateOptions['agent'], cwd: string, env: Record<string, string>, startedAt = Date.now(), pendingArgs?: string[]) {
    const options = { id, agent, cwd, cols: 80, rows: 24 }
    const launch = pendingArgs === undefined ? this.provider(options, env) : { args: pendingArgs, resumed: false }
    this.panes.set(id, { options, startedAt, env, ...launch })
    for (const listener of this.starts) listener(id)
    return launch
  }
  prompt(id: string, text: string): void { for (const listener of this.prompts) listener(id, text) }
  status(id: string, status: AgentStatus): void { for (const listener of this.statuses) listener(id, status) }
}

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'wsa-pane-sessions-'))
  const file = join(root, 'data', 'pane-sessions.json')
  const home = join(root, 'config')
  const cwd = join(root, 'project')
  const panes = new Panes()
  const registry = new PaneSessions(file, panes as unknown as PtyManager)
  t.after(async () => { registry.persist(); await rm(root, { recursive: true, force: true }) })
  const saved = async (): Promise<Record<string, PaneSession>> => JSON.parse(await readFile(file, 'utf8'))
  return { root, file, home, cwd, panes, registry, saved }
}

async function rollout(home: string, cwd: string, id: string, created: number, prompt: string): Promise<void> {
  const dir = join(home, 'sessions', '2026', '10', '16')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, `rollout-${id}.jsonl`), [
    { timestamp: new Date(created).toISOString(), type: 'session_meta', payload: { id, cwd, timestamp: new Date(created).toISOString() } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions for test' }] } },
    { type: 'event_msg', payload: { type: 'user_message', message: prompt } }
  ].map((row) => JSON.stringify(row)).join('\n') + '\n')
}

test('a limit after /resume recovers an old rollout only for a unique matching submission', async (t) => {
  const { home, cwd, panes, registry } = await setup(t)
  const now = Date.now()
  await rollout(home, cwd, A, now - 86400000, 'old')
  await rollout(home, cwd + '-other', B, now - 86400000, 'other')
  panes.start('p', 'codex', cwd, { CODEX_HOME: home }, now - 1000)
  panes.submissions.set('p', now)
  const history = (...ids: string[]) => writeFile(join(home, 'history.jsonl'),
    ids.map((session_id) => JSON.stringify({ session_id, ts: Math.floor(now / 1000) })).join('\n'))
  for (const ids of [[B], [A, B]]) {
    await history(...ids)
    await registry.recoverSubmission('p')
    assert.equal(registry.saved('p'), undefined)
  }
  await history(A)
  await registry.recoverSubmission('p')
  assert.equal(registry.saved('p')?.sessionId, A)
})

test('Claude gets --session-id immediately, then restores the same ID with --resume', async (t) => {
  const { file, home, cwd, panes, registry, saved } = await setup(t)
  const fresh = panes.start('p', 'claude', cwd, { CLAUDE_CONFIG_DIR: home })
  assert.equal(fresh.resumed, false)
  assert.equal(fresh.args[0], '--session-id')
  assert.match(fresh.args[1], /^[0-9a-f-]{36}$/)
  registry.persist()
  assert.equal((await saved()).p.sessionId, fresh.args[1])

  const dir = join(home, 'projects', claudeProjectFolder(cwd))
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, `${fresh.args[1]}.jsonl`), '{}\n')
  const restored = new Panes()
  const next = new PaneSessions(file, restored as unknown as PtyManager)
  const launch = restored.start('p', 'claude', cwd, { CLAUDE_CONFIG_DIR: home })
  assert.deepEqual(launch, { args: ['--resume', fresh.args[1]], resumed: true })
  await next.flush()
})

test('missing Claude transcript reuses --session-id, and checks the process account directory', async (t) => {
  const { file, root, home, cwd, panes, registry } = await setup(t)
  const first = panes.start('p', 'claude', cwd, { CLAUDE_CONFIG_DIR: home })
  await registry.flush()
  const otherDir = join(root, 'other-account', 'projects', claudeProjectFolder(cwd))
  await mkdir(otherDir, { recursive: true })
  await writeFile(join(otherDir, `${first.args[1]}.jsonl`), '{}\n')
  const restored = new Panes()
  const next = new PaneSessions(file, restored as unknown as PtyManager)
  assert.deepEqual(restored.start('p', 'claude', cwd, { CLAUDE_CONFIG_DIR: home }), first)
  await next.flush()
})

test('Claude transcript lookup supports hashed long project folders', async (t) => {
  const { home, panes, registry } = await setup(t)
  const cwd = join('D:/', 'very-long-project'.repeat(20))
  const first = panes.start('p', 'claude', cwd, { CLAUDE_CONFIG_DIR: home })
  const dir = join(home, 'projects', `${claudeProjectFolder(cwd).slice(0, 200)}-abc123`)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, `${first.args[1]}.jsonl`), '{}\n')
  assert.deepEqual(panes.start('p', 'claude', cwd, { CLAUDE_CONFIG_DIR: home }), { args: ['--resume', first.args[1]], resumed: true })
  await registry.flush()
})

test('Codex excludes claimed IDs and prefers first prompt over creation proximity', async (t) => {
  const { home, cwd } = await setup(t)
  const start = Date.now()
  await rollout(home, cwd, A, start + 10, 'some other prompt')
  await rollout(home, cwd, B, start + 2000, 'Call memory_context before working.\nBuild the parser\n\n<context>')
  await rollout(home, cwd, C, start + 30, 'Build the parser')
  assert.equal((await findCodexSession(home, cwd, start, { firstPrompt: 'Build the parser', excludeIds: new Set([C]) }))?.sessionId, B)
  assert.equal((await findCodexSession(home, cwd, start, { firstPrompt: 'no matching prompt', excludeIds: new Set([A, C]) }))?.sessionId, B)
  assert.equal(await findCodexSession(home, cwd, start, { excludeIds: new Set([A, B, C]) }), null)
})

test('Codex timestamp fallback picks closest new rollout and ignores old sessions touched today', async (t) => {
  const { home, cwd } = await setup(t)
  const start = Date.now()
  await rollout(home, cwd, A, start - 60_000, 'old conversation')
  await rollout(home, cwd, B, start + 2000, 'later pane')
  await rollout(home, cwd, C, start + 50, 'this pane')
  assert.equal((await findCodexSession(home, cwd, start, {}))?.sessionId, C)
  assert.equal((await findCodexSession(home, cwd, start, { excludeIds: new Set([B, C]) })), null)
})

test('same-cwd Codex panes discover unique IDs at idle and restore after restart', async (t) => {
  const { file, home, cwd, panes, registry, saved } = await setup(t)
  const start = Date.now()
  panes.start('alpha', 'codex', cwd, { CODEX_HOME: home }, start)
  panes.start('beta', 'codex', cwd, { CODEX_HOME: home }, start)
  panes.prompt('alpha', 'Alpha task')
  panes.prompt('alpha', 'a follow-up must not replace the first prompt')
  panes.prompt('beta', 'Beta task')
  await rollout(home, cwd, A, start + 10, 'Beta task')
  await rollout(home, cwd, B, start + 1000, 'Alpha task')
  panes.status('alpha', 'working')
  panes.status('alpha', 'idle')
  panes.status('beta', 'working')
  panes.status('beta', 'idle')
  // Idle notifications alone must discover and debounce-save; flush() would mask that hook.
  for (let attempt = 0; ; attempt++) {
    try { if ((await saved()).beta) break } catch { /* The debounced save has not run yet. */ }
    assert.ok(attempt < 100, 'idle discovery did not persist')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  assert.equal((await saved()).alpha.sessionId, B)
  assert.equal((await saved()).beta.sessionId, A)
  const restored = new Panes()
  const next = new PaneSessions(file, restored as unknown as PtyManager)
  assert.deepEqual(restored.start('alpha', 'codex', cwd, { CODEX_HOME: home }), { args: ['resume', B], resumed: true })
  assert.deepEqual(restored.start('beta', 'codex', cwd, { CODEX_HOME: home }), { args: ['resume', A], resumed: true })
  await next.flush()
})

test('Codex only restores a recorded session on its saved account', async (t) => {
  const { root, file, home, cwd, panes, registry } = await setup(t)
  panes.start('p', 'codex', cwd, { CODEX_HOME: home }, Date.now(), ['resume', A])
  registry.persist()

  const restored = new Panes()
  const next = new PaneSessions(file, restored as unknown as PtyManager)
  assert.deepEqual(restored.start('p', 'codex', cwd, { CODEX_HOME: home }), { args: ['resume', A], resumed: true })
  assert.deepEqual(restored.start('p', 'codex', cwd, { CODEX_HOME: join(root, 'other-account') }), { args: [], resumed: false })
  await next.flush()
})

test('quit discovery uses captured Codex account and excludes another pane first prompt from fallback', async (t) => {
  const { home, cwd, panes, registry, saved } = await setup(t)
  const start = Date.now()
  panes.start('alpha', 'codex', cwd, { CODEX_HOME: home }, start)
  panes.start('beta', 'codex', cwd, { CODEX_HOME: home }, start)
  panes.prompt('alpha', 'Alpha task')
  panes.prompt('beta', 'Beta task')
  await rollout(home, cwd, A, start + 10, 'Beta task')
  // Closing while alpha is still working must not steal beta's transcript.
  await registry.flush()
  assert.equal((await saved()).alpha, undefined)
  assert.equal((await saved()).beta.sessionId, A)
  await rollout(home, cwd, B, start + 100, 'Alpha task')
  await registry.flush()
  assert.equal((await saved()).alpha.sessionId, B)
})

test('account respawns update the registry; process exit retains it; only workspace pruning removes it', async (t) => {
  const { home, cwd, panes, registry, saved } = await setup(t)
  panes.start('p', 'claude', cwd, { CLAUDE_CONFIG_DIR: home })
  panes.start('p', 'claude', cwd, { CLAUDE_CONFIG_DIR: home }, Date.now(), ['--resume', A])
  panes.status('p', 'exited')
  panes.panes.delete('p')
  await registry.flush()
  assert.equal((await saved()).p.sessionId, A)
  registry.prune({ workspaces: [] })
  await registry.flush()
  assert.deepEqual(await saved(), {})
})

test('fresh swarm respawns adopt Claude ids and discover a new Codex rollout without marker rebinding', async (t) => {
  const { home, cwd, panes, registry } = await setup(t)
  const start = Date.now()
  panes.start('claude', 'claude', cwd, { CLAUDE_CONFIG_DIR: home })
  panes.start('claude', 'claude', cwd, { CLAUDE_CONFIG_DIR: home }, start, ['--session-id', A])
  assert.equal(registry.session('claude')?.sessionId, A)
  panes.start('codex', 'codex', cwd, { CODEX_HOME: home }, start)
  panes.prompt('codex', 'Old task')
  await rollout(home, cwd, B, start + 10, 'Old task')
  await registry.discover()
  assert.equal(registry.session('codex')?.sessionId, B)
  panes.start('codex', 'codex', cwd, { CODEX_HOME: home }, start + 1000, [])
  assert.equal(registry.session('codex'), undefined)
  panes.prompt('codex', 'New task with no session marker')
  await rollout(home, cwd, C, start + 1001, 'New task with no session marker')
  panes.status('codex', 'working')
  panes.status('codex', 'idle')
  await registry.discover()
  assert.equal(registry.session('codex')?.sessionId, C)
})

test('exited Codex panes do not claim a later process transcript, while their known IDs survive', async (t) => {
  const { home, cwd, panes, registry, saved } = await setup(t)
  const start = Date.now()
  panes.start('old', 'codex', cwd, { CODEX_HOME: home }, start)
  panes.status('old', 'exited')
  panes.panes.delete('old')
  await registry.flush()
  // Let the exited listener finish retiring its captured process metadata.
  await new Promise<void>((resolve) => setImmediate(resolve))
  await rollout(home, cwd, A, start + 10, 'new pane task')
  panes.start('new', 'codex', cwd, { CODEX_HOME: home }, start)
  panes.prompt('new', 'new pane task')
  await registry.flush()
  assert.equal((await saved()).old, undefined)
  assert.equal((await saved()).new.sessionId, A)
})

test('shell and Antigravity stay fresh; replacing pane ID or agent starts a new conversation', async (t) => {
  const { home, cwd, panes, registry } = await setup(t)
  const original = panes.start('p', 'claude', cwd, { CLAUDE_CONFIG_DIR: home })
  assert.notEqual(panes.start('new-id', 'claude', cwd, { CLAUDE_CONFIG_DIR: home }).args[1], original.args[1])
  for (const agent of ['antigravity', 'shell'] as const)
    assert.deepEqual(panes.start('p', agent, cwd, {}), { args: [], resumed: false })
  assert.deepEqual(panes.start('p', 'codex', cwd, { CODEX_HOME: home }), { args: [], resumed: false })
  await registry.flush()
})

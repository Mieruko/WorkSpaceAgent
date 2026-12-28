import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, unlinkSync, rmdirSync } from 'node:fs'
import { copySession } from './accounts-sessions'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TurnReads, UsageTracker, applyLine, newUsageState } from './usage'

const dirs: string[] = []
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }) })
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wsa-usage-'))
  dirs.push(dir)
  return dir
}

function tokenEvent(input: number, deltaOnly = false): string {
  const usage = { input_tokens: input, output_tokens: input / 10, cached_input_tokens: input / 2, total_tokens: input * 1.1 }
  const info = deltaOnly ? { last_token_usage: usage } : { total_token_usage: usage }
  return JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info } }) + '\n'
}

test('Codex round trip between refreshes ignores the other account quota', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'wsa-roundtrip-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const a = join(root, 'a'), b = join(root, 'b')
  mkdirSync(a)
  const sessionId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
  let file = join(a, `rollout-${sessionId}.jsonl`)
  const tracker = new UsageTracker(async () => ({ agent: 'codex', file }), 23)
  const limits = (used: number) => JSON.stringify({ type: 'event_msg',
    payload: { type: 'token_count', rate_limits: { primary: { used_percent: used } } } }) + '\n'
  writeFileSync(file, tokenEvent(1000) + limits(10))
  assert.equal((await tracker.refresh('p'))?.quota?.primary?.usedPercent, 10)
  file = await copySession({ sessionId, file }, a, b)
  appendFileSync(file, tokenEvent(1200) + limits(100))
  file = await copySession({ sessionId, file }, b, a)
  const back = await tracker.refresh('p')
  assert.equal(back?.totals.input, 1200)
  assert.equal(back?.quota, undefined)
  appendFileSync(file, limits(25))
  assert.equal((await tracker.refresh('p'))?.quota?.primary?.usedPercent, 25)
})

for (const mode of ['cumulative', 'reset', 'delta', 'mixed'] as const) {
  test(`Codex copy A → B → A preserves ${mode} usage, partial lines and restart totals`, async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'wsa-copy-'))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const a = join(root, 'a'), b = join(root, 'b')
    mkdirSync(a)
    const sessionId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    let file = join(a, `rollout-${sessionId}.jsonl`)
    const tracker = () => new UsageTracker(async () => ({ agent: 'codex', file }), 31)
    const live = tracker()
    const check = async (input: number, requests: number, reader = live): Promise<void> => {
      const usage = await reader.refresh('p')
      assert.deepEqual(usage?.totals, {
        input, output: input / 10, cacheRead: input / 2, cacheWrite: 0, cacheWrite1h: 0, thinking: 0, requests
      })
    }
    writeFileSync(file, tokenEvent(1000, mode === 'delta'))
    await check(1000, 1)
    file = await copySession({ sessionId, file }, a, b)
    await check(1000, 1)
    const next = tokenEvent(mode === 'cumulative' ? 1200 : 200, mode === 'delta' || mode === 'mixed')
    appendFileSync(file, next.slice(0, 10))
    await check(1000, 1)
    appendFileSync(file, next.slice(10))
    await check(1200, 2)
    await check(1200, 2, tracker())
    if (mode === 'mixed') {
      appendFileSync(file, tokenEvent(1000))
      await check(1200, 2)
      appendFileSync(file, tokenEvent(1200))
      await check(1200, 2, tracker())
    }
    file = await copySession({ sessionId, file }, b, a)
    await Promise.all([check(1200, 2), check(1200, 2)])
    appendFileSync(file, tokenEvent(mode === 'delta' ? 200 : mode === 'reset' ? 400 : 1400, mode === 'delta'))
    await check(1400, 3)
    await check(1400, 3, tracker())
    // A genuinely different session can start with exactly the same counters.
    file = join(a, 'rollout-11111111-bbbb-cccc-dddd-eeeeeeeeeeee.jsonl')
    writeFileSync(file, tokenEvent(1000))
    await check(2400, 4)
  })
}

const claudeLine = (id: string, at: string, u: Record<string, unknown>, model = 'claude-opus-5-5'): Record<string, unknown> =>
  ({ type: 'assistant', timestamp: at, message: { id, model, usage: u } })

const approvalError = { content: [{ type: 'text', text: 'MCP tool call requires approval, but approval policy is never' }], isError: true }
const codexRow = (payload: Record<string, unknown>, at = '2026-10-18T03:00:00Z'): Record<string, unknown> => ({ type: 'response_item', timestamp: at, payload })

test('Codex approval denial is visible before WSA receives any coordination request, including nested functions.exec output', () => {
  const s = newUsageState('codex')
  applyLine(s, codexRow({ type: 'custom_tool_call', name: 'exec', call_id: 'coordination', input: 'text(await tools.mcp__workspace_agent__create_tasks({tasks:[]})); text(await tools.mcp__workspace_agent__send_message({})); text(await tools.mcp__workspace_agent__update_quality({}));' }))
  const output = JSON.stringify([{ type: 'input_text', text: 'Script completed\nOutput:\n' }, { type: 'input_text', text: JSON.stringify(approvalError) }])
  applyLine(s, codexRow({ type: 'custom_tool_call_output', call_id: 'coordination', output }))
  assert.deepEqual(s.toolApprovalIssue, { at: Date.parse('2026-10-18T03:00:00Z'), tools: ['create_tasks', 'send_message', 'update_quality'] })
  assert.equal(s.mcpCalls.size, 0)
  assert.equal(s.usage.totals.requests, 0, 'a tool transport rejection is not a code/check failure or another model request')
  applyLine(s, codexRow({ type: 'function_call', name: 'mcp__workspace_agent__send_message', call_id: 'direct' }))
  applyLine(s, codexRow({ type: 'function_call_output', call_id: 'direct', output: JSON.stringify(approvalError) }, '2026-10-18T03:01:00Z'))
  assert.deepEqual(s.toolApprovalIssue?.tools, ['send_message'])
})

test('quoted failures, other MCP servers, read tools and successful WSA writes do not falsely diagnose blocked delegation', () => {
  for (const call of [
    { name: 'mcp__other__send_message', type: 'function_call' },
    { name: 'mcp__workspace_agent__memory_read', type: 'function_call' },
    { name: 'exec', type: 'custom_tool_call', input: 'text(await tools.exec_command({cmd:"read notes"}));' }
  ]) {
    const s = newUsageState('codex')
    applyLine(s, codexRow({ ...call, call_id: 'unrelated' }))
    applyLine(s, codexRow({ type: 'custom_tool_call_output', call_id: 'unrelated', output: JSON.stringify(approvalError) }))
    assert.equal(s.toolApprovalIssue, undefined)
  }
  const s = newUsageState('codex')
  applyLine(s, { type: 'user', timestamp: '2026-10-18T03:00:00Z', payload: approvalError })
  applyLine(s, codexRow({ type: 'function_call', name: 'mcp__workspace_agent__create_tasks', call_id: 'success' }))
  applyLine(s, codexRow({ type: 'function_call_output', call_id: 'success', output: JSON.stringify({ content: [{ type: 'text', text: 'Queued 2 tasks.' }] }) }))
  assert.equal(s.toolApprovalIssue, undefined)
  assert.equal(s.mcpCalls.size, 0)
})

test('a fresh CLI session clears old coordination errors instead of presenting a fixed launch as still blocked', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wsa-approval-'))
  const first = join(dir, 'old.jsonl'), second = join(dir, 'new.jsonl')
  try {
    writeFileSync(first, [
      codexRow({ type: 'function_call', name: 'mcp__workspace_agent__create_tasks', call_id: 'old' }),
      codexRow({ type: 'function_call_output', call_id: 'old', output: JSON.stringify(approvalError) })
    ].map((r) => JSON.stringify(r)).join('\n') + '\n')
    writeFileSync(second, '')
    let file = first
    const tracker = new UsageTracker(async () => ({ agent: 'codex', file }))
    await tracker.refresh('p')
    assert.ok(tracker.lastToolApprovalIssue('p'))
    file = second
    await tracker.refresh('p')
    assert.equal(tracker.lastToolApprovalIssue('p'), undefined)
  } finally { unlinkSync(first); unlinkSync(second); rmdirSync(dir) }
})

test('Claude: a message repeated on each content block counts once; context is the latest call', () => {
  const s = newUsageState('claude')
  const first = { input_tokens: 2, cache_creation_input_tokens: 1000, cache_read_input_tokens: 9000, output_tokens: 10, cache_creation: { ephemeral_1h_input_tokens: 1000 } }
  applyLine(s, claudeLine('m1', '2026-10-16T10:00:00Z', first))
  // Same message again with its final output count.
  applyLine(s, claudeLine('m1', '2026-10-16T10:00:01Z', { ...first, output_tokens: 300, output_tokens_details: { thinking_tokens: 120 } }))
  applyLine(s, claudeLine('m2', '2026-10-16T10:01:00Z', { input_tokens: 5, cache_creation_input_tokens: 200, cache_read_input_tokens: 10_000, output_tokens: 50 }))
  applyLine(s, { type: 'assistant', timestamp: '2026-10-16T10:02:00Z', message: { id: 'x', model: '<synthetic>', usage: { input_tokens: 999 } } })
  applyLine(s, { type: 'user', message: { content: 'hi' } })
  const t = s.usage.totals
  assert.equal(t.requests, 2)
  assert.equal(t.input, 2 + 1000 + 9000 + 5 + 200 + 10_000)
  assert.equal(t.cacheRead, 19_000)
  assert.equal(t.cacheWrite, 1200)
  assert.equal(t.cacheWrite1h, 1000)
  assert.equal(t.output, 350)
  assert.equal(t.thinking, 120)
  assert.equal(s.usage.context, 10_205)
  assert.equal(s.usage.model, 'claude-opus-5-5')
})

test('Codex: cumulative totals, calls counted on change, context, window and plan quota', () => {
  const s = newUsageState('codex')
  const tc = (total: number, input: number, last: number): Record<string, unknown> => ({
    type: 'event_msg', timestamp: '2026-10-16T10:00:00Z',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: { input_tokens: input, cached_input_tokens: input - 100, output_tokens: total - input, reasoning_output_tokens: 7, total_tokens: total },
        last_token_usage: { input_tokens: last },
        model_context_window: 475_000
      },
      rate_limits: { plan_type: 'plus', primary: { used_percent: 42, window_minutes: 300, resets_at: 1_792_000_000 }, secondary: { used_percent: 58 } }
    }
  })
  applyLine(s, { type: 'turn_context', payload: { model: 'gpt-6.1-sol' } })
  applyLine(s, tc(1100, 1000, 1000))
  applyLine(s, tc(1100, 1000, 1000)) // repeated on idle: not a call
  applyLine(s, tc(5300, 5000, 4000))
  assert.equal(s.usage.totals.requests, 2)
  assert.equal(s.usage.totals.input, 5000)
  assert.equal(s.usage.totals.cacheRead, 4900)
  assert.equal(s.usage.totals.output, 300)
  assert.equal(s.usage.context, 4000)
  assert.equal(s.usage.contextWindow, 475_000)
  assert.equal(s.usage.model, 'gpt-6.1-sol')
  assert.equal(s.usage.quota?.plan, 'plus')
  assert.deepEqual(s.usage.quota?.primary, { usedPercent: 42, windowMinutes: 300, resetsAt: 1_792_000_000_000 })
  assert.equal(s.usage.quota?.secondary?.usedPercent, 58)
})

test('tracker reads only what was appended, keeps a partial last line and survives split characters', async () => {
  const dir = tempDir()
  const file = join(dir, 's.jsonl')
  const line = (id: string, read: number, note = ''): string =>
    JSON.stringify({ ...claudeLine(id, `2026-10-16T10:0${id.length}:00Z`, { input_tokens: 1, cache_read_input_tokens: read, output_tokens: 1 }), note }) + '\n'
  writeFileSync(file, line('a', 100, 'Tiếng Việt có dấu — 🚀'))
  let located = 0
  // A tiny chunk size splits multi-byte characters between reads.
  const tracker = new UsageTracker(async () => { located++; return { agent: 'claude', file } }, 7)
  assert.equal((await tracker.refresh('p'))?.totals.requests, 1)
  const next = line('bb', 5000)
  appendFileSync(file, next.slice(0, 20))
  assert.equal((await tracker.refresh('p'))?.totals.requests, 1)
  appendFileSync(file, next.slice(20))
  const u = await tracker.refresh('p')
  assert.equal(u?.totals.requests, 2)
  assert.equal(u?.context, 5001)
  assert.deepEqual(tracker.get('p'), u)
  assert.equal(located, 3)
  // A rewritten (shorter) file starts over.
  writeFileSync(file, line('c', 7))
  assert.equal((await tracker.refresh('p'))?.totals.requests, 1)
  tracker.forget('p')
  assert.equal(tracker.get('p'), undefined)
})

test('tracker without a known transcript reports nothing', async () => {
  const tracker = new UsageTracker(async () => undefined)
  assert.equal(await tracker.refresh('p'), undefined)
})

test('an answer refresh forces transcript discovery after an in-flight poll', async () => {
  const dir = tempDir()
  const file = join(dir, 'answer.jsonl')
  writeFileSync(file, JSON.stringify({ type: 'event_msg', timestamp: '2026-10-17T12:00:00Z', payload: { type: 'agent_message', message: 'APPROVED' } }) + '\n')
  let release!: () => void
  const poll = new Promise<void>((resolve) => { release = resolve })
  const forced: boolean[] = []
  const tracker = new UsageTracker(async (_pane, force) => {
    forced.push(!!force)
    if (!force) { await poll; return undefined }
    return { agent: 'codex', file }
  })
  const ongoing = tracker.refresh('p')
  const answer = tracker.refresh('p', true)
  release()
  await ongoing
  await answer
  assert.deepEqual(forced, [false, true])
  assert.equal(tracker.lastAnswer('p')?.text, 'APPROVED')
})

test('Claude answers use text blocks, ignore tools and synthetic messages, and keep the newest timestamp', () => {
  const state = newUsageState('claude')
  const at = '2026-10-17T12:00:00Z'
  applyLine(state, { type: 'assistant', timestamp: at, message: { content: [
    { type: 'thinking', thinking: 'private' }, { type: 'text', text: 'RESULT: done' }, { type: 'text', text: 'CHECKED: pass' }
  ] } })
  for (const message of [
    { content: [{ type: 'tool_use', name: 'Bash' }] },
    { model: '<synthetic>', content: [{ type: 'text', text: 'ignore this' }] }
  ]) applyLine(state, { type: 'assistant', timestamp: '2026-10-17T12:01:00Z', message })
  applyLine(state, { type: 'assistant', timestamp: '2026-10-17T11:00:00Z', message: { content: [{ type: 'text', text: 'older' }] } })
  assert.deepEqual(state.answer, { text: 'RESULT: done\nCHECKED: pass', at: Date.parse(at) })
})

test('Codex answers accept output_text and agent_message events and pick the newest', () => {
  const state = newUsageState('codex')
  const at = '2026-10-17T12:00:00Z'
  const response = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'APPROVED\nAll checks pass.' }] }
  applyLine(state, { type: 'response_item', timestamp: at, payload: response })
  assert.equal(state.answer?.text, 'APPROVED\nAll checks pass.')
  applyLine(state, { type: 'event_msg', timestamp: '2026-10-17T12:02:00Z', payload: { type: 'agent_message', message: 'RESULT: done' } })
  applyLine(state, { type: 'response_item', timestamp: at, payload: response })
  applyLine(state, { type: 'response_item', timestamp: '2026-10-17T12:03:00Z', payload: { ...response, role: 'user' } })
  assert.deepEqual(state.answer, { text: 'RESULT: done', at: Date.parse('2026-10-17T12:02:00Z') })
})

test('a transcript switch drains old usage and starts answers afresh', async () => {
  const dir = tempDir()
  const a = join(dir, 'a.jsonl')
  const b = join(dir, 'b.jsonl')
  const line = (id: string, text: string, at: string): string => JSON.stringify({
    ...claudeLine(id, at, { input_tokens: 10, output_tokens: 5 }),
    message: { id, usage: { input_tokens: 10, output_tokens: 5 }, content: [{ type: 'text', text }] }
  }) + '\n'
  writeFileSync(a, line('a', 'Old answer', '2026-10-17T10:00:00Z'))
  let file = a
  const tracker = new UsageTracker(async () => ({ agent: 'claude', file }))
  await tracker.refresh('p')
  assert.equal(tracker.lastAnswer('p')?.text, 'Old answer')
  assert.equal(tracker.lastAnswer('p', Date.parse('2026-10-17T10:00:01Z')), undefined)
  assert.equal(tracker.lastAnswer('p', Date.parse('2026-10-17T10:00:00Z'))?.text, 'Old answer')
  appendFileSync(a, line('a2', 'Last old answer', '2026-10-17T10:01:00Z'))
  writeFileSync(b, '{}\n')
  file = b
  assert.equal((await tracker.refresh('p'))?.totals.requests, 2)
  assert.equal(tracker.lastAnswer('p'), undefined)
  appendFileSync(b, line('b', 'New answer', '2026-10-17T11:00:00Z'))
  assert.equal((await tracker.refresh('p'))?.totals.requests, 3)
  assert.equal(tracker.lastAnswer('p')?.text, 'New answer')
  assert.equal(tracker.lastAnswer('p')?.at, Date.parse('2026-10-17T11:00:00Z'))
})

test('Codex: a limit bucket without windows does not erase the known quota', () => {
  const s = newUsageState('codex')
  const event = (limits: Record<string, unknown>): Record<string, unknown> =>
    ({ type: 'event_msg', timestamp: '2026-10-16T10:00:00Z', payload: { type: 'token_count', info: null, rate_limits: limits } })
  applyLine(s, event({ limit_id: 'codex', plan_type: 'plus', primary: { used_percent: 97 }, secondary: { used_percent: 57 } }))
  applyLine(s, event({ limit_id: 'premium', plan_type: 'plus', primary: null, secondary: null }))
  assert.equal(s.usage.quota?.primary?.usedPercent, 97)
  assert.equal(s.usage.quota?.secondary?.usedPercent, 57)
})

test('a cleared conversation (new transcript) keeps counting on top of what the old session used', async () => {
  const dir = tempDir()
  const first = join(dir, 'a.jsonl')
  const second = join(dir, 'b.jsonl')
  const line = (id: string, read: number): string => JSON.stringify(claudeLine(id, '2026-10-17T10:00:00Z', { input_tokens: 1, cache_read_input_tokens: read, output_tokens: 10 })) + '\n'
  writeFileSync(first, line('m1', 100_000) + line('m2', 150_000))
  let file = first
  const tracker = new UsageTracker(async () => ({ agent: 'claude', file }))
  assert.equal((await tracker.refresh('p'))?.totals.requests, 2)
  // /clear: the pane now writes a new transcript with a small context.
  writeFileSync(second, line('m3', 20_000))
  file = second
  const u = await tracker.refresh('p')
  assert.equal(u?.totals.requests, 3)
  assert.equal(u?.totals.output, 30)
  assert.equal(u?.context, 20_001)
})

test('a long transcript is reported only once it was read completely, also after it was replaced', async () => {
  const dir = tempDir()
  const line = (id: string): string => JSON.stringify(claudeLine(id, '2026-10-17T10:00:00Z', { input_tokens: 1, output_tokens: 10 })) + '\n'
  const first = join(dir, 'a.jsonl')
  writeFileSync(first, Array.from({ length: 40 }, (_, i) => line('m' + i)).join(''))
  const tracker = new UsageTracker(async () => ({ agent: 'claude', file: first }), 64)
  const watch = async (): Promise<Array<number | undefined>> => {
    const seen = new Set<number | undefined>()
    let done = false
    const read = tracker.refresh('p').finally(() => { done = true })
    while (!done) {
      seen.add(tracker.get('p')?.totals.requests)
      await new Promise((r) => setImmediate(r))
    }
    await read
    return [...seen]
  }
  assert.deepEqual((await watch()).filter((n) => n !== undefined && n !== 40), [], 'no partial numbers in between')
  assert.equal(tracker.get('p')?.totals.requests, 40)
  writeFileSync(first, Array.from({ length: 30 }, (_, i) => line('n' + i)).join(''))
  assert.deepEqual((await watch()).filter((n) => n !== undefined && n !== 40 && n !== 30), [], 'nor while it is read again')
  assert.equal(tracker.get('p')?.totals.requests, 30)
})

test('a read that was under way when its CLI ended does not bring the old use back', async () => {
  const dir = tempDir()
  const line = (id: string): string => JSON.stringify(claudeLine(id, '2026-10-17T10:00:00Z', { input_tokens: 1, output_tokens: 10 })) + '\n'
  const [first, second] = ['a', 'b'].map((n) => join(dir, n + '.jsonl'))
  writeFileSync(first, line('m1') + line('m2'))
  writeFileSync(second, line('m3'))
  let file = first
  let located!: () => void
  let wait: Promise<void> | undefined = new Promise((done) => { located = done })
  const tracker = new UsageTracker(async () => { const now = file; await wait; return { agent: 'claude', file: now } })
  const late = tracker.refresh('p')
  tracker.forget('p')
  located()
  await late
  assert.equal(tracker.get('p'), undefined)
  wait = undefined
  file = second
  assert.equal((await tracker.refresh('p'))?.totals.requests, 1, 'the next session starts from zero')
})

test('lines appended to a transcript show up together, not one by one', async () => {
  const dir = tempDir()
  const line = (id: string): string => JSON.stringify(claudeLine(id, '2026-10-17T10:00:00Z', { input_tokens: 1, output_tokens: 10 })) + '\n'
  const file = join(dir, 'a.jsonl')
  writeFileSync(file, line('m0'))
  const tracker = new UsageTracker(async () => ({ agent: 'claude', file }), 64)
  await tracker.refresh('p')
  writeFileSync(file, Array.from({ length: 40 }, (_, i) => line('m' + i)).join(''))
  const seen = new Set<number | undefined>()
  let done = false
  const read = tracker.refresh('p').finally(() => { done = true })
  while (!done) {
    seen.add(tracker.get('p')?.totals.requests)
    await new Promise((r) => setImmediate(r))
  }
  assert.equal((await read)?.totals.requests, 40)
  assert.deepEqual([...seen].filter((n) => n !== 1 && n !== 40), [])
})

function transcript(t: import('node:test').TestContext, agent: 'claude' | 'codex') {
  const dir = mkdtempSync(join(tmpdir(), 'usage-turn-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'sample.jsonl')
  const tracker = new UsageTracker(async () => ({ agent, file }), 27)
  const push = async (ms: number, row: object) => {
    appendFileSync(file, JSON.stringify({ timestamp: new Date(ms).toISOString(), ...row }) + '\n')
    await tracker.refresh('p')
  }
  return { tracker, push }
}

test('Codex task boundaries exclude context, commentary, stale completions and aborted turns', async (t) => {
  const { tracker, push } = transcript(t, 'codex')
  const event = (ms: number, type: string, turn_id: string, extra = {}) =>
    push(ms, { type: 'event_msg', payload: { type, turn_id, ...extra } })
  const message = (ms: number, role: string, text: string, phase?: string) =>
    push(ms, { type: 'response_item', payload: { type: 'message', role, phase,
      content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] } })
  await event(1000, 'task_started', 'a')
  await message(1010, 'user', '<environment_context>sample</environment_context>')
  const prompt = 'ghi chú '.repeat(70).trim()
  await message(1020, 'user', prompt)
  await message(1030, 'assistant', 'progress', 'commentary')
  await event(1031, 'agent_message', 'a', { message: 'progress' })
  assert.equal(tracker.lastAnswer('p'), undefined)
  assert.deepEqual(tracker.turn('p'), { startedAt: 1020, open: true, prompt })
  await message(1040, 'assistant', 'candidate', 'final_answer')
  await event(1050, 'task_complete', 'a', { last_agent_message: 'finished' })
  assert.deepEqual(tracker.turn('p'), { startedAt: 1020, endedAt: 1050, prompt, open: false, answer: 'finished' })
  assert.deepEqual(tracker.lastAnswer('p'), { text: 'finished', at: 1050 })
  await event(2000, 'task_started', 'b')
  await message(2010, 'user', 'new task')
  await event(2020, 'task_complete', 'a', { last_agent_message: 'old answer' })
  assert.equal(tracker.turn('p')?.open, true)
  assert.equal(tracker.lastAnswer('p'), undefined)
  await event(2030, 'turn_aborted', 'b')
  assert.deepEqual(tracker.turn('p'), { startedAt: 2010, endedAt: 2030, prompt: 'new task', open: false, aborted: true })
  tracker.forget('p')
  assert.equal(tracker.turn('p'), undefined)
})

test('Codex phase-only answers and task_complete without text never promote commentary', async (t) => {
  const { tracker, push } = transcript(t, 'codex')
  const message = (ms: number, phase: string) => push(ms, { type: 'response_item', payload: {
    type: 'message', role: 'assistant', phase, content: [{ type: 'output_text', text: phase }] } })
  await message(10, 'commentary')
  assert.equal(tracker.lastAnswer('p'), undefined)
  await message(11, 'final_answer')
  assert.equal(tracker.lastAnswer('p')?.text, 'final_answer')
  await push(12, { type: 'event_msg', payload: { type: 'task_started' } })
  await message(13, 'commentary')
  await push(14, { type: 'event_msg', payload: { type: 'task_complete', last_agent_message: null } })
  assert.equal(tracker.turn('p')?.open, false)
  assert.equal(tracker.turn('p')?.answer, undefined)
  assert.equal(tracker.lastAnswer('p'), undefined)
})

test('Claude tool calls, results and metadata cannot end or replace the user turn', async (t) => {
  const { tracker, push } = transcript(t, 'claude')
  await push(100, { type: 'user', message: { content: 'my task' } })
  await push(110, { type: 'assistant', message: { stop_reason: 'tool_use', content: [{ type: 'text', text: 'progress' }] } })
  await push(120, { type: 'user', message: { content: [{ type: 'tool_result', content: 'tool output' }] } })
  await push(125, { type: 'user', isMeta: true, message: { content: 'context' } })
  assert.deepEqual(tracker.turn('p'), { startedAt: 100, prompt: 'my task', open: true })
  assert.equal(tracker.lastAnswer('p'), undefined)
  await push(130, { type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] } })
  assert.deepEqual(tracker.turn('p'), { startedAt: 100, endedAt: 130, prompt: 'my task', open: false, answer: 'done' })
  assert.deepEqual(tracker.lastAnswer('p'), { at: 130, text: 'done' })
})

test('Claude interruptions and synthetic API errors never become answers', async (t) => {
  const { tracker, push } = transcript(t, 'claude')
  for (const row of [
    { type: 'user', message: { content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] } },
    { type: 'assistant', isApiErrorMessage: true, message: { model: '<synthetic>', content: [{ type: 'text', text: 'error' }] } }
  ]) {
    await push(100, { type: 'user', message: { content: [{ type: 'text', text: 'ask' }] } })
    await push(110, row)
    assert.deepEqual(tracker.turn('p'), { startedAt: 100, endedAt: 110, prompt: 'ask', open: false, aborted: true })
    assert.equal(tracker.lastAnswer('p'), undefined)
  }
})

test('Claude may write end_turn on a thinking block before the answer with the same message id', async (t) => {
  const { tracker, push } = transcript(t, 'claude')
  const block = (type: string, text?: string) => ({ type: 'assistant',
    message: { id: 'same', stop_reason: 'end_turn', content: [{ type, text }] } })
  await push(100, { type: 'user', message: { content: 'sample' } })
  await push(110, block('thinking'))
  assert.equal(tracker.turn('p')?.open, true)
  assert.equal(tracker.lastAnswer('p'), undefined)
  await push(120, block('text', 'final'))
  assert.deepEqual(tracker.turn('p'), { startedAt: 100, prompt: 'sample', open: false, endedAt: 120, answer: 'final' })
  assert.deepEqual(tracker.lastAnswer('p'), { at: 120, text: 'final' })
})

test('Claude legacy assistant text with no stop fields still yields an answer after a user line', async (t) => {
  const { tracker, push } = transcript(t, 'claude')
  await push(100, { type: 'user', message: { content: 'sample' } })
  await push(110, { type: 'assistant', message: { content: [{ type: 'text', text: 'legacy' }] } })
  assert.deepEqual(tracker.lastAnswer('p'), { at: 110, text: 'legacy' })
})

test('Claude legacy turns follow the most recent assistant answer', async (t) => {
  const { tracker, push } = transcript(t, 'claude')
  await push(100, { type: 'user', message: { content: 'task' } })
  for (const [at, text] of [[110, 'progress'], [130, 'answer']] as const) {
    await push(at, { type: 'assistant', message: { content: [{ type: 'text', text }] } })
    assert.deepEqual(tracker.lastAnswer('p'), { at, text })
    assert.deepEqual(tracker.turn('p'), { startedAt: 100, endedAt: at, prompt: 'task', open: false, answer: text })
  }
})

test('Claude stop_sequence completes a turn with the answer', async (t) => {
  const { tracker, push } = transcript(t, 'claude')
  await push(100, { type: 'user', message: { content: 'task' } })
  await push(120, { type: 'assistant', message: { stop_reason: 'stop_sequence', content: 'answer' } })
  assert.deepEqual(tracker.turn('p'), { startedAt: 100, endedAt: 120, prompt: 'task', open: false, answer: 'answer' })
  assert.deepEqual(tracker.lastAnswer('p'), { at: 120, text: 'answer' })
})

test('a Claude tool call invalidates a provisional legacy answer until the last assistant message', async (t) => {
  const { tracker, push } = transcript(t, 'claude')
  await push(100, { type: 'user', message: { content: 'task' } })
  await push(110, { type: 'assistant', message: { content: 'checking' } })
  const snapshot = tracker.turn('p')
  await push(120, { type: 'assistant', message: { content: [{ type: 'tool_use' }] } })
  assert.equal(snapshot?.open, false)
  assert.equal(tracker.lastAnswer('p'), undefined)
  assert.deepEqual(tracker.turn('p'), { startedAt: 100, open: true, prompt: 'task' })
  await push(130, { type: 'assistant', message: { content: 'done' } })
  assert.deepEqual(tracker.lastAnswer('p'), { at: 130, text: 'done' })
})

test('Codex task_complete can fall back to its own final_answer but never across a task boundary', async (t) => {
  const { tracker, push } = transcript(t, 'codex')
  await push(100, { type: 'event_msg', payload: { type: 'task_started' } })
  await push(110, { type: 'response_item', payload: { type: 'message', role: 'assistant', phase: 'final_answer',
    content: [{ type: 'output_text', text: 'candidate' }] } })
  assert.equal(tracker.turn('p')?.open, true)
  assert.equal(tracker.lastAnswer('p'), undefined)
  await push(120, { type: 'event_msg', payload: { type: 'task_complete' } })
  assert.equal(tracker.turn('p')?.answer, 'candidate')
  await push(130, { type: 'event_msg', payload: { type: 'task_started' } })
  await push(140, { type: 'event_msg', payload: { type: 'task_complete' } })
  assert.equal(tracker.turn('p')?.answer, undefined)
  assert.equal(tracker.lastAnswer('p'), undefined)
})

test('Codex usage limit and other errors discard even a provisional final answer', () => {
  for (const info of ['usage_limit_exceeded', 'other']) {
    const s = newUsageState('codex')
    const event = (type: string, extra = {}) => applyLine(s, { type: 'event_msg', timestamp: new Date(100).toISOString(), payload: { type, ...extra } })
    event('task_started')
    event('agent_message', { phase: 'final_answer', message: 'APPROVED' })
    event('token_count', { rate_limits: { primary: { used_percent: 98, resets_at: 12345 } } })
    event('token_count', { rate_limits: { primary: null, credits: { has_credits: false } } })
    event('task_complete', { error: { codex_error_info: info }, last_agent_message: null })
    assert.equal(s.turn?.aborted, true)
    assert.equal(s.turn?.limit, info === 'usage_limit_exceeded' ? true : undefined)
    assert.equal(s.turn?.answer, undefined)
    assert.equal(s.answer, undefined)
    assert.equal(s.usage.quota?.primary?.resetsAt, 12345000)
  }
})

test('Claude rate limit is an interrupted turn, not a synthetic answer', () => {
  const s = newUsageState('claude')
  applyLine(s, { type: 'user', message: { content: 'question' } })
  applyLine(s, { type: 'assistant', isApiErrorMessage: true, error: 'rate_limit', message: { model: '<synthetic>', content: 'error' } })
  assert.equal(s.turn?.aborted, true)
  assert.equal(s.turn?.limit, true)
  assert.equal(s.answer, undefined)
})

test('Codex user_message alone identifies the interrupted prompt and its continuation', () => {
  const state = newUsageState('codex')
  const event = (type: string, fields = {}) => applyLine(state, { type: 'event_msg', payload: { type, ...fields } })
  event('task_started')
  event('user_message', { message: 'request' })
  event('task_complete', { error: { codex_error_info: 'usage_limit_exceeded' } })
  event('task_started')
  event('user_message', { message: 'continue' })
  assert.equal(state.turn?.prompt, 'continue')
  assert.equal(state.turn?.continuationOf?.prompt, 'request')
})

test('a pane is held until its transcript was read once per process, and never by a failed reading', async () => {
  const calls: Array<{ pane: string; done: () => void; fail: (e: Error) => void }> = []
  const ready: string[] = []
  const reads = new TurnReads(pane => new Promise<void>((done, fail) => calls.push({ pane, done, fail })), pane => ready.push(pane))
  const settle = () => new Promise<void>(done => setImmediate(done))
  assert.equal(reads.pending('p', undefined), false)
  assert.equal(reads.pending('p', 1), true)
  assert.equal(reads.pending('p', 1), true)
  assert.equal(calls.length, 1)
  calls[0].done()
  await settle()
  assert.deepEqual(ready, ['p'])
  assert.equal(reads.pending('p', 1), false)
  // A turn ended while an older reading still runs: only the newer one counts.
  reads.start('p', 1)
  reads.start('p', 1)
  calls[1].done()
  await settle()
  assert.equal(reads.pending('p', 1), true)
  calls[2].fail(new Error('locked'))
  await settle()
  assert.equal(reads.pending('p', 1), false)
  // Another process of the same pane has a transcript of its own.
  assert.equal(reads.pending('p', 2), true)
  reads.drop('p')
  calls[3].done()
  await settle()
  assert.equal(ready.length, 2)
  assert.equal(reads.pending('p', 2), true)
  assert.equal(calls.length, 5)
})

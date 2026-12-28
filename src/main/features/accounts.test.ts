import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, mkdirSync, writeFileSync, utimesSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { codexContinuationOutput, detectLimit, parseResetTime, terminalText } from './accounts-limits'
import {
  claudeProjectFolder,
  findClaudeSession,
  findCodexSession,
  copySession,
  codexContinued,
  codexLimitTurn,
  codexResetFromRollout
} from './accounts-sessions'
import { inheritCodexYolo } from './codex-account-config'

let passed = 0
const test = async (name: string, fn: () => void | Promise<void>): Promise<void> => {
  try {
    await fn()
    passed++
    console.log('ok  ', name)
  } catch (e) {
    console.log('FAIL', name)
    throw e
  }
}
const utc = (t?: number): string => (t === undefined ? 'undefined' : new Date(t).toISOString().slice(0, 16))

// Fixed "now": 2026-10-14 08:00 UTC (= 15:00 Asia/Saigon)
const NOW = Date.UTC(2026, 9, 14, 8, 0)

;(async () => {
  await test('claude session limit with tz, through ANSI', () => {
    const text = terminalText("\x1b[2K\x1b[1A  \x1b[31m⎿  You've hit your session limit · resets 7pm (Asia/Saigon)\x1b[39m\r\n")
    const hit = detectLimit('claude', text, NOW)!
    assert.ok(hit, 'detected')
    assert.match(hit.message, /^You've hit your session limit · resets 7pm/)
    assert.equal(utc(hit.resetsAt), '2026-10-14T12:00') // 19:00 +07
  })
  await test('claude weekly limit with date and minutes', () => {
    const hit = detectLimit('claude', "● You've hit your weekly limit · resets Oct 16, 3:30pm (Europe/London) · progress saved", NOW)!
    assert.equal(utc(hit.resetsAt), '2026-10-16T14:30') // BST = UTC+1
  })
  await test('claude usage limit, curly apostrophe, no tz = local time', () => {
    const hit = detectLimit('claude', 'You’ve hit your usage limit · resets 11am', NOW)!
    assert.ok(hit)
    const d = new Date(hit.resetsAt!)
    assert.equal(d.getHours(), 11)
    assert.ok(hit.resetsAt! > NOW - 60_000)
  })
  await test('claude bare time already past rolls to tomorrow; 12am/12pm', () => {
    assert.equal(utc(parseResetTime('claude', 'resets 7am (UTC)', NOW)), '2026-10-15T07:00')
    assert.equal(utc(parseResetTime('claude', 'resets 12am (UTC)', NOW)), '2026-10-15T00:00')
    assert.equal(utc(parseResetTime('claude', 'resets 12pm (UTC)', NOW)), '2026-10-14T12:00')
    assert.equal(parseResetTime('claude', 'resets 9pm (Not/AZone)', NOW), undefined)
  })
  await test('claude Opus / Fable / auto-continue / goal wordings', () => {
    assert.ok(detectLimit('claude', "  ⎿  You've hit your Opus limit · resets Oct 20, 9am (America/New_York)", NOW))
    assert.equal(
      utc(detectLimit('claude', "  ⎿  You've hit your Opus limit · resets Oct 20, 9am (America/New_York)", NOW)!.resetsAt),
      '2026-10-20T13:00'
    )
    assert.ok(detectLimit('claude', "You've reached your Fable limit.", NOW))
    assert.ok(detectLimit('claude', 'Usage limit reached · continuing automatically 3pm · esc to cancel', NOW))
    assert.ok(detectLimit('claude', 'Goal paused · usage limit reached · send a message after it resets to continue', NOW))
    assert.ok(detectLimit('claude', "You've hit your monthly spend limit.", NOW))
  })
  await test('claude legacy messages', () => {
    const hit = detectLimit('claude', 'Claude AI usage limit reached|1792000000', NOW)!
    assert.equal(hit.resetsAt, 1792000000 * 1000)
    assert.ok(detectLimit('claude', '5-hour limit reached ∙ resets 3pm', NOW))
  })
  await test('claude: no false positives', () => {
    assert.equal(detectLimit('claude', "You've hit your fast limit · resets in 8m", NOW), null)
    assert.equal(detectLimit('claude', "You've used 92% of your session limit · resets 7pm", NOW), null)
    assert.equal(detectLimit('claude', 'Approaching session limit · resets 7pm', NOW), null)
    assert.equal(detectLimit('claude', "  12 +    message: \"You've hit your usage limit\",", NOW), null)
    assert.equal(detectLimit('claude', "I added a check for when you've hit your usage limit.", NOW), null)
    assert.equal(detectLimit('claude', 'const re = /usage limit reached/', NOW), null)
    // Claude's wording in a Codex pane (or the reverse) is not that pane's limit.
    assert.equal(detectLimit('codex', "You've hit your session limit · resets 7pm", NOW), null)
  })
  await test('codex usage limit, same-day time, ratatui cursor moves', () => {
    const raw =
      '\x1b[12;3H\x1b[31m■\x1b[39m You’ve hit your usage limit. Upgrade to Plus to continue using Codex (https://chatgpt.com/explore/plus), or try again at 3:42 PM.'
    const hit = detectLimit('codex', terminalText(raw), NOW)!
    assert.ok(hit)
    const d = new Date(hit.resetsAt!)
    assert.equal(`${d.getHours()}:${d.getMinutes()}`, '15:42')
  })
  await test('codex usage limit with date, wrapped over two lines', () => {
    const text = terminalText(
      '\x1b[20;1H■ You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more\x1b[21;1Hcredits or try again at Oct 15th, 2026 3:42 PM.'
    )
    const hit = detectLimit('codex', text, NOW)!
    const d = new Date(hit.resetsAt!)
    assert.deepEqual([d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes()], [2026, 9, 15, 15, 42])
  })
  await test('codex other wordings and non-matches', () => {
    assert.ok(detectLimit('codex', 'You’ve hit your usage limit for gpt-5.5. Switch to another model now, or try again later.', NOW))
    assert.ok(detectLimit('codex', "Usage limit reached. You've reached your usage limit. Increase your limits to continue using codex.", NOW))
    assert.ok(detectLimit('codex', 'Your workspace is out of credits. Add credits to continue.', NOW))
    assert.equal(detectLimit('codex', 'You’ve hit your usage limit. Try again later.', NOW)!.resetsAt, undefined)
    assert.equal(detectLimit('codex', '• Edited src/limits.ts (+3 -1)\n    12 +  "You’ve hit your usage limit"', NOW), null)
  })
  await test('a resumed pane ignores replayed errors and catches a new limit after continue', () => {
    const exhausted = '■ Your workspace is out of credits.'
    const replay = ['› continue', exhausted, '› continue', '› Ask Codex to do anything']
    assert.equal(detectLimit('codex', codexContinuationOutput(replay)), null)
    assert.ok(detectLimit('codex', codexContinuationOutput([...replay, exhausted])))
  })
  await test('antigravity never matches', () => {
    assert.equal(detectLimit('antigravity', "You've hit your usage limit", NOW), null)
  })

  // ---------- transcript locating ----------
  mkdirSync('.codex-tmp', { recursive: true })
  const root = mkdtempSync(join('.codex-tmp', 'accounts-check-'))
  await test('only the latest confirmed Codex quota failure permits switching', async () => {
    const file = join(root, 'events.jsonl')
    const append = (payload: object) => appendFileSync(file, JSON.stringify({ timestamp: new Date(NOW).toISOString(), type: 'event_msg', payload }) + '\n')
    const failure = { type: 'task_complete', turn_id: 'first', error: { codex_error_info: 'usage_limit_exceeded' } }
    for (const newer of [
      { type: 'task_started' }, { type: 'token_count' }, { type: 'turn_aborted' },
      { type: 'task_complete' }, { type: 'task_complete', error: { codex_error_info: 'other' } }
    ]) {
      append(failure)
      assert.ok(await codexLimitTurn(file, NOW))
      assert.equal(await codexLimitTurn(file, NOW + 1), null)
      append(newer)
      assert.equal(await codexLimitTurn(file, NOW), null)
    }
    append(failure)
    appendFileSync(file, '{"type":')
    assert.equal(await codexLimitTurn(file, NOW), null)
  })

  await test('Codex profiles inherit Default YOLO only when they have no permission settings', () => {
    const standard = join(root, 'permission-default')
    const fresh = join(root, 'permission-fresh')
    const existing = join(root, 'permission-existing')
    for (const dir of [standard, fresh, existing]) mkdirSync(dir)
    const defaultConfig = join(standard, 'config.toml')
    const freshConfig = join(fresh, 'config.toml')
    const existingConfig = join(existing, 'config.toml')
    const yolo = 'approval_policy = "never"\nsandbox_mode = "danger-full-access"\n'
    const approval = 'approval_policy = "on-request"\n'

    writeFileSync(defaultConfig, approval)
    inheritCodexYolo(standard, fresh)
    assert.ok(!existsSync(freshConfig))
    writeFileSync(defaultConfig, yolo)
    inheritCodexYolo(standard, fresh)
    assert.equal(readFileSync(freshConfig, 'utf8'), yolo)
    assert.equal(readFileSync(defaultConfig, 'utf8'), yolo)

    const original = '[windows]\r\nsandbox = "elevated"\r\n'
    writeFileSync(existingConfig, original)
    inheritCodexYolo(standard, existing)
    inheritCodexYolo(standard, existing)
    assert.equal(readFileSync(existingConfig, 'utf8'), yolo.replace(/\n/g, '\r\n') + '\r\n' + original)

    writeFileSync(existingConfig, approval + original)
    inheritCodexYolo(standard, existing)
    assert.equal(readFileSync(existingConfig, 'utf8'), approval + original)
  })
  const cwd = 'D:\\sample\\accounts'
  await test('claude project folder naming matches the folders on disk', () => {
    assert.equal(claudeProjectFolder('D:\\ExampleProject'), 'D--ExampleProject')
    assert.equal(claudeProjectFolder('C:\\xampp\\htdocs\\lunar-ecommerce'), 'C--xampp-htdocs-lunar-ecommerce')
    assert.equal(claudeProjectFolder('D:/sample/accounts'), 'D--sample-accounts')
  })
  await test('findClaudeSession picks the newest transcript since pane start, copySession copies it', async () => {
    const from = join(root, 'claude-a')
    const to = join(root, 'claude-b')
    const proj = join(from, 'projects', 'D--sample-accounts')
    mkdirSync(proj, { recursive: true })
    const old = '11111111-1111-4111-8111-111111111111'
    const mine = '22222222-2222-4222-8222-222222222222'
    const other = '33333333-3333-4333-8333-333333333333'
    writeFileSync(join(proj, `${old}.jsonl`), '{}\n')
    utimesSync(join(proj, `${old}.jsonl`), new Date(NOW - 3600e3), new Date(NOW - 3600e3))
    writeFileSync(join(proj, `${mine}.jsonl`), '{"x":1}\n')
    utimesSync(join(proj, `${mine}.jsonl`), new Date(NOW + 60e3), new Date(NOW + 60e3))
    writeFileSync(join(proj, 'agent-abc.jsonl'), '{}\n')
    mkdirSync(join(proj, mine, 'subagents'), { recursive: true })
    writeFileSync(join(proj, mine, 'subagents', 'a.jsonl'), 'sub')
    mkdirSync(join(from, 'projects', 'D--Other'), { recursive: true })
    writeFileSync(join(from, 'projects', 'D--Other', `${other}.jsonl`), '{}')
    const found = await findClaudeSession(from, cwd, NOW)
    assert.equal(found?.sessionId, mine)
    assert.equal((await findClaudeSession(from, cwd, NOW, old))?.sessionId, old, 'another pane wrote more recently')
    assert.equal(await findClaudeSession(from, cwd, NOW, other), null, 'never substitute a different pane')
    assert.ok(found?.extraDir)
    await copySession(found!, from, to)
    assert.equal(readFileSync(join(to, 'projects', 'D--sample-accounts', `${mine}.jsonl`), 'utf8'), '{"x":1}\n')
    assert.ok(existsSync(join(to, 'projects', 'D--sample-accounts', mine, 'subagents', 'a.jsonl')))
    assert.equal(await findClaudeSession(from, cwd, NOW + 3600e3), null, 'nothing written since start')
    if (process.platform === 'win32')
      assert.equal((await findClaudeSession(from, 'd:\\sample\\accounts', NOW))?.sessionId, mine, 'drive letter case')
    assert.equal(await findClaudeSession(join(root, 'missing'), cwd, NOW), null)
  })
  await test('findCodexSession matches cwd from session_meta; reset read from token_count', async () => {
    const home = join(root, 'codex-a')
    const to = join(root, 'codex-b')
    const d = new Date(NOW)
    const rel = [String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')]
    const day = join(home, 'sessions', ...rel)
    mkdirSync(day, { recursive: true })
    const meta = (id: string, c: string): string =>
      JSON.stringify({ timestamp: 'x', type: 'session_meta', payload: { id, cwd: c, base_instructions: { text: 'x'.repeat(200000) } } })
    const a = '11111111-1111-7111-8111-111111111111'
    const b = '11111111-1111-7111-8111-000000000000'
    const fa = join(day, `rollout-2026-10-14T10-50-39-${a}.jsonl`)
    const fb = join(day, `rollout-2026-10-14T10-55-00-${b}.jsonl`)
    const reset = 1792000000
    const tokenCount = {
      type: 'event_msg',
      payload: {
        type: 'token_count',
        rate_limits: {
          primary: { used_percent: 100.0, window_minutes: 300, resets_at: reset },
          secondary: { used_percent: 14.0, window_minutes: 10080, resets_at: reset + 9999 }
        }
      }
    }
    writeFileSync(fa, meta(a, 'D:\\sample\\accounts') + '\n' + JSON.stringify(tokenCount) + '\n')
    writeFileSync(fb, meta(b, 'D:\\Elsewhere') + '\n')
    utimesSync(fa, new Date(NOW + 10e3), new Date(NOW + 10e3))
    utimesSync(fb, new Date(NOW + 20e3), new Date(NOW + 20e3))
    const found = await findCodexSession(home, 'D:/sample/accounts/', NOW)
    assert.equal(found?.sessionId, a)
    assert.equal(await codexResetFromRollout(found!.file), reset * 1000)
    const turn = JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'continue' } }) + '\n'
    appendFileSync(fa, turn)
    appendFileSync(fa, JSON.stringify({ timestamp: new Date(NOW).toISOString(), type: 'event_msg',
      payload: { type: 'task_complete', error: { codex_error_info: 'usage_limit_exceeded' } } }) + '\n')
    const target = await copySession(found!, home, to)
    assert.equal(await codexLimitTurn(target, NOW), null)
    assert.equal(await codexContinued(target), false)
    appendFileSync(target, turn.slice(0, -4))
    assert.equal(await codexContinued(target), false)
    appendFileSync(target, turn.slice(-4))
    assert.equal(await codexContinued(target), true)
    const copied = join(to, 'sessions', ...rel, `rollout-2026-10-14T10-50-39-${a}.jsonl`)
    assert.ok(existsSync(copied))
    assert.equal(await codexResetFromRollout(copied), undefined)
    tokenCount.payload.rate_limits.primary.resets_at = reset + 1
    appendFileSync(copied, JSON.stringify(tokenCount) + '\n')
    assert.equal(await codexResetFromRollout(copied), (reset + 1) * 1000)
    assert.equal(await findCodexSession(home, 'D:\\Nope', NOW), null)
  })
  await test('invalid reset clocks and calendar dates do not arm a timer', () => {
    for (const message of ['resets 13pm', 'resets 0am', 'resets 3:99pm', 'resets Feb 30, 3pm', 'resets Oct 0, 3pm'])
      assert.equal(parseResetTime('claude', message, NOW), undefined, message)
    assert.equal(utc(parseResetTime('claude', 'resets Jan 2, 3pm (UTC)', Date.UTC(2026, 11, 31))), '2027-01-02T15:00')
    assert.equal(utc(parseResetTime('claude', 'resets Oct 26, 3pm (Europe/London)', NOW)), '2026-10-26T15:00')
  })
  await test('resumed Codex sessions in old day folders are located by modification time', async () => {
    const home = join(root, 'codex-old')
    const day = join(home, 'sessions', '2025', '01', '01')
    mkdirSync(day, { recursive: true })
    const id = '22222222-2222-4222-8222-222222222222'
    const file = join(day, `rollout-2025-01-01-${id}.jsonl`)
    writeFileSync(file, JSON.stringify({ type: 'session_meta', payload: { id, cwd } }) + '\n')
    utimesSync(file, new Date(NOW), new Date(NOW))
    assert.equal((await findCodexSession(home, cwd, NOW))?.sessionId, id)
    assert.equal(await findCodexSession(home, cwd, NOW + 60_000), null)
    writeFileSync(file, '{broken metadata\n')
    assert.equal(await findCodexSession(home, cwd, NOW), null)
  })
  await test('copy refuses paths outside the source account', async () => {
    await assert.rejects(copySession({ sessionId: 'x', file: join(root, 'outside.jsonl') }, join(root, 'source'), join(root, 'target')), /outside/)
  })
  await test('latest Codex rate limits supersede older exhausted windows', async () => {
    const file = join(root, 'limits.jsonl')
    const line = (primary: number, secondary: number): string => JSON.stringify({ rate_limits: {
      primary: { used_percent: primary, resets_at: 1792000000 },
      secondary: { used_percent: secondary, resets_at: 1792001000 }
    } }) + '\n'
    writeFileSync(file, line(100, 100))
    assert.equal(await codexResetFromRollout(file), 1792001000000)
    writeFileSync(file, line(100, 100) + line(0, 0))
    assert.equal(await codexResetFromRollout(file), undefined)
  })
  console.log(`\n${passed} passed`)
})().catch((e) => {
  console.error(e)
  process.exit(1)
})

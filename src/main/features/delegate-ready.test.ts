import assert from 'node:assert/strict'
import { test } from 'node:test'
import { asksForApproval, composerState, bootScreenStatus, holdsMore, promptEnd, inputUnsent, pasteUnsent, screenState, showsDialog, stripAnsi, tailShowsDialog, terminalComposer } from './delegate-ready'
import { Terminal } from '@xterm/headless'

// Screens captured from the CLIs started in a pty with no prompt (2026-10-14).
const RULE = '─'.repeat(100)

test('promptEnd accepts a wrapped suffix of at least 24 characters and rejects unrelated output', () => {
  const tail = 'abcdefgh ijklmnop qrstuvwx'
  const prompt = 'a longer command ' + tail
  assert.equal(promptEnd(['abcdefgh', ' ijklmnop qrstuvwx', RULE, 'footer'], prompt), 'abcdefgh\n ijklmnop qrstuvwx')
  assert.equal(promptEnd([prompt, '', 'footer'], prompt), prompt)
  assert.equal(promptEnd([tail.slice(1)], prompt), undefined)
  assert.equal(promptEnd(['🙂'.repeat(12)], 'head ' + '🙂'.repeat(12)), undefined)
  assert.equal(promptEnd(['other', tail, RULE], prompt), undefined)
  assert.equal(promptEnd(['other ' + prompt, RULE], prompt), undefined)
  assert.equal(promptEnd([tail, 'new input', RULE], prompt), undefined)
  assert.equal(promptEnd(['', RULE], ''), undefined)
  assert.equal(promptEnd(['yes', RULE], 'yes'), undefined)
})

const CLAUDE_READY = [
  ' ▐▛███▛█   Claude Code v2.1.299',
  '▝▜██████▀  Sonnet 5.5 · Claude Pro',
  ' ▝▝   ▝▝   D:\\ExampleProject',
  RULE,
  '❯ Try "fix typecheck errors"',
  RULE,
  '  ⏵⏵ auto mode on (shift+tab to cycle)                                          ◐ medium · /effort'
].join('\n')

const CLAUDE_TRUST = [
  RULE,
  ' Accessing workspace:',
  ' D:\\ExampleProject-next',
  " Claude Code'll be able to read, edit, and execute files here.",
  ' Security guide',
  ' ❯ No, exit',
  '   Yes, I trust this folder',
  ' Enter to confirm · Esc to cancel'
].join('\n')

const CODEX_READY = [
  '  >_ OpenAI Codex (v0.162.0-alpha.17.2)',
  '     D:\\ExampleProject-next',
  '  permissions: YOLO mode',
  '› Ask Codex to do anything',
  '  GPT-6.1-Sol high · D:\\ExampleProject-next',
  '  ← for agents · ? for shortcuts                                           ⚠ 1 warning · f2 to view'
].join('\n')

const AGY_READY = [
  '      ▄▀▀▄        Antigravity CLI 1.3.5',
  '    ▀▀▀▀▀▀▀▀      Claude Sonnet 5.5 (Medium)',
  ' ┃ esc to dismiss',
  RULE,
  '>',
  RULE,
  '? for shortcuts                                                           Claude Sonnet 5.5 · medium'
].join('\n')

const AGY_TRUST = [
  'Accessing workspace:',
  'D:\\ExampleProject-next',
  'Do you trust the contents of this project?',
  '> Yes, I trust this folder',
  '  No, exit',
  '  ↑/↓ Navigate · enter Confirm'
].join('\n')

const SHELL_BANNER = 'PowerShell 7.5.4\nPS D:\\ExampleProject> '

test('ready screens', () => {
  assert.equal(screenState('claude', CLAUDE_READY), 'ready')
  assert.equal(screenState('codex', CODEX_READY), 'ready')
  assert.equal(screenState('antigravity', AGY_READY), 'ready')
})

test('Claude Code 2.1.358 uses a non-breaking prompt separator and full-width rules in ConPTY', async () => {
  const term = new Terminal({ cols: 80, rows: 24, allowProposedApi: true })
  const rule = '─'.repeat(term.cols)
  const draw = async (input: string, footer = '  ⏵⏵ auto mode on'): Promise<void> => {
    // Both the prompt and the footer soft-wrap from the preceding horizontal rule.
    await new Promise<void>(resolve => term.write('\x1b[2J\x1b[H' + rule + '❯\u00a0' + input + '\r\n' + rule + footer, resolve))
  }
  try {
    const screen = [rule, '❯\u00a0Try "fix tests"', rule, '  ? for shortcuts'].join('\n')
    assert.equal(screenState('claude', screen), 'ready')
    assert.deepEqual(composerState('claude', screen), { kind: 'empty' })
    assert.equal(screenState('claude', screen + '\nEnter to confirm'), 'dialog')
    await draw('\x1b[2mTry "fix tests"\x1b[m')
    assert.equal(term.buffer.active.getLine(1)?.isWrapped, true)
    assert.deepEqual(terminalComposer('claude', term), { kind: 'empty' })
    for (const text of ['Try "fix tests"', '  actual draft', 'a'.repeat(114), '[Pasted text #1 +31 lines]']) {
      await draw(text)
      assert.deepEqual(terminalComposer('claude', term), { kind: 'draft', text })
    }
    await draw('', '  Enter to confirm · Esc to exit')
    assert.equal(terminalComposer('claude', term).kind, 'dialog')
  } finally { term.dispose() }
})

test('Codex 0.180 draws the input between two rules, all of it soft-wrapped in ConPTY', async () => {
  const cols = 64, rule = '─'.repeat(cols)
  const term = new Terminal({ cols, rows: 22, allowProposedApi: true })
  // Every row is padded to the full width and no line break follows it, as recorded from 0.180.0 on Windows.
  const draw = async (rows: string[], footer = ['  GPT-6.3 Astra max fast · D:\\proj', '  ← for agents                         ⚠ 2 warnings · f2 to view']): Promise<void> => {
    const input = rows.map((row, i) => (i ? '  ' : '› ') + row + ' '.repeat(cols - 2 - stripAnsi(row).length)).join('')
    await new Promise<void>(resolve => term.write('\x1b[2J\x1b[H  Local  ctrl+x b cycle\r\n' + rule + input + rule + footer.map(row => row.padEnd(cols)).join(''), resolve))
  }
  const arrow = (text: string, sign = '↑'): string => text.padEnd(cols - 3) + '\x1b[2m' + sign + '\x1b[m'
  try {
    await draw(['\x1b[2mAsk Codex to do anything\x1b[m'])
    assert.equal(term.buffer.active.getLine(2)?.isWrapped, true)
    assert.deepEqual(terminalComposer('codex', term), { kind: 'empty' })
    await draw(['first line', '', 'last line'])
    assert.deepEqual(terminalComposer('codex', term), { kind: 'draft', text: 'first line\n\nlast line' })
    await draw(['task', rule.slice(0, 30), 'more'], ['  a footer of the next version'])
    assert.deepEqual(terminalComposer('codex', term), { kind: 'draft', text: 'task\n' + rule.slice(0, 30) + '\nmore' })
    // A draft higher than the input scrolls. A faint arrow in the last column says so, also beside a blank row.
    await draw([arrow(''), 'Probe', 'end'])
    assert.deepEqual(terminalComposer('codex', term), { kind: 'draft', text: '\nProbe\nend' })
    await draw([arrow('w'.repeat(cols - 3)), 'end'])
    assert.deepEqual(terminalComposer('codex', term), { kind: 'draft', text: 'w'.repeat(cols - 3) + '\nend' })
    await draw(['start', arrow('more', '↓')])
    assert.deepEqual(terminalComposer('codex', term), { kind: 'draft', text: 'start\nmore' })
    await draw([arrow(''), ''])
    assert.equal(terminalComposer('codex', term).kind, 'unknown', 'the part out of sight is no empty input')
    // An arrow that the user typed is text.
    await draw(['up ↑'])
    assert.deepEqual(terminalComposer('codex', term), { kind: 'draft', text: 'up ↑' })
    await draw(['\x1b[2mAsk Codex to do anything\x1b[m'], ['  Press enter to confirm or esc to cancel'])
    assert.equal(terminalComposer('codex', term).kind, 'dialog')
  } finally { term.dispose() }
})

test('Codex can omit shortcuts in a narrow pane and stale output does not bypass an active dialog or shell', () => {
  const narrow = '› Ask Codex to do anything\n  GPT-6.2-Astra xhigh fast · D:\\PP2D\n  ← for agents'
  assert.equal(screenState('codex', narrow), 'ready')
  assert.equal(screenState('codex', `${narrow}\nEnter to confirm · Esc to cancel`), 'dialog')
  assert.equal(screenState('codex', `${narrow}\n${SHELL_BANNER}`), 'loading')
})

test('unrecognized startup times out and disposes its mirror for normal settling', async () => {
  const term = new Terminal({ cols: 120, rows: 30, allowProposedApi: true })
  let disposed = 0
  const dispose = term.dispose.bind(term)
  term.dispose = () => { disposed++; dispose() }
  const session = { agent: 'codex' as const, bootScreen: term as Terminal | null, startedAt: 0, lastOutput: 0 }
  try {
    await new Promise<void>((resolve) => term.write('Unrecognized CLI startup', resolve))
    assert.equal(bootScreenStatus(session, 119_999, 1500), 'pending')
    assert.equal(disposed, 0)
    assert.equal(bootScreenStatus(session, 120_000, 1500), undefined)
    assert.equal(session.bootScreen, null)
    assert.equal(disposed, 1)
    assert.equal(bootScreenStatus(session, 121_000, 1500), undefined)
    assert.equal(disposed, 1)
  } finally { if (!disposed) dispose() }
})

test('startup timeout keeps a trust dialog waiting while releasing its mirror', async () => {
  const term = new Terminal({ cols: 120, rows: 30, allowProposedApi: true })
  const session = { agent: 'claude' as const, bootScreen: term as Terminal | null, startedAt: 0, lastOutput: 0 }
  try {
    await new Promise<void>((resolve) => term.write(CLAUDE_TRUST.replace(/\n/g, '\r\n'), resolve))
    assert.equal(bootScreenStatus(session, 120_000, 1500), 'waiting')
    assert.equal(session.bootScreen, null)
  } finally { session.bootScreen?.dispose() }
})

test('trust dialogs are not ready', () => {
  assert.equal(screenState('claude', CLAUDE_TRUST), 'dialog')
  assert.equal(screenState('antigravity', AGY_TRUST), 'dialog')
})

test('shell banner while the CLI starts', () => {
  for (const agent of ['claude', 'codex', 'antigravity'] as const) {
    assert.equal(screenState(agent, SHELL_BANNER), 'loading')
  }
})

test("one CLI's ready screen does not count for another", () => {
  assert.equal(screenState('claude', CODEX_READY), 'loading')
  assert.equal(screenState('codex', CLAUDE_READY), 'loading')
})

test('task startup screen detection also works on a headless terminal mirror', async () => {
  for (const [agent, text, expected] of [
    ['claude', CLAUDE_READY, 'ready'], ['claude', CLAUDE_TRUST, 'dialog'],
    ['codex', CODEX_READY, 'ready'], ['antigravity', AGY_READY, 'ready'], ['antigravity', AGY_TRUST, 'dialog']
  ] as const) {
    const term = new Terminal({ cols: 120, rows: 30, allowProposedApi: true })
    try {
      await new Promise<void>((resolve) => term.write(text.replace(/\n/g, '\r\n'), resolve))
      const buffer = term.buffer.active
      const lines: string[] = []
      for (let i = 0; i < buffer.length; i++) lines.push(buffer.getLine(i)?.translateToString(true) ?? '')
      assert.equal(screenState(agent, lines.join('\n')), expected)
    } finally { term.dispose() }
  }
})

test('a collapsed paste left in the input box reads as unsent', () => {
  // Codex 0.162 after a lost Enter (2026-10-15), and Claude Code's placeholder.
  const codexUnsent = ['', '› [Pasted Content 5847 chars]', '', '  GPT-6.1-Sol high · D:\\ExampleProject', '  ⚠ 1 warning · f2 to view'].join('\n')
  const claudeUnsent = [RULE, '❯ [Pasted text #1 +40 lines]', RULE, '  ⏵⏵ auto mode on'].join('\n')
  const codexSent = ['› You are working in D:\\ExampleProject…', '• Working (2s • esc to interrupt)', '› Ask Codex to do anything', '  ? for shortcuts'].join('\n')
  assert.equal(pasteUnsent(codexUnsent), true)
  assert.equal(pasteUnsent(claudeUnsent), true)
  assert.equal(pasteUnsent(codexSent), false)
})

test('a prompt shown inline in the input box reads as unsent until it moves into the history', () => {
  const prompt = '[Swarm message from Nova (builder) to you]\nThe folder is D:\ExampleProject\src\main.\n(Answer with the send_message tool. Team: list_team.)'
  // Codex 0.162 on Windows with the message still in its composer; the footer has no "? for shortcuts".
  const codexUnsent = ['› [Swarm message from Nova (builder) to you]', '  The folder is D:\ExampleProject\src\main.', '  (Answer with the send_message tool. Team:', '  list_team.)', '', '  GPT-6.1-Sol high · D:\ExampleProject'].join('\n')
  const codexSent = ['› [Swarm message from Nova (builder) to you]', '  The folder is D:\ExampleProject\src\main.', '  (Answer with the send_message tool. Team: list_team.)', '', '• Working (3s • esc to interrupt)', '', '› Ask Codex to do anything', '  ← for agents · ? for shortcuts'].join('\n')
  const claudeUnsent = [RULE, '❯ [Swarm message from Nova (builder) to you] The folder is D:\ExampleProject\src\main. (Answer', '  with the send_message tool. Team: list_team.)', RULE, '  ⏵⏵ auto mode on'].join('\n')
  assert.equal(inputUnsent(codexUnsent, prompt), true)
  assert.equal(inputUnsent(codexSent, prompt), false)
  assert.equal(inputUnsent(claudeUnsent, prompt), true)
  assert.equal(inputUnsent('› [Pasted Content 3364 chars]\n\n  GPT-6.1-Sol high', prompt), true)
})

test("Codex's update prompt counts as a dialog, its update banner does not", () => {
  // Codex 0.162.1, 2026-10-16.
  const prompt = ['  Update available · 0.162.1 → 0.163.0', '  1. Update now (runs `npm install -g @openai/codex`)', '  2. Skip', '› 3. Skip until next version', '  enter continue · esc skip'].join('\n')
  const banner = ['│ ✨ Update available! 0.162.1 -> 0.163.0         │', '│ Run npm install -g @openai/codex to update.     │', '› Ask Codex to do anything', '  ? for shortcuts'].join('\n')
  assert.equal(showsDialog(prompt), true)
  assert.equal(showsDialog(banner), false)
  assert.equal(screenState('codex', banner), 'ready')
})

test('an agy trust dialog padded with blank lines still counts as a dialog', () => {
  // Raw agy 1.3.5 repaint (2026-10-15): the dialog is followed by ~17 blank "ESC[K" lines and the model footer.
  const blank = '\x1b[K\r\n'.repeat(17)
  const raw = '\x1b[?25l\x1b[2J\x1b[33m\x1b[1m\x1b[HAccessing workspace:\x1b[m\x1b[K\r\n\x1b[K\x1b[1m\r\nD:\proj\x1b[22m\x1b[K\r\n\x1b[K\r\n' +
    'Do you trust the contents of this project?\x1b[K\r\n\x1b[K\x1b[38;2;66;133;244m\r\nAntigravity CLI \x1b[mrequires permission to read, edit, and execute files here.\x1b[K\r\n' +
    '\x1b[K\x1b[94m\r\n> Yes, I trust this folder\x1b[K\x1b[m\r\n  \x1b[90mNo, exit\x1b[K\x1b[m\r\n\x1b[K\r\n  \x1b[94m\x1b[1m↑/↓\x1b[90m\x1b[22m Navigate · \x1b[94m\x1b[1menter\x1b[90m\x1b[22m Confirm\x1b[K\x1b[m\r\n\x1b[K\r\n' +
    blank + '\x1b[K\x1b[100C\x1b[2m\x1b[13;78HGemini 3.8 Flash · high'
  assert.equal(tailShowsDialog(stripAnsi(raw)), true)
  assert.equal(tailShowsDialog(AGY_READY), false)
})

test('H5 detects edited multiline drafts across the entire screen independently of pasted text', () => {
  for (const [agent, marker, ready] of [
    ['claude', '❯', CLAUDE_READY], ['codex', '›', CODEX_READY], ['antigravity', '>', AGY_READY]
  ] as const) {
    assert.deepEqual(composerState(agent, ready), { kind: 'empty' })
    for (const prompt of ['bản nháp 🪐1234', 'một\n二\n  ba1234', 'line\n'.repeat(80) + 'cuối1234']) {
      const draft = prompt.slice(0, -4)
      const screen = [RULE, marker + ' ' + draft.replaceAll('\n', '\n  '), RULE, '  ? for shortcuts'].join('\n')
      assert.deepEqual(composerState(agent, screen), { kind: 'draft', text: draft })
    }
    assert.equal(composerState(agent, SHELL_BANNER).kind, 'unknown')
    assert.equal(composerState(agent, ready + '\nEnter to confirm').kind, 'dialog')
  }
})

test('the current composer excludes history and distinguishes suggestions from collapsed paste', () => {
  assert.equal(composerState('codex', '› [Pasted Content 555 chars]\n' + CODEX_READY).kind, 'empty')
  assert.equal(composerState('claude', '❯ [Pasted text #2 +40 lines]').kind, 'draft')
  assert.equal(composerState('codex', '› Ask Codex to do anythin').kind, 'draft')
  assert.equal(composerState('codex', CODEX_READY + '\n' + SHELL_BANNER).kind, 'unknown')
  assert.equal(composerState('antigravity', AGY_TRUST).kind, 'dialog')
})

test('a footer-like continuation line never hides the rest of a draft', () => {
  for (const line of ['? for shortcuts', 'GPT-6.1-Sol high · D:\\proj', RULE, '← for agents']) {
    const screen = ['› task', '  ' + line, '  more', '  GPT-6.1-Sol high · D:\\proj', '  ? for shortcuts'].join('\n')
    assert.deepEqual(composerState('codex', screen), { kind: 'draft', text: 'task\n' + line + '\nmore' })
  }
})

test('a model mention alone is not a Codex footer', () => {
  for (const text of ['GPT-6.1-Sol', 'gpt-6 review this', 'GPT-6 high · consider this']) {
    assert.deepEqual(composerState('codex', '› \n  ' + text), { kind: 'draft', text: '\n' + text })
  }
})

test('only the last Claude divider ends the input, even above a custom status line', () => {
  const screen = [RULE, '❯ task', '  plan mode on', RULE, '  more', RULE, 'custom footer'].join('\n')
  assert.deepEqual(composerState('claude', screen), { kind: 'draft', text: 'task\nplan mode on\n' + RULE + '\nmore' })
})

test('O1.8 Codex fast model status is a footer only with a path', () => {
  assert.deepEqual(composerState('codex', '› task\n  GPT-6.2-Astra xhigh fast · D:\\proj\n  ← for agents'), { kind: 'draft', text: 'task' })
  assert.equal(composerState('codex', '› \n  GPT-6.2-Astra xhigh fast · review this').kind, 'draft')
})

test('O1.8 Antigravity input ends at the last divider above custom status', () => {
  const screen = [RULE, '> task', RULE, '  more', RULE, 'custom status', '? for shortcuts'].join('\n')
  assert.deepEqual(composerState('antigravity', screen), { kind: 'draft', text: 'task\n' + RULE + '\nmore' })
})

// Only an active dialog may block a prompt. Both the history and the draft can quote one.
const dialogRule = '─'.repeat(40)
const WORDS = ['Do you want to run the tests?', 'Fix the "Enter to confirm" button.', 'Yes, proceed with option A', 'Allow this once (y/n)', 'Do you trust the result?\n1. Yes\n2. No']
const indent = (t: string) => t.replaceAll('\n', '\n  ')
const box = {
  codex: (t: string) => `› ${indent(t) || 'Ask Codex to do anything'}\n\n  GPT-6.1-Sol high · D:\\proj\n  ? for shortcuts`,
  claude: (t: string) => `${dialogRule}\n❯ ${indent(t)}\n${dialogRule}\n  ? for shortcuts`,
  antigravity: (t: string) => `${dialogRule}\n> ${indent(t)}\n${dialogRule}\n  ? for shortcuts`
}
const mark = { codex: '›', claude: '❯', antigravity: '>' }
const REAL = {
  codex: ['  Would you like to run the following command?\n\n  $ npm test\n\n› 1. Yes, proceed (y)\n  2. No, and tell Codex what to do differently (esc)\n\n  Press enter to confirm or esc to cancel'],
  claude: [`${dialogRule}\n Bash command\n\n   npm test\n\n Do you want to proceed?\n ❯ 1. Yes\n   2. No, and tell Claude what to do differently (esc)`, ' Do you trust the files in this folder?\n\n ❯ 1. Yes, proceed\n   2. No, exit\n\n Enter to confirm · Esc to exit'],
  antigravity: ['Do you trust this folder?\n\n> Yes, I trust this folder\n  No, exit\n\n  Enter to confirm']
}
for (const agent of ['codex', 'claude', 'antigravity'] as const) {
  for (const words of WORDS) {
    const name = `${agent}: ${JSON.stringify(words)}`
    const history = `${mark[agent]} ${indent(words)}\n\n• I read: ${words}\n\n${box[agent]('')}`
    test('draft ' + name, () => assert.deepEqual(composerState(agent, box[agent](words)), { kind: 'draft', text: words }))
    test('history ' + name, () => assert.equal(composerState(agent, history).kind, 'empty'))
  }
  for (const [i, screen] of REAL[agent].entries()) {
    const history = `${mark[agent]} fix it\n\n• Working on it\n\n${screen}`
    test(`real dialog ${agent} ${i}`, () => assert.equal(composerState(agent, screen).kind, 'dialog'))
    test(`real dialog ${agent} ${i} below history`, () => assert.equal(composerState(agent, history).kind, 'dialog'))
  }
}

// Moving the selection must not turn a menu into a draft.
const commandQuestion = '  Would you like to run the following command?\n\n  $ npm test\n\n'
function menuOptions(marker: string, list: string[], at: number, indent = ''): string {
  return list.map((option, i) => indent + (i === at ? marker + ' ' : '  ') + option).join('\n')
}
const YES = ['1. Yes, proceed (y)', '2. Yes, and don\'t ask again for npm (a)', '3. No, and tell the agent what to do differently (esc)']
const PLAIN = ['1. Update now', '2. Skip', '3. Later']
const TRUST = ['Yes, I trust this folder', 'No, exit']
for (const history of ['', 'fix it\n\n• Working on it\n\n']) for (let at = 0; at < 3; at++) {
  const past = (m: string) => history && `${m} ${history}`
  const name = `selection ${at + 1}${history && ' below history'}`
  test(`codex approval, ${name}`, () => {
    const menu = past('›') + commandQuestion + menuOptions('›', YES, at) + '\n\n  Press enter to confirm or esc to cancel'
    assert.equal(composerState('codex', menu).kind, 'dialog')
  })
  test(`codex approval without a hint line, ${name}`, () => {
    const menu = past('›') + 'Do you want to run the tests?\n' + menuOptions('›', ['1. Yes, proceed (y)', '2. No', '3. No, and stop'], at)
    assert.equal(composerState('codex', menu).kind, 'dialog')
  })
  test(`codex approval above a status line, ${name}`, () => {
    const menu = past('›') + commandQuestion + menuOptions('›', YES, at) + '\n\n  84% context left'
    assert.equal(composerState('codex', menu).kind, 'dialog')
  })
  test(`codex menu with unknown words, ${name}`, () => {
    const menu = past('›') + '  A new version is available\n\n' + menuOptions('›', PLAIN, at)
    assert.equal(composerState('codex', menu).kind, 'dialog')
  })
  test(`claude approval, ${name}`, () => {
    const menu = past('❯') + `${dialogRule}\n Bash command\n\n   npm test\n\n Do you want to proceed?\n` + menuOptions('❯', YES, at, ' ')
    assert.equal(composerState('claude', menu).kind, 'dialog')
  })
}
for (const at of [0, 1]) {
  test(`antigravity trust, selection ${at + 1}`, () => {
    const menu = 'Do you trust this folder?\n\n' + menuOptions('>', TRUST, at)
    assert.equal(composerState('antigravity', menu).kind, 'dialog')
  })
}
const numberedDrafts = ['1. Fix the parser\n2. Run the tests', '2. Second\n3. Third', '1. Only one', 'First:\n1. Yes\n2. No']
for (const agent of ['codex', 'claude', 'antigravity'] as const) for (const words of numberedDrafts) {
  test(`numbered draft ${agent}: ${JSON.stringify(words)}`, () => assert.deepEqual(composerState(agent, box[agent](words)), { kind: 'draft', text: words }))
}

for (const at of [0, 1, 2]) {
  test('indented Claude menu with unknown words, selection ' + (at + 1), () => {
    const menu = '❯ earlier task\n\n A new version is available\n\n' + menuOptions('❯', PLAIN, at, ' ')
    assert.equal(composerState('claude', menu).kind, 'dialog')
  })
}

test('whatever a CLI writes under its own suggestion, the input is empty; the same lines under a draft are not hidden', () => {
  for (const footer of ['⚠ weekly limit: 18% left\nGPT-6-Luna high · ~\\.codex\\worktrees\\35d0\\swarm', '  a new hint of the next version', '\n  my own status line · 3']) {
    assert.deepEqual(composerState('codex', CODEX_READY + '\n' + footer), { kind: 'empty' })
    const draft = composerState('codex', '› keep this\n  ' + footer.trim())
    assert.equal(draft.kind, 'draft')
    assert.ok(draft.text?.startsWith('keep this'))
  }
})

test('a numbered menu with unknown words is a dialog at startup too, even under an old ready screen', () => {
  for (const at of [0, 1, 2]) for (const before of ['', CODEX_READY + '\n\n']) {
    assert.equal(screenState('codex', before + '  A new version is available\n\n' + menuOptions('›', PLAIN, at)), 'dialog')
  }
  assert.equal(screenState('codex', CODEX_READY), 'ready')
})

const LIMIT_DIALOG = (marker: string): string => [
  '■ Your workspace is out of credits. Ask your workspace owner to refill in order', 'to continue.', '',
  'Usage limit reached', 'Request a limit increase from your owner to continue using codex. Request', 'increase?', '',
  marker + '1. Yes (y)', '', 'enter select · esc back'
].join('\n')
for (const marker of ['', '  ', '› ']) {
  test('the usage limit dialog of Codex is no input box and no approval, marker ' + JSON.stringify(marker), () => {
    for (const before of ['', '› an earlier task\n\n', CODEX_READY + '\n\n']) for (const after of ['', '\n\n\n']) {
      const screen = before + LIMIT_DIALOG(marker) + after
      assert.equal(composerState('codex', screen).kind, 'dialog')
      assert.equal(screenState('codex', screen), 'dialog')
      assert.equal(asksForApproval(screen), false)
    }
    // Answered or closed: the old dialog above the input box is history.
    assert.deepEqual(composerState('codex', LIMIT_DIALOG(marker) + '\n\n' + CODEX_READY), { kind: 'empty' })
  })
}

test('a CLI that starts with the usage limit dialog counts as started, not as waiting for an approval', async () => {
  const bootScreen = new Terminal({ cols: 80, rows: 24, allowProposedApi: true })
  await new Promise<void>(done => bootScreen.write(LIMIT_DIALOG('› ').replace(/\n/g, '\r\n'), done))
  const session = { agent: 'codex' as const, bootScreen: bootScreen as Terminal | null, startedAt: 0, lastOutput: 0 }
  assert.equal(bootScreenStatus(session, 1000, 1500), 'pending')
  assert.equal(bootScreenStatus(session, 1501, 1500), 'idle')
  assert.equal(session.bootScreen, null)
})

test('text that stands before the prompt in the input is told from its label, its own text and what the CLI writes behind it', () => {
  const prompt = 'You are "Lead".\n\nMISSION:\nsửa 漢字 🟡\n' + 'do the next step\n'.repeat(30) + 'Report to the user.'
  const short = 'check the parser\nand report'
  const length = Array.from(prompt).length, label = '[Pasted text #1 +34 lines]'
  const pasted = (count: number): string => `[Pasted Content ${count} chars]`
  const chars = pasted(length), quoting = `${prompt}\nSee [Pasted Content 72 chars] and ${label}.`
  const spaced = 'first part\n\nsecond part'
  // Keep all other line breaks in the quoted prompt for this test.
  const firstBreak = quoting.indexOf('\n')
  const quotingOwn = quoting.slice(0, firstBreak) + ' ' + quoting.slice(firstBreak + 1)
  const asking = 'How do I expand\n[Pasted text #1 +40 lines] or see [Pasted text #1 +40 lines]\nor [Pasted Content 1777 chars]?'
  for (const [text, of] of [
    ['LOCAL' + label, prompt], ['restored draft\nsecond line ' + label, prompt], ['restored draft\n' + label, prompt],
    ['[Image #1] ' + label, prompt], ['x ' + chars, prompt], ['[Pasted text #1 +5 lines] mine ' + label, prompt],
    ['LOCAL' + short, short], ['LOCAL\n' + short, short], ['mine ' + prompt, prompt],
    // The same letters as the prompt begins with, beside a label that already stands for all of it.
    ['Y' + label, prompt], ['You are ' + label, prompt], ['Y' + chars, prompt], ['Y' + pasted(length - 8) + 'You are ' + pasted(8), prompt],
    // Words of the prompt from elsewhere, or others between two parts of it.
    ['Report ' + pasted(length - 100), prompt], [pasted(300) + ' mine ' + pasted(length - 310), prompt],
    // The prompt quotes a label, even the one it gets itself.
    ['LOCAL[Pasted text #1 +35 lines]', quoting], ['LOCAL' + label, quotingOwn],
    // Something pasted earlier has a label as well, whatever its size, with nothing in between.
    ['[Pasted text #1 +40 lines][Pasted text #2 +34 lines]', prompt], ['[Pasted text #1 +5 lines] [Pasted text #2 +34 lines]', prompt],
    ['[Pasted text #1][Pasted text #2 +34 lines]', prompt], [label + '[Pasted text #2 +35 lines]', quotingOwn],
    [pasted(2923) + chars, prompt], [chars + pasted(1001), prompt], [chars + chars + ' #2', prompt], ['[Pasted Content 72 chars]' + pasted(Array.from(quoting).length), quoting],
    // A narrow pane breaks a label over two lines.
    ['LOCAL[Pasted text #1 +34\nlines]', prompt], ['[Pasted text #1 +5 lines][Pasted\ntext #2 +34 lines]', prompt], [pasted(1200) + '[Pasted\nContent ' + length + ' chars]', prompt],
    // The cursor stood before the older paste.
    [short + '[Pasted text #1 +40 lines]', short], [prompt + pasted(1200), prompt],
    // The prompt asks about the very label that stands beside its own, or about both.
    ['[Pasted text #2 +2 lines][Pasted text #1 +40 lines]', asking], ['[Pasted text #1 +40 lines][Pasted text #2 +2 lines]', asking],
    ['[Pasted text #2 +2 lines] see [Pasted text #1 +40 lines]', asking], ['[Pasted text #2 +7 lines] see [Pasted text #1 +40 lines]', asking],
    [pasted(Array.from(asking).length) + pasted(1777), asking], [pasted(1777) + pasted(Array.from(asking).length), asking],
    [pasted(Array.from(asking).length) + ' see ' + pasted(1777), asking],
    [asking + '[Pasted text #1 +40 lines]', asking], [asking + pasted(1777), asking],
    ...['[Pasted text #2 +2 lines][Pasted text #1 +40 lines]', '[Pasted text #1 +40 lines][Pasted text #2 +2 lines]',
      '[Pasted text #1 +40 lines][Pasted text #3 +7 lines]', '[Pasted text #2 +2 lines] see [Pasted text #1 +40 lines]'].map(text => [text, asking + text]),
    ['expand [Pasted text #2 +2 lines]', 'Why\nHow do I expand [Pasted text #2 +2 lines] here\nor not?'], ['[Pasted text #1 +40 lines[Pasted text #3 +34 lines]', prompt],
    // An older draft that begins like the prompt.
    ['/compact LOCAL /compact', '/compact'], ['\n/compact LOCAL\n/compact\n\n  a footer', '/compact'], [short + ' and ' + short, short], ['LOCAL ' + short + ' tab to complete', short],
    // Labels of Codex that do not give the prompt exactly.
    [pasted(300) + pasted(length - 310), prompt], ['You' + pasted(length - 3) + 'er.', prompt]
  ]) assert.equal(holdsMore({ kind: 'draft', text }, of), true, text.slice(0, 60))
  for (const [text, of] of [
    [label, prompt], [chars, prompt], ['[Pasted text #2 +34 lines · ctrl+o to expand]', prompt], [label + '\n⚠ weekly limit: 18% left', prompt],
    // Hints of the CLI.
    ['/compact [<instructions>]', '/compact'], [short + ' tab to complete', short], [label + ' paste again to expand', prompt],
    // Taken in key by key: the first or last ones stand beside the label.
    ['You are ' + pasted(length - 8), prompt], [pasted(length - 10) + ' the user.', prompt], [pasted(300) + pasted(length - 300), prompt],
    [pasted(300) + ' ' + Array.from(prompt).slice(300, 310).join('') + pasted(length - 310), prompt],
    [pasted(200) + pasted(200) + ' #2' + pasted(length - 400), prompt], ['[Pasted text #1 +34\nlines]', prompt],
    // One label alone is this paste, however the CLI counts.
    ['[Pasted text #1 +40 lines]', prompt], [pasted(length + 40), prompt],
    [quoting + '\n⚠ weekly limit: 18% left', quoting],
    [prompt, prompt], [prompt.replace(/\n/g, '\n  '), prompt], [prompt + '\n⚠ weekly limit: 18% left', prompt], [short.replace(' ', '\n'), short],
    // Only the end of it fits, or the CLI wrote a part in its own way. Whether that is all of it is not certain.
    [prompt.slice(-60), prompt], ['check <file>\nand report', short],
    ['see ' + label + ' in the log', 'Why does it say\nsee ' + label + ' in the log?\nAnswer.'], ['', prompt],
    [quoting.slice(-70), quoting], [quotingOwn.slice(-70), quotingOwn], ['a part <written> otherwise [Pasted Content 72 chars]', quoting],
    [asking.slice(5), asking], [asking.slice(5).replace('How', 'HOW') + '\n⚠ weekly limit: 18% left', asking], ['[Pasted text #1 +40 lines]', asking],
    // A part typed key by key can quote a label as well.
    [asking.slice(0, -10) + pasted(10), asking]
  ]) assert.equal(holdsMore({ kind: 'draft', text }, of), false, text.slice(0, 60))
  for (const kind of ['empty', 'dialog', 'unknown'] as const) assert.equal(holdsMore({ kind }, prompt), false)
  // Once the user has typed something, words right behind the prompt can be theirs: the cursor stood before them.
  for (const [text, of, typed] of [
    [label + 'my own words', prompt, true], [label + ' my own words\nsecond line', prompt, true], [chars + 'my own words', prompt, true],
    [chars + ' #2 mine', prompt, true], ['[Pasted text #1 +34\nlines] mine', prompt, true], [short + ' mine', short, true],
    [pasted(length - 10) + ' the user.mine', prompt, true], [label + '.', prompt, true], ['[Pasted text #1 +40 lines].', prompt, true], [chars + '.', prompt, true], [prompt + '.', prompt, true], ['[Pasted text #1 +40 lines] mine', prompt, true],
    // A command of the app as well, whatever its hints look like.
    ['/compact LOCAL', '/compact', true], ['/compactLOCAL', '/compact', true], ['/compact /LOCAL', '/compact', true], ['/compact\nwords of mine', '/compact', true], ['/compact [mine]', '/compact', true], ['/compact/compact now', '/compact', true], [short + ' <mine>', short, true],
    ['[Pasted text #1 +40 lines] or', asking, true], [chars + '#1', prompt, true],
    ['/compact [<instructions>] mine', '/compact', true], ['/compact Keep: your role. LOCAL', '/compact Keep: your role.', true],
    ['/compact [<instructions>]', '/compact', true], ['/compact<div>', '/compact', true], ['/compact <PRIVATE>', '/compact', true], ['/compact [<PRIVATE>', '/compact', true],
    ['/compact\n/compactLOCAL', '/compact', true], ['/compact\n/compact LOCAL', '/compact', true], ['/compact mine\n  /compact  summarize', '/compact', true], ['fix it\nfix it  now', 'fix it', true], ['/compact\nmy words  of mine', '/compact', true],
    // Its list of commands stands below it: the name, a gap, what the command does.
    ['/compact\n  /compact  summarize', '/compact', false], ['/compact\n/compact   summarize the\n     conversation', '/compact', false],
    // They move to the next line where the pane ends, and a long prompt drawn as text can have left it above.
    [label + '\nwords of mine', prompt, true], [short + '\nmine', short, true], [prompt.slice(-60) + ' mine', prompt, true], [prompt.slice(-60) + '\n\nmine', prompt, false],
    [prompt.slice(-400) + ' mine\n\n  a footer', prompt, true], ['a part <written> otherwise', prompt, true], ['\nmine', prompt, true], ['do the next step\ndo the next step\n\nmine', prompt, true],
    // A footer of the CLI keeps a blank line between.
    [label, prompt, false], [chars, prompt, false], [prompt, prompt, false], [label + '\n\n⚠ weekly limit: 18% left', prompt, false],
    [chars + '\n\n  gpt-6-luna high · 18% left', prompt, false], [pasted(length - 10) + ' the user.', prompt, false],
    [pasted(length - 10) + ' the\nuser.', prompt, false], [pasted(length - 10) + ' the user.\n\n  a footer', prompt, false],
    [pasted(25) + pasted(25) + ' #2', pasted(25) + 'y'.repeat(25), false],
    [pasted(4) + spaced.slice(4), spaced, false], ['You are ' + pasted(length - 8), prompt, false], [prompt.slice(-60), prompt, false], [prompt.slice(30, 90), prompt, false],
    [prompt.slice(-60) + '\n\n  a footer', prompt, false], [spaced.slice(3) + '\n\n  a footer', spaced, false], [prompt + '\n\n⚠ weekly limit: 18% left', prompt, false]
  ] as const) {
    assert.equal(holdsMore({ kind: 'draft', text }, of, true), typed, text.slice(0, 60))
    assert.equal(holdsMore({ kind: 'draft', text }, of), false, text.slice(0, 60))
  }
  assert.equal(holdsMore(undefined, prompt), false)
})

// It runs before every Enter of the app, on the thread that serves all panes.
test('a prompt that quotes the same label many times is compared with the input at once', () => {
  const quote = '[Pasted Content 25 chars]'
  for (const quotes of [8, 20]) for (const mine of ['', 'LOCAL']) {
    const prompt = 'Check ' + quote.repeat(quotes) + 'x'.repeat(1000), text = 'Check ' + quote.repeat(quotes) + '[Pasted Content 1000 chars]' + mine
    const started = performance.now()
    assert.equal(holdsMore({ kind: 'draft', text }, prompt, true), !!mine)
    assert.equal(holdsMore({ kind: 'draft', text: quote.repeat(quotes) }, quote.repeat(quotes) + '!'), true)
    // The input can end at the blank line, which is compared first.
    assert.equal(holdsMore({ kind: 'draft', text: text.replace('[Pasted Content 1000', '\n\n$&') }, prompt, true), !!mine)
    assert.ok(performance.now() - started < 1000, `${quotes} quotes: ${Math.round(performance.now() - started)} ms`)
  }
  // An oversized label quoted literally cannot consume the comparison budget by trying impossible offsets.
  const oversized = '[Pasted Content 99999 chars]\n\nXYZ'
  assert.equal(holdsMore({ kind: 'draft', text: '[Pasted Content 1 chars]' + oversized }, 'A' + ' '.repeat(1000) + oversized, true), false)
  // A match found only after exhausting the shared budget is not proof of ownership.
  assert.equal(holdsMore({ kind: 'draft', text: '[Pasted Content 1 chars][Pasted Content 10 chars]' }, 'A' + ' '.repeat(1100) + 'Z', true), true)
  // No comparison goes on for ever. What it did not finish is not known to be the prompt.
  const rows = Array.from({ length: 1500 }, (_, i) => quote + `[Pasted Content ${10 + i % 40} chars]`), started = performance.now()
  assert.equal(holdsMore({ kind: 'draft', text: rows.join('\n\n') + '[Pasted Content 7 chars]' }, rows.join('\n') + ' the end', true), true)
  assert.ok(performance.now() - started < 1500, Math.round(performance.now() - started) + ' ms')
  const spaces = performance.now()
  assert.equal(holdsMore({ kind: 'draft', text: '[Pasted Content 10 chars]'.repeat(30) }, ' '.repeat(60_000) + 'x', true), true)
  assert.ok(performance.now() - spaces < 1000, Math.round(performance.now() - spaces) + ' ms')
})

// Every way a CLI draws the app's prompt, with and without a draft of the user before or behind it, at any width.
test('no draft beside the prompt is overlooked, and none is seen where there is none', () => {
  const words = 'you are the lead of a team and must check parser input 漢字 sửa lỗi 🟡 then report to user in Claude Code #12 see log'.split(' ')
  const bare = (text: string): string => text.replace(/\s/g, '')
  const wrong: string[] = []
  let drafts = 0, clean = 0
  for (let seed = 1; seed <= 20_000; seed++) {
    let state = seed
    const random = (): number => {
      state = (state + 0x6d2b79f5) >>> 0
      let t = Math.imul(state ^ (state >>> 15), state | 1)
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
      return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32
    }
    const int = (from: number, to: number): number => from + Math.floor(random() * (to - from + 1))
    const pick = <T>(all: readonly T[]): T => all[int(0, all.length - 1)]
    const lined = (lines: number, id = 1): string => `[Pasted text #${id} +${lines} lines]`
    const sized = (chars: number, id = 1): string => `[Pasted Content ${chars} chars]` + (id > 1 ? ` #${id}` : '')
    const claude = random() < 0.5, command = random() < 0.06, count = pick([1, 2, 3, 12, 29, 40])
    // The prompt can quote labels, also the one it gets itself.
    const rows = Array.from({ length: count }, () => random() < 0.1 ? '' : Array.from({ length: int(1, 14) }, () => pick(words)).join(' '))
    let prompt = `You are ${rows.join('\n')} done.`
    const quotes = Array.from({ length: int(0, 2) }, () => pick([lined(count - 1), lined(count), lined(40), lined(5, 2), sized(1777), sized(3579)]))
    for (const quote of quotes) {
      const all = Array.from(prompt), at = int(0, all.length - 7)
      prompt = `${all.slice(0, at).join('')} expand ${quote}${pick([' in Claude Code', ' ', '\n', ' #3 '])}${all.slice(at).join('')}`
    }
    if (command) prompt = pick(['/compact', '/compact Keep: your role and swarm. Drop output.'])
    const chars = Array.from(prompt), size = chars.length, breaks = prompt.split('\n').length - 1, half = size >> 1, cut = Math.min(size - 1, int(1, 12))
    const form = command || size < 60 || random() < 0.35 ? 'text' : claude ? 'label' : pick(['label', 'label', 'numbered', 'head', 'tail', 'split'] as const)
    const head = chars.slice(0, cut).join(''), tail = chars.slice(-cut).join('')
    const own = { text: prompt, label: claude ? lined(breaks + int(0, 1), int(1, 3)) : sized(size), numbered: sized(size, 2),
      head: head + sized(size - cut), tail: sized(size - cut) + tail, split: sized(half) + sized(half, 2) + chars.slice(2 * half).join('') }[form]
    const where = pick(['none', 'before', 'behind']), typed = where === 'behind' || random() < 0.5, from = int(0, size - 1)
    const draft = where === 'none' ? '' : pick(['LOCAL', '#123', ' #2', '#2', '.', '1', 'in', ' mine', 'my own words', '/LOCAL', '[mine]', '<div>', ' <mine>', ' [<mine>', '\n/compactLOCAL', '漢', 'line\nand line',
      chars.slice(from, from + int(1, 30)).join(''), chars.slice(-int(1, 6)).join(''), chars.slice(0, int(1, 12)).join(''), claude ? lined(40) : sized(1777),
      ...quotes.filter(quote => quote.includes('text') === claude).flatMap(quote => [quote, quote + ' in', 'expand ' + quote])])
    // What nobody can tell apart: the same command twice, what follows a blank line, the very letters that the prompt has
    // at that place, and a numbered label once the user typed something.
    if ((draft === prompt || (draft && !draft.trim()) || /\n\s*\n/.test(draft) || (form === 'numbered' && typed)) ||
      (/head|split/.test(form) && where === 'behind' && bare(draft).length === 1 && bare(prompt).endsWith(bare(draft))) ||
      (/tail|split/.test(form) && where === 'before' && bare(prompt).startsWith(bare(draft))) || (form === 'tail' && /^\s*\n\s*\n/.test(tail))) continue
    // Drawn over several rows, by words or by letters. Only the end of a long text fits.
    const width = int(26, 110), wrap = pick(['none', 'words', 'letters'])
    let lines = (where === 'before' ? draft + own : own + draft).split('\n').flatMap(line => {
      const parts = wrap === 'none' ? [line] : wrap === 'words' ? line.split(/(?<= )/) : Array.from(line)
      return parts.reduce<string[]>((out, part) => {
        if (wrap !== 'none' && out[out.length - 1] && Array.from(out[out.length - 1] + part).length > width) out.push(part)
        else out[out.length - 1] += part
        return out
      }, [''])
    })
    if (form === 'text' && where !== 'before' && random() < 0.4) lines = lines.slice(-int(3, 12))
    if (bare(lines.join('')).startsWith('[Pasted') && form === 'text') continue
    if (prompt === '/compact' && where === 'none') lines = pick([lines, ...typed ? [] : [['/compact [<instructions>]']], ['/compact', '  /compact  summarize the conversation']])
    if (random() < 0.3) lines.push('', pick(['⚠ weekly limit: 18% left', '  a new hint']))
    if (where === 'none') clean++
    else drafts++
    if (holdsMore({ kind: 'draft', text: lines.join('\n').trimEnd() }, prompt, typed) !== (where !== 'none')) wrong.push(JSON.stringify({ seed, form, where, typed, draft, lines, prompt }))
  }
  assert.deepEqual([wrong.length, wrong.slice(0, 3)], [0, []])
  assert.ok(drafts > 9000 && clean > 4500, `${drafts} drafts, ${clean} without`)
})

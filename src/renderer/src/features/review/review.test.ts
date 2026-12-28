import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ChangeSet } from '@shared/features/tasks'
import { createLatest, freshness, totals } from './evidence'
import { parsePatch } from './patch'
import { checkLabel, handoffMarkdown, redact, type HandoffReport } from './report'

test('numbers both versions and keeps lines that look like headers', () => {
  const rows = parsePatch(['diff --git a/a.md b/a.md', 'index 1..2 100644', '--- a/a.md', '+++ b/a.md',
    '@@ -3,3 +3,4 @@ heading', ' same', '--- old rule', '+++ new rule', '+', ' end', '\\ No newline at end of file', ''].join('\n'))
  assert.deepEqual(rows, [
    { kind: 'hunk', text: '@@ -3,3 +3,4 @@ heading' },
    { kind: 'context', text: 'same', old: 3, new: 3 },
    { kind: 'del', text: '-- old rule', old: 4 },
    { kind: 'add', text: '++ new rule', new: 4 },
    { kind: 'add', text: '', new: 5 },
    { kind: 'context', text: 'end', old: 5, new: 6 },
    { kind: 'note', text: 'No newline at end of file' }
  ])
  assert.deepEqual(parsePatch('diff --git a/x b/x\nold mode 100644\nnew mode 100755').map((row) => row.kind), ['note', 'note'])
  assert.deepEqual(parsePatch(''), [])
})

test('evidence is current only when both fingerprints are known and equal', () => {
  assert.equal(freshness('a', 'a'), 'current')
  assert.equal(freshness('a', 'b'), 'outdated')
  assert.equal(freshness('a', undefined), 'unknown')
  assert.equal(freshness(undefined, 'a'), 'missing')
  assert.equal(freshness(undefined, 'a', true), 'unknown')
})

test('only the newest request reports back', async () => {
  const latest = createLatest()
  const seen: string[] = []
  let first!: (value: string) => void
  let failing!: (error: Error) => void
  latest.run(new Promise<string>((done) => { first = done }), (value) => seen.push(value), () => seen.push('error'))
  latest.run(new Promise<string>((_, fail) => { failing = fail }), (value) => seen.push(value), () => seen.push('old error'))
  latest.run(Promise.resolve('task B'), (value) => seen.push(value), () => seen.push('error'))
  first('task A')
  failing(new Error('late'))
  await new Promise((done) => setImmediate(done))
  assert.deepEqual(seen, ['task B'])
  latest.run(Promise.resolve('closed'), (value) => seen.push(value), () => {})
  latest.cancel()
  await new Promise((done) => setImmediate(done))
  assert.deepEqual(seen, ['task B'])
})

test('redacts credentials, accounts and local paths but keeps project files readable', () => {
  const root = 'D:\\Work Space\\App'
  const text = [
    'Edit D:\\Work Space\\App\\src\\main.ts and d:/work space/app/README.md',
    'log at C:\\Users\\Some One\\AppData\\Local\\x.log, see "E:\\My Files\\b c.txt"',
    '/home/someone/project/a.txt and ~/secrets.env and \\\\server\\share\\x',
    'user.name+x@example.com ran with OPENAI_API_KEY=abc123 and token: "s p a c e"',
    'sk-ant-REDACTED ghp_abcdefghijklmnopqrstuvwx Authorization: Bearer abcdefgh12345678',
    'https://user:hunter2@example.com/repo.git',
    '-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----'
  ].join('\n')
  const out = redact(text, root)
  for (const leaked of ['Some One', 'someone', 'My Files', 'server', 'example.com ran', 'abc123', 's p a c e', 'sk-ant', 'ghp_', 'abcdefgh12345678', 'hunter2', 'MIIabc', 'Work Space', 'work space', 'secrets.env'])
    assert.ok(!out.includes(leaked), `${leaked} leaked:\n${out}`)
  assert.match(out, /<project>\\src\\main\.ts/)
  assert.match(out, /<project>\/README\.md/)
  assert.equal(redact('src/main/pty.ts:42 and/or https://example.com/home/page'), 'src/main/pty.ts:42 and/or https://example.com/home/page')
  const more = [
    'deploy --password hunter3 --api-key=abc987 --token "t o k" -u bob:pw123 --max-tokens 500',
    'glpat-abcdefghij1234567890 npm_abcdefghijklmnop1234 hf_abcdefghijklmnop gsk_abcdefghijklmnop Zx9Qw8Er7Ty6Ui5Op4As3Df2Gh1Jk0LmNbVc',
    'accountId=acc_12345 "accountId": "acc 678", username: jdoe',
    'file:///home/jane/x.txt file:///C:/Users/Jane%20Doe/x //wsl.localhost/Ubuntu/home/jane/y',
    '\\\\files\\Team Share\\Jane Doe\\plan.md and C:/Users/Jane Doe/project/a.ts and "/Users/Jane Doe/b c.ts"',
    '`C:/Program Files/My Tool/run.exe` {"path":"C:\\\\Users\\\\janed\\\\x.txt"} /home/jane doe/z.txt'
  ].join('\n')
  const safe = redact(more, root)
  for (const leaked of ['hunter3', 'abc987', 't o k', 'bob', 'pw123', 'glpat-', 'npm_', 'hf_', 'gsk_', 'Zx9Q', 'acc_', 'acc 678', 'jdoe', 'jane', 'Jane', 'Doe', 'wsl', 'files\\', 'Team', 'My Tool', 'b c.ts'])
    assert.ok(!safe.includes(leaked), `${leaked} leaked:\n${safe}`)
  assert.match(safe, /--max-tokens 500/)
  const options = [
    'tool --access_token demoToken --account demoAccount --user demoUser --org=demoOrg',
    'curl --header "Cookie: session=DEMOSESSION" -H \'Authorization: Token demoPersonal\'',
    'Set-Cookie: id=demoCookie; Path=/',
    'Cookie: session="quotedCookie"',
    'Authorization: Token "quotedPersonal"',
    '{"Authorization": "Custom jsonPersonal"}',
    'open /mnt/c/Users/Alice Smith/Work/code.ts'
  ].join('\n')
  const hidden = redact(options, root)
  for (const leaked of ['demoToken', 'demoAccount', 'demoUser', 'demoOrg', 'DEMOSESSION', 'demoPersonal', 'demoCookie', 'quotedCookie', 'quotedPersonal', 'jsonPersonal', 'Alice', 'Smith', 'Work', 'code.ts'])
    assert.ok(!hidden.includes(leaked), `${leaked} leaked:\n${hidden}`)
  const plain = 'Commit 3432c4d2f221b091251cf0650addda71916703ce changes src/renderer/src/features/review/ChangeViewer.tsx and account usage; author: see git log // not a path'
  assert.equal(redact(plain, root), plain)
  const prose = [
    'The user: can sign in again. Per account: keep one share of the work.',
    'const user = loadUser(); if (user === null || account == other) return users.map((user) => user.id)',
    'Copy a.ts to src/new name/b.ts, then run npm test',
    'The boss fires (user: "it has to come out of its own mouth"), encoded with -profile:v high',
    'const user = session.user; const profile = null; function load(user: string, id: number)',
    'Copy a to b per account: 5 hours and a week'
  ].join('\n')
  assert.equal(redact(prose, root), prose)
  assert.equal(redact('Moved /home/jane/a.ts to src/b.ts'), 'Moved [local path] to src/b.ts')
  for (const folder of ['/home/jane/build', '~/build', 'C:/Users/jane/build', 'C:\\Users\\jane\\build'])
    for (const rest of ['to src/app.ts', 'to src\\app.ts', 'and src/app.ts', 'sang src/app.ts'])
      assert.equal(redact(`Moved ${folder} ${rest}`), `Moved [local path] ${rest}`)
  assert.equal(redact('/srv/app-old/x /srv/app/x', '/srv/app'), '[local path] <project>/x')
})

test('hides keys of connection strings and signed links, and paths of any other folder', () => {
  const text = [
    'DefaultEndpointsProtocol=https;AccountName=demostore;AccountKey=QUJDREVGR0hJSktMTU5PUA==;EndpointSuffix=core.windows.net',
    'Endpoint=sb://demo.servicebus.windows.net/;SharedAccessKeyName=Root;SharedAccessKey=c2hhcmVk/YWNjZXNz+a2V5=',
    'BlobEndpoint=https://demo.blob.core.windows.net;SharedAccessSignature=sv=2024&sig=c2lnbmVk%2Bbbb%3D',
    'https://demo.blob.core.windows.net/a/b.txt?sv=2024&sig=dXJsc2ln%2Baaa%3D&se=2027 and master key: bWFzdGVy',
    'storage_account_key = "c3RvcmFnZQ==" primaryKey: cHJpbWFyeQ== subscription-key=c3Vic2NyaWJl',
    'Ocp-Apim-Subscription-Key: 0123456789abcdef0123456789abcdef AZURE_SUBSCRIPTION_KEY=shortHexValue {"primaryKey":"fedcba9876543210fedcba9876543210"}',
    '{"url":"https://demo.blob/a?sv=2024\\u0026sig=anNvbnNpZw%2B%3D\\u0026se=1","sig":"cGxhaW5zaWc"} href="?sv=1&amp;sig=aHRtbHNpZw"',
    '{"sig":"\\/QWJDMTIz==","u":"https://x.y/a?sig=Qkxh\\/bWFzaw"} "/projects/Jane Doe/config.sqlite3"',
    '{"u":"https://x.y/a?sig=\\u002BRGVmZ2hp==\\u0026exp=1"} From: git@personal.example',
    'file:///data/Jane Doe/Reports/file.md //wsl.localhost/Ubuntu/data/Jane Doe/Reports/file.md',
    'postgresql://karen@localhost/db and /data/Jane Doe/Reports/file.md and /projects/jane/work/config.sqlite3',
    'saved /data/alice/private/client.txt and /srv/bob/notes and /opt2/carol/plans/next.md'
  ].join('\n')
  const out = redact(text)
  for (const leaked of ['demostore', 'QUJDREVG', 'c2hhcmVk', 'YWNjZXNz', 'c2lnbmVk', 'dXJsc2ln', 'bWFzdGVy', 'c3RvcmFnZQ', 'cHJpbWFyeQ', 'c3Vic2NyaWJl', '0123456789abcdef', 'shortHex', 'fedcba98', 'anNvbnNpZw', 'cGxhaW5zaWc', 'aHRtbHNpZw',
    'QWJDMTIz', 'bWFzaw', 'RGVmZ2hp', 'personal.example', 'karen', 'Jane', 'Doe', 'Reports', 'sqlite3', 'alice', 'bob', 'carol', 'client.txt', 'next.md'])
    assert.ok(!out.includes(leaked), `${leaked} leaked:\n${out}`)
  assert.match(out, /^DefaultEndpointsProtocol=https;/)
  for (const plain of ['Open /tasks/42 and GET /api/users/list', 'See /src/app/main.ts and /assets/img/logo.png', 'The primary key: use the id column',
    'const primaryKey = row.id', 'Shared keyboard: works on both', 'Press the key: Enter', 'sorted by key=lastName2A', 'const key = itemVersion2Id', 'git clone ssh://git@github.com/acme/x.git', 'git clone git@github.com:acme/x.git', 'See /src/data/model/a.ts'])
    assert.equal(redact(plain), plain)
})

const changes: ChangeSet = {
  source: 'worktree', base: 'b'.repeat(40), head: 'c'.repeat(40), revision: 'd'.repeat(64), omitted: 3,
  files: [
    { path: 'src/a`b.ts', status: 'modified', added: 4, removed: 1 },
    { path: 'logo.png', status: 'added', binary: true },
    { path: 'link/key.txt', status: 'added', outside: true },
    { path: 'new.ts', from: 'old.ts', status: 'renamed', added: 0, removed: 0 }
  ]
}
const report: HandoffReport = {
  title: 'Fix\nlogin', goal: 'Users can sign in again.', status: 'Waiting for review', root: '/srv/app', changes,
  criteria: [{ text: 'Sign-in works', met: true, evidence: 'Tested in /srv/app/e2e' }, { text: 'Errors are shown', met: false }],
  checks: [{ command: 'npm test', passed: true }, { command: 'npm run lint', passed: false }], checksFreshness: 'outdated',
  review: { by: 'Quill', verdict: 'Changes advised', freshness: 'outdated' },
  decision: { by: 'Lead', at: 0, reason: 'Fix the lint error first.' }, limitations: ['Not tried on macOS'], next: ['Run the checks again']
}

test('the report states gaps, old evidence and incomplete lists', () => {
  assert.deepEqual(totals(changes), { added: 4, removed: 1, uncounted: 2 })
  const text = handoffMarkdown(report)
  assert.match(text, /^# Fix login\n/)
  assert.match(text, /1 of 2 still need evidence/)
  assert.match(text, /- \[x\] Sign-in works\n {2}- Evidence: Tested in <project>\/e2e/)
  assert.match(text, /- \[ \] Errors are shown/)
  assert.match(text, /## Checks\n\nOlder files · check again/)
  assert.match(text, /- Failed · `npm run lint`/)
  assert.match(text, /not a Git commit/)
  assert.match(text, /- 7 files, at least \+4 −1 \(2 without a line count\)/)
  assert.match(text, /`` src\/a`b\.ts `` · modified · \+4 −1/)
  assert.match(text, /`link\/key\.txt` · added · linked from outside the project, not reviewed/)
  assert.match(text, /renamed from `old\.ts`/)
  assert.match(text, /and 3 more files not listed/)
  assert.match(text, /Independent review\n\nChanges advised by Quill · Older files/)
  assert.match(text, /Not tried on macOS/)
  assert.match(handoffMarkdown({ ...report, changes: { missing: 'no-git', files: [], omitted: 0 } }), /no Git repository/)
  assert.match(handoffMarkdown({ ...report, changes: undefined }), /were not read/)
})

test('a report names the checks that ran without their arguments', () => {
  const cases = {
    'npm run typecheck': 'npm run typecheck',
    'npm run test:ui && git diff --check': 'npm run test:ui && git diff …',
    'npx --no-install tsx --test "src/**/*.test.ts"': 'npx …',
    'TOKEN=demo npm test': 'custom command …',
    "$env:KEY = 'a && demo b'; npm test": 'custom command … && npm test',
    'npm run demoToken': 'npm run …',
    '"C:\\Users\\demo\\tool.exe" test': 'custom command test',
    'Write-Output --access_token `\ndemoLineSecret': 'custom command … && custom command',
    '': 'check'
  }
  for (const [command, label] of Object.entries(cases)) assert.equal(checkLabel(command), label)
  const text = handoffMarkdown({ ...report, checks: [{ command: 'tool --opaque demoValue', passed: true }] })
  assert.match(text, /- Passed · `custom command …`/)
})

test('project files and sentences behind a colon stay readable', () => {
  for (const text of ['Project login: src/login.ts', 'Fix auth: keep src/auth.ts', 'token: tests/token.test.ts', 'Login: sign-in with a key works',
    'User: "I cannot sign in to the app"', 'Open a:b/c',
    'Account: the page shows the wrong name after a change', 'Profile: read-only mode is wrong', 'Login: Escape closes the whole form instead of one field'])
    assert.equal(redact(text), text)
  assert.equal(redact('Copy D:/Agent Notes/a.ts to src/b.ts'), 'Copy [local path] to src/b.ts')
  assert.equal(redact('Copy C:/Users/me/a.ts README.md'), 'Copy [local path] README.md')
  assert.equal(redact('Saved to D:/Agent/out then opened the app and checked index.html'), 'Saved to [local path] then opened the app and checked index.html')
  assert.equal(redact('one\r\ntwo'), 'one\ntwo')
})

test('the time for a preview grows with the text, not faster', () => {
  const near = ['--' + 'a_'.repeat(8) + 'config ', 'a', 'a_', 'a-', 'a:', 'a.', 'a@', 'C:/', 'eyJ-', '/home/', 'token ', 'login ', '"', ' ', 'a b ', '\\', "''", '://a:', '\n  ', "'\\\\", '"\\\\"', 'Q4 Final ', '.v2 ', 'Account: A b C d E ']
  const ms = (text: string): number => Math.min(...[1, 2, 3].map(() => {
    const start = performance.now()
    redact(text)
    return performance.now() - start
  }))
  const slow: string[] = []
  for (const part of near) {
    for (const head of ['', '--', 'key: |\n  ', 'C:/Users/', '"']) {
      const text = (n: number): string => head + part.repeat(Math.ceil(n / part.length)) + ' config'
      const long = ms(text(16_000))
      // Doubling a slow text may double its time. Quadratic work would make it four times as long.
      if (long > 60 && long > 3 * ms(text(8_000))) slow.push(`${JSON.stringify(head + part)} ${long.toFixed(0)} ms`)
    }
  }
  assert.deepEqual(slow, [])
})

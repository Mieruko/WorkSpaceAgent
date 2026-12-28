import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { SwarmTask } from '@shared/features/swarm'
import type { ChangeSet, TaskWorktree } from '@shared/features/tasks'
import type { Task } from '@shared/types'
import { boardChecks, boardReport, matchingInspection, mergeBlockers, swarmChanges, swarmCriteria, swarmFreshness, swarmReport } from './build'
import { handoffMarkdown } from './report'

const set: ChangeSet = { source: 'worktree', base: 'base', head: 'head', revision: 'now', files: [], omitted: 0 }
const worktree: TaskWorktree = { path: '/r/.git/w', branch: 'wsa/task-1', repositoryPath: '/r', baseCommit: 'base', baseBranch: 'main' }
const card: Task = {
  id: '1', title: 'Card', description: 'Goal', status: 'review', createdAt: 0, updatedAt: 0, worktree, checkCommands: ['npm test'],
  checklist: [{ id: 'a', text: 'Works', done: true }, { id: 'b', text: 'Looks right', done: false }],
  delivery: { attemptId: 'x', paneId: 'p', accountId: 'someone@example.com', state: 'running' },
  verification: { status: 'passed', revision: 'before', results: [{ command: 'npm test', exitCode: 0, output: 'private terminal output', durationMs: 1 }] }
}

test('editing a file after the checks passed makes the evidence outdated', () => {
  assert.equal(boardChecks(card, set), 'outdated')
  assert.equal(boardChecks(card, { ...set, revision: 'before' }), 'current')
  assert.equal(boardChecks(card, undefined), 'unknown')
  assert.equal(boardChecks({ ...card, verification: undefined }, set), 'missing')
  assert.equal(boardChecks({ ...card, verification: { status: 'running', results: [] } }, set), 'missing')
  // Main only merges the checked revision, and the recorded task commit names those files.
  const merged = { ...set, source: 'branch' as const, revision: undefined }
  assert.equal(boardChecks({ ...card, worktree: { ...worktree, mergedCommit: 'm', taskCommit: 't' } }, merged), 'current')
  assert.equal(boardChecks({ ...card, worktree: { ...worktree, mergedCommit: 'm' } }, merged), 'unknown')
  const text = handoffMarkdown(boardReport({ ...card, worktree: { ...worktree, mergedCommit: 'm', taskCommit: 't' } }, merged, '/r'))
  assert.match(text, /Covers the merged files/)
  assert.doesNotMatch(text, /current files/)
})

test('names what blocks a merge, and nothing once the checked files are the current ones', () => {
  const ready = { ...card, checklist: [], verification: { ...card.verification!, revision: 'now' } }
  assert.deepEqual(mergeBlockers(ready, set, false), [])
  assert.deepEqual(mergeBlockers(card, set, false), ['Files changed after the checks, run them again', '1 acceptance criterion is open'])
  assert.deepEqual(mergeBlockers({ ...ready, verification: undefined }, set, false), ['Checks have not passed yet'])
  assert.deepEqual(mergeBlockers({ ...ready, verification: undefined, checkCommands: [] }, set, false), [])
  assert.deepEqual(mergeBlockers({ ...ready, verification: { status: 'failed', results: [] } }, set, false), ['Checks failed'])
  assert.match(mergeBlockers(ready, { ...set, files: [{ path: 'a', status: 'added', outside: true }] }, false)[0], /1 file is linked/)
  assert.match(mergeBlockers(ready, set, true)[0], /Reading/)
  assert.match(mergeBlockers(ready, undefined, false)[0], /cannot be read/)
  assert.match(mergeBlockers(ready, { ...set, source: 'branch', revision: undefined }, false)[0], /cannot be read/)
  assert.match(mergeBlockers({ ...ready, status: 'in_progress' }, set, false)[0], /still working/)
  assert.match(mergeBlockers({ ...ready, delivery: { ...card.delivery!, state: 'unknown' } }, set, false)[0], /not known/)
})

test('a routine card does not carry its agent output into the report', () => {
  const text = handoffMarkdown(boardReport({ ...card, description: 'private routine output', source: { kind: 'routine', routineId: 'r', runId: 'x' } }, set, '/r'))
  assert.doesNotMatch(text, /private routine output/)
  assert.match(text, /Result of a routine run/)
})

test('a board report lists what is left and leaves out terminal output and the account', () => {
  const text = handoffMarkdown(boardReport(card, set, '/r'))
  assert.match(text, /Older files · check again/)
  assert.match(text, /Run the checks on the current files/)
  assert.match(text, /Confirm 1 open acceptance criterion/)
  assert.match(text, /merge them into main/)
  assert.doesNotMatch(text, /private terminal output|someone@example/)
  assert.match(handoffMarkdown(boardReport(card, undefined, '/r')), /could not be read/)
})

const task: SwarmTask = {
  id: 't', swarmId: 's', title: 'Swarm task', spec: 'Do it', acceptance: ['One', 'Two'], files: ['src'], checks: ['npm test'], dependsOn: [],
  agent: 'codex', status: 'awaiting_lead', createdBy: 'Lead', createdAt: 0, updatedAt: 0, attempts: 1, version: 4, worktree, requestReview: true, reviewer: 'Quill',
  checkResult: { passed: true, output: 'private check output', revision: 'r1' },
  review: { status: 'valid', approved: true, notes: 'private review notes', revision: 'r0' },
  evidence: { revision: 'r1', changed: '', checked: '', limitations: 'Not tried on macOS', complete: true, report: 'private transcript' }
}
const inspection = { revision: 'r1', version: 4, evidenceCurrent: true, checksCurrent: true, reviewCurrent: false }

test('passed checks and advice never count as criteria evidence', () => {
  assert.deepEqual(swarmCriteria(task).map((item) => item.state), ['missing', 'missing'])
  const accepted = { by: 'Lead', at: 0, revision: 'r1', integratedRevision: 'r9', limitations: [], evidence: [{ criterion: 'One', evidence: 'Seen' }, { criterion: 'Two', evidence: ' ' }] }
  assert.deepEqual(swarmCriteria({ ...task, accepted }).map((item) => item.state), ['met', 'missing'])
})

test('freshness follows the inspected version, or the accepted snapshot once accepted', () => {
  assert.deepEqual(swarmFreshness(task, inspection), { worker: 'current', checks: 'current', review: 'outdated' })
  assert.deepEqual(swarmFreshness(task, undefined), { worker: 'unknown', checks: 'unknown', review: 'unknown' })
  assert.equal(swarmFreshness({ ...task, version: 5 }, inspection).checks, 'unknown')
  assert.equal(swarmFreshness({ ...task, checkResult: undefined }, inspection).checks, 'missing')
  const accepted = { by: 'Lead', at: 0, revision: 'r1', integratedRevision: 'r9', limitations: [], evidence: [] }
  // The project moves on after acceptance; that does not age the evidence for what was accepted.
  assert.deepEqual(swarmFreshness({ ...task, accepted }, { ...inspection, revision: 'later', checksCurrent: false }), { worker: 'current', checks: 'current', review: 'outdated' })
})

test('reads changes from the place the result came from', () => {
  assert.deepEqual(swarmChanges(task), { worktree: { ...worktree, mergedCommit: undefined } })
  assert.equal(swarmChanges({ ...task, mergedCommit: 'm', integrated: { revision: 'x', method: 'runner' } }).worktree?.mergedCommit, 'm')
  assert.deepEqual(swarmChanges({ ...task, integrated: { revision: 'x', method: 'lead' } }), { files: ['src'] })
  assert.deepEqual(swarmChanges({ ...task, worktree: undefined }), { files: ['src'] })
})

test('a swarm report keeps claims, advice and the Lead decision apart', () => {
  const text = handoffMarkdown(swarmReport(task, { ...set, revision: 'r1' }, '/r', 'Needs Lead', inspection))
  assert.match(text, /## Checks\n\nMatches current files/)
  assert.match(text, /2 of 2 still need evidence/)
  assert.match(text, /Advisory approval by Quill · Older files/)
  assert.match(text, /Get the requested review for the current files/)
  assert.match(text, /not verified: Not tried on macOS/)
  assert.doesNotMatch(text, /private/)
  assert.doesNotMatch(text, /Lead decision/)
})

test('a later review that names no file version stands beside the confirmed one', () => {
  const later = { ...task, unconfirmedReview: { status: 'invalid' as const, approved: false, notes: 'private later notes' } }
  const next = swarmReport(later, set, '/r', 'Awaiting Lead', inspection).next
  assert.ok(next.some((line) => /later review.*could not be tied to a file version/.test(line)))
  assert.doesNotMatch(handoffMarkdown(swarmReport(later, set, '/r', 'Awaiting Lead', inspection)), /private later notes/)
  assert.ok(!swarmReport(task, set, '/r', 'Awaiting Lead', inspection).next.some((line) => /later review/.test(line)))
})

test('an inspection of other files than the listed ones says nothing about them', () => {
  assert.equal(matchingInspection(task, { ...set, revision: 'r1' }, inspection), inspection)
  assert.equal(matchingInspection(task, set, inspection), undefined)
  const text = handoffMarkdown(swarmReport(task, set, '/r', 'Needs Lead', inspection))
  assert.match(text, /## Checks\n\nNot compared yet/)
  assert.match(text, /Run the checks on the current files/)
  // Accepted work is compared with the accepted snapshot, not with the files now.
  const accepted = { by: 'Lead', at: 0, revision: 'r1', integratedRevision: 'r9', limitations: [], evidence: [] }
  assert.equal(matchingInspection({ ...task, accepted }, set, inspection), inspection)
})

test('no field of either report shows an account, a key or a personal folder', () => {
  const leaks = [
    'account=DEMO_NAME', 'user = DEMO_USER', 'user:demo-short', '- Account: Demo Person', '"login": "demo-login"', 'email: `demo-mail`',
    'apiKey: `DEMO_SECRET`', '**Token:** DEMO_TOKEN', '`client_secret` = DEMO_CLIENT', '--password `DEMO_PASS`',
    '/home/jane/Private Files/Personal.txt', '/home/jane/My Notes.txt', '/Volumes/Jane Disk/Old Work/plan.md',
    'C:/Users/jane/Private Files/Personal.txt', 'C:\\Users\\jane\\Private Files\\My Notes.txt',
    'API key: DEMO_12345', '**API key:** `DEMO_VALUE`', 'Secret key = DEMO_VALUE', 'API_KEY: |\n  DEMO_TOKEN\n\n  DEMO_MORE', 'Password: DEMO,pass;demo', 'Passphrase: demo horse battery',
    'Mật khẩu: DEMO_PASS', 'Tài khoản: demo-shop', 'Account ID: DEMO_101', 'codex_account_id=DEMO_101', 'Account: DEMO_NAME (Codex)', 'Account: DEMO-owner, region: eu',
    'Account: DEMO_NAME on the Plus plan', 'Account: demo person', 'User name: Demo Person', 'USER: Demo Person', 'login: |\n  demo-login', 'Account: DEMO_NAME\nVerify the page',
    '~/Private Files/DEMO.txt', '/home/demo/Private Docs (Archive)/DEMO.txt', '/home/jane/Private Plan (1).txt', '/mnt/d/Private Files/DEMO.txt',
    'API_KEY: |\r\n  DEMO_1\r\n  DEMO_2', 'API_KEY: | # hi\n  DEMO_1', 'token: "dummy\\"DEMOtail"', "token: 'dummy''DEMOtail'",
    '"account": "Demo Global Enterprise Team West"', 'Account: "Demo Global Enterprise Team West"', 'login: |\n  demo_name\n  demo_id', 'login: >-\r\n  demo_name',
    'Account: demo-main on the Plus plan', 'D:/Agent Notes/DEMO.txt', 'D:/Agent Notes/Work (old)/DEMO.txt', 'C:/Users/demo/Work Docs/Memo.2026 DEMO.txt',
    'C:\\Users\\demo\\Work Docs\\Memo.final DEMO.txt', '/home/jane/v1.2 Docs/DEMO.txt', '--db_password DEMO_PASS', 'jdbc:postgresql://demo:pass@db/x',
    'Account: Demo Global Enterprise Team West', 'Tài khoản: Công ty Cổ phần Demo Miền Trung', "token: 'dummy\\'DEMOtail'", "password: 'C:\\DEMO\\'", "token: 'DEMO_open",
    'curl -H "X-Auth: \\"DEMO_HDR\\"" https://example.com', 'Account: demo-main hit its weekly limit on Monday', 'Profile: demo-main needs a new sign-in today',
    'C:/Users/demo/Work Docs/Memo.v2 DEMO.txt', 'D:/Agent Notes/Q4 2026 Final Audit Summary DEMO.txt'
  ]
  const hidden = /demo|jane|private|personal|notes|old work|plan\.md/i
  for (const leak of leaks) {
    const text = `Fix the sign-in page\n${leak}\nand keep src/app.ts`
    const accepted = { by: 'Lead', at: 0, revision: 'r1', integratedRevision: 'r9', limitations: [leak], evidence: [{ criterion: leak, evidence: leak }] }
    const reports = [
      boardReport({ ...card, title: leak, description: text, checklist: [{ id: 'a', text: leak, done: false }], checkCommands: [leak] }, set, '/r'),
      swarmReport({ ...task, title: leak, spec: text, acceptance: [leak], evidence: { ...task.evidence!, limitations: leak } }, set, '/r', 'Needs Lead', inspection),
      swarmReport({ ...task, title: leak, spec: text, acceptance: [leak], accepted }, set, '/r', 'Done', inspection)
    ]
    for (const report of reports) {
      const out = handoffMarkdown(report)
      assert.doesNotMatch(out, hidden, `${leak} leaked:\n${out}`)
      assert.match(out, /Fix the sign-in page\n[^]*and keep src\/app\.ts/)
    }
  }
})

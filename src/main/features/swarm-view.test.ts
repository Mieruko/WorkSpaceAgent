import assert from 'node:assert/strict'
import { test } from 'node:test'
import { decisionView, inspectionView } from './swarm-view'
import type { SwarmInspection, SwarmTask } from '../../shared/features/swarm'

const acceptance = ['Every recipient has a state', 'Nothing is sent twice']
const report = 'RESULT: done - Fixed the parser.\nCHANGED: src/a.ts\nCHECKED: 12/12 tests pass\nNOTES: Electron not run'
const revise = (n: number) => ({ action: 'revise' as const, by: 'Lead', at: n, revision: 'r' + n, acceptance, reason: `Correction ${n}: ` + 'keep the draft. '.repeat(60) + 'end' + n,
  review: { status: 'valid' as const, approved: false, notes: `Finding ${n} ` + 'x'.repeat(1200) } })

function sample(): SwarmInspection {
  const decisions = [revise(1), revise(2)]
  const task = {
    id: 't1', swarmId: 's', title: 'Hub', spec: ['Goal. ' + 'Details of the assignment. '.repeat(120), 'Only from retry_task.', ...decisions.map(d => d.reason)].join('\n\nCoordinator note for this retry: '),
    acceptance, files: ['src/a.ts'], checks: ['npm test'], dependsOn: [], agent: 'codex', status: 'awaiting_lead', version: 9, attempts: 1, createdBy: 'Lead', createdAt: 1, updatedAt: 2,
    summary: report, evidence: { revision: 'r3', changed: 'src/a.ts', checked: '12/12 tests pass', limitations: 'Electron not run', complete: true, report },
    checkResult: { passed: true, output: 'ok', revision: 'r3' }, review: { status: 'valid', approved: false, notes: 'Current finding ' + 'y'.repeat(2000), revision: 'r3' }, decisions
  } as unknown as SwarmTask
  return { evidence: { task, version: 9, cwd: 'C:/w', revision: 'r3', diff: 'd'.repeat(5000), evidenceCurrent: true, checksCurrent: true, reviewCurrent: true, integrated: false } }
}
const size = (value: unknown): number => JSON.stringify(value).length

test('an inspection says everything a decision needs, once', () => {
  const saved = sample()
  const before = structuredClone(saved)
  const view = inspectionView(saved)
  assert.deepEqual(saved, before, 'the record itself is untouched')
  const t = view.evidence.task!
  assert.deepEqual([t.acceptance, t.version, t.review, t.checkResult], [acceptance, 9, saved.evidence.task!.review, saved.evidence.task!.checkResult])
  const text = JSON.stringify(view)
  for (const once of ['12/12 tests pass', 'Electron not run', 'end2', 'Only from retry_task.', acceptance[0]]) assert.equal(text.split(once).length - 1, 1, once)
  assert.match(t.decisions!.at(-1)!.reason, /end2$/, 'the newest correction stays whole')
  assert.match(t.decisions![0].reason, /^Correction 1: .*…$/)
  assert.match(view.shortened!, /earlier decisions, spec .*full: true/)
  assert.ok(size(view) < size(saved) * 0.6, `${size(view)} of ${size(saved)}`)
})

test('full returns the record as saved, and a small one is not called shortened', () => {
  const saved = sample()
  assert.deepEqual(inspectionView(saved, true).evidence.task, saved.evidence.task)
  const t = saved.evidence.task!
  Object.assign(t, { spec: 'Goal.', decisions: undefined, evidence: undefined, summary: 'Free text' })
  const view = inspectionView(saved)
  assert.equal(view.shortened, undefined)
  assert.deepEqual(view.evidence.task, t)
  assert.deepEqual(inspectionView({ evidence: { root: 'C:/w', revision: 'r' } }), { evidence: { root: 'C:/w', revision: 'r' } })
})

test('criteria that an earlier decision set and the task no longer has are not dropped silently', () => {
  const saved = sample()
  const t = saved.evidence.task!
  t.spec = 'Goal.'
  t.decisions = [{ action: 'revise', by: 'Lead', at: 1, reason: 'v1', acceptance: ['A'] }, { action: 'revise', by: 'Lead', at: 2, reason: 'v2', acceptance }]
  assert.match(inspectionView(saved).shortened!, /^earlier decisions shortened/)
  t.decisions[0].acceptance = acceptance
  assert.equal(inspectionView(saved).shortened, undefined)
})

test('a report without parts, or a part that says more than the report, is kept', () => {
  const saved = sample()
  Object.assign(saved.evidence.task!.evidence!, { checked: 'Not in the report', complete: false })
  saved.evidence.task!.summary = 'Other words'
  const t = inspectionView(saved).evidence.task!
  assert.deepEqual([t.summary, t.evidence!.checked, t.evidence!.report], ['Other words', 'Not in the report', report])
})

test('a decision answers with its effect; a failed check keeps its output', () => {
  const t = sample().evidence.task!
  const accepted = { ...t, status: 'done', accepted: { by: 'Lead', at: 1, revision: 'r3', integratedRevision: 'r4', evidence: [], limitations: [] } } as SwarmTask
  assert.deepEqual(decisionView(accepted).accepted, { revision: 'r3', integratedRevision: 'r4' })
  assert.ok(size(decisionView(t)) < 400, String(size(decisionView(t))))
  const output = 'not ok '.repeat(300)
  assert.deepEqual(decisionView({ ...t, checkResult: { passed: false, output, revision: 'r' } }).checkResult, { passed: false, output, revision: 'r' })
})

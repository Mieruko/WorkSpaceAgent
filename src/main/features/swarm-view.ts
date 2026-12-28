import type { SwarmInspection, SwarmTask } from '@shared/features/swarm'

const DIFF_CHARS = 3000
const SPEC_CHARS = 1500
const REASON_CHARS = 200
const NOTE = '\n\nCoordinator note for this retry: '
const clip = (text: string, max: number): string => text.length > max ? text.slice(0, max - 1) + '…' : text

/**
 * What decide_task answers. Lead wrote the decision and has just read the task, so only what the decision changed comes back:
 * repeating the whole record after each one filled Lead's context with text it already held.
 */
export function decisionView(t: SwarmTask): Record<string, unknown> {
  return {
    id: t.id, title: t.title, status: t.status, version: t.version, assignee: t.assignee, reviewer: t.reviewer, note: t.note,
    ...(t.checkResult && { checkResult: t.checkResult.passed ? { ...t.checkResult, output: clip(t.checkResult.output, 400) } : t.checkResult }),
    ...(t.accepted && { accepted: { revision: t.accepted.revision, integratedRevision: t.accepted.integratedRevision } })
  }
}

/**
 * What inspect_task answers: the evidence in full, everything else once. The same report was stored whole, in parts and as the
 * summary; each correction was in the spec and in the decision; every decision repeated the criteria. `full` returns the record as saved.
 */
export function inspectionView(result: SwarmInspection, full = false): SwarmInspection & { shortened?: string } {
  const view: SwarmInspection & { shortened?: string } = structuredClone(result)
  const { evidence } = view
  if (evidence.diff && evidence.diff.length > DIFF_CHARS) {
    evidence.diff = evidence.diff.slice(0, DIFF_CHARS) + `\n[Preview truncated. Inspect the changed files in ${evidence.cwd}.]`
  }
  const t = evidence.task
  if (full || !t) return view
  const shortened: string[] = []
  const report = t.evidence?.report
  if (t.evidence && report) {
    if (t.summary && report.includes(t.summary)) delete t.summary
    const e: Partial<NonNullable<SwarmTask['evidence']>> = t.evidence
    for (const part of ['changed', 'checked', 'limitations'] as const) if (e[part] && report.includes(e[part]!)) delete e[part]
  }
  const last = t.decisions?.at(-1)
  for (const d of t.decisions ?? []) {
    if (JSON.stringify(d.acceptance) === JSON.stringify(t.acceptance)) delete d.acceptance
    if (d === last) continue
    // What is left of `acceptance` here are criteria the task no longer has.
    if (d.reason.length > REASON_CHARS || d.review || d.unconfirmedReview || d.acceptance) shortened.push('earlier decisions')
    d.reason = clip(d.reason, REASON_CHARS)
    delete d.review
    delete d.unconfirmedReview
    delete d.acceptance
  }
  const [spec, ...notes] = t.spec.split(NOTE)
  if (spec.length > SPEC_CHARS) shortened.push('spec')
  // A correction that a decision above already shows is not repeated; one from retry_task exists only here.
  const shown = new Set(result.evidence.task!.decisions?.map(d => d.reason.trim()))
  t.spec = [clip(spec, SPEC_CHARS), ...notes.filter(note => !shown.has(note))].join(NOTE)
  if (shortened.length) view.shortened = [...new Set(shortened)].join(', ') + ' shortened; inspect_task with full: true returns the whole record.'
  return view
}

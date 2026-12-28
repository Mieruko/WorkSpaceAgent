import type { SwarmInspection, SwarmTask } from '@shared/features/swarm'
import type { ChangeRequest, ChangeSet } from '@shared/features/tasks'
import type { Task } from '@shared/types'
import { freshness, type Freshness } from './evidence'
import type { HandoffReport } from './report'

/** Check results on a Kanban card, compared with the files as they are now. */
export function boardChecks(task: Task, set: ChangeSet | undefined): Freshness {
  const { verification, worktree } = task
  if (!verification || verification.status === 'running') return 'missing'
  // Merging is only allowed at the checked revision. Records without the merged task commit cannot show that.
  if (worktree?.mergedCommit) return worktree.taskCommit && verification.status === 'passed' ? 'current' : 'unknown'
  return freshness(verification.revision, set?.revision, true)
}

const STATUS: Record<Task['status'], string> = { todo: 'To do', in_progress: 'In progress', review: 'Waiting for review', done: 'Done' }
const changeLimits = (set: ChangeSet | undefined): string[] => [
  ...(!set ? ['The changes could not be read for this report.'] : []),
  ...(set?.source === 'workspace' ? ['Changes come from a shared folder and may include work from other tasks.'] : []),
  ...(set?.source === 'branch' ? ['Only committed changes on the task branch could be read.'] : []),
  ...(set?.omitted ? [`${set.omitted} changed files are not listed.`] : [])
]

/** Why the task cannot be merged yet, most basic reason first. Main compares the files again before it merges. */
export function mergeBlockers(task: Task, set: ChangeSet | undefined, reading: boolean): string[] {
  const { verification } = task
  if (task.status === 'in_progress') return ['The agent is still working on this task']
  if (task.delivery?.state === 'sending' || task.delivery?.state === 'unknown') return ['It is not known whether the agent received this task']
  if (verification?.status === 'running') return ['Checks are running']
  if (reading) return ['Reading the changes']
  if (set?.source !== 'worktree' || !set.revision) return ['The task checkout cannot be read']
  const linked = set.files.filter((file) => file.outside).length
  const open = task.checklist?.filter((item) => !item.done).length ?? 0
  const evidence = boardChecks(task, set)
  return [
    ...(linked ? [`${linked} file${linked === 1 ? ' is' : 's are'} linked from outside the project`] : []),
    ...(verification?.status === 'failed' ? ['Checks failed']
      : task.checkCommands?.length && (verification?.status !== 'passed' || evidence !== 'current')
        ? [evidence === 'outdated' ? 'Files changed after the checks, run them again' : 'Checks have not passed yet'] : []),
    ...(open ? [`${open} acceptance ${open === 1 ? 'criterion is' : 'criteria are'} open`] : [])
  ]
}

export function boardReport(task: Task, set: ChangeSet | undefined, root: string): HandoffReport {
  const { verification, worktree } = task
  const checks = boardChecks(task, set)
  const open = (task.checklist ?? []).filter((item) => !item.done)
  const configured = !!task.checkCommands?.length
  const merged = worktree?.mergedCommit
  return {
    title: task.title, status: STATUS[task.status], root, against: merged ? 'merged' : 'current', changes: set,
    // A routine card is described by what its agent printed, which does not belong in a report.
    goal: task.source?.kind === 'routine' ? 'Result of a routine run. The agent’s output is left out; open the run in Routines to read it.' : task.description,
    criteria: (task.checklist ?? []).map((item) => ({ text: item.text, met: item.done, evidence: item.done ? 'Ticked on the task board' : undefined })),
    checks: (verification?.results ?? []).map((result) => ({ command: result.command, passed: result.exitCode === 0 })),
    checksFreshness: checks, checksError: verification?.error,
    limitations: [...changeLimits(set), ...(!configured ? ['No automatic checks are configured.'] : []), ...(!task.checklist?.length ? ['No acceptance criteria are recorded.'] : []),
      ...(task.runError ? [task.runError] : [])],
    next: [
      ...(configured && !merged && (checks !== 'current' || verification?.status !== 'passed') ? ['Run the checks on the current files.'] : []),
      ...(open.length ? [`Confirm ${open.length} open acceptance ${open.length === 1 ? 'criterion' : 'criteria'}.`] : []),
      ...(worktree && !merged ? [`Review the changes and merge them into ${worktree.baseBranch}.`] : []),
      ...(task.status !== 'done' && (!worktree || merged) ? ['Mark the task Done once the review is finished.'] : [])
    ]
  }
}

export type CriterionState = 'met' | 'missing'
/** A criterion counts only with evidence in the Lead's acceptance. Green checks and worker claims do not fill it. */
export function swarmCriteria(task: SwarmTask): { text: string; state: CriterionState; evidence?: string }[] {
  return task.acceptance.map((text) => {
    const evidence = task.accepted?.evidence.find((item) => item.criterion === text)?.evidence.trim()
    return { text, evidence, state: evidence ? 'met' : 'missing' }
  })
}

export interface SwarmFreshness { worker: Freshness; checks: Freshness; review: Freshness }
type Inspection = SwarmInspection['evidence']
/**
 * The inspection, if it saw the same files as the change list. Files can change and change back between the two
 * readings, and then passed checks would stand next to a diff they never covered.
 */
export function matchingInspection(task: SwarmTask, set: ChangeSet | undefined, inspection: Inspection | undefined): Inspection | undefined {
  return !task.accepted && set?.revision && inspection && set.revision !== inspection.revision ? undefined : inspection
}

/** Accepted work is judged against the accepted snapshot, open work against main's reading of the files now. */
export function swarmFreshness(task: SwarmTask, inspection: Inspection | undefined): SwarmFreshness {
  const { accepted } = task
  const compare = (item: { revision?: string } | undefined, current: boolean | undefined): Freshness => {
    if (accepted || !item) return freshness(item?.revision, accepted?.revision, !!item)
    // An inspection of an earlier task version says nothing about newer evidence.
    if (!inspection || inspection.version !== (task.version ?? 0) || current === undefined) return 'unknown'
    return current ? 'current' : 'outdated'
  }
  return {
    worker: compare(task.evidence, inspection?.evidenceCurrent),
    checks: compare(task.checkResult, inspection?.checksCurrent),
    review: compare(task.review, inspection?.reviewCurrent)
  }
}

/** The task's own checkout or branch when its result came from there, otherwise its files in the shared folder. */
export function swarmChanges(task: SwarmTask): ChangeRequest {
  const { worktree, mergedCommit } = task
  if (worktree && (mergedCommit || !task.integrated)) return { worktree: { ...worktree, mergedCommit } }
  return { files: task.files }
}

export function reviewVerdict(task: SwarmTask): string {
  const { review } = task
  if (!review) return task.requestReview ? 'Requested, not finished' : 'Not requested'
  if (review.status === 'unavailable') return 'Reviewer was unavailable'
  if (review.status !== 'valid') return 'No usable verdict'
  return review.approved ? 'Advisory approval' : 'Changes advised'
}

export function swarmReport(task: SwarmTask, set: ChangeSet | undefined, root: string, status: string, inspection?: Inspection): HandoffReport {
  const fresh = swarmFreshness(task, matchingInspection(task, set, inspection))
  const criteria = swarmCriteria(task)
  const missing = criteria.filter((item) => item.state === 'missing').length
  const decision = task.decisions?.at(-1)
  return {
    title: task.title, goal: task.spec, status, root, against: task.accepted ? 'accepted' : 'current', changes: set, scope: task.files.length ? 'files' : 'all',
    criteria: criteria.map((item) => ({ text: item.text, met: item.state === 'met', evidence: item.evidence })),
    // One combined result is stored for all commands, so a failure cannot be pinned on one of them.
    checks: task.checkResult ? [{ command: task.checks.join(' && ') || 'configured checks', passed: task.checkResult.passed }] : [],
    checksFreshness: fresh.checks,
    review: { by: task.reviewer, verdict: reviewVerdict(task), freshness: fresh.review },
    decision: decision && { by: decision.by, at: decision.at, reason: decision.reason, gitCommit: task.mergedCommit },
    limitations: [...changeLimits(set), ...(task.accepted?.limitations ?? []),
      ...(task.evidence?.limitations ? [`Reported by the worker, not verified: ${task.evidence.limitations}`] : []),
      ...(!task.checks.length ? ['No automatic checks are configured.'] : [])],
    next: task.accepted ? [] : [
      ...(task.checks.length && (fresh.checks !== 'current' || !task.checkResult?.passed) ? ['Run the checks on the current files.'] : []),
      ...(task.requestReview && fresh.review !== 'current' ? ['Get the requested review for the current files.'] : []),
      ...(task.review?.status === 'valid' && !task.review.approved ? ['Resolve or answer the review findings.'] : []),
      ...(task.unconfirmedReview ? ['Lead: read the later review. It could not be tied to a file version, so it does not count as a verdict.'] : []),
      ...(missing ? [`Lead: record evidence for ${missing} acceptance ${missing === 1 ? 'criterion' : 'criteria'}.`] : []),
      'Lead: inspect the current files and decide.'
    ]
  }
}

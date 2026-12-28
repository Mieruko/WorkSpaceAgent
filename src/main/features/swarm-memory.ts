import { taskNoteSlug } from '../../shared/features/memory'
import type { Swarm, SwarmTask } from '../../shared/features/swarm'
import { memoryStore, type MemoryStore } from './memory'

/** The live lease, rather than a pane's saved Kanban task, owns swarm task memory. */
export interface SwarmMemoryScope {
  root: string
  boardSlug: string
  taskId?: string
  reviewing?: boolean
  query: string
  prerequisites: string[]
}

let scopeForPane: (paneId: string) => SwarmMemoryScope | undefined = () => undefined

export function setSwarmMemoryResolver(resolver: typeof scopeForPane): void {
  scopeForPane = resolver
}

export function swarmMemoryScope(paneId: string): SwarmMemoryScope | undefined {
  return scopeForPane(paneId)
}

const START = '<!-- wsa-task-handoff:start -->'
const END = '<!-- wsa-task-handoff:end -->'
const SECTION = /<!-- wsa-task-handoff:start -->\r?\n[\s\S]*?\r?\n<!-- wsa-task-handoff:end -->\r?\n?/
const REPORT = /<!-- wsa-worker-report:start -->\r?\n([\s\S]*?)\r?\n<!-- wsa-worker-report:end -->/

/** The assignment prompt already contains the spec, paths and criteria. Keep the findings that survive a reset. */
export function taskMemoryFindings(body: string, reviewing = false): string {
  const snapshot = SECTION.exec(body)?.[0]
  if (!snapshot) return body
  const findings = body.replace(SECTION, '').trim()
  const decision = snapshot.split(/## Latest Lead decision\r?\n/)[1]?.split(END)[0].trim()
  const report = REPORT.exec(snapshot)?.[1]?.trim()
  const revision = /^Worker revision: (.+)$/m.exec(snapshot)?.[1].trim()
  return [
    decision && decision !== 'No decision recorded.' ? `Lead decision: ${decision}` : '',
    findings,
    !reviewing && report && report !== 'No worker report saved yet.' ? `Prior worker report (${revision ?? 'unknown revision'}): ${report}` : ''
  ].filter(Boolean).join('\n\n') || 'No additional findings in this excerpt.'
}
const bounded = (text: string | undefined, max: number): string => {
  const safe = (text ?? '').replace(/<!-- wsa-(?:task-handoff|worker-report):/g, '<!-- quoted-handoff:')
  return safe.length > max ? `${safe.slice(0, max)}\n[Truncated; inspect_task has the recorded evidence.]` : safe
}

/** A bounded, replaceable snapshot; agent-authored findings outside it are kept atomically. */
export async function saveTaskMemory(swarm: Swarm, task: SwarmTask, store: Pick<MemoryStore, 'update'> = memoryStore): Promise<void> {
  const slug = taskNoteSlug(task.id)
  await store.update(swarm.root, slug, (previous) => {
    const previousSection = SECTION.exec(previous?.body ?? '')?.[0] ?? ''
    const savedVersion = /^Snapshot version: (\d+)\r?$/m.exec(previousSection)?.[1]
    // Calls can reach the file queue in a different order while resolving the project root.
    if (previous && savedVersion && Number(savedVersion) > (task.version ?? 0)) {
      return { title: previous.title, tags: previous.tags, body: previous.body }
    }
    const oldReport = REPORT.exec(previousSection)?.[1]
    const oldRevision = /^Worker revision: (.+)$/m.exec(previousSection)?.[1]?.trim()
    const report = task.evidence?.report || task.summary || oldReport
    const lines = [
      START,
      '# Swarm task handoff',
      `Task: ${task.id} — ${bounded(task.title, 120)}`,
      `Mission board: [[${swarm.boardSlug}]]`,
      `State: ${task.status}; attempt ${task.attempts}; version ${task.version ?? 0}.`,
      `Snapshot version: ${task.version ?? 0}`,
      `Owner: ${task.assignee ?? 'Lead'}; checkout: ${task.worktree?.path ?? swarm.root}`,
      task.accepted ? `Lead accepted code ${task.accepted.revision}; integrated ${task.accepted.integratedRevision}. Acceptance applies to these snapshots only.`
        : 'Not accepted by Lead. Reports and review findings are reference material, not verified project facts.',
      task.note ? `Status: ${bounded(task.note, 500)}` : '',
      '', '## Worker report (unverified claim)',
      task.evidence && task.attempts > 0 ? 'Source: the current recorded worker result.' : 'Source: prior findings, if any; the new attempt has not reported yet.',
      '<!-- wsa-worker-report:start -->', bounded(report || 'No worker report saved yet.', 3000), '<!-- wsa-worker-report:end -->',
      '', '## Verification',
      `Worker revision: ${task.evidence?.revision ?? oldRevision ?? 'not recorded'}`,
      `App checks: ${task.checkResult ? `${task.checkResult.passed ? 'passed' : 'failed'} at ${task.checkResult.revision ?? 'unknown revision'}` : 'not run'}`,
      task.checkResult && !task.checkResult.passed ? bounded(task.checkResult.output, 700) : '',
      `Advisory review: ${task.review ? `${task.review.status}${task.review.status === 'valid' ? task.review.approved ? ' / approved' : ' / findings' : ''}; ${bounded(task.review.notes, 1000)}` : 'not run'}`,
      task.unconfirmedReview ? `Later review, not confirmed for a revision: ${bounded(task.unconfirmedReview.notes, 1000)}` : '',
      '', '## Assignment', bounded(task.spec, 2000),
      `Acceptance: ${bounded(task.acceptance.join('; '), 700)}`,
      `Files: ${bounded(task.files.join(', '), 500)}`,
      `Prerequisite notes: ${task.dependsOn.map((id) => `[[${taskNoteSlug(id)}]]`).join(', ') || 'none'}`,
      '', '## Latest Lead decision', bounded(task.decisions?.at(-1)?.reason ?? 'No decision recorded.', 700),
      task.accepted ? `Lead evidence: ${bounded(task.accepted.evidence.map((e) => `${e.criterion}: ${e.evidence}`).join('; '), 1000)}` : '',
      task.accepted?.limitations.length ? `Remaining: ${bounded(task.accepted.limitations.join('; '), 700)}` : '',
      END
    ]
    const findings = (previous?.body ?? '').replace(SECTION, '').trim()
    return {
      title: previous?.title ?? `Task: ${task.title}`,
      tags: [...new Set([...(previous?.tags ?? []), 'swarm-task'])],
      body: `${lines.join('\n')}\n${findings ? `\n${findings}\n` : ''}`
    }
  })
}

import { randomUUID } from 'crypto'
import type { MergeResult, TaskVerification, TaskWorktree } from '../../shared/features/tasks'
import { taskNoteSlug } from '../../shared/features/memory'
import { SWARM_MEMORY_HINT } from './memory-context'
import { REFUSAL_CHARS, type DecisionStart } from './swarm-gate'
import { interruptedPanes, type Swarm, type SwarmMember, type SwarmMemberUsage, type SwarmTask, type SwarmTaskInput, type SwarmTaskDecision, type SwarmTaskReview, type SwarmInspection } from '../../shared/features/swarm'

/** Lead delegates execution; results/checks/reviews remain evidence until an explicit Lead decision. */

/** Payload bounds, not a prescribed decomposition or worker count. Lead chooses task scope. */
export const TASK_LIMITS = { perCall: 20, title: 120, spec: 20000, files: 100, items: 30, item: 500 }
/** Worker rounds per task: the first try and two fixes. */
export const MAX_ATTEMPTS = 3
/** Roles that take tasks; each member does one task at a time. */
export const TASK_ROLES: SwarmMember['role'][] = ['builder', 'frontend']
const TURN_TIMEOUT_MS = 60 * 60_000
const MERGE_RETRY_MS = 15_000
const MERGE_GIVE_UP_MS = 10 * 60_000
/** How often a review waits for the reviewer to be free. */
const REVIEWER_WAIT_MS = 5_000
const ACTIVE: SwarmTask['status'][] = ['running', 'checking', 'reviewing', 'merging']
const HELD = 'Waiting for the user to answer a question from before the restart.'
const BUSY = 'Waiting for the terminal that had this task before the restart: it is busy or asks for input.'

/**
 * How a lent member's turn ended: 'idle' with an answer that belongs to this prompt, its CLI 'exited', 'timeout', or
 * 'unsent' when the prompt certainly never went out and never will. The turn stays on the same lease while
 * awaiting approval ('waiting'), a terminal check ('check') or the CLI continuing after a usage limit ('limit').
 */
export type TurnEnd = 'idle' | 'waiting' | 'check' | 'limit' | 'exited' | 'timeout' | 'unsent'
const ONGOING = /^(?:Waiting for approval|Not confirmed:|.+ reached its usage limit\.)/

/** Outside work: worktrees, checks and merges (the kanban's TaskRunner), git status, time. */
export interface TaskEngineDeps {
  now(): number
  /** Persist a bounded handoff before resetting/releasing a member; reports remain unverified until Lead acceptance. */
  remember?: (swarm: Swarm, task: SwarmTask) => Promise<void>
  /** A worktree for the task, or undefined when the workspace cannot use worktrees (it then runs in the workspace). */
  prepare(root: string, taskId: string, existing?: TaskWorktree): Promise<TaskWorktree | undefined>
  /** `scope`: the task's files when it shares the workspace folder; edits elsewhere then do not void its checks. */
  verify(cwd: string, checks: string[], scope?: string[], verificationId?: string): Promise<TaskVerification>
  cancelVerification?(cwd: string, verificationId: string): void
  snapshot(cwd: string): Promise<string>
  inspect?(root: string, worktree: TaskWorktree): Promise<{ revision: string; diff: string }>
  rootDiff?(root: string, files: string[]): Promise<string | undefined>
  merge(root: string, worktree: TaskWorktree, title: string, revision: string, checks: string[], isCurrent?: () => boolean): Promise<MergeResult>
  /** Files with uncommitted changes in the workspace itself: a worker that edited outside its worktree. */
  rootChanges(root: string): Promise<string[]>
  sleep(ms: number): Promise<void>
}

/** What a decision about a task rests on: the messages and the findings that the Lead had dealt with when it made it. */
interface Basis {
  began?: DecisionStart
  known: string
}

/** The swarm hub: the team, and lending its members' terminals to tasks. */
export interface TaskHost {
  /** The original CLI may still be working on this exact lease. */
  unresolved?(task: SwarmTask): boolean
  held?(swarm: Swarm): boolean
  /**
   * Why a decision about this task has to wait for messages to the Lead. `room`: hand over the texts it lacks, in so many
   * characters, to the conversation that `began` the call.
   */
  waits?(swarm: Swarm, task: SwarmTask, what: string, room?: number, began?: DecisionStart): string | undefined
  /** Whether the conversation that made this decision still goes on. */
  goesOn?(swarm: Swarm, began: DecisionStart): boolean
  /** What the Lead read before this is no longer in its conversation. */
  leadSince?(swarm: Swarm): number
  /** The time as leadSince counts it. */
  leadNow?(): number
  checkpoint?(): void
  swarm(id: string): Swarm | undefined
  /** A task changed: tell the renderer and save. */
  changed(task: SwarmTask): void
  /** One digest for the coordinator. A later version of the same task replaces a digest that still waits for delivery. */
  report(swarm: Swarm, text: string, task: Pick<SwarmTask, 'id' | 'version'>): void
  /** Lends a member to a task when it is alive, idle and free; its chat messages wait meanwhile. Returns its pane. */
  acquire(swarm: Swarm, member: string, taskId: string, paneId: string): string | undefined
  /** Gives the member back to the chat; it is briefed again before its next message. */
  release(swarm: Swarm, member: string): void
  /** Restarts the lent member's CLI and resolves once it is ready again. */
  reset(paneId: string): Promise<void>
  /** Types a prompt into the lent member; turnEnd() then resolves when that turn ends. */
  send(paneId: string, text: string): void
  turnEnd(paneId: string, timeoutMs: number): Promise<TurnEnd>
  /** Stops the member's current turn (Ctrl+C). */
  interrupt(paneId: string): void
  /** The answer the last turn ended with. Empty when there is none that belongs to the prompt sent at `since`. */
  answer(paneId: string, since: number): Promise<string>
  /** Its token use so far (all its sessions); task usage is the difference over the task. */
  usage(paneId: string): SwarmMemberUsage | undefined
  /** Follows the session the CLI started on clearing: `marker` is a unique line of the prompt typed after it. */
  rebind(paneId: string, marker: string): void
}

export class TaskStop extends Error {}

/** What a reviewer found, when it is more than an approval. */
const findings = (t: SwarmTask): string => [t.review, t.unconfirmedReview].filter((r) => r && r.status !== 'unavailable' && !(r.status === 'valid' && r.approved))
  .map((r) => `[${r!.status}${r!.status === 'valid' ? ', not approved' : ''}${r!.revision ? `, ${r!.revision.slice(0, 12)}` : ''}] ${r!.notes}`).join('\n\n')

/** How much of a review a refusal carries. A longer one is read with inspect_task. */
const FINDINGS_CHARS = 6_000

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text)
/** A decision can stop right behind the merge. The merge stays, and the next decision is about the base. */
export const mergedNote = (t: SwarmTask): string => t.mergedCommit
  ? `\nThe work is merged as ${t.mergedCommit.slice(0, 12)} and is not merged again. Inspect the task once more before you decide.` : ''

const firstLine = (text: string): string => clip(text.split('\n').find((l) => l.trim())?.trim() ?? '', 300)

function strings(value: unknown, what: string): string[] {
  if (value === undefined || value === null) return []
  const list = Array.isArray(value) ? value : [value]
  const limit = what === 'files' ? TASK_LIMITS.files : TASK_LIMITS.items
  if (list.length > limit) throw new Error(`At most ${limit} ${what} per payload. Reference detailed context by path if needed.`)
  return list.map((v) => String(v ?? '').trim()).filter(Boolean).map((v) => {
    if (v.length > TASK_LIMITS.item) throw new Error(`Each of ${what} must be at most ${TASK_LIMITS.item} characters.`)
    return v
  })
}

const scopeKey = (path: string): string =>
  path.split(/[*?[{]/)[0].replaceAll('\\', '/').replace(/^(\.\/)+/, '').replace(/\/+$/, '').toLowerCase()

/** Whether two tasks may edit the same folder at once: both name their files and none of them overlap. */
export function separateFiles(a: SwarmTask, b: SwarmTask): boolean {
  if (!a.files.length || !b.files.length) return false
  const left = a.files.map(scopeKey)
  const right = b.files.map(scopeKey)
  if (left.includes('') || right.includes('')) return false
  return !left.some((x) => right.some((y) => x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`)))
}

/** Members that take tasks, builders first. */
export function taskWorkers(swarm: Swarm): SwarmMember[] {
  return TASK_ROLES.flatMap((role) => swarm.members.filter((m) => m.role === role))
}

/** The team's advisory reviewer; acceptance always belongs to Lead. */
export function taskReviewer(swarm: Swarm, implementer?: string, previous?: string): SwarmMember | undefined {
  const independent = swarm.members.filter((m) => m.name !== implementer && m.role !== 'coordinator')
  return independent.find((m) => m.name === previous) ?? independent.find((m) => m.role === 'reviewer')
}

export function workerPrompt(task: SwarmTask, swarm: Swarm, member: SwarmMember, cwd: string, isolated: boolean, marker: string): string {
  const lines = [
    marker,
    `You are ${member.name}, the ${member.role} of a WorkSpaceAgent swarm. The app cleared your conversation and lent you to ONE task; do it, then stop. Afterwards the app takes over and you return to the team.`,
    `The team's mission (context only): ${clip(swarm.mission.replace(/\s+/g, ' '), 600)}`,
    SWARM_MEMORY_HINT,
    `Prior findings: [[${taskNoteSlug(task.id)}]]. Contracts: [[${swarm.boardSlug}]].`,
    '',
    `TASK: ${task.title}`,
    task.spec,
    '',
    'DONE MEANS:',
    ...(task.acceptance.length ? task.acceptance.map((a) => `- ${a}`) : ['- The task above is implemented and works.']),
    ''
  ]
  lines.push(task.files.length ? `FILES YOU MAY CHANGE: ${task.files.join(', ')}` : 'Change only what the task needs.')
  if (task.checks.length) lines.push(`Checks the app will run in ${cwd}:\n${task.checks.map((c) => `  ${c}`).join('\n')}`)
  lines.push(
    '',
    isolated
      ? `WORK ONLY IN ${cwd}: a separate git worktree on its own branch, outside your terminal's folder. cd there for every command and edit files only under it. Leave the main workspace untouched; do not commit, merge, push or switch branches: the Lead decides whether to accept and merge your work.`
      : `You work in ${cwd}, the shared project folder; touch only the files of this task.`,
    '- Work alone: do not message teammates unless you are truly blocked. Then explain the blocker in your summary.',
    '- Read files in parts (search, then the lines you need); keep command output short; do not leave servers or watchers running.',
    '- The app saves your report. Use task_note for additional decisions, rationale or open questions worth keeping.',
    'When you are done, end with exactly this summary and nothing after it:',
    'RESULT: done (or blocked: why) - one line',
    'CHANGED: the files you changed',
    'CHECKED: the commands you ran and their results',
    'NOTES: limitations, unverified behaviour and remaining risks (say none only when verified)'
  )
  return lines.join('\n')
}

export function reviewPrompt(task: SwarmTask, swarm: Swarm, reviewer: SwarmMember, worktree: TaskWorktree | undefined,
  marker: string, revision: string, decision?: SwarmTaskDecision, diff?: string): string {
  const question = decision?.action === 'review' ? decision.reason : task.decisions?.filter((d) => d.action === 'review').at(-1)?.reason
  return [
    marker,
    `You are ${reviewer.name}, the reviewer of a WorkSpaceAgent swarm. The app cleared your conversation for ONE review: a teammate's change for the task below. Do not edit any file.`,
    `Mission board: memory note "${swarm.boardSlug}" (only if you need the contracts).`,
    SWARM_MEMORY_HINT,
    `Prior findings: [[${taskNoteSlug(task.id)}]]. The app saves your review there.`,
    '',
    `TASK: ${task.title}`,
    clip(task.spec, 2000) + (task.spec.length > 2000 ? ' (full spec in inspect_task)' : ''),
    `Review question: ${question ?? 'Does the change deliver the following requested behaviour within its file scope?'}`,
    ...(decision && decision.action !== 'review' ? [`Lead rationale: ${decision.reason}`] : []),
    '',
    'DONE MEANS:',
    ...(task.acceptance.length ? task.acceptance.map((a) => `- ${a}`) : ['- The task above is implemented and works.']),
    `Relevant paths: ${task.files.join(', ') || task.evidence?.changed || 'find the implementation from the task'}`,
    `Worker report (a claim to verify): ${task.summary ?? 'not available'}`,
    ...(decision?.evidence?.length ? [`Lead observations (${decision.revision ?? 'revision unspecified'}):\n${clip(decision.evidence.map((e) => `- ${e.criterion}: ${e.evidence}`).join('\n'), 1800)}`] : []),
    ...(decision?.limitations?.length ? [`Unverified: ${clip(decision.limitations.join('; '), 1000)}`] : []),
    `Inspect revision ${revision}. Automatic checks: ${task.checkResult ? `${task.checkResult.passed ? 'passed' : 'failed'} at ${task.checkResult.revision ?? 'unknown revision'}\n${clip(task.checkResult.output, 1500)}` : 'not run'}`,
    '',
    `See the change in ${worktree?.path ?? swarm.root} with \`git -C "${worktree?.path ?? swarm.root}" diff ${worktree?.baseCommit ?? 'HEAD'}\` and \`git -C "${worktree?.path ?? swarm.root}" status --short\` (new files); read only what you need around the changed lines.`,
    ...(diff ? [`Diff preview:\n${clip(diff, 3000)}`] : []),
    'Inspect the reported paths and exercise the affected behaviour when Git or a diff is unavailable.',
    '',
    'Put your verdict on the FIRST line, either:',
    'APPROVED',
    'or:',
    'CHANGES REQUIRED',
    'followed by evidence of what you inspected/tested. For each finding give severity, file/line, observed problem, evidence and recommendation. Separate actual defects, optional improvements and out-of-scope requests. The Lead arbitrates; do not instruct the builder or edit code. APPROVED is advisory, never task acceptance.'
  ].join('\n')
}

/** Tool failures and malformed/empty reviews are not code findings. */
export function parseVerdict(answer: string): SwarmTaskReview {
  const text = answer.trim()
  const lines = text.split('\n')
  const at = lines.findIndex((l) => /^[\s*\u2022\u25cf>#_-]*(APPROVED|CHANGES REQUIRED)\b/i.test(l))
  const notes = lines.slice(at + 1).join('\n').trim()
  const failure = /quota (?:exceeded|exhausted)|out of quota|rate.?limit(?:ed| exceeded)|usage limit|out of credits|insufficient credits|timed? out|tool (?:error|failed)|capacity exceeded|limit reached|hit your.*limit/i
  // Valid findings may discuss quota/rate-limit code; those words alone are not provider failures.
  // Below a verdict only the first line counts: findings may quote such an error from the log they inspected. So may a long
  // answer whose author forgot the verdict.
  if ((at === -1 && text.length < 1000 && failure.test(text)) || (at >= 0 && /^(?:API error|Error:\s*(?:429|quota|rate)|Quota (?:exceeded|exhausted)|Out of quota|Out of credits|Insufficient credits|Tool (?:error|failed)|(?:You|You've) (?:hit|reached)\b.*limit|Review timed? out)\b/i.test(notes)))
    return { status: 'unavailable', approved: false, notes: clip(text, 4000) }
  if (at === -1 || !notes || !/[a-zA-Z0-9]/.test(notes))
    return { status: 'invalid', approved: false, notes: text || 'The reviewer returned no evidence.' }
  return { status: 'valid', approved: /^[\s*\u2022\u25cf>#_-]*APPROVED\b/i.test(lines[at]), notes }
}

export function workerEvidence(answer: string, revision: string): NonNullable<SwarmTask['evidence']> {
  const normalized = answer.split('\n').map((line) => line.replace(/^[\s*\u2022\u25cf>#_-]+/, '').replace(/\*\*/g, '')).join('\n')
  const field = (name: string): string => new RegExp(`^${name}:\\s*(.*(?:\\n(?![A-Z]+:).*)*)`, 'mi').exec(normalized)?.[1]?.trim() ?? ''
  const changed = field('CHANGED'), checked = field('CHECKED'), limitations = field('NOTES')
  return { revision, changed, checked, limitations,
    complete: /^RESULT:\s*done\b/im.test(normalized) && !!changed && !!checked && !!limitations,
    report: answer }
}

/** The reason from a "RESULT: blocked …" line of the worker's summary; undefined when it reports done (or no RESULT line). */
export function workerBlocked(summary: string): string | undefined {
  const line = summary.split('\n').map((l) => l.replace(/^[\s*•●>#_-]+/, '')).find((l) => /^RESULT\s*:/i.test(l))
  if (!line || !/^RESULT\s*:\s*\**\s*blocked\b/i.test(line)) return undefined
  return clip(line.replace(/^RESULT\s*:\s*\**\s*blocked\b\**[\s:,.—-]*/i, '').trim() || 'no reason given', 300)
}

/** The failing commands and the end of their output. */
export function failureText(v: TaskVerification, max = 3000): string {
  const failed = v.results.filter((r) => r.exitCode !== 0)
  const parts = failed.map((r) => `$ ${r.command}  (exit ${r.exitCode ?? 'timeout'})\n${r.output.trim().split('\n').slice(-60).join('\n')}`)
  if (v.error) parts.push(v.error)
  const text = parts.join('\n\n') || 'The checks failed.'
  return text.length > max ? `…${text.slice(-max)}` : text
}

/** What a member used between two readings of its totals. */
function usageDelta(start: SwarmMemberUsage | undefined, now: SwarmMemberUsage | undefined): SwarmMemberUsage | undefined {
  if (!now) return undefined
  const base = start ?? { context: 0, requests: 0, input: 0, output: 0, usd: 0 }
  return {
    model: now.model,
    context: now.context,
    requests: Math.max(0, now.requests - base.requests),
    input: Math.max(0, now.input - base.input),
    output: Math.max(0, now.output - base.output),
    ...(now.usd !== undefined && base.usd !== undefined ? { usd: Math.max(0, now.usd - base.usd) } : {})
  }
}

function sumUsage(parts: SwarmMemberUsage[]): SwarmMemberUsage | undefined {
  if (!parts.length) return undefined
  const priced = parts.every((p) => p.usd !== undefined || p.requests === 0)
  return {
    model: parts[0].model,
    context: parts[0].context,
    requests: parts.reduce((n, p) => n + p.requests, 0),
    input: parts.reduce((n, p) => n + p.input, 0),
    output: parts.reduce((n, p) => n + p.output, 0),
    ...(priced ? { usd: parts.reduce((n, p) => n + (p.usd ?? 0), 0) } : {})
  }
}

export class SwarmTaskEngine {
  private tasks = new Map<string, SwarmTask>()
  /** Tasks whose run is in flight, and the member lent to each. */
  private active = new Map<string, string>()
  private runs = new Map<string, Promise<void>>()
  private verifications = new WeakMap<SwarmTask, { cwd: string; id: string }>()
  /** Usage per task: finished parts (earlier runs, finished reviews) and the start readings of members lent now. */
  private finished = new Map<string, SwarmMemberUsage[]>()
  private starts = new Map<string, Map<string, SwarmMemberUsage | undefined>>()
  /** Whether a workspace root got worktrees; without them tasks run one at a time. */
  private isolation = new Map<string, boolean>()

  constructor(private deps: TaskEngineDeps, private host: TaskHost, initial: SwarmTask[] = []) {
    for (const saved of initial) {
      const t = structuredClone(saved)
      t.version ??= 0
      // Old auto-DONE/APPROVED records did not carry Lead acceptance.
      if (t.status === 'done' && !t.accepted) {
        t.status = 'awaiting_lead'
        t.version++
        t.note = 'Legacy completion: Lead acceptance and versioned evidence required.'
      }
      if (t.review && !t.review.status) t.review = { ...t.review, status: 'invalid', approved: false, notes: `Legacy review without versioned evidence: ${t.review.notes}` }
      if (t.status === 'queued' && t.assignee && !t.assigneeId && !t.workerId) {
        t.status = 'awaiting_lead'
        t.note = 'Saved assignment has no pane ID. Lead must select a member with revise.'
        t.version++
      }
      if (ACTIVE.includes(t.status) || (t.status === 'queued' && t.workerId)) {
        t.assigneeId ??= t.workerId
        // Always the latest operation: an older interruption must not hide one during a merge. The reverse holds too:
        // work that may already be in the base stays a merge to settle, whatever was running since.
        const merging = t.status === 'merging' || (t.interruption?.phase === 'merging' && t.interruption.merge !== 'absent')
        // An interruption still on the task means its new prompt was never typed, so the sessions before it count as well.
        const earlier = interruptedPanes(t).filter((id) => id !== t.workerId && id !== t.reviewerId)
        t.interruption = { phase: merging ? 'merging' : t.status, workerId: t.workerId, reviewerId: t.reviewerId, ...(earlier.length ? { earlier } : {}) }
        t.note = 'Interrupted: the app closed while ' + (merging ? 'this task was being merged. Git state unknown. Inspect the base before deciding.'
          : (t.status === 'checking' ? 'its checks ran' : t.status === 'reviewing' ? 'it was reviewed' : 'a member worked on it') + '. Look at its files, then retry or decide.')
        t.status = merging ? 'awaiting_lead' : 'failed'
        delete t.workerId
        delete t.reviewerId
        t.version++
      }
      this.tasks.set(t.id, t)
    }
  }

  async reconcileMerges(check: (root: string, tree: TaskWorktree) => Promise<'integrated' | 'absent' | 'unknown'>): Promise<void> {
    for (const task of this.list()) {
      const state = task.interruption
      const swarm = this.host.swarm(task.swarmId)
      if (!swarm || state?.phase !== 'merging' || !task.worktree || task.status !== 'awaiting_lead') continue
      const merge = await check(swarm.root, task.worktree)
      if (this.tasks.get(task.id) !== task || task.interruption !== state || state.merge === merge) continue
      state.merge = merge
      task.note = merge === 'integrated'
        ? 'Integrated, not recorded. Lead must inspect the base and use record_integrated.'
        : merge === 'absent' ? 'Interrupted merge. Task commit absent from the base branch. Inspect before deciding.'
        : 'Interrupted merge. Git state unknown. Inspect the base before deciding.'
      this.host.changed(task)
    }
  }

  private guardRecovery(task: SwarmTask): void {
    if (task.interruption?.phase === 'merging' && task.interruption.merge !== 'absent')
      throw new Error('Inspect the base and use record_integrated. Do not dispatch or merge this task again.')
    if (task.interruption && this.host.unresolved?.(task))
      throw new Error('The original session is still busy or waiting for input. Check its terminal, then try again.')
  }

  list(swarmId?: string): SwarmTask[] {
    return [...this.tasks.values()].filter((t) => !swarmId || t.swarmId === swarmId).sort((a, b) => a.createdAt - b.createdAt)
  }

  get(taskId: string): SwarmTask | undefined {
    return this.tasks.get(taskId)
  }

  /** Read-only, traceable evidence. Fingerprints are supplied by runtime, not model guesses. */
  async inspect(swarm: Swarm, taskId?: string, integrated = false): Promise<SwarmInspection['evidence']> {
    if (!taskId) return { root: swarm.root, revision: await this.deps.snapshot(swarm.root) }
    const t = this.tasks.get(taskId)
    if (!t || t.swarmId !== swarm.id) throw new Error('No such task.')
    const version = t.version ?? 0
    const cwd = !integrated && t.interruption?.merge !== 'integrated' && !t.integrated && !t.accepted && t.worktree && !t.mergedCommit ? t.worktree.path : swarm.root
    const revision = await this.deps.snapshot(cwd)
    const detail = cwd !== swarm.root && t.worktree ? await this.deps.inspect?.(swarm.root, t.worktree) : undefined
    const diff = cwd === swarm.root ? await this.deps.rootDiff?.(cwd, t.files) : detail?.diff
    const after = await this.deps.snapshot(cwd)
    if (this.tasks.get(t.id) !== t || version !== t.version || revision !== after || (detail && detail.revision !== revision)) throw new Error('Task or code changed during inspection. Inspect again.')
    return { task: structuredClone(t), version, cwd, revision, diff,
      evidenceCurrent: t.evidence?.revision === revision, checksCurrent: t.checkResult?.revision === revision,
      reviewCurrent: t.review?.revision === revision, integrated }
  }

  /** The review findings the Lead has opened. After a restart it opens them once more. */
  private findingsRead = new Map<string, { key: string; at: number }>()

  /** The Lead has the review of this task as it is recorded here. */
  opened(task: SwarmTask): void {
    this.findingsRead.set(task.id, { key: findings(task), at: this.host.leadNow?.() ?? this.deps.now() })
  }

  /** The findings as far as the Lead has them in its conversation. */
  private knownFindings(swarm: Swarm, t: SwarmTask): string {
    const read = this.findingsRead.get(t.id), key = findings(t)
    return read?.key === key && read.at >= (this.host.leadSince?.(swarm) ?? 0) ? key : ''
  }

  /** Why accepting this task has to wait: findings the Lead had not opened when it decided, or messages about it. */
  private waits(swarm: Swarm, t: SwarmTask, what: string, show: boolean, { began, known }: Basis): string | undefined {
    const parts: string[] = []
    let room = REFUSAL_CHARS
    const key = findings(t)
    const fits = key.length <= FINDINGS_CHARS
    const opened = this.knownFindings(swarm, t) === key
    if (key && (!opened || known !== key)) {
      parts.push(opened ? `Not decided. You opened the review of this task only after you decided. Weigh it, then decide again.`
        : !show ? `Not decided. A review of this task arrived before ${what}. Open it with inspect_task.`
        : fits ? `Not decided. You have not opened the review of this task:\n${key}\nWeigh it, then decide again.`
        : `Not decided. You have not read all of the review of this task (${key.length} characters). Open it with inspect_task, every part, weigh it, then decide again.`)
      room -= parts[0].length + 2
    }
    // This fails when it cannot save that the Lead has the texts. Then the answer carries none, the findings neither.
    const messages = this.host.waits?.(swarm, t, what, show ? room : undefined, began)
    if (messages) parts.push(messages)
    if (show && key && fits && (!began || this.host.goesOn?.(swarm, began) !== false)) this.opened(t)
    return parts.join('\n\n') || undefined
  }

  /** Lead owns every semantic transition; concurrent decisions/results cannot overwrite its replacement object. */
  async decide(swarm: Swarm, by: string, input: SwarmTaskDecision, began?: DecisionStart): Promise<SwarmTask> {
    const old = this.tasks.get(input.id)
    if (!old || old.swarmId !== swarm.id) throw new Error('No such task.')
    if (swarm.status !== 'running') throw new Error('Resume the swarm first.')
    if (!Number.isInteger(input.expected_version) || input.expected_version !== (old.version ?? 0)) throw new Error('Stale task version. Inspect again before deciding.')
    if (typeof input.reason !== 'string' || !input.reason.trim()) throw new Error('A decision needs a reason and its impact on the requirements.')
    if (!['accept', 'record_integrated', 'revise', 'review', 'verify', 'cancel'].includes(input.action)) throw new Error('Unknown task decision.')
    if (old.status === 'merging') throw new Error('Integration is in progress. Wait for its result.')
    const basis: Basis = { began, known: this.knownFindings(swarm, old) }
    if (input.action === 'cancel') {
      if (old.status === 'done') throw new Error('This task already records accepted integrated work. Revise it for further changes; record scope deferrals in product quality.')
      this.set(old, { decisions: [...(old.decisions ?? []), { action: 'cancel', by, at: this.deps.now(), reason: input.reason }] })
      this.cancel(old.id, input.reason)
      return this.tasks.get(old.id)!
    }
    if (input.action === 'revise' || input.action === 'accept' || input.action === 'review') this.guardRecovery(old)
    const member = input.assignee ? swarm.members.find((m) => m.name.toLowerCase() === input.assignee!.toLowerCase() && m.role !== 'coordinator') : undefined
    if (input.assignee && !member) throw new Error('Select a teammate assignee; Lead implements directly and records integrated evidence.')
    const acceptance = input.acceptance === undefined ? old.acceptance : strings(input.acceptance, 'acceptance criteria')
    const limitations = strings(input.limitations, 'limitations')
    const accepting = input.action === 'accept' || input.action === 'record_integrated'
    if (input.action !== 'revise' && old.acceptance.some((criterion) => !acceptance.includes(criterion)))
      throw new Error('Revise changed requirements before deciding; retain every existing acceptance criterion.')
    if (input.action === 'accept' && old.status !== 'awaiting_lead') throw new Error('accept requires awaiting_lead; use record_integrated for work integrated outside the runner.')
    if (accepting) {
      if (!input.revision?.trim()) throw new Error('Inspect the code and supply its exact revision.')
      if (old.dependsOn.some((id) => this.tasks.get(id)?.status !== 'done')) throw new Error('Wait for Lead acceptance of the prerequisite tasks.')
      if (!acceptance.length || !Array.isArray(input.evidence) || acceptance.some((c) => !input.evidence!.some((e) => e.criterion === c && typeof e.evidence === 'string' && e.evidence.trim()))) throw new Error('Supply observed evidence for every acceptance criterion.')
    }
    const reviewer = input.action === 'review' && member ? member : taskReviewer(swarm, old.assignee, old.reviewer)
    if (input.action === 'review' && (!reviewer || reviewer.name === old.assignee)) throw new Error('Select an independent reviewer for this task.')
    if (input.action === 'verify' && !old.checks.length) throw new Error('No automatic checks configured; Lead may verify directly and record evidence.')
    if (input.action !== 'record_integrated' && (this.active.has(old.id) || ACTIVE.includes(old.status))) throw new Error('Execution is still running. Cancel it first or record integrated work to supersede it.')
    const wasIntegrated = !!old.integrated || !!old.accepted || !!old.mergedCommit
    const cwd = input.action === 'record_integrated' || wasIntegrated ? swarm.root : old.worktree?.path ?? swarm.root
    // Validate before interrupting a running worker or reserving a decision.
    if (accepting) {
      const revision = await this.deps.snapshot(cwd)
      // Stop leaves previously completed and failed tasks intact, including their versions.
      if (swarm.status !== 'running') throw new TaskStop('Swarm stopped.')
      if (revision !== input.revision) throw new Error('Code changed since inspection. Inspect and verify again.')
      const wait = this.waits(swarm, old, input.action === 'accept' ? 'this task is accepted' : 'this work is recorded as integrated', true, basis)
      if (wait) throw new Error(wait)
    }
    if (this.tasks.get(old.id) !== old || input.expected_version !== (old.version ?? 0)) throw new Error('Task changed while deciding. Inspect again.')
    const t = structuredClone(old)
    this.tasks.set(t.id, t)
    this.set(t, { status: 'awaiting_lead', acceptance, accepted: undefined,
      ...(input.action === 'review' ? { requestReview: true } : {}),
      ...(acceptance.some((criterion) => !old.acceptance.includes(criterion)) ? { review: undefined, unconfirmedReview: undefined } : {}),
      decisions: [...(t.decisions ?? []), { action: input.action, by, at: this.deps.now(), reason: input.reason, revision: input.revision, acceptance: [...acceptance], evidence: structuredClone(input.evidence), cwd, ...(old.review ? { review: structuredClone(old.review) } : {}),
        ...(old.unconfirmedReview ? { unconfirmedReview: structuredClone(old.unconfirmedReview) } : {}) }] })
    // Object replacement fences old async callbacks before interrupting their checks and PTYs.
    this.cancelCheck(old)
    for (const pane of [old.workerId, old.reviewerId]) if (pane) this.host.interrupt(pane)
    await this.runs.get(t.id)
    if (this.stopped(t)) throw new TaskStop('Decision superseded.')
    this.set(t, { workerId: undefined, reviewerId: undefined, note: undefined })
    if (input.action === 'revise') {
      if (member) { t.assignee = member.name; t.assigneeId = member.paneId; t.execution = 'delegated' }
      if (t.execution === 'lead') {
        this.set(t, { note: input.reason, review: undefined, unconfirmedReview: undefined, checkResult: undefined })
        await this.remember(t, swarm)
        return t
      }
      this.retry(t.id, input.reason)
      return this.tasks.get(t.id)!
    }
    // Reserve this task while verification/review/integration awaits external work.
    this.active.set(t.id, 'Lead decision')
    this.starts.set(t.id, new Map())
    const operation = (async (): Promise<void> => {
      try {
        if (input.action === 'review') {
          const review = await this.review(t, swarm, reviewer!, wasIntegrated ? undefined : t.worktree, input)
          if (this.stopped(t)) return
          // A follow-up without a confirmed verdict takes nothing away from the findings at hand, and its own words are kept beside them.
          const kept = review.status !== 'valid' && t.review?.status === 'valid'
          this.set(t, { ...(!kept ? { review, unconfirmedReview: undefined } : review.answered ? { unconfirmedReview: review } : {}),
            status: 'awaiting_lead', note: review.status === 'valid' ? 'Lead-requested review finished; inspect it and decide.'
              : review.answered ? `${reviewer!.name} answered, but it is not a confirmed verdict: ${firstLine(review.notes)} Read ${kept ? 'unconfirmedReview; the previous review is kept.' : 'its words in the review.'}`
                : `The requested review did not take place: ${firstLine(review.notes)}${kept ? ' The previous review is kept.' : ''}` })
          return
        } else if (input.action === 'verify') {
          await this.check(t, cwd)
        } else {
          // Re-run configured checks: a persisted pass/cache from another revision is never reused.
          const passed = !t.checks.length || await this.check(t, cwd)
          if (this.stopped(t)) return
          if (!passed) throw new Error('Configured checks failed; work remains available for Lead assessment.')
          const revision = await this.deps.snapshot(cwd)
          if (this.stopped(t)) return
          if (revision !== input.revision) throw new Error('Code changed after the Lead inspection. Inspect again.')
          if (t.checks.length && t.checkResult?.revision !== input.revision) throw new Error('Check results do not match the inspected revision. Verify again.')
          if (t.requestReview && (t.review?.status !== 'valid' || t.review.revision !== input.revision)) {
            if (!reviewer) throw new Error('Requested review is pending. Assign an independent teammate with decide_task(review).')
            // Direct/manual work first reaches the runner here. Return findings to Lead before accepting.
            const review = await this.review(t, swarm, reviewer, cwd === swarm.root ? undefined : t.worktree, input)
            if (!this.stopped(t)) this.set(t, { review, unconfirmedReview: undefined, status: 'awaiting_lead', note: 'Inspect the requested review and decide on the current revision.' })
            return
          }
          // The checks can take minutes. What arrived meanwhile counts as much as what was there before.
          const late = (what: string): void => {
            const wait = this.waits(swarm, t, what, false, basis)
            if (wait) throw new Error(wait + mergedNote(t))
          }
          late('integration')
          this.set(t, { status: 'merging' })
          this.host.checkpoint?.()
          if (this.stopped(t)) return
          if (input.action === 'accept' && t.worktree && !wasIntegrated) {
            const merged = await this.mergeWhenPossible(t, swarm.root, t.worktree, input.revision!, basis)
            this.set(t, { mergedCommit: merged.mergedCommit, worktree: { ...t.worktree, ...merged } })
          }
          if (this.stopped(t)) return
          const integratedRevision = await this.deps.snapshot(swarm.root)
          if (this.stopped(t)) return
          if (cwd === swarm.root && integratedRevision !== input.revision) throw new Error('Integrated root changed during acceptance. Inspect and verify again.')
          late('the record')
          // Acceptance is historical evidence at these precise snapshots, never a claim about later code.
          this.set(t, { status: 'done', acceptedThrough: swarm.lastSeq ?? 0, note: undefined, interruption: undefined, integrated: { revision: integratedRevision, method: input.action === 'record_integrated' ? 'lead' : t.integrated?.method ?? 'runner' }, accepted: { by, at: this.deps.now(), revision: input.revision!, integratedRevision,
            evidence: structuredClone(input.evidence!), limitations } })
        }
        if (!this.stopped(t) && t.status !== 'done') this.set(t, { status: 'awaiting_lead', note: 'Lead-requested verification finished; inspect evidence and decide.' })
      } catch (error) {
        if (!this.stopped(t)) this.set(t, { status: 'awaiting_lead', note: error instanceof Error ? error.message : String(error) })
      } finally {
        // Git may have finished after Stop. Keep its evidence without accepting or retrying.
        if (t.status === 'merging' && this.stopped(t)) {
          this.set(t, { status: 'awaiting_lead', accepted: undefined,
            interruption: { phase: 'merging', merge: t.mergedCommit ? 'integrated' : 'unknown' },
            note: 'Swarm stopped during integration. Inspect Git before deciding.' })
        }
        await this.remember(t, swarm)
        this.active.delete(t.id)
        this.runs.delete(t.id)
        this.starts.delete(t.id)
        // The calling Lead receives this decision and its evidence as the tool result.
        this.pump()
      }
    })()
    this.runs.set(t.id, operation)
    await operation
    return this.tasks.get(t.id)!
  }

  /** The task a member is lent to now, if any. */
  taskOf(swarmId: string, member: string): SwarmTask | undefined {
    return this.list(swarmId).find((t) => this.active.get(t.id) === member || (t.reviewer === member && t.status === 'reviewing'))
  }

  /** Validates every task first, so a bad one creates none. Returns the new tasks, queued. */
  create(swarm: Swarm, from: string, inputs: unknown): SwarmTask[] {
    if (swarm.status !== 'running') throw new Error('This swarm is not running.')
    const lead = swarm.members.find((m) => m.role === 'coordinator')
    if (!lead) throw new Error('This team needs a Lead to own and accept tasks.')
    const workers = taskWorkers(swarm)
    const list = Array.isArray(inputs) ? (inputs as Partial<SwarmTaskInput>[]) : []
    if (list.length === 0) throw new Error('Pass `tasks`: a list of { title, spec, acceptance?, files?, checks?, depends_on?, assignee? }.')
    if (list.length > TASK_LIMITS.perCall) throw new Error(`At most ${TASK_LIMITS.perCall} tasks per call.`)
    const now = this.deps.now()
    const fresh = list.map((input, i): SwarmTask & { wants: string[] } => {
      const title = String(input?.title ?? '').trim()
      const spec = String(input?.spec ?? '').trim()
      if (!title || title.length > TASK_LIMITS.title) throw new Error(`Task ${i + 1}: a title of 1-${TASK_LIMITS.title} characters is required.`)
      if (!spec || spec.length > TASK_LIMITS.spec) throw new Error(`Task "${title}": a spec of 1-${TASK_LIMITS.spec} characters is required. Reference larger context by path.`)
      const files = strings(input.files, 'files')
      const wanted = String(input.assignee ?? '').trim()
      const assignee = wanted ? swarm.members.find((m) => m.name.toLowerCase() === wanted.toLowerCase()) : undefined
      if (wanted && !assignee) throw new Error(`Task "${title}": assignee must name a teammate.`)
      const execution = input.execution ?? (assignee && assignee !== lead ? 'delegated' : 'lead')
      if (!['delegated', 'lead'].includes(execution)) throw new Error('execution must be delegated or lead.')
      if (assignee && ((execution === 'lead') !== (assignee === lead))) throw new Error(`Task "${title}": execution conflicts with the named assignee.`)
      if (execution === 'delegated' && !workers.length && !assignee) throw new Error('No worker available. Lead can implement directly with execution=lead.')
      if (input.requestReview !== undefined && typeof input.requestReview !== 'boolean') throw new Error('requestReview must be a boolean.')
      if (input.checkRetries !== undefined && (!Number.isInteger(input.checkRetries) || input.checkRetries < 0 || input.checkRetries > 2)) throw new Error('checkRetries must be 0, 1 or 2.')
      const owner = execution === 'lead' ? lead : assignee
      return {
        id: `t${randomUUID().slice(0, 8)}`, swarmId: swarm.id, title, spec,
        acceptance: strings(input.acceptance, 'acceptance criteria'), files, checks: strings(input.checks, 'checks'),
        dependsOn: [], wants: strings(input.depends_on, 'depends_on'),
        ...(owner ? { assignee: owner.name, assigneeId: owner.paneId, agent: owner.agent, model: owner.model || undefined } : { agent: workers[0].agent }),
        execution, requestReview: input.requestReview ?? false, status: execution === 'lead' ? 'awaiting_lead' : 'queued', version: 0, checkRetries: input.checkRetries ?? 0, createdBy: from, createdAt: now + i, updatedAt: now, attempts: 0
      }
    })
    const all = [...this.list(swarm.id), ...fresh]
    const find = (ref: string): SwarmTask | undefined =>
      all.find((t) => t.id === ref) ?? all.find((t) => t.title.toLowerCase() === ref.toLowerCase())
    for (const t of fresh) {
      t.dependsOn = [...new Set(t.wants.map((ref) => {
        const hit = find(ref)
        if (!hit) throw new Error(`Task "${t.title}" depends on "${ref}", which is no task of this swarm.`)
        if (hit.id === t.id) throw new Error(`Task "${t.title}" cannot depend on itself.`)
        return hit.id
      }))]
    }
    // New tasks can only point at each other in a cycle; old ones cannot point at new ones.
    const byId = new Map(fresh.map((t) => [t.id, t]))
    const visit = (t: SwarmTask, path: Set<string>): void => {
      if (path.has(t.id)) throw new Error(`Tasks depend on each other in a circle ("${t.title}").`)
      path.add(t.id)
      for (const d of t.dependsOn) { const next = byId.get(d); if (next) visit(next, path) }
      path.delete(t.id)
    }
    for (const t of fresh) visit(t, new Set())
    const created = fresh.map(({ wants: _wants, ...t }) => t)
    for (const t of created) {
      this.tasks.set(t.id, t)
      this.host.changed(t)
    }
    this.pump()
    return created
  }

  /** Stops a queued or running task: the lent members' turns are interrupted and they return to the chat. */
  cancel(taskId: string, note = 'Cancelled.'): void {
    const t = this.tasks.get(taskId)
    if (!t || (t.status !== 'queued' && t.status !== 'failed' && t.status !== 'awaiting_lead' && !ACTIVE.includes(t.status))) return
    if (t.status === 'merging') throw new Error('Integration is already in progress; wait for its result before changing the decision.')
    this.set(t, { status: 'cancelled', note })
    this.cancelCheck(t)
    for (const pane of [t.workerId, t.reviewerId]) if (pane) this.host.interrupt(pane)
    if (!this.active.has(t.id)) {
      const swarm = this.host.swarm(t.swarmId)
      if (swarm && this.deps.remember) {
        void this.remember(t, swarm).then(() => {
          if (this.tasks.get(t.id) === t && t.status === 'cancelled') this.settled(t)
        })
      } else this.settled(t)
    }
  }

  /** Runs a failed or cancelled task again, in its existing worktree. */
  retry(taskId: string, note?: string): void {
    const t = this.tasks.get(taskId)
    if (!t) throw new Error('No such task.')
    if (!['failed', 'cancelled', 'awaiting_lead'].includes(t.status)) throw new Error('Only a failed, cancelled or awaiting_lead task can be retried.')
    this.guardRecovery(t)
    if (t.assignee && !t.assigneeId) throw new Error('Unknown assignment. Lead must select a member with revise.')
    // A cancelled run can still be unwinding an awaited check; keep it separate from this retry.
    if (t.execution === 'lead') throw new Error('Lead-owned work stays in the Lead context; use record_integrated or revise with a worker assignee.')
    // The interruption stays until the new prompt is typed: the original session can come back to life before that.
    const next = structuredClone(t)
    if (t.integrated || t.mergedCommit) {
      next.checkoutId = `${t.id}-v${(t.version ?? 0) + 1}`
      delete next.worktree
      delete next.mergedCommit
      delete next.integrated
    }
    if (note?.trim()) next.spec += `\n\nCoordinator note for this retry: ${note.trim()}`
    this.tasks.set(taskId, next)
    this.set(next, { status: 'queued', note: undefined, attempts: 0, workerId: undefined, reviewerId: undefined, accepted: undefined, evidence: undefined, review: undefined, unconfirmedReview: undefined, checkResult: undefined })
    this.pump()
  }

  /** The swarm stopped: queued and running tasks are cancelled. */
  stopSwarm(swarmId: string): void {
    for (const t of this.list(swarmId)) if (t.status !== 'merging' && t.status !== 'failed') this.cancel(t.id, 'Cancelled: the swarm was stopped.')
  }

  removeSwarm(swarmId: string): void {
    if (this.list(swarmId).some((t) => t.status === 'merging')) throw new Error('Wait for the in-progress integration result before removing its history.')
    for (const t of this.list(swarmId)) {
      this.tasks.delete(t.id)
      this.finished.delete(t.id)
      this.starts.delete(t.id)
    }
  }

  /** Pulls the latest usage of the members lent to running tasks into those tasks. */
  refreshUsage(): void {
    for (const [taskId, starts] of this.starts) {
      const t = this.tasks.get(taskId)
      if (!t) continue
      const usage = this.usageOf(taskId, starts)
      if (usage && (usage.requests !== t.usage?.requests || usage.output !== t.usage?.output)) this.set(t, { usage })
    }
  }

  /** Starts what can start: running swarm, not paused, prerequisites merged, a free builder or frontend member. */
  pump(): void {
    const bySwarm = new Map<string, SwarmTask[]>()
    for (const t of this.list()) if (t.status === 'queued') bySwarm.set(t.swarmId, [...(bySwarm.get(t.swarmId) ?? []), t])
    for (const [swarmId, queued] of bySwarm) {
      const swarm = this.host.swarm(swarmId)
      if (!swarm || swarm.status !== 'running' || swarm.paused) continue
      if (this.host.held?.(swarm)) {
        for (const t of queued) if (t.note !== HELD) this.set(t, { note: HELD })
        continue
      }
      // Until a first task has shown that this workspace gets worktrees, tasks share its folder.
      const shared = this.isolation.get(swarm.root) !== true
      for (const t of queued) {
        if (this.list(swarmId).filter((x) => this.active.has(x.id)).length >= (swarm.quality?.maxParallel ?? Infinity)) break
        if (this.active.has(t.id)) continue
        if (this.host.unresolved?.(t)) {
          if (t.note !== BUSY) this.set(t, { note: BUSY })
          continue
        }
        const stuck = this.blockedBy(t)
        if (stuck !== undefined) {
          const note = `Waiting on ${stuck}: prerequisite did not finish.`
          if (t.note !== note) this.set(t, { note })
          continue
        }
        if (t.dependsOn.some((id) => this.tasks.get(id)?.status !== 'done')) continue
        // In a shared folder, tasks run side by side only when their declared files do not overlap.
        const clash = shared ? this.list(swarmId).find((x) => x.id !== t.id && this.active.has(x.id) && !separateFiles(x, t)) : undefined
        if (clash) {
          const note = t.files.length && clash.files.length
            ? `Waiting for ${clash.title}: it changes the same files and there are no worktrees here.`
            : `Waiting for ${clash.title}: without worktrees, tasks run together only when each lists its files.`
          if (t.note !== note) this.set(t, { note })
          continue
        }
        const busy = new Set(this.active.values())
        const candidates = (t.assigneeId ? swarm.members.filter((m) => m.paneId === t.assigneeId && m.role !== 'coordinator') : taskWorkers(swarm)).filter((m) => !busy.has(m.name))
        for (const member of candidates) {
          const pane = this.host.acquire(swarm, member.name, t.id, member.paneId)
          if (!pane) continue
          this.start(t, swarm, member, pane)
          break
        }
        if (!this.active.has(t.id)) {
          const note = t.assignee ? `Waiting for ${t.assignee} to be free.` : 'Waiting for a free builder or frontend member.'
          if (t.note !== note) this.set(t, { note })
        }
      }
    }
  }

  /** The id of a failed, cancelled or deleted prerequisite, including transitive dependencies. */
  private blockedBy(t: SwarmTask, seen = new Set<string>()): string | undefined {
    seen.add(t.id)
    for (const id of t.dependsOn) {
      const p = this.tasks.get(id)
      if (!p || p.swarmId !== t.swarmId || p.status === 'failed' || p.status === 'cancelled') return id
      if (p.status === 'queued' && !seen.has(p.id)) {
        const deeper = this.blockedBy(p, seen)
        if (deeper !== undefined) return deeper
      }
    }
    return undefined
  }

  private start(t: SwarmTask, swarm: Swarm, member: SwarmMember, pane: string): void {
    this.active.set(t.id, member.name)
    // A retry after a restart starts from what the task had used before.
    if (!this.finished.has(t.id) && t.usage) this.finished.set(t.id, [t.usage])
    this.starts.set(t.id, new Map([[pane, this.host.usage(pane)]]))
    this.set(t, { assignee: member.name, assigneeId: pane, agent: member.agent, model: member.model || undefined, workerId: pane })
    const run = this.run(t, swarm, member, pane)
      .catch((error: unknown) => {
        if (this.stopped(t)) return
        this.set(t, { status: 'failed', note: error instanceof Error ? error.message : String(error) })
      })
      .finally(async () => {
        await this.remember(t, swarm)
        this.closePart(t.id, pane)
        this.host.release(swarm, member.name)
        this.active.delete(t.id)
        this.starts.delete(t.id)
        if (this.tasks.get(t.id) === t) this.set(t, { workerId: undefined, reviewerId: undefined })
        this.runs.delete(t.id)
        if (this.tasks.get(t.id) === t) this.settled(t)
        this.pump()
      })
    this.runs.set(t.id, run)
  }

  private async run(t: SwarmTask, swarm: Swarm, member: SwarmMember, pane: string): Promise<void> {
    this.set(t, { status: 'running', attempts: 0, note: 'Preparing its checkout…' })
    const existing = t.worktree && !t.worktree.mergedCommit ? t.worktree : undefined
    const worktree = await this.deps.prepare(swarm.root, t.checkoutId ?? t.id, existing)
    const known = this.isolation.get(swarm.root)
    this.isolation.set(swarm.root, !!worktree)
    // Worktrees now proven: tasks held back for the shared folder can start.
    if (worktree && known !== true) queueMicrotask(() => this.pump())
    if (this.stopped(t)) return
    const cwd = worktree?.path ?? swarm.root
    this.set(t, { worktree, note: `Waiting for ${member.name}'s CLI to start; answer any prompt in its terminal` })
    // Keep the previous run's findings before clearing its report or the member's conversation.
    await this.remember(t, swarm)
    if (this.stopped(t)) return
    if (t.memoryError) throw new TaskStop(`Cannot hand off task memory before resetting ${member.name}: ${t.memoryError}`)
    this.set(t, { summary: undefined, evidence: undefined, review: undefined, unconfirmedReview: undefined, checkResult: undefined })
    await this.host.reset(pane)
    if (this.stopped(t)) return
    if (t.interruption && this.host.unresolved?.(t))
      throw new TaskStop('Not sent: the original session is at work again or waiting for input. Check its terminal, then retry.')
    const marker = `[swarm task ${t.id} · ${this.deps.now()}]`
    this.set(t, { note: undefined, interruption: undefined })
    let sentAt = this.deps.now()
    this.host.send(pane, workerPrompt(t, swarm, member, cwd, !!worktree, marker))
    this.host.rebind(pane, marker)
    let feedback: string | undefined
    for (;;) {
      this.set(t, { status: 'running', attempts: t.attempts + 1 })
      if (feedback) {
        sentAt = this.deps.now()
        this.host.send(pane, feedback)
      }
      const end = await this.waitTurn(t, pane, member.name)
      if (this.stopped(t)) return
      if (end === 'unsent') throw new TaskStop(`Not sent: ${member.name}'s terminal did not take the task. Check its input, then retry.`)
      if (end !== 'idle') throw new TaskStop(end === 'exited' ? `${member.name}'s CLI exited before finishing.` : `${member.name} did not finish within an hour.`)
      const answer = await this.host.answer(pane, sentAt)
      if (this.stopped(t)) return
      // Without a report there is nothing to check or review; the checkout may be half done.
      if (!answer.trim()) throw new TaskStop(`${member.name}'s turn ended without a report. Inspect its terminal and checkout, then retry or revise.`)
      const revision = await this.deps.snapshot(cwd)
      if (this.stopped(t)) return
      this.set(t, { summary: clip(answer, 2000), evidence: workerEvidence(answer, revision) })
      await this.remember(t, swarm)
      if (this.stopped(t)) return
      const blocked = workerBlocked(answer)
      if (blocked !== undefined) throw new TaskStop(`${member.name} is blocked: ${blocked}`)
      if (worktree) {
        const strays = await this.deps.rootChanges(swarm.root)
        if (this.stopped(t)) return
        if (strays.length) {
          // Never tell a worker to reset pre-existing user changes or move another task's work.
          this.set(t, { note: `Shared workspace has changes (${strays.slice(0, 5).join(', ')}). Lead must inspect ownership before integrating.` })
        }
      }
      if (t.checks.length) {
        const v = await this.check(t, cwd)
        if (this.stopped(t)) return
        if (!v && t.attempts <= (t.checkRetries ?? 0)) {
          feedback = `[swarm task ${t.id} · checks failed, round ${t.attempts} · ${this.deps.now()}]\nThe delegated checks failed:\n${t.checkResult?.output}\nFix the cause within the existing scope; report RESULT / CHANGED / CHECKED / NOTES.`
          continue
        }
      }
      // Findings never automatically become builder instructions, including failed/empty reviews.
      if (t.requestReview && (!t.checkResult || t.checkResult.passed)) {
        const reviewer = taskReviewer(swarm, member.name, t.reviewer)
        const review: SwarmTaskReview = reviewer ? await this.review(t, swarm, reviewer, worktree)
          : { status: 'unavailable', approved: false, notes: 'No independent reviewer is available for the requested review.' }
        if (this.stopped(t)) return
        this.set(t, { review })
        if (t.review?.status === 'unavailable') this.set(t, { note: `Worker finished, but the requested review did not take place: ${t.review.notes}` })
      }
      this.set(t, { status: 'awaiting_lead', note: t.note ?? 'Execution finished; Lead must inspect evidence and decide.' })
      return
    }
  }

  private cancelCheck(t: SwarmTask): void {
    const run = this.verifications.get(t)
    if (run) this.deps.cancelVerification?.(run.cwd, run.id)
  }

  private async check(t: SwarmTask, cwd: string): Promise<boolean> {
    if (this.stopped(t)) return false
    this.set(t, { status: 'checking' })
    // In the shared folder only the task's own files void its checks; teammates may be editing the rest.
    const shared = t.files.length && !(t.worktree && cwd === t.worktree.path)
    // A retry or another task can verify the same checkout. Cancel only this invocation.
    const id = randomUUID()
    this.verifications.set(t, { cwd, id })
    let v: TaskVerification
    try {
      v = await this.deps.verify(cwd, t.checks, shared ? t.files : undefined, id)
    } finally {
      this.verifications.delete(t)
    }
    if (this.stopped(t)) return false
    const complete = v.results.length === t.checks.length && v.results.every((r, i) => r.command === t.checks[i] && r.exitCode === 0)
    const passed = v.status === 'passed' && complete
    const commands = v.results.map((r) => `$ ${r.command} (exit ${r.exitCode ?? 'timeout'}, ${r.durationMs}ms)`).join('\n')
    const error = v.status !== 'passed' ? failureText(v) : complete ? '' : 'Missing successful results for the configured check commands.'
    this.set(t, { checkResult: { passed, output: [commands, error].filter(Boolean).join('\n'), revision: v.revision } })
    return passed
  }

  /** Borrows the reviewer (waiting while it is busy), clears it, asks for one verdict, gives it back. */
  private async review(t: SwarmTask, swarm: Swarm, reviewer: SwarmMember, worktree?: TaskWorktree, decision?: SwarmTaskDecision): Promise<SwarmTaskReview> {
    this.set(t, { status: 'reviewing', reviewer: reviewer.name, note: `Waiting for ${reviewer.name} to be free.` })
    let pane: string | undefined
    const started = this.deps.now()
    while (!(pane = this.host.acquire(swarm, reviewer.name, t.id, reviewer.paneId))) {
      await this.deps.sleep(REVIEWER_WAIT_MS)
      if (this.stopped(t)) throw new TaskStop('Cancelled.')
      if (this.deps.now() - started >= 10 * 60_000) return { status: 'unavailable', approved: false, notes: `${reviewer.name} was unavailable for review. Lead can choose another verification method.` }
    }
    let revision: string | undefined
    let outcome: SwarmTaskReview | undefined
    this.starts.get(t.id)?.set(pane, this.host.usage(pane))
    this.set(t, { reviewerId: pane, note: `Waiting for ${reviewer.name}'s CLI to start; answer any prompt in its terminal` })
    try {
      await this.remember(t, swarm)
      if (this.stopped(t)) throw new TaskStop('Cancelled.')
      if (t.memoryError) throw new Error(`Cannot hand off memory before review: ${t.memoryError}`)
      revision = await this.deps.snapshot(worktree?.path ?? swarm.root)
      if (this.stopped(t)) throw new TaskStop('Cancelled.')
      const detail = worktree ? await this.deps.inspect?.(swarm.root, worktree) : undefined
      const diff = worktree ? detail?.diff : await this.deps.rootDiff?.(swarm.root, t.files)
      if (this.stopped(t)) throw new TaskStop('Cancelled.')
      if (detail && detail.revision !== revision) return outcome = { status: 'invalid', approved: false, notes: 'Code changed while preparing the review diff.', revision }
      await this.host.reset(pane)
      if (this.stopped(t)) throw new TaskStop('Cancelled.')
      const marker = `[swarm review ${t.id} · ${this.deps.now()}]`
      this.set(t, { note: undefined })
      const sentAt = this.deps.now()
      this.host.send(pane, reviewPrompt(t, swarm, reviewer, worktree, marker, revision, decision, diff))
      this.host.rebind(pane, marker)
      const end = await this.waitTurn(t, pane, reviewer.name)
      if (this.stopped(t)) throw new TaskStop('Cancelled.')
      if (end !== 'idle') return outcome = { status: 'unavailable', approved: false, revision, notes: end === 'unsent'
        ? `Not sent: ${reviewer.name}'s terminal did not take the review request. Check its input.` : `${reviewer.name} review ended: ${end}.` }
      const answer = await this.host.answer(pane, sentAt)
      if (this.stopped(t)) throw new TaskStop('Cancelled.')
      // A reviewer that said nothing is not a reviewer that answered in the wrong format.
      if (!answer.trim()) return outcome = { status: 'unavailable', approved: false, notes: `${reviewer.name}'s turn ended without a verdict.`, revision }
      const verdict = parseVerdict(answer)
      // The reviewer's words are evidence even when they cannot count as a verdict on this revision.
      const unproven = (why: string): SwarmTaskReview => ({ status: 'invalid', approved: false, notes: `${why}\n\n${answer.trim()}`, revision, answered: true })
      let current: string
      try { current = await this.deps.snapshot(worktree?.path ?? swarm.root) }
      catch (error) { return outcome = unproven(`The reviewed code could not be read again (${error instanceof Error ? error.message : String(error)}); its revision is not confirmed.`) }
      if (this.stopped(t)) throw new TaskStop('Cancelled.')
      if (revision !== current) return outcome = unproven('Code changed during review; findings require a new inspection.')
      return outcome = { ...verdict, revision, ...(verdict.status === 'invalid' ? { answered: true as const } : {}) }
    } catch (error) {
      return outcome = { status: 'unavailable', approved: false, notes: error instanceof Error ? error.message : String(error), revision }
    } finally {
      if (!this.stopped(t)) await this.remember(t, swarm, outcome ? { review: outcome } : {})
      this.closePart(t.id, pane)
      this.host.release(swarm, reviewer.name)
      if (this.tasks.get(t.id) === t) this.set(t, { reviewerId: undefined })
    }
  }

  /** Waits out approval prompts and terminals that need a look; the user handles both in the member's terminal. */
  private async waitTurn(t: SwarmTask, pane: string, name: string): Promise<TurnEnd> {
    for (;;) {
      const end = await this.host.turnEnd(pane, TURN_TIMEOUT_MS)
      if ((end !== 'waiting' && end !== 'check' && end !== 'limit') || this.stopped(t)) {
        if (t.note && ONGOING.test(t.note)) this.set(t, { note: undefined })
        return end
      }
      const note = end === 'limit' ? `${name} reached its usage limit. The task goes on when its CLI does.`
        : end === 'waiting' ? 'Waiting for approval in its terminal.'
        : `Not confirmed: ${name} shows no sign of this prompt. Open its terminal and check the input. The app will not repeat it.`
      if (t.note !== note) this.set(t, { note })
    }
  }

  /** A busy or dirty workspace is waited out for a while; a conflict fails the task with git's message. */
  private async mergeWhenPossible(t: SwarmTask, root: string, worktree: TaskWorktree, revision: string, basis: Basis): Promise<MergeResult> {
    const started = this.deps.now()
    let late: string | undefined
    for (;;) {
      try {
        if (this.stopped(t)) throw new TaskStop('Superseded.')
        const swarm = this.host.swarm(t.swarmId)!
        const wait = (): string | undefined => this.waits(swarm, t, 'the merge', false, basis)
        late = wait()
        if (late) throw new TaskStop(late)
        const merged = await this.deps.merge(root, worktree, t.title, revision, t.checks, () => !this.stopped(t) && !(late = wait()))
        if (t.note && !this.stopped(t)) this.set(t, { note: undefined })
        return merged
      } catch (error) {
        if (this.stopped(t)) throw new TaskStop('Cancelled.')
        if (late) throw new TaskStop(late)
        const message = error instanceof Error ? error.message : String(error)
        const transient = /local changes|another task is being merged|checks are still running|switch the workspace back/i.test(message)
        if (!transient || this.deps.now() - started >= MERGE_GIVE_UP_MS) throw new TaskStop(`Merge failed: ${message}`)
        this.set(t, { note: `Waiting to merge: ${firstLine(message)}` })
        await this.deps.sleep(MERGE_RETRY_MS)
        if (this.stopped(t)) throw new TaskStop('Cancelled.')
      }
    }
  }

  /** A run ended: note it for the digest, and send the digest once nothing of the swarm is running. */
  private settled(t: SwarmTask): void {
    const swarm = this.host.swarm(t.swarmId)
    // The swarm can stop while the note is written. The record keeps the evidence; nobody is left to report to.
    if (swarm?.status !== 'running' || this.tasks.get(t.id) !== t) return
    const memory = `\nTask memory: [[${taskNoteSlug(t.id)}]].${t.memoryError ? ` SAVE FAILED: ${t.memoryError}; the task record still contains execution evidence.` : ' Read findings and verify claims before reusing them.'}`
    // Notify Lead as soon as a decision is needed, even with blocked dependents or other running tasks.
    if (t.status === 'awaiting_lead' || t.status === 'failed') {
      this.host.report(swarm, `[Task result] ${t.id} \"${t.title}\": ${t.status}; version ${t.version}.\nWorker: ${t.evidence?.complete ? 'structured report' : 'missing evidence'}; checks: ${t.checkResult ? t.checkResult.passed ? 'passed' : 'failed' : 'not run'}; review: ${t.review?.status ?? 'not run'}${t.review?.status === 'valid' ? t.review.approved ? ' / advisory approval' : ' / findings' : ''}.\n${clip(t.note ?? t.summary ?? '', 600)}\nUse inspect_task for revision, paths and detailed evidence; decide_task to accept, revise, review, verify, cancel or record_integrated. No product acceptance is implied.${memory}`, t)
      return
    }
    this.host.report(swarm, `[Task decision] ${t.id} "${t.title}": ${t.status}; version ${t.version}. ${t.accepted ? `Lead accepted code snapshot ${t.accepted.revision}; integrated snapshot ${t.accepted.integratedRevision}.` : t.note ?? ''} Product integration/flow assessment remains the Lead responsibility.${memory}`, t)
  }

  private async remember(t: SwarmTask, swarm: Swarm, extra: Partial<SwarmTask> = {}): Promise<void> {
    if (!this.deps.remember || this.tasks.get(t.id) !== t) return
    try {
      await this.deps.remember(swarm, structuredClone({ ...t, ...extra }))
      if (this.tasks.get(t.id) === t && t.memoryError) this.set(t, { memoryError: undefined })
    } catch (error) {
      if (this.tasks.get(t.id) === t) this.set(t, { memoryError: clip(error instanceof Error ? error.message : String(error), 500) })
    }
  }

  private stopped(t: SwarmTask): boolean {
    return t.status === 'cancelled' || this.tasks.get(t.id) !== t || this.host.swarm(t.swarmId)?.status !== 'running'
  }

  /** The task's usage: earlier parts plus what each member lent to it now has used since it was lent. */
  private usageOf(taskId: string, starts: Map<string, SwarmMemberUsage | undefined>): SwarmMemberUsage | undefined {
    const live = [...starts].map(([pane, start]) => usageDelta(start, this.host.usage(pane))).filter((u): u is SwarmMemberUsage => !!u)
    return sumUsage([...(this.finished.get(taskId) ?? []), ...live])
  }

  /** A member's part of the task is over: keep what it used. */
  private closePart(taskId: string, pane: string): void {
    const starts = this.starts.get(taskId)
    if (!starts?.has(pane)) return
    const t = this.tasks.get(taskId)
    const part = usageDelta(starts.get(pane), this.host.usage(pane))
    starts.delete(pane)
    if (part) this.finished.set(taskId, [...(this.finished.get(taskId) ?? []), part])
    if (t) this.set(t, { usage: sumUsage([...(this.finished.get(taskId) ?? []), ...[...starts].map(([p, s]) => usageDelta(s, this.host.usage(p))).filter((u): u is SwarmMemberUsage => !!u)]) })
  }

  private set(t: SwarmTask, patch: Partial<SwarmTask>): void {
    if (this.tasks.get(t.id) !== t) return
    if (Object.keys(patch).some((k) => !['usage', 'workerId', 'reviewerId', 'memoryError'].includes(k))) t.version = (t.version ?? 0) + 1
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) delete (t as unknown as Record<string, unknown>)[k]
      else (t as unknown as Record<string, unknown>)[k] = v
    }
    t.updatedAt = this.deps.now()
    this.host.changed(t)
  }
}

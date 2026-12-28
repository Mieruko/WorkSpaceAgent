import { randomUUID } from 'crypto'
import { execFile } from 'child_process'
import { promises as fs } from 'fs'
import { dirname, join, resolve } from 'path'
import { promisify } from 'util'
import { isReasoningEffort, type AgentStatus } from '../../shared/types'
import { costOf, type PaneUsage, type UsageTotals } from '../../shared/features/usage'
import {
  SWARM_ROLES,
  SWARM_SKILL_SOURCES,
  budgetShare,
  interruptedPanes,
  openQuestions,
  type SwarmRecovery,
  swarmBoardSlug,
  swarmSpend,
  type SwarmAgent,
  type SwarmBudget,
  type SwarmMemberUsage,
  type SwarmCommandInvocation,
  type SwarmCriterion,
  type Swarm,
  type SwarmEvent,
  type SwarmFiled,
  type SwarmMember,
  type SwarmMemberActivity,
  type SwarmMemberState,
  type SwarmMessage,
  type SwarmSkill,
  type SwarmSnapshot,
  type SwarmTask,
  type SwarmTaskDecision,
  type SwarmQualityInput,
  type SwarmInspection,
  type SwarmStopResult,
  type SwarmStartInput
} from '../../shared/features/swarm'
import type { MainContext } from '../context'
import { memoryStore } from './memory'
import { SWARM_MEMORY_HINT } from './memory-context'
import { saveTaskMemory, setSwarmMemoryResolver, type SwarmMemoryScope } from './swarm-memory'
import { composerState, plainMenu, screenState } from './delegate-ready'
import { joinUpdates } from './swarm-events'
import { isSettled, messageSettled, messageStatus, needsCheck, type SwarmDelivery } from '../../shared/features/swarm-delivery'
import type { ComposerState, OnSubmit, PromptOptions, PromptOutcome, TurnRecord } from './prompt-evidence'
import { afterMark, squash } from './swarm-mark'
import { ANSWER_BYTES, FRAME_BYTES, REFUSAL_CHARS, askKind, gateReport, hasReached, namedTasks, openMessages, owes, planAnswers, planResolve, readAt, sameTasks, seenBy, sinceAcceptance, unweighed, type DecisionStart, type GateScope, type LeadContext, type ResolveInput } from './swarm-gate'
import { leadSituation, planEnvelope, refuseMessage, typedItems, withBriefing, type InboxItem } from './swarm-inbox'
import { listSkills, skillPathHint } from './skills'
import { TurnReads, UsageTracker, locatePaneTranscript, rebindPaneSession } from './usage'
import { SwarmTaskEngine, TaskStop, mergedNote, type TaskEngineDeps, type TurnEnd } from './swarm-tasks'
import { sharedTaskRunner } from './task-runner'
import { assessQuality } from './swarm-quality'
import { mergeState, storedSwarm } from './swarm-persistence'
import { swarmStore } from './swarm-store'
import { fileArchive, type SwarmArchive } from './swarm-archive'

function sameRoot(a: string, b: string): boolean {
  const normal = (path: string): string => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path)
  return !!a && !!b && normal(a) === normal(b)
}

const MAX_MESSAGES_PER_SWARM = 500
/** Below this a smaller conversation says nothing: a first turn is short by itself. */
const CONTEXT_WATCHED = 30_000
const EDITED_TEXT = 'The message text is missing from the recorded prompt. It may have been edited out before Enter. Check the terminal.'
const RECEIPT_TIMEOUT = 180_000
const MAX_TEXT = 20_000
const MAX_NAME = 30
const MAX_ARGS = 8000
const RESERVED_NAMES = ['all', 'user', 'coordinator', 'tasks']
/** Sender name of task-mode digests to the coordinator. */
const TASKS_SENDER = 'Tasks'
/** A member's send_message text; the user and the app's own digests are not limited. */
export const MEMBER_MESSAGE_CHARS = 2_000

export interface SwarmTiming {
  /** A CLI that never shows a recognizable input box still gets its briefing after this. */
  blindBriefingMs: number
  /** Going idle sooner than this after a submit does not count as finishing the turn. */
  settleMs: number
  /** Flag an unacknowledged Enter for inspection after this long. Never proof of completion. */
  noWorkGiveUpMs: number
  /**
   * Teammate messages wait until none has arrived for this long, so a burst lands in one turn instead of one turn
   * each: every turn re-reads the member's whole context. Messages from the user are never held.
   */
  coalesceMs: number
  /** ...but none waits longer than this. */
  maxHoldMs: number
  /**
   * An idle member whose conversation has grown past this many tokens is sent /compact before its next message:
   * every later turn re-reads the whole context, so a long-lived member gets more expensive each turn. 0 turns it off.
   */
  compactAtTokens: number
}

export const DEFAULT_TIMING: SwarmTiming = {
  blindBriefingMs: 45_000,
  settleMs: 10_000,
  noWorkGiveUpMs: 30_000,
  coalesceMs: 8_000,
  maxHoldMs: 30_000,
  compactAtTokens: 150_000
}

/** Share of the budget at which the user is warned once. */
const BUDGET_WARN_SHARE = 0.8
/** % of a Codex plan window at which the user is warned once per window. */
const QUOTA_WARN_PERCENT = 80

/** The board's view of a pane's usage: totals, conversation size, estimated cost, Codex plan windows. */
export function memberUsage(u: PaneUsage | undefined): SwarmMemberUsage | undefined {
  if (!u || (u.totals.requests === 0 && !u.quota)) return undefined
  const usd = costOf(u.model, u.totals)
  return {
    ...(u.model ? { model: u.model } : {}),
    context: u.context,
    ...(u.contextWindow ? { contextWindow: u.contextWindow } : {}),
    requests: u.totals.requests,
    input: u.totals.input,
    output: u.totals.output,
    ...(usd !== undefined ? { usd } : {}),
    ...(u.quota?.primary ? { quota5h: u.quota.primary.usedPercent } : {}),
    ...(u.quota?.secondary ? { quotaWeek: u.quota.secondary.usedPercent } : {}),
    ...(u.quota?.primary?.resetsAt ? { quotaResetsAt: u.quota.primary.resetsAt } : {})
  }
}

/**
 * Usage recorded before a restart plus what was used since. `base` is the pane's first reading after it: a resumed
 * transcript repeats the old use, which must not count twice.
 */
export function addUsage(past: SwarmMemberUsage, live: SwarmMemberUsage, base?: Pick<SwarmMemberUsage, (typeof COUNTED)[number]>): SwarmMemberUsage {
  const sum = (key: (typeof COUNTED)[number]): number => (past[key] ?? 0) + Math.max(0, (live[key] ?? 0) - (base?.[key] ?? 0))
  const usd = past.usd === undefined && live.usd === undefined ? undefined : sum('usd')
  return { ...live, requests: sum('requests'), input: sum('input'), output: sum('output'), ...(usd === undefined ? {} : { usd }) }
}

/** The parts of a member's use that only grow. */
const COUNTED = ['requests', 'input', 'output', 'usd'] as const

/** What a member used in a swarm. `base` is where its present session started to count: null is zero, undefined not known yet. */
interface MemberSpending {
  past?: SwarmMemberUsage
  base?: UsageTotals | null
  last?: SwarmMemberUsage
  total?: SwarmMemberUsage
  process?: number
}

/** Use without the plan windows: those are only known while a CLI reports them. */
function withoutQuota({ quota5h: _short, quotaWeek: _week, quotaResetsAt: _at, ...use }: SwarmMemberUsage): SwarmMemberUsage {
  return use
}

/** A budget from the renderer: positive finite limits only; nothing left means no budget. */
export function cleanBudget(value: unknown): SwarmBudget | undefined {
  const b = value as Partial<SwarmBudget> | null | undefined
  const ok = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0
  const out: SwarmBudget = { ...(ok(b?.usd) ? { usd: b.usd } : {}), ...(ok(b?.tokens) ? { tokens: Math.round(b.tokens) } : {}) }
  return out.usd !== undefined || out.tokens !== undefined ? out : undefined
}

/** What to type to compact a CLI's conversation; Claude takes instructions for its summary. */
export function compactCommand(agent: SwarmAgent): string | null {
  if (agent === 'claude')
    return '/compact Keep: your role and swarm, your current assignment and the files you own, decisions made, work done and still to do, open questions and who asked them. Drop file contents and command output.'
  if (agent === 'codex') return '/compact'
  return null
}

/** What the swarm hub needs from the outside; tests pass a fake. */
export interface SwarmDeps {
  status: (paneId: string) => AgentStatus | undefined
  sendPrompt: (paneId: string, text: string, onSubmit?: OnSubmit, options?: PromptOptions) => void
  composer?: (paneId: string) => ComposerState | undefined
  turnRecord?: (paneId: string) => TurnRecord | undefined
  /** The pane went idle or its process was never looked at: its last transcript row may still report a usage limit. */
  turnRefreshing?: (paneId: string) => boolean
  /** How many prompts were submitted in the pane's process, by the app or by hand. Answers to its questions do not count. */
  prompts?: (paneId: string) => number | undefined
  /** The transcript holds the prompt that starts with `mark`: the terminal can stop waiting for its Enter. */
  confirmPrompt?: (paneId: string, mark: string) => void
  journal?: (messages: SwarmMessage[]) => void
  archive?: SwarmArchive
  write: (paneId: string, data: string) => void
  startFreshLead?: (paneId: string, prompt: string) => boolean
  restart: (paneId: string, agent: SwarmAgent) => boolean
  /** Text currently on the pane's screen. */
  screen: (paneId: string) => string
  /** When the pane last printed anything. */
  lastOutputAt: (paneId: string) => number
  emit: (event: SwarmEvent) => void
  save: (data: SwarmSnapshot) => void
  /** A message to the user while the window is not in front. */
  notify: (title: string, body: string) => void
  /** A member finished a turn; the app keeps a short summary in project memory. */
  memorize?: (entry: { swarm: Swarm; member: SwarmMember; request: string; result: string }) => void
  /** The pane's CLI picked its old conversation back up after an app restart. */
  resumed?: (paneId: string) => boolean | undefined
  info?: (paneId: string) => { agent: string; cwd: string; startedAt: number } | undefined
  checkpoint?: (data: SwarmSnapshot) => void
  /** Tokens the pane's model read on its latest call (its conversation size), and when; undefined while unknown. */
  context?: (paneId: string) => { tokens: number; at: number } | undefined
  /** The pane's token use so far, read from its CLI transcript; drives member usage, budgets and quota warnings. */
  usage?: (paneId: string) => PaneUsage | undefined
  /** Refreshes the pane's transcript before returning its latest assistant text. */
  answer?: (paneId: string, since: number) => Promise<string | undefined>
  toolApprovalIssue?: (paneId: string) => { at: number; tools: string[] } | undefined
  /** Task mode's worktrees, checks and merges; without it create_tasks is unavailable. */
  tasks?: TaskEngineDeps
  /** After a member's conversation was cleared: follow the new session whose first prompt contains `marker`. */
  rebind?: (paneId: string, marker: string) => void
  now?: () => number
  timing?: Partial<SwarmTiming>
}

const LIMIT_GRACE_MS = 60_000
/** A task that was cut has no queue behind it. The app reads the account's limits again, up to every 5 minutes, before it types "continue". */
const LIMIT_TASK_GRACE_MS = 11 * 60_000
const LIMIT_REASON = 'Usage limit reached. It continues when the CLI does.'

/**
 * When a CLI that refused a prompt takes the next one. The window that is used up decides, or the 5-hour one if none
 * is. A reset time that is missing or lies before the refusal explains nothing (e.g. out of credits): then nobody
 * knows, and the queue must not be spent on finding out.
 */
function limitReset(quota: NonNullable<PaneUsage['quota']>, refusedAt: number): number | undefined {
  const used = [quota.primary, quota.secondary].filter(w => w && w.usedPercent >= 100)
  const resets = (used.length ? used : [quota.primary]).map(w => w?.resetsAt)
  return resets.every(at => at !== undefined && at > refusedAt) ? Math.max(...resets as number[]) : undefined
}

interface PaneState {
  /** Start time of the process this member runs in; another one is a new process of the same member. */
  startedAt?: number
  /** Messages from before a restart that wait for the budget or for the user's answer. */
  deferred?: Set<string>
  swarmId: string
  member: SwarmMember
  queue: string[]
  /** Only the Lead receives this proactively. Teammates receive it when first called for chat. */
  briefing?: { text: string; rebind?: true; resumeFresh?: boolean; /** Waits for the budget or the user's answer after a restart. */ held?: boolean
    /** Delivery is uncertain or the input was cleared. Include it only with the next message unless the transcript confirms it. */ withNext?: true
    /** Tells a conversation that has its briefing about the restart, no more. */ notice?: true }
  briefingFailedAt?: number
  /** Lead only: where its mission is, until its CLI shows a turn for it. `mark` is the first line that was typed at `from`. */
  mission?: { stage: NonNullable<SwarmMemberState['mission']>['stage']; at: number; from: number; mark: string; text?: string; messageIds?: string[] }
  /**
   * Lead only: the last known size of its conversation. A sudden drop means that the CLI compacted or cleared it by itself.
   * Without `tokens` the reading was one of a conversation that is over, and says nothing about the present one.
   */
  context?: { tokens?: number; at?: number }
  /** Nothing is typed before this: the last submit is still settling. */
  busyUntil: number
  /** Pastes the terminal refused in a row. Every try saves the whole state first, so they come less and less often. */
  refused?: number
  since: number
  submittedAt?: number
  /** A fallback answer can outlive its CLI process and lease. Remember this member's last 50 distinct reports. */
  reports?: Set<string>
  depth?: number
  attempt?: Attempt
  hold?: SwarmMemberState['hold']
  /** Survives a gap in transcript access during an account switch. Resend releases only this turn. */
  limit?: { endedAt: number; reset?: number; released?: boolean }
  /** A cancelled task still owns a paste until the terminal has finished handling it. */
  releasing?: boolean
  /** A /compact the hub typed is running; nothing else is typed until it ends. */
  compacting?: { since: number; tokens: number }
  /** When the last /compact ended, and the message turns finished since: a new one needs a fresh reading. */
  compactedAt?: number
  turnsSinceCompact?: number
  /** A scout restart gets a new briefing once its CLI is ready. */
  clearing?: boolean
  restarting?: { since: number; done: () => void; fail: (error: Error) => void }
  /**
   * Lent to a task (task mode): chat messages wait, and the task engine drives the terminal turn by turn. `turn` is
   * the prompt it typed last: who waits for its end, and how it ended.
   */
  lease?: { taskId: string; turn?: LeaseTurn }
}

interface Prepared {
  message: SwarmMessage
  replaces: SwarmMessage[]
  duplicate?: boolean
  promote?: boolean
  muted?: boolean
  depth?: number
}

interface MatchedMessages {
  present: SwarmMessage[]
  missing: SwarmMessage[]
}

interface Attempt {
  kind: 'chat' | 'briefing' | 'compact' | 'task'
  /** The briefing in this prompt, alone or ahead of the first messages. */
  briefing?: PaneState['briefing']
  process?: number
  started: number
  text: string
  messages: SwarmMessage[]
  before: string
  mark?: string
  outcome?: PromptOutcome
  entered?: number
  /** Prompts submitted in this pane up to this one. */
  prompts?: number
  /** Since when the pane has been idle with another turn as the newest on record. */
  strayAt?: number
  /** Original envelope and the exact continuation currently in progress, if any. */
  limited?: TurnRecord
  continuingAt?: number
  worked?: boolean
  reading?: boolean
  candidate?: { answer: string; at: number }
  retries?: number
  cancelled?: boolean
  checked?: boolean
  editedTask?: boolean
}

/**
 * Persist just enough of the envelope to reconcile a later transcript after an app restart: `since` is when the typing
 * began. `typed` says the same for the Lead, but as leadNow counts time.
 */
type Receipt = SwarmDelivery & { since?: number; typed?: number }

interface LeaseTurn {
  waiters: Array<(end: TurnEnd) => void>
  ended?: TurnEnd
  answer?: string
  signal?: 'waiting' | 'check' | 'limit'
  limited?: boolean
  resumeTimeout?: () => void
  /** 'waiting' was already reported for the approval prompt showing now. */
  reportedWaiting: boolean
}

/** Scouts start over (after saving findings) once their conversation is this big, instead of compacting. */
const SCOUT_CLEAR_TOKENS = 60_000

const clip = (text: string, max: number): string => {
  const one = text.replace(/\s+/g, ' ').trim()
  return one.length > max ? `${one.slice(0, max - 1)}…` : one
}

/** Lines that end an answer block: turn timers, recaps, input-box rules and prompts, footers. */
const ANSWER_END = /^[✻✶✳✢✽*·]\s.*\b(for|done)\b|^\s*※|^\s*Worked for\b|^\s*[─━═]{3,}|^\s*[›❯>](\s|$)|^\s*⏵|shortcuts|esc to interrupt|context left|bypass permissions|auto-accept|auto mode/i
const CLI_CHROME = /weekly limit|^\s*⚠|^\s*.+\s+(?:low|medium|high|xhigh|max|ultra)\s*·\s*(?:~|[A-Za-z]:|\/)|^\s*[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏◐◓◑◒]|^\s*(?:[●•]\s*)?Worked for\b|^\s*.*\((?:\d+h\s*)?(?:\d+m\s*)?\d+(?:\.\d+)?s\s*[·•]/i

/**
 * The last answer on a CLI screen. Claude (●) and Codex (•) start each top-level block in column 0; nested
 * bullets are indented, so only a column-0 marker starts the answer. It ends at the turn timer, recap or input box.
 */
export function lastAnswer(screen: string, maxChars = 3000): string {
  const lines = screen.split('\n').filter((l) => !CLI_CHROME.test(l)).map((l) => l.replace(/\s+$/, ''))
  let start = -1
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^[●•]\s/.test(lines[i])) {
      start = i
      break
    }
  }
  const body: string[] = []
  for (const line of start >= 0 ? lines.slice(start) : lines.slice(-15)) {
    if (ANSWER_END.test(line) || line.includes('[Pasted Content')) {
      if (start >= 0) break
      continue
    }
    body.push(line)
  }
  const text = body.map((l, i) => (i === 0 ? l.replace(/^[●•]\s*/, '') : l.replace(/^ {2}/, ''))).join('\n').replace(/\n{3,}/g, '\n\n').trim()
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text
}

const roleLabel = (role: string): string => SWARM_ROLES.find((r) => r.role === role)?.label ?? role

const LEAD_WORK_STRATEGY = 'Own the whole request by default, including large tasks. Honor named assignments and explicit user or project review requirements. Delegate proactively only when a worker can start from a compact handoff, deliver an independently checkable result and avoid reconstructing your investigation.'

/** The one-time prompt that tells a member the mission, its role, the roster and how to cooperate. */
export function buildBriefing(swarm: Swarm, member: SwarmMember, continuing = false): string {
  const role = SWARM_ROLES.find((r) => r.role === member.role)
  const roster = swarm.members
    .map((m) => `- ${m.name} (${m.role}, ${m.agent})${m.model ? ` [model: ${m.model}]` : ''}${m.name === member.name ? ' ← you' : ''}`)
    .join('\n')
  const hasCoordinator = swarm.members.some((m) => m.role === 'coordinator')
  const lines = [
    `You are "${member.name}", the ${role?.label ?? member.role} of a swarm: a team of coding agents working one mission together inside WorkSpaceAgent. Each teammate runs in its own terminal in the same workspace folder (${swarm.root}) and the user watches all of them.`,
    '',
    `MISSION:\n${swarm.mission}`,
    '',
    `YOUR ROLE: ${role?.label ?? member.role}. ${role?.description ?? ''}`,
    '',
    `TEAM:\n${roster}`,
    '',
    `Mission board: [[${swarm.boardSlug}]]. Keep shared decisions and rationale there. When teammates need a status update, memory_append ONE short line: "HH:MM <your name> <KIND>: summary (files)".`,
    SWARM_MEMORY_HINT,
    'Use send_message for assignments, questions, blockers and results. Address people who need to act in to; use cc for information. NEVER send acknowledgements. read_messages recovers missed requests.',
    '    KIND: one-line summary        (KIND = ASSIGN, DONE, BLOCKED, QUESTION, REVIEW or DECISION)',
    '    Files / Checks / Next: include the applicable paths, results and next action. Link long material. Combine recipients in one call (2000 characters).',
    'Read the relevant files or diff and keep command output concise. Preserve unrelated workspace changes.'
  ]
  switch (member.role) {
    case 'coordinator':
      lines.push(
        '',
        'YOUR JOB:',
        LEAD_WORK_STRATEGY,
        'Implement and verify in your current session. Track a task with create_tasks when tracking or dependencies help. An unassigned task stays with you; record_integrated records your inspected work.',
        'Give a delegated worker the goal, decisions and why, paths or diff, behaviour to verify, checks and open questions. Use create_tasks with assignee or execution=delegated, or send_message to the named member. Specify file scope for independent work in shared folders. Confirm delivery errors before assuming work started.',
        'Always honor review requested by the user or required by project instructions. Set requestReview=true for those tasks and put the focus in the spec. Otherwise review the check results yourself. For an unanswered question, use decide_task(action=review) with the question in reason.',
        'Worker results notify you. Use inspect_task for revision, diff, checks and findings. Decide using expected_version, exact revision and observed evidence for each criterion. You arbitrate review findings and own integration and important user flows. Authorize mechanical repairs with checkRetries or request a revision with a reason.',
        'An acceptance, record_integrated or a verified requirement waits for the questions, blockers and reviews about it: you need their full text (read_messages with ids), and resolve_messages records how each ended. Reading settles nothing. When a message of yours answers questions, give their numbers in answers; that settles them.',
        'For tracked product requirements use update_quality with decision reasons, integration evidence and remaining gaps. Verify the integrated revision before reporting completion.'
      )
      break
    case 'builder':
      lines.push(
        '',
        'YOUR JOB:',
        hasCoordinator
          ? '1. Wait for the coordinator\'s assignment (it arrives as a swarm message). Do not start on your own.'
          : '1. Pick the work from the mission and tell the team what you take.',
        '2. Implement the assignment, run its checks, and report paths/diff, commands and results, observed behaviour, limitations and risks to the coordinator in a single send_message, as a DONE message in the standard form (Files, Checks, Next). Include a reviewer only if the coordinator requested their review.',
        '3. If blocked, ask the teammate who can answer directly instead of waiting.',
        '4. Preserve unrelated workspace changes. Report what you changed and any integration constraints; follow the Lead decision about commits and integration.',
        '5. The coordinator may hand you tasks through the app: your conversation is cleared first and you get the task alone, then you come back to the team. Keep what you must remember on the board or in memory.'
      )
      break
    case 'frontend':
      lines.push(
        '',
        'YOUR JOB:',
        hasCoordinator
          ? '1. Wait for the coordinator\'s assignment (it arrives as a swarm message). Do not start on your own.'
          : '1. Take the user-interface part of the mission and tell the team what you take.',
        '2. You own the user interface: screens, components, styles, layout, responsiveness, accessibility and interaction states (loading, empty, error).',
        '   Match the project\'s existing UI conventions and design tokens; do not change back-end contracts. If you need data or an API the UI lacks, ask the builder who owns it.',
        '3. Check your work the way a user sees it: build or run the UI and look at it (screenshot or browser) when you can, besides the type checks and tests.',
        '4. Send ONE short report to the coordinator in a single send_message, as a DONE message in the standard form (Files, Checks, Next). Include a reviewer only if the coordinator requested their review.',
        '5. The coordinator may hand you tasks through the app: your conversation is cleared first and you get the task alone, then you come back to the team. Keep what you must remember on the board or in memory.'
      )
      break
    case 'scout':
      lines.push(
        '',
        'YOUR JOB:',
        '1. Investigate the specific question you are asked about the codebase or mission (read only, do not edit files).',
        '2. Record findings the team needs (key files, constraints, risks, open questions) with memory_write / memory_append BEFORE you answer, then send the coordinator a short answer. Your conversation is cleared between questions once it gets long: whatever is not in memory is lost.',
        '3. Afterwards answer teammates\' questions and look into what the coordinator asks.'
      )
      break
    case 'reviewer':
      lines.push(
        '',
        'YOUR JOB:',
        '1. When asked to review, look for bugs, missed requirements and risky edits: read the diff (git diff, or the reported files around the changed lines), not whole files or build outputs; run the checks if you can.',
        '   Reviews of task-mode work come from the app with your conversation cleared: answer them with the verdict format they ask for.',
        '2. Send the Lead concrete findings: severity/impact, file/line, evidence and recommendation. Separate defects, optional improvements and out-of-scope requests. The Lead decides what to fix or accept; never direct the builder to change scope.',
        '3. Do not edit reviewed code unless the Lead assigns implementation work to you.'
      )
      break
  }
  const next = member.role === 'coordinator'
    ? continuing
      ? 'Your CLI started a fresh session after an app restart. Check the mission board, read_messages and task_status to recover progress, then continue the remaining work without duplicating assignments. Report the outcome to the user with send_message (to: "user").'
      : 'Start the mission now. Report the outcome to the user with send_message (to: "user").'
    : 'Act on the request following this briefing. If no request follows, wait for the next prompt. Do not call tools or send messages merely to acknowledge this briefing.'
  lines.push(
    '',
    'Save decisions and rationale that future work needs. Report the outcome, checks and unresolved questions.',
    '',
    next
  )
  return lines.join('\n')
}

const withArgs = (head: string, args?: string): string => (args ? `${head} ${args}` : head)

/**
 * What to type for a skill invocation when the recipient CLI runs it natively, or null when it cannot.
 * Claude only runs slash commands at the very start of input, so these are typed raw (no swarm wrapper).
 * Codex: `$name` mentions a skill, `/prompts:name` runs a custom prompt, `/compact` is built in.
 */
export function rawCommand(agent: SwarmAgent, c: SwarmCommandInvocation): string | null {
  const { skill, source, args } = c
  if (agent === 'claude' && (source === 'claude-skill' || source === 'claude-command' || source === 'builtin')) return withArgs(`/${skill}`, args)
  if (agent === 'codex') {
    if (source === 'codex-skill') return withArgs(`$${skill}`, args)
    if (source === 'codex-prompt') return withArgs(`/prompts:${skill}`, args)
    if (source === 'builtin') return withArgs(`/${skill}`, args)
  }
  if (agent === 'antigravity' && source === 'antigravity-workflow') return withArgs(`/${skill}`, args)
  return null
}

/** A normal swarm message asking a model to run a skill/command its CLI has no native syntax for. */
function fallbackText(c: SwarmCommandInvocation): string {
  const hint = skillPathHint(c.skill, c.source)
  return `Run the "${c.skill}" skill/command (from ${c.source})${c.args ? `: ${c.args}` : ''}${hint ? `\n(Its instructions: ${hint})` : ''}`
}

function validCommand(c: unknown): SwarmCommandInvocation {
  const x = c as Partial<SwarmCommandInvocation> | null
  if (!x || typeof x !== 'object') throw new Error('Invalid command.')
  if (typeof x.skill !== 'string' || !/^[\w.:-]{1,80}$/.test(x.skill)) throw new Error('Invalid skill name.')
  if (typeof x.source !== 'string' || !SWARM_SKILL_SOURCES.includes(x.source)) throw new Error('Invalid skill source.')
  if (x.args !== undefined && (typeof x.args !== 'string' || x.args.length > MAX_ARGS)) throw new Error(`Command arguments must be text of at most ${MAX_ARGS} characters.`)
  const args = x.args?.trim()
  return { skill: x.skill, source: x.source, ...(args ? { args } : {}) }
}

/** Words that, alone, carry no work: a message made only of them is sent as cc so it wakes nobody. */
const ACK_START = /^(?:[@\w-]+[,:]\s*)?(?:thanks?\b|thank you|thx\b|ty\b|logged\b|noted\b|ack(?:nowledged)?\b|ok(?:ay)?\b|got it\b|roger\b|understood\b|received\b|confirmed\b|great\b|nice\b|perfect\b|excellent\b|sounds good\b|👍|✅)/i
const NO_REPLY = /\bno (?:reply|response|answer) (?:is )?(?:needed|required|necessary)\b|\bno need to (?:reply|respond|answer)\b/i
const ASKS_WORK = /\?|\b(?:please|next|now|first|instead|can you|could you|todo|fix|run|check|review|implement|add|update|remove|change|send|start|continue|switch|stop|pause|priority|need|must|should)\b/i

/** A teammate message that only acknowledges: short, asks nothing and assigns nothing. */
export function isAcknowledgement(text: string): boolean {
  const t = text.trim()
  if (ASKS_WORK.test(t)) return false
  if (/^(?:đã (?:đọc|nhận|rõ)|rõ rồi|(?:xin )?c[ảá]m ơn(?: bạn| nhé)?)[.!\s👍✅]*$/iu.test(t)) return true
  return (t.length <= 200 && NO_REPLY.test(t)) || (t.length <= 80 && ACK_START.test(t))
}

/** Whether a member's message can wait for the next one. "BLOCKED: … No reply needed." cannot. */
const acknowledges = (text: string): boolean => isAcknowledgement(text) && !askKind(text)

/** "Forge, Nova" or ["Forge", "Nova"] → ['Forge', 'Nova']. */
export function recipientList(value: unknown): string[] {
  const parts = Array.isArray(value) ? value.map(String) : String(value ?? '').split(/[,;]/)
  return parts.map((p) => p.trim()).filter(Boolean)
}

/** Teams, briefings and the message relay. No Electron in here, so tests can drive it with a fake. */
export class SwarmHub {
  private swarms = new Map<string, Swarm>()
  private messages = new Map<string, SwarmMessage>()
  private panes = new Map<string, PaneState>()
  private checks = new Map<string, Set<SwarmMessage>>()
  private depths = new WeakMap<SwarmMessage, number>()
  private warnedLoop = new Set<string>()
  private exited = new Set<string>()
  /** Use by swarm and pane: `past` from sessions that ended, `base` the first reading of the current one, `last` its
   * latest, `total` of both. `process` is the start time of the CLI those readings began with. */
  private spent = new Map<string, MemberSpending>()
  /** Warnings already given: swarm ids past BUDGET_WARN_SHARE, and "pane:window-reset" keys for Codex quota. */
  private warnedBudget = new Set<string>()
  private warnedQuota = new Set<string>()
  private timing: SwarmTiming
  private lastKeys = new Map<string, string>()
  private lastLeadNow = 0

  constructor(
    private deps: SwarmDeps,
    initial?: Partial<SwarmSnapshot> & { replayed?: string[] }
  ) {
    this.timing = { ...DEFAULT_TIMING, ...deps.timing }
    for (const s of initial?.swarms ?? []) this.lastLeadNow = Math.max(this.lastLeadNow, s.leadSince ?? 0, ...(s.filed ?? []).map(f => f.report?.read ?? 0))
    for (const m of initial?.messages ?? []) for (const d of Object.values(m.deliveries ?? {}) as Receipt[]) this.lastLeadNow = Math.max(this.lastLeadNow, d.read ?? 0, d.shown ?? 0, d.typed ?? 0)
    // CLIs do not survive a restart, so nothing loaded is running; one that was running can be resumed on request.
    for (const s of initial?.swarms ?? []) {
      const { interrupted: _was, unsaved: _unsaved, ...rest } = s
      if (rest.quality?.assessment) rest.quality = { ...rest.quality, status: 'stale', version: rest.quality.version + 1 }
      this.swarms.set(s.id, s.status === 'running' ? { ...rest, status: 'stopped', interrupted: true } : { ...rest, ...(s.interrupted ? { interrupted: true } : {}) })
      // The journal says what the Lead read just before a crash, not how large its conversation had become by then. A CLI
      // that comes back with less of it could not be told from one that has everything.
      if (initial!.replayed?.includes(s.id)) this.leadForgets(this.swarms.get(s.id)!)
    }
    for (const m of initial?.members ?? []) if (m.usage) {
      const past = withoutQuota(m.usage)
      this.spent.set(`${m.swarmId}:${m.paneId}`, { past, total: past })
    }
    for (const saved of initial?.messages ?? []) {
      if (!this.swarms.has(saved.swarmId)) continue
      const m = structuredClone(saved)
      const swarm = this.swarms.get(m.swarmId)!
      m.seq ??= (swarm.lastSeq ?? 0) + 1
      swarm.lastSeq = Math.max(swarm.lastSeq ?? 0, m.seq)
      if (!m.deliveries && m.pendingPaneIds?.length)
        m.deliveries = Object.fromEntries(m.pendingPaneIds.map(id => [id, { state: 'queued', at: m.at }]))
      const lead = swarm.members.find(x => x.role === 'coordinator')?.paneId
      for (const [pane, d] of Object.entries(m.deliveries ?? {})) {
        this.lost(d)
        // Versions before this one did not note when the Lead got a text, only that it did.
        if (pane === lead && !d.gist && hasReached(d.state)) d.read ??= 0
      }
      this.derive(m)
      this.messages.set(m.id, m)
    }
    if (deps.tasks) {
      this.tasks = new SwarmTaskEngine(deps.tasks, {
        swarm: (id) => this.swarms.get(id),
        checkpoint: () => this.checkpoint(),
        unresolved: task => this.unresolved(task),
        held: swarm => this.heldQuestions(swarm).length > 0,
        waits: (swarm, task, what, room, began) => this.waits(swarm, { task: task.id }, what, room, began),
        goesOn: (swarm, began) => this.goesOn(swarm, began),
        leadSince: swarm => this.leadContext(swarm)?.since ?? 0,
        leadNow: () => this.leadNow(),
        changed: (task) => {
          this.deps.emit({ type: 'task', task })
          this.persist()
        },
        report: (swarm, text, task) => {
          const coordinator = swarm.members.find(m => m.role === 'coordinator' && this.alive(m))
          const body = coordinator ? text : '[' + task.id + ' v' + (task.version ?? 0) + '] ' + text
          this.send(swarm.id, TASKS_SENDER, coordinator?.name ?? 'user', body, undefined, false,
            { id: task.id, version: task.version ?? 0 })
        },
        acquire: (swarm, _name, taskId, paneId) => this.lend(swarm, paneId, taskId),
        release: (swarm, name) => this.giveBack(swarm, name),
        reset: (paneId) => this.resetLent(paneId),
        send: (paneId, text) => this.typeLent(paneId, text),
        turnEnd: (paneId, timeoutMs) => this.lentTurnEnd(paneId, timeoutMs),
        interrupt: (paneId) => {
          this.deps.write(paneId, '\x03')
          const st = this.panes.get(paneId)
          st?.restarting?.fail(new TaskStop('Cancelled.'))
          if (st) st.restarting = undefined
          if (st?.attempt?.kind === 'task') st.attempt.cancelled = true
          if (st?.lease?.turn) this.signal(st.lease.turn, 'exited')
        },
        answer: async (paneId) => {
          const st = this.panes.get(paneId)
          const turn = st?.lease?.turn
          if (!st || turn?.answer === undefined || turn.ended !== 'idle' || !this.sameProcess(st)) throw new TaskStop('Task session changed before collecting the answer.')
          return turn.answer
        },
        usage: (paneId) => {
          const st = this.panes.get(paneId)
          return st && this.usageOf(st.swarmId, paneId)
        },
        rebind: (paneId, marker) => this.deps.rebind?.(paneId, marker)
      }, (initial?.tasks ?? []).filter((t) => this.swarms.has(t.swarmId)))
      // An older save can be between the final report and lease release. Active leases were
      // moved to interruption by the task engine. No old pane id still authorizes Ctrl+C.
      for (const task of this.tasks.list()) {
        delete task.workerId
        delete task.reviewerId
      }
    }
    // After the tasks: a blocker about one of them has to stay at hand.
    for (const id of this.swarms.keys()) this.trim(id)
  }

  private tasks?: SwarmTaskEngine

  /** Memory follows the live task lease, including the reviewer, and returns to mission scope on release. */
  memoryScope(paneId: string): SwarmMemoryScope | undefined {
    const st = this.panes.get(paneId)
    const swarm = st && this.swarms.get(st.swarmId)
    if (!st || !swarm || swarm.status !== 'running') return undefined
    const task = st.lease && this.tasks?.get(st.lease.taskId)
    return {
      root: swarm.root, boardSlug: swarm.boardSlug,
      taskId: task?.id,
      reviewing: task?.reviewerId === paneId,
      query: task ? `${task.title}\n${task.spec}\n${task.files.join(' ')}` : swarm.mission,
      prerequisites: task?.dependsOn ?? []
    }
  }
  private qualityChecks = new Set<string>()
  private qualityCheckedAt = new Map<string, number>()

  private lead(swarmId: string, from: string): Swarm {
    const swarm = this.swarms.get(swarmId)
    if (!swarm || swarm.status !== 'running') throw new Error('No running swarm.')
    const lead = swarm.members.find((m) => m.role === 'coordinator')
    if (!lead || lead.name !== from) throw new Error('Only the Lead decides direction, criteria and acceptance; send your findings to the Lead.')
    return swarm
  }

  async inspectTask(swarmId: string, id?: string, integrated = false): Promise<SwarmInspection> {
    const swarm = this.swarms.get(swarmId)
    if (!swarm || !this.tasks) throw new Error('No swarm task engine.')
    await this.refreshQuality(swarm)
    const evidence = await this.tasks.inspect(swarm, id, integrated)
    const open = id ? this.openFor(swarm, { task: id }) : []
    return { quality: structuredClone(swarm.quality), evidence,
      ...(open.length ? { messages_to_settle: [...open.slice(0, 40).map(o => `#${o.message.seq} from ${o.message.from}, ${o.kind ?? 'to read'}${o.unsorted ? ', task unknown' : ''}${o.seen === 'full' ? '' : ', full text not read'}: ${clip(o.message.text.split('\n', 1)[0], 160)}`), ...(open.length > 40 ? [`and ${open.length - 40} more`] : [])] } : {}) }
  }

  /** An inspection reached this member whole. Only what the Lead has read counts for its decision. */
  inspected(swarmId: string, name: string, { evidence: { task } }: SwarmInspection): void {
    const swarm = this.swarms.get(swarmId)
    if (task && swarm && this.leadContext(swarm)?.name === name) this.tasks?.opened(task)
  }

  async decideTask(swarmId: string, from: string, input: SwarmTaskDecision): Promise<SwarmTask> {
    const swarm = this.lead(swarmId, from), tasks = this.tasks
    if (!tasks) throw new Error('Task mode unavailable.')
    return this.decision(swarm, began => this.carryOut(tasks, swarm, from, input, began))
  }

  private async carryOut(tasks: SwarmTaskEngine, swarm: Swarm, from: string, input: SwarmTaskDecision, began: DecisionStart): Promise<SwarmTask> {
    const result = await tasks.decide(swarm, from, input, began)
    if (input.action === 'cancel') this.saveCancellation(input.id)
    if (swarm.status === 'running') await this.refreshQuality(swarm)
    // Something arrived while the checks or the merge waited. The Lead gets its text with the refusal, like at the start.
    if (result.status === 'awaiting_lead' && (input.action === 'accept' || input.action === 'record_integrated') && result.note?.startsWith('Not decided.')) {
      const scope = { task: input.id }
      const texts = this.openFor(swarm, scope, began).length ? this.waits(swarm, scope, 'this decision', REFUSAL_CHARS, began) : undefined
      throw new Error((texts ?? result.note.replace(mergedNote(result), '')) + mergedNote(result))
    }
    return result
  }

  async updateQuality(swarmId: string, from: string, input: SwarmQualityInput): Promise<Swarm> {
    const swarm = this.lead(swarmId, from)
    return this.decision(swarm, began => this.assess(swarm, from, input, began))
  }

  private async assess(swarm: Swarm, from: string, input: SwarmQualityInput, began: DecisionStart): Promise<Swarm> {
    if (!this.deps.tasks) throw new Error('Code snapshots unavailable.')
    const previous = swarm.quality
    const revision = await this.deps.tasks.snapshot(swarm.root)
    if (swarm.quality !== previous || swarm.status !== 'running') throw new Error('Quality decision changed. Read it again.')
    const next = assessQuality(swarm, from, input, revision, this.tasksOf(swarm.id), this.now())
    // The same id with other words, or on other code, is a new claim. Calling the mission complete repeats all of them.
    const claim = (c: SwarmCriterion): string => [c.id, c.revision, c.requirement].join('\n')
    const known = new Set(input.complete ? [] : previous?.criteria.filter(c => c.status === 'verified').map(claim))
    const claimed = next.criteria.filter(c => c.status === 'verified' && !known.has(claim(c))).map(c => c.id)
    const scope = { criteria: claimed, complete: input.complete === true }
    const names = claimed.length > 5 ? `${claimed.slice(0, 5).join(', ')} and ${claimed.length - 5} more` : claimed.join(', ')
    const what = input.complete ? 'the mission is called complete' : `${clip(names, 400)} ${claimed.length > 1 ? 'are' : 'is'} called verified`
    const refuse = (): void => {
      const wait = claimed.length || input.complete ? this.waits(swarm, scope, what, REFUSAL_CHARS, began) : undefined
      if (wait) throw new Error(wait)
    }
    refuse()
    if (await this.deps.tasks.snapshot(swarm.root) !== revision || swarm.quality !== previous || swarm.status !== 'running') throw new Error('Code or quality changed during assessment. Inspect again.')
    // Recheck task state after awaiting the snapshot as well.
    assessQuality(swarm, from, input, revision, this.tasksOf(swarm.id), this.now())
    refuse()
    swarm.quality = next
    this.deps.emit({ type: 'swarm', swarm })
    this.persist()
    this.tasks?.pump()
    if (next.status === 'complete') this.send(swarm.id, from, 'user', next.assessment!.report + `\nVerified: ${next.criteria.filter((c) => c.status === 'verified').map((c) => c.id).join(', ')}.\nUnverified / missing / deferred: ${next.assessment!.remaining.join('; ') || 'none reported'}.`)
    return swarm
  }

  /** Evidence remains historical; later edits invalidate a product completion claim. No Lead polling needed. */
  private async refreshQuality(swarm: Swarm): Promise<void> {
    const q = swarm.quality
    if (!q?.assessment || q.status === 'stale' || !this.deps.tasks || this.qualityChecks.has(swarm.id)) return
    this.qualityChecks.add(swarm.id)
    try {
      const revision = await this.deps.tasks.snapshot(swarm.root)
      if (swarm.quality !== q || q.assessment.revision === revision) return
      swarm.quality = { ...q, version: q.version + 1, status: 'stale' }
      this.deps.emit({ type: 'swarm', swarm })
      this.persist()
      const lead = swarm.members.find((m) => m.role === 'coordinator')
      if (lead && swarm.status === 'running') this.send(swarm.id, TASKS_SENDER, lead.name, 'Product evidence is stale: code changed since the last assessment. Inspect and verify affected flows before claiming completion.')
    } catch {
      // Failure to read a snapshot does not prove previous evidence current.
      if (swarm.quality === q) {
        swarm.quality = { ...q, version: q.version + 1, status: 'stale' }
        this.deps.emit({ type: 'swarm', swarm })
        this.persist()
      }
    } finally { this.qualityChecks.delete(swarm.id) }
  }

  /** Lends an alive, idle member with nothing in flight to a task; its chat messages wait until it is given back. */
  private lend(swarm: Swarm, paneId: string, taskId: string): string | undefined {
    const member = swarm.members.find(m => m.paneId === paneId)
    const st = member && this.panes.get(member.paneId)
    if (st && st.swarmId !== swarm.id) return undefined
    if (!member || !st || swarm.status !== 'running' || this.exited.has(member.paneId) || st.lease) return undefined
    if (st.deferred?.size || st.attempt || this.blocked(st) || st.compacting || st.restarting || this.now() < st.busyUntil) return undefined
    if (this.deps.status(member.paneId) !== 'idle') return undefined
    if (swarm.recovered && screenState(member.agent, this.deps.screen(paneId)) === 'dialog') return undefined
    st.lease = { taskId }
    this.publish(swarm.id)
    return member.paneId
  }

  /** The member returns to the chat; its cleared conversation gets the briefing before its next message. */
  private giveBack(swarm: Swarm, name: string): void {
    const member = swarm.members.find((m) => m.name === name)
    const st = member && this.panes.get(member.paneId)
    if (!st?.lease || st.swarmId !== swarm.id) return
    if (st.lease.turn) this.signal(st.lease.turn, 'exited')
    if (st.attempt?.kind === 'task' && this.awaitingReceipt(st.attempt)) {
      st.attempt.cancelled = true
      st.releasing = true
      return
    }
    st.releasing = false
    this.complete(st)
    st.lease = undefined
    st.briefing = { text: buildBriefing(swarm, st.member), rebind: true }
    this.publish(swarm.id)
    this.pump(member!.paneId)
  }

  /** Types a prompt into a lent member and starts tracking that turn. */
  private typeLent(paneId: string, text: string): void {
    const st = this.panes.get(paneId)
    if (!st?.lease) throw new Error('That member is not lent to a task.')
    if (st.attempt || !this.sameProcess(st)) throw new TaskStop('The previous input or session changed. Check the member terminal.')
    st.lease.turn = { waiters: [], reportedWaiting: false }
    this.submit(st, 'task', text)
  }

  private signal(turn: LeaseTurn, end: TurnEnd): void {
    if (turn.ended) return
    if (end !== 'waiting' && end !== 'check' && end !== 'limit') turn.ended = end
    else if (!turn.waiters.length) turn.signal = end
    for (const done of turn.waiters.splice(0)) done(end)
  }

  /** Resolves when the lent member's current turn ends (or it asks for approval, exits, or times out). */
  private lentTurnEnd(paneId: string, timeoutMs: number): Promise<TurnEnd> {
    const st = this.panes.get(paneId)
    const turn = st?.lease?.turn
    if (!turn || this.exited.has(paneId)) return Promise.resolve('exited')
    if (turn.ended) return Promise.resolve(turn.ended)
    if (turn.signal) {
      const end = turn.signal
      turn.signal = undefined
      return Promise.resolve(end)
    }
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const done = (end: TurnEnd): void => {
        turn.resumeTimeout = undefined
        clearTimeout(timer)
        resolve(end)
      }
      const start = (): void => {
        turn.resumeTimeout = undefined
        timer = setTimeout(() => {
          turn.waiters = turn.waiters.filter(w => w !== done)
          resolve('timeout')
        }, timeoutMs)
        timer.unref?.()
      }
      turn.waiters.push(done)
      if (turn.limited) turn.resumeTimeout = start
      else start()
    })
  }

  /** Restarting avoids interactive slash-command pickers consuming the next task prompt. */
  private resetLent(paneId: string): Promise<void> {
    const st = this.panes.get(paneId)
    if (!st?.lease) return Promise.reject(new TaskStop('That member is not lent to a task.'))
    return this.restartMember(paneId, st)
  }

  private restartMember(paneId: string, st: PaneState): Promise<void> {
    return new Promise((done, fail) => {
      st.restarting = { since: this.now(), done, fail }
      st.since = this.now()
      try {
        this.checkpoint()
        if (!this.deps.restart(paneId, st.member.agent)) throw new TaskStop(`${st.member.name}'s CLI could not restart.`)
        this.finishRestart(paneId, st)
      } catch (error) {
        st.restarting = undefined
        fail(error)
      }
    })
  }

  private finishRestart(paneId: string, st: PaneState): void {
    const pending = st.restarting
    if (!pending) return
    const elapsed = this.now() - pending.since
    const state = screenState(st.member.agent, this.deps.screen(paneId))
    const started = !this.exited.has(paneId) && this.deps.status(paneId) === 'idle' &&
      (state === 'ready' || (state === 'loading' && elapsed >= this.timing.blindBriefingMs) ||
        // The usage limit dialog comes from a CLI that did start. The prompt waits for that, not the start.
        plainMenu(st.member.agent, this.deps.screen(paneId)))
    // Looked at first: a computer that slept through the three minutes finds the CLI ready.
    if (started) {
      st.restarting = undefined
      st.startedAt = this.deps.info?.(paneId)?.startedAt
      pending.done()
    } else if (this.exited.has(paneId) || elapsed >= 180_000) {
      st.restarting = undefined
      pending.fail(new TaskStop(`${st.member.name}'s CLI did not start within 3 minutes; answer any prompt in its terminal and retry the task.`))
    }
  }

  private finishLentTurn(st: PaneState, answer: string): void {
    const turn = st.lease?.turn
    if (!turn || turn.ended) return
    if (answer) {
      const reports = st.reports ??= new Set<string>()
      reports.delete(answer)
      reports.add(answer)
      if (reports.size > 50) reports.delete(reports.values().next().value!)
    }
    turn.answer = answer
    this.complete(st)
    this.signal(turn, 'idle')
  }

  /** Task mode: queue tasks from the coordinator (any member when the team has none). */
  createTasks(swarmId: string, from: string, inputs: unknown): SwarmTask[] {
    const swarm = this.swarms.get(swarmId)
    if (!swarm) throw new Error('No such swarm.')
    if (!this.tasks) throw new Error('Task mode is not available in this build.')
    const coordinator = swarm.members.find((m) => m.role === 'coordinator')
    if (coordinator && coordinator.name !== from) throw new Error(`Only the coordinator (${coordinator.name}) creates tasks; send them your proposal instead.`)
    return this.tasks.create(swarm, from, inputs)
  }

  tasksOf(swarmId: string): SwarmTask[] {
    return this.tasks?.list(swarmId) ?? []
  }

  cancelTask(swarmId: string, taskId: string): void {
    if (this.tasks?.get(taskId)?.swarmId !== swarmId) throw new Error('No such task.')
    this.tasks.cancel(taskId)
    this.saveCancellation(taskId)
  }

  /** Cancelled here, but a restart would still run it: the save failed. */
  unsavedCancel(taskId: string): boolean {
    return this.unsavedCancels.has(taskId)
  }

  private unsavedCancels = new Set<string>()

  private saveCancellation(taskId: string): void {
    this.unsavedCancels.add(taskId)
    try {
      this.checkpoint()
    } catch (error) {
      throw new Error('Task cancelled in this session but not saved. Retry cancellation before closing the app. ' +
        (error instanceof Error ? error.message : String(error)))
    }
  }

  retryTask(swarmId: string, taskId: string, note?: string): void {
    const swarm = this.swarms.get(swarmId)
    if (this.tasks?.get(taskId)?.swarmId !== swarmId || !swarm) throw new Error('No such task.')
    if (swarm.status !== 'running') throw new Error('Resume or restart the swarm first.')
    this.tasks.retry(taskId, note)
  }

  private now(): number {
    return (this.deps.now ?? Date.now)()
  }

  /** The one place member state is computed: the swarm board and the terminal headers both show this. */
  memberStates(): SwarmMemberState[] {
    const out: SwarmMemberState[] = []
    for (const swarm of this.swarms.values()) for (const m of swarm.members) out.push(this.memberState(swarm, m))
    return out
  }

  /** What a member has used in this swarm so far, over all its sessions. It never goes back. */
  private usageOf(swarmId: string, paneId: string): SwarmMemberUsage | undefined {
    const key = `${swarmId}:${paneId}`
    const reading = this.exited.has(paneId) ? undefined : this.deps.usage?.(paneId)
    const live = memberUsage(reading)
    let use = this.spent.get(key)
    if (!reading || !live) return use?.total
    if (!use) this.spent.set(key, use = { base: null })
    const process = this.deps.info?.(paneId)?.startedAt
    const counted = live.requests > 0 || live.input > 0 || live.output > 0
    // Readings normally go on over a replaced process. When its counts start again lower, it is another
    // conversation. The price alone proves nothing: it falls when the same session goes on with a cheaper model.
    if (use.last && process !== undefined && process !== use.process && (['requests', 'input', 'output'] as const).some(k => live[k] < use.last![k])) {
      // Codex reports its plan limits before any use. That says nothing about a session that may have been resumed.
      if (counted || this.deps.resumed?.(paneId) === false) this.closeSegment(use)
    }
    if (!counted) {
      if (!use.total) return live
      const { quota5h, quotaWeek, quotaResetsAt } = live
      return use.total = { ...withoutQuota(use.total), quota5h, quotaWeek, quotaResetsAt }
    }
    if (!use.last) use.process = process
    use.last = live
    // Only a session known to be new starts from zero.
    if (use.base === undefined) use.base = this.deps.resumed?.(paneId) === false ? null : { ...reading.totals }
    // The live price is that of the whole session at its present model, which may be named after the first reading.
    const base = use.base && { requests: use.base.requests, input: use.base.input, output: use.base.output, usd: costOf(reading.model, use.base) }
    const total = use.past ? addUsage(use.past, live, base ?? undefined) : { ...live }
    // Never lower than shown before, e.g. when the model and so the price of the whole session changes.
    for (const k of COUNTED) if (use.total?.[k] !== undefined) total[k] = Math.max(use.total[k], total[k] ?? 0)
    return use.total = total
  }

  private closeSegment(use: MemberSpending): void {
    use.past = use.total = use.total && withoutQuota(use.total)
    use.base = use.last = undefined
  }

  /** A CLI ended: what it used is kept, and the next session in this pane is added to it. */
  private closeUse(paneId: string): void {
    for (const s of this.swarms.values()) {
      if (!s.members.some(m => m.paneId === paneId)) continue
      // It may have used more since the last look.
      this.usageOf(s.id, paneId)
      const use = this.spent.get(`${s.id}:${paneId}`)
      if (use?.total) this.closeSegment(use)
    }
  }

  private memberState(swarm: Swarm, member: SwarmMember): SwarmMemberState {
    const st = this.panes.get(member.paneId)
    let activity: SwarmMemberActivity = 'left'
    if (st?.swarmId === swarm.id && swarm.status === 'running' && !this.exited.has(member.paneId)) {
      const s = this.deps.status(member.paneId)
      activity = s === 'working' || s === 'starting' ? 'working' : s === 'waiting' ? 'approval' : s === 'idle' ? 'idle' : 'left'
    }
    const state: SwarmMemberState = { swarmId: swarm.id, name: member.name, paneId: member.paneId, activity, pending: 0 }
    const usage = this.usageOf(swarm.id, member.paneId)
    if (usage) state.usage = usage
    const checks = this.checks.get(swarm.id + ':' + member.paneId)
    if (checks?.size) state.checks = checks.size
    if (!st || st.swarmId !== swarm.id || activity === 'left') {
      if (swarm.status === 'running' || swarm.interrupted)
        state.pending = this.messagesOf(swarm.id).filter(m => !m.quiet && m.pendingPaneIds?.includes(member.paneId)).length
      return state
    }
    if (st.attempt && st.attempt.kind !== 'chat') {
      const a = st.attempt
      // There is no chat message to carry these checkpoint fields.
      Object.assign(state, { submission: { kind: a.kind, taskId: st.lease?.taskId, process: a.process,
        at: a.entered ?? a.started, state: a.entered !== undefined ? 'sent' : a.outcome ?? 'sending' } })
    }
    state.hold = st.hold
    const first = checks && [...checks].map(m => m.deliveries![member.paneId])
      .find(d => d.state === 'unknown' && (d.process === st.startedAt || this.deps.resumed?.(member.paneId)))
    if (!state.hold && first) state.hold = { kind: 'unconfirmed', text: first.reason ?? 'Check delivery in the terminal.', at: first.at }
    if (!state.hold && (st.deferred?.size || st.briefing?.held || st.queue.length)) {
      if (swarm.paused) state.hold = { kind: 'budget', text: 'Swarm budget paused.', at: st.since }
      else if (this.heldQuestions(swarm).length) state.hold = { kind: 'question', text: 'Waiting for your answer.', at: st.since }
    }
    const mission = this.missionState(st, state.hold)
    if (mission) state.mission = mission
    const issue = this.deps.toolApprovalIssue?.(member.paneId)
    if (issue && issue.at >= st.since) state.warning = { text: `Permission rejection during swarm calls: ${issue.tools.join(', ')}. A request did not reach WSA.`, at: issue.at }
    if (!state.warning && st.briefingFailedAt !== undefined) {
      state.warning = { text: 'Swarm could not submit the mission. Open the Lead terminal to check its input.', at: st.briefingFailedAt }
    }
    if (!state.warning && member.role === 'coordinator' && st.briefing && this.now() - st.since >= this.timing.blindBriefingMs) {
      state.warning = { text: 'The mission is still waiting for the Lead terminal. Open Terminals and check the CLI.', at: st.since + this.timing.blindBriefingMs }
    }
    // cc waits for the member's next real message, so it is not counted as waiting work.
    state.pending = st.queue.filter((id) => {
      const message = this.messages.get(id)
      return message && !message.quiet
    }).length
    const cur = st.attempt?.messages.find(m => !isSettled(m.deliveries![member.paneId]))
    const task = st.lease ? this.tasks?.get(st.lease.taskId) : undefined
    if (task) state.current = { from: TASKS_SENDER, text: `${task.reviewerId === member.paneId ? 'Reviewing' : 'Task'}: ${clip(task.title, 200)}` }
    else if (cur) state.current = { messageId: cur.id, from: cur.from, text: clip(cur.text, 300) }
    else if (st.compacting)
      state.current = { from: 'WorkSpaceAgent', text: st.clearing ? `Starting over (${Math.round(st.compacting.tokens / 1000)}k tokens); findings stay in memory` : `Compacting context (${Math.round(st.compacting.tokens / 1000)}k tokens) before the next message` }
    return state
  }

  private stateKey(s: SwarmMemberState): string {
    const u = s.usage
    return JSON.stringify([s.activity, s.pending, s.hold, s.mission, s.checks, s.current?.messageId ?? s.current?.text ?? '', s.warning?.at, s.warning?.text, u?.requests, u?.context, u?.quota5h, u?.quotaWeek])
  }

  /**
   * What the user may believe about the mission: not typed yet (and why), typed without a confirmed Enter, or sent. Each
   * is a different thing to do, and only the first is safe to send again.
   */
  private missionState(st: PaneState, hold: SwarmMemberState['hold']): SwarmMemberState['mission'] {
    const m = st.mission
    if (!m) return undefined
    const waited = this.now() - m.at
    const text = m.text ?? (m.stage === 'sent'
      ? waited < this.timing.noWorkGiveUpMs ? 'Enter is confirmed. Waiting for the first sign of work.'
        : 'Enter is confirmed, but the CLI shows no turn for it. Open the terminal and look.'
      : m.stage === 'pasted' ? hold?.text ?? 'Typed into the terminal. Waiting until the CLI takes the Enter.'
      : hold ? `${hold.text} The mission follows by itself after that.`
      : waited < this.timing.blindBriefingMs ? 'The CLI is starting. The mission is typed when its input is ready.'
      : 'The terminal is not ready for input. Open it and check the CLI; the mission follows by itself after that.')
    return { stage: m.stage, text, at: m.at, ...(m.messageIds?.length && m.stage !== 'not_pasted' ? { messageIds: m.messageIds } : {}) }
  }

  private setMission(st: PaneState, stage: NonNullable<PaneState['mission']>['stage'], change: Partial<NonNullable<PaneState['mission']>> = {}): void {
    const m = st.mission
    if (m) st.mission = { from: m.from, mark: m.mark, messageIds: m.messageIds, ...change, stage, at: m.stage === stage ? m.at : this.now() }
  }

  /** The transcript shows whether the mission arrived, and that the Lead works. Without one, activity after the Enter has to do. */
  private watchMission(st: PaneState, record: TurnRecord | undefined): void {
    const m = st.mission
    if (!m || m.stage === 'not_pasted' && !st.briefing?.withNext) return
    const pane = st.member.paneId
    const own = !!record && record.startedAt >= m.from
    const proved = own && afterMark(record.prompt, m.mark) !== undefined
    const a = st.attempt
    if (a && a.entered === undefined) {
      // A chat prompt is recognized by its own envelope. A mission typed alone has only its text.
      if (a.kind !== 'briefing' || !proved) return
      this.deps.confirmPrompt?.(pane, m.mark)
      if (st.attempt === a) this.enter(st, a, record)
    } else if (st.briefing?.withNext) {
      if (!proved) return
      st.briefing = undefined
    }
    if (own || !record && this.deps.status(pane) === 'working' && this.composer(st).kind !== 'draft') st.mission = undefined
  }

  /** A tool call of a member. The Lead makes none before it has read its mission. */
  acted(paneId: string): void {
    const st = this.panes.get(paneId)
    if (!st) return
    // It may come from another CLI, or from less of a conversation, than at the last check.
    this.adoptProcess(paneId, st)
    this.watchContext(paneId, st)
    if (st.mission?.stage !== 'sent') return
    st.mission = undefined
    this.publish(st.swarmId)
  }

  /** The mission never reached the CLI for certain. Typing it again by itself could give it twice. */
  private keepMission(st: PaneState, a: Attempt, stage: 'not_pasted' | 'pasted', text: string): void {
    if (!a.briefing || !st.mission) return
    st.briefing ??= { ...a.briefing, withNext: true }
    this.setMission(st, stage, { text: `${text} It goes along with your next message to ${st.member.name}.` })
  }

  /** Emits a 'member' event for every member whose state changed since the last one sent. */
  private publish(swarmId?: string): void {
    for (const swarm of swarmId ? [this.swarms.get(swarmId)] : this.swarms.values()) {
      if (!swarm) continue
      for (const m of swarm.members) {
        const state = this.memberState(swarm, m)
        const key = this.stateKey(state)
        if (this.lastKeys.get(m.paneId) === key) continue
        this.lastKeys.set(m.paneId, key)
        this.deps.emit({ type: 'member', state })
      }
    }
  }

  private lost(d: SwarmDelivery): void {
    if (d.state === 'sending') Object.assign(d, { state: 'unknown', at: this.now(), reason: 'The CLI ended during the paste. Open the terminal and see whether it took the message.' })
    else if (d.state === 'sent' || d.state === 'working')
      Object.assign(d, { state: 'interrupted', at: this.now(), reason: 'Session ended after Enter without a confirmed answer. Check its transcript.' })
  }

  private derive(m: SwarmMessage, index = true): void {
    if (!m.deliveries) return
    const entries = Object.entries(m.deliveries)
    if (!entries.length) return
    m.pendingPaneIds = entries.filter(([, d]) => d.state === 'queued').map(([id]) => id)
    m.delivered = entries.every(([, d]) => !['queued', 'sending', 'unknown', 'unsent', 'dropped'].includes(d.state))
    m.status = messageStatus(m)
    if (!index) return
    for (const [id, d] of entries) {
      const key = m.swarmId + ':' + id
      if (!needsCheck(d)) this.checks.get(key)?.delete(m)
      else {
        if (!this.checks.has(key)) this.checks.set(key, new Set())
        this.checks.get(key)!.add(m)
      }
    }
  }

  private update(messages: SwarmMessage[]): void {
    if (!messages.length) return
    for (const message of messages) {
      this.derive(message)
      this.deps.emit({ type: 'message', message })
    }
    this.trim(messages[0].swarmId)
    this.persist()
  }

  private change(m: SwarmMessage, pane: string, state: SwarmDelivery['state'], reason?: string): void {
    const d = m.deliveries![pane] as Receipt
    const swarm = this.swarms.get(m.swarmId)
    if (swarm && this.leadContext(swarm)?.pane === pane && hasReached(state) && !hasReached(d.state)) {
      // When the Lead got it stays what it was, while the state goes on with the turn, also across a compaction. What
      // is only found out afterwards arrived when it was typed, or at some time, if an earlier version did not note when.
      const got = d.gist ? 'shown' : 'read'
      d[got] = Math.max(d[got] ?? 0, d.typed ?? 0)
    }
    d.state = state
    d.at = this.now()
    d.reason = reason
    if (isSettled(d) || state === 'queued') {
      delete d.since
      delete d.typed
      if (state === 'queued') delete d.mark
    }
    if (state === 'read' || state === 'queued') {
      delete d.gist
      delete d.shown
    }
  }

  snapshot(): SwarmSnapshot {
    return {
      swarms: [...this.swarms.values()],
      members: this.memberStates(),
      messages: [...this.messages.values()].sort((a, b) => a.at - b.at || (a.seq ?? 0) - (b.seq ?? 0)),
      tasks: this.tasks?.list() ?? []
    }
  }

  /** What the last save was given of `unbriefed`, by swarm. */
  private savedUnbriefed = new Map<string, string>()

  private forStorage(snapshot = this.snapshot()): SwarmSnapshot {
    snapshot.swarms = snapshot.swarms.map(({ unbriefed: _, ...swarm }) => {
      const unbriefed = swarm.status === 'running' || swarm.interrupted ? this.unbriefed(swarm.id) : []
      this.savedUnbriefed.set(swarm.id, unbriefed.join())
      return storedSwarm({ ...swarm, ...(unbriefed.length ? { unbriefed } : {}) })
    })
    return snapshot
  }

  /** A conversation can exist without its briefing: the user can work in a pane before the app gets to type there. */
  private unbriefed(swarmId: string): string[] {
    const swarm = this.swarms.get(swarmId)
    return (swarm?.members ?? []).map(m => m.paneId).filter(id => {
      const st = this.panes.get(id), b = st?.briefing
      if (st?.swarmId !== swarmId) return !!swarm!.unbriefed?.includes(id)
      return !!b && !b.notice && !b.withNext && st.attempt?.briefing !== b
    })
  }

  private persist(): void {
    this.deps.save(this.forStorage())
  }

  private checkpoint(data?: SwarmSnapshot): void {
    if (!this.deps.checkpoint) return
    const snapshot = this.forStorage(data)
    this.deps.checkpoint(snapshot)
    this.didSave(snapshot)
  }

  /** A full save by any swarm covers all stopped teams. A journal append does not. */
  didSave(snapshot: SwarmSnapshot): void {
    for (const t of snapshot.tasks ?? []) if (t.status === 'cancelled') this.unsavedCancels.delete(t.id)
    for (const stored of snapshot.swarms) {
      const swarm = this.swarms.get(stored.id)
      if (!swarm?.unsaved || stored.status !== 'stopped' || stored.interrupted) continue
      delete swarm.unsaved
      this.deps.emit({ type: 'swarm', swarm })
    }
  }

  private messagesOf(swarmId: string): SwarmMessage[] {
    return [...this.messages.values()].filter((m) => m.swarmId === swarmId)
  }

  private trim(swarmId: string): void {
    const all = this.messagesOf(swarmId)
    if (all.length <= MAX_MESSAGES_PER_SWARM) return
    // The oldest leave first, also when some came back from the archive just now.
    all.sort((a, b) => a.seq! - b.seq!)
    const open = new Set(openQuestions(all, swarmId))
    // A blocker the Lead has not settled must be found by its next decision, however old it is. A team that has nothing to
    // decide yet can talk for days, so there only its number stays.
    const swarm = this.swarms.get(swarmId)!
    const lead = this.leadContext(swarm)
    const tasks = new Map(this.tasksOf(swarmId).map(t => [t.id, t]))
    const decides = !!swarm.quality || [...tasks.values()].some(t => t.status !== 'cancelled')
    const unsettled = (m: SwarmMessage): boolean => !!m.about && !m.resolved && !!askKind(m.text)
    const undecided = (seq: number, about: string[]): boolean => about.some(id => sinceAcceptance(seq, tasks.get(id)))
    const report = (m: SwarmMessage): boolean => !!lead && !!m.about && !askKind(m.text) && m.deliveries?.[lead.pane]?.state !== 'dropped' && undecided(m.seq!, m.about)
    // A report the Lead has yet to read stays as well. One it has read can go: it is wanted again only if the Lead forgets it.
    // Neither can one leave that a decision under way was made without, or nothing would tell it so.
    const deciding = [...this.deciding].filter(([, id]) => id === swarmId).map(([began]) => began)
    const needed = (m: SwarmMessage): boolean => deciding.some(began => !!m.deliveries?.[lead!.pane] && unweighed(m.seq!, began))
      || (unsettled(m) ? decides : report(m) && seenBy(m, lead!) !== 'full')
    const settled = all.filter(m => messageSettled(m) && !open.has(m) && !needed(m))
    const expired = settled.slice(0, -MAX_MESSAGES_PER_SWARM)
    if (!expired.length) return
    try {
      this.deps.archive?.append(swarmId, expired)
    } catch {
      // Retry on the next trim. The snapshot remains the only copy of these originals.
      return
    }
    const filed = new Map((swarm.filed ?? []).filter(f => !f.report || undecided(f.seq, f.report.tasks)).map(f => [f.seq, f]))
    for (const m of expired) {
      if (m.from === TASKS_SENDER && m.task && m.task.version > (swarm.reported?.[m.task.id] ?? 0)) {
        swarm.reported = { ...swarm.reported, [m.task.id]: m.task.version }
      }
      if (unsettled(m)) filed.set(m.seq!, { seq: m.seq! })
      else if (report(m)) filed.set(m.seq!, { seq: m.seq!, report: { tasks: m.about!, read: readAt(m, lead!.pane)! } })
      this.messages.delete(m.id)
    }
    swarm.filed = [...filed.values()]
  }

  /** What a decision needs comes back from the archive. A message that is lost there still has to be settled. */
  private recall(swarm: Swarm, needs: (f: SwarmFiled) => boolean): void {
    const lead = this.leadContext(swarm)
    if (!swarm.filed?.length || !lead) return
    // After a crash the journal can hold one that was back already, with how it ended. The archive has only its old state.
    const live = new Set(this.messagesOf(swarm.id).map(m => m.seq))
    swarm.filed = swarm.filed.filter(f => !live.has(f.seq))
    const wanted = new Map(swarm.filed.filter(needs).map(f => [f.seq, f]))
    if (!wanted.size) return
    const originals = new Map<number, SwarmMessage>()
    try {
      for (const m of this.deps.archive?.find(swarm.id, [...wanted.keys()]) ?? []) originals.set(m.seq!, m)
    } catch (error) {
      throw new Error(`Not decided. Earlier messages (${[...wanted.keys()].slice(0, 20).map(n => '#' + n).join(', ')}${wanted.size > 20 ? ', …' : ''}) could not be read from the archive: ${error instanceof Error ? error.message : String(error)}. Try again, or tell the user.`)
    }
    const at = this.now()
    const back = [...wanted.values()].map(({ seq, report }): SwarmMessage => originals.get(seq) ?? {
      id: randomUUID(), swarmId: swarm.id, from: 'Archive', to: lead.name, seq, at, delivered: true, status: 'delivered', pendingPaneIds: [], about: report?.tasks ?? [],
      text: `REVIEW: the text of message #${seq} is gone from the archive. Ask the team what it was about before you settle it.`,
      // Nothing waits for the terminal, but nobody has seen this either.
      deliveries: { [lead.pane]: { state: 'read', at, gist: true } }
    })
    swarm.filed = swarm.filed.filter(f => !wanted.has(f.seq))
    // No trim: a team without tasks would put them away again before they are settled.
    for (const message of back) {
      this.derive(message)
      this.messages.set(message.id, message)
      this.deps.emit({ type: 'message', message })
    }
    this.persist()
  }

  getSwarm(id: string): Swarm | undefined {
    return this.swarms.get(id)
  }

  /** The running swarm and member a grid pane belongs to. */
  findMember(paneId: string): { swarm: Swarm; member: SwarmMember } | undefined {
    const st = this.panes.get(paneId)
    const swarm = st && this.swarms.get(st.swarmId)
    if (!st || !swarm || swarm.status !== 'running' || !this.alive(st.member)) return undefined
    return { swarm, member: st.member }
  }

  membershipError(paneId: string): string {
    const matches = [...this.swarms.values()].filter(s => s.members.some(m => m.paneId === paneId))
    const active = matches.find(s => s.status === 'running')
    if (active) return this.panes.has(paneId)
      ? 'Your terminal CLI exited. Restart the CLI in its original pane and retry.'
      : 'This pane is detached. Open Swarm recovery and attach the original terminal with Resume.'
    if (matches.some(s => s.interrupted)) return 'Swarm recovery is pending. Open Swarm and review sessions before choosing Resume.'
    if (matches.length) return 'This swarm stopped. Start a new swarm and use a member terminal.'
    return 'This pane has never joined a swarm. Use a team terminal or start a new swarm.'
  }

  /** Consume the pending Lead briefing only after the native CLI starts successfully. */
  launchPane(paneId: string, start: (initialPrompt?: string) => void): void {
    const st = this.panes.get(paneId)
    if ((st && this.swarms.get(st.swarmId)?.recovered) || st?.member.role !== 'coordinator' || st.member.agent !== 'codex' || !st.briefing) return start()
    // Without a record of it the CLI starts empty. The mission is typed there as soon as there can be one.
    if (this.launchBriefed(st, prompt => { start(prompt); return true }) === undefined) start()
  }

  /**
   * Starts the CLI with the mission as its first prompt. The disk learns first that its conversation may have it, or a
   * crash would give it twice. Undefined when that cannot be saved: then nothing was started.
   */
  private launchBriefed(st: PaneState, start: (prompt: string) => boolean): boolean | undefined {
    const { briefing, mission } = st, from = this.now(), prompt = this.nativeLeadPrompt(st)
    let given: boolean | undefined
    const taken = (): void => {
      st.briefing = undefined
      this.setMission(st, 'sent', { from })
    }
    try {
      taken()
      try { this.checkpoint() } catch { return undefined }
      given = false
      given = start(prompt)
      // The start itself can count as a new conversation that has yet to be given its briefing.
      if (given) taken()
      return given
    } finally {
      if (!given) Object.assign(st, { briefing, mission })
    }
  }

  private nativeLeadPrompt(st: PaneState): string {
    const recovery = st.briefing?.resumeFresh ? ' Check existing tasks and the mission board before continuing unfinished work. Preserve pending decisions and never duplicate interrupted assignments.' : ''
    return `Start Swarm mission ${st.swarmId}. Call the workspace_agent list_team tool with includeBriefing set to true. Read the full mission and carry it out as Lead.${recovery}`
  }

  /** Panes of running swarms; the screen mirror watches these. */
  watchedPanes(): string[] {
    return [...this.panes.keys()]
  }

  start(input: SwarmStartInput): Swarm {
    const mission = String(input?.mission ?? '').trim()
    if (!mission) throw new Error('A swarm needs a mission.')
    if (!input.root || !input.workspaceId) throw new Error('A swarm needs a workspace.')
    const members = Array.isArray(input.members) ? input.members : []
    if (members.length === 0) throw new Error('A swarm needs at least one member.')
    const names = new Set<string>()
    const paneIds = new Set<string>()
    const clean: SwarmMember[] = []
    for (const m of members) {
      const name = String(m?.name ?? '').trim()
      if (!name) throw new Error('Every member needs a name.')
      if (name.length > MAX_NAME || /[\r\n]/.test(name)) throw new Error(`Invalid member name "${name.slice(0, MAX_NAME)}".`)
      if (RESERVED_NAMES.includes(name.toLowerCase())) throw new Error(`"${name}" is reserved; pick another member name.`)
      if (names.has(name.toLowerCase())) throw new Error(`Member names must be unique ("${name}" appears twice).`)
      names.add(name.toLowerCase())
      if (m.agent !== 'claude' && m.agent !== 'codex' && m.agent !== 'antigravity') {
        throw new Error(`Member "${name}": agent must be "claude", "codex" or "antigravity".`)
      }
      if (!SWARM_ROLES.some((r) => r.role === m.role)) throw new Error(`Member "${name}": unknown role "${m.role}".`)
      if (!m.paneId) throw new Error(`Member "${name}" has no pane.`)
      if (paneIds.has(m.paneId) || this.panes.has(m.paneId)) throw new Error(`Pane of "${name}" is already used by a swarm.`)
      paneIds.add(m.paneId)
      clean.push({
        paneId: m.paneId, name, role: m.role, agent: m.agent,
        ...(typeof m.model === 'string' ? { model: m.model.trim() } : {}),
        ...(isReasoningEffort(m.reasoningEffort) ? { reasoningEffort: m.reasoningEffort } : {}),
        ...(m.speed === 'normal' || m.speed === 'fast' ? { speed: m.speed } : {}),
        ...(typeof m.modelLabel === 'string' ? { modelLabel: m.modelLabel.trim() } : {})
      })
    }
    if (clean.filter((m) => m.role === 'coordinator').length !== 1) throw new Error('A swarm needs exactly one Lead (coordinator) to own direction and acceptance.')
    const id = randomUUID()
    const swarm: Swarm = {
      id,
      workspaceId: input.workspaceId,
      root: input.root,
      mission,
      members: clean,
      status: 'running',
      boardSlug: swarmBoardSlug(id),
      createdAt: this.now()
    }
    const budget = cleanBudget(input.budget)
    if (budget) swarm.budget = budget
    this.swarms.set(id, swarm)
    for (const member of clean) {
      this.panes.set(member.paneId, {
        swarmId: id,
        member,
        queue: [],
        briefing: { text: buildBriefing(swarm, member) },
        ...(member.role === 'coordinator' ? { mission: newMission(this.now()) } : {}),
        busyUntil: 0,
        since: this.now()
      })
    }
    try {
      this.checkpoint()
    } catch (error) {
      this.swarms.delete(id)
      for (const m of clean) this.panes.delete(m.paneId)
      throw error
    }
    this.persist()
    this.deps.emit({ type: 'swarm', swarm })
    this.publish(id)
    this.pump()
    return swarm
  }

  stop(swarmId: string): SwarmStopResult {
    const swarm = this.swarms.get(swarmId)
    if (!swarm) return { saved: false, reason: 'No such swarm.' }
    const running = swarm.status === 'running'
    const abandoning = swarm.interrupted
    // Invalidate the running team and any recovery plan before callbacks can pump more work.
    swarm.status = 'stopped'
    delete swarm.interrupted
    const changed: SwarmMessage[] = []
    for (const m of this.messagesOf(swarmId)) {
      let dirty = false
      // Old snapshots can have a queued message with no recipient ids left to attach.
      if (m.to !== 'user' && !m.deliveries && !m.delivered && (!m.status || m.status === 'queued')) {
        m.status = 'dropped'
        dirty = true
      }
      for (const [id, d] of Object.entries(m.deliveries ?? {})) {
        const before = d.state
        if (before === 'queued') this.change(m, id, 'dropped', 'Swarm stopped before delivery.')
        else this.lost(d)
        if (before !== d.state) dirty = true
      }
      if (dirty) changed.push(m)
    }
    this.update(changed)
    if (running || abandoning) this.tasks?.stopSwarm(swarmId)
    // Release only our own leases. The terminals remain under the user's control.
    for (const m of swarm.members) {
      const pane = this.panes.get(m.paneId)
      if (pane?.swarmId === swarmId) {
        pane.restarting?.fail(new TaskStop('Swarm stopped.'))
        if (pane.lease?.turn) this.signal(pane.lease.turn, 'exited')
        this.panes.delete(m.paneId)
        this.exited.delete(m.paneId)
      }
    }
    if (running) this.publish(swarmId)
    const retry = !!swarm.unsaved
    try {
      if (!this.deps.checkpoint) throw new Error('Storage unavailable.')
      this.checkpoint()
    } catch (error) {
      const reason = 'Stopped in this session. Could not save Stop. Retry before closing the app. ' +
        (error instanceof Error ? error.message : String(error))
      swarm.unsaved = { at: this.now(), text: reason }
      this.persist()
      this.deps.emit({ type: 'swarm', swarm })
      this.deps.notify('Swarm stopped but not saved', reason)
      return { saved: false, reason }
    }
    // didSave already announced a successful retry.
    if (!retry) this.deps.emit({ type: 'swarm', swarm })
    if (running) this.deps.notify('Swarm stopped', 'The terminals are still open; you control them by hand now.')
    return { saved: true }
  }

  async reconcileMerges(): Promise<void> {
    await this.tasks?.reconcileMerges(mergeState)
  }

  private questions(swarmId: string): string[] {
    return openQuestions(this.messagesOf(swarmId), swarmId).map(m => m.id)
  }

  /** Questions that were open at the last resume. Later ones hold nothing, as in any running swarm. */
  private heldQuestions(swarm: Swarm): string[] {
    const asked = swarm.resumeQuestions
    return asked?.length ? this.questions(swarm.id).filter(id => asked.includes(id)) : []
  }

  /**
   * Terminals are children of the app: the old process ended with it, and a resumed CLI does not continue its turn
   * by itself. So only a terminal that is busy or not ready right now can still be doing something with the task.
   */
  private unresolved(task: SwarmTask): boolean {
    const members = this.swarms.get(task.swarmId)?.members ?? []
    return interruptedPanes(task).some(id => {
      const status = this.deps.status(id)
      if (!status || status === 'exited') return false
      const st = this.panes.get(id)
      // Whatever was typed since the resume needed an idle, ready terminal first.
      if (st?.swarmId === task.swarmId && (st.lease || st.submittedAt)) return false
      if (status !== 'idle') return true
      const agent = members.find(m => m.paneId === id)?.agent
      const state = agent && screenState(agent, this.deps.screen(id))
      const since = st?.since ?? this.deps.info?.(id)?.startedAt ?? 0
      return state === 'dialog' || (state === 'loading' && this.now() - since < this.timing.blindBriefingMs)
    })
  }

  private sameProcess(st: PaneState): boolean {
    const pane = st.member.paneId
    const process = this.deps.info?.(pane)?.startedAt
    return this.panes.get(pane) === st && !this.exited.has(pane) && this.deps.status(pane) !== 'exited' &&
      (st.startedAt === undefined || !this.deps.info || st.startedAt === process)
  }

  private loseProcess(st: PaneState): void {
    const pane = st.member.paneId
    const a = st.attempt
    if (st.lease?.turn && !st.lease.turn.ended) this.signal(st.lease.turn, a && a.entered === undefined ? 'unsent' : 'exited')
    const changed = this.messagesOf(st.swarmId).filter(m => {
      const d = m.deliveries?.[pane]
      if (!d) return false
      const before = d.state
      this.lost(d)
      return before !== d.state
    })
    this.complete(st)
    if (a && a.entered === undefined && a.outcome !== 'not_pasted') {
      this.keepMission(st, a, 'pasted', 'The CLI ended before Enter was confirmed. Open the terminal and see whether the mission is there.')
    } else if (st.mission?.stage === 'sent') this.setMission(st, 'sent', { text: 'The CLI ended before it showed any work on the mission. Open the terminal and look.' })
    if (st.releasing) {
      st.releasing = false
      st.lease = undefined
    }
    st.busyUntil = 0
    st.compacting = undefined
    st.briefingFailedAt = undefined
    this.update(changed)
  }

  /** Whether the limit cut the prompt of this task, before or during its continuation. */
  private cutTask(a: Attempt, record?: TurnRecord): boolean {
    const root = record?.continuationOf ?? (record?.limit ? record : undefined)
    return a.kind === 'task' && !!a.mark && !!root && root.startedAt >= a.started &&
      afterMark(root.prompt, a.mark) === squash(a.text.slice(a.mark.length))
  }

  /** Ignore intentional restarts while a lease waits for its fresh session. */
  /** Another CLI runs in this pane than the one the app last took note of. */
  private replaced(paneId: string, st: PaneState): boolean {
    const at = this.deps.info?.(paneId)?.startedAt
    return at !== undefined && at !== st.startedAt && (st.startedAt !== undefined || this.exited.has(paneId))
  }

  private adoptProcess(paneId: string, st: PaneState): void {
    const status = this.deps.status(paneId)
    const at = this.deps.info?.(paneId)?.startedAt
    if (status === 'exited' && !this.exited.has(paneId)) {
      this.onStatus(paneId, 'exited')
      return
    }
    if (st.restarting || !status || status === 'exited' || at === undefined || at === st.startedAt) return
    const first = st.startedAt === undefined && !this.exited.has(paneId)
    const resumed = this.deps.resumed?.(paneId)
    // The account switch can win the race with our first poll of the interrupted turn.
    const a = st.attempt
    const record = resumed && st.lease && a?.kind === 'task' && !a.limited ? this.deps.turnRecord?.(paneId) : undefined
    const resumingTask = !!a && (!!a.limited || this.cutTask(a, record))
    // Leave the old identity in place (sameProcess stays false) while the resumed
    // transcript catches up. Never take the new process's screen as the task report.
    if (!first && resumed && st.lease && a?.entered !== undefined && !resumingTask &&
        (!record || record.open || record.startedAt < a.started) &&
        (this.now() < at + LIMIT_GRACE_MS || this.deps.turnRefreshing?.(paneId))) return
    // Nothing of a held task reached the old CLI, so the resumed one can still take it.
    const untyped = resumed && a?.kind === 'task' && a.outcome === 'not_pasted'
    if (!first && !untyped && (!resumed || (st.lease && !resumingTask) || a?.entered === undefined)) this.loseProcess(st)
    if (!first && st.attempt && resumed) {
      // Identity changes invalidate asynchronous reads even on a resumed CLI.
      st.attempt = { ...st.attempt, process: at, reading: false, prompts: st.attempt.limited ? 0 : st.attempt.prompts }
    }
    st.startedAt = at
    if (first) return
    this.exited.delete(paneId)
    st.since = this.now()
    const swarm = this.swarms.get(st.swarmId)
    // The CLI that ended may have taken the mission. Its replacement gets it with the next message, not by itself.
    const withNext = st.briefing?.withNext
    if (swarm && resumed === false && st.member.role === 'coordinator' && !withNext) st.mission = newMission(this.now())
    // Without word that the conversation goes on, the Lead counts as knowing nothing, like when a swarm is resumed.
    if (!resumed) this.newConversation(st)
    if (swarm && resumed === false)
      st.briefing = { text: [buildBriefing(swarm, st.member, true), ...this.askedBy(swarm, st.member)].join('\n'), rebind: true, held: st.briefing?.held || this.onHold(st), ...(withNext ? { withNext } : {}) }
  }

  /** Its questions to the user, as this member knows them: an answer that still waits for its terminal has not reached it. */
  private askedBy(swarm: Swarm, member: SwarmMember): string[] {
    const known = this.messagesOf(swarm.id).filter(m => m.from !== 'user' || !m.pendingPaneIds?.includes(member.paneId))
    return openQuestions(known, swarm.id).filter(m => m.from === member.name).map(m => `You asked the user before the restart: ${clip(m.text, 1500)}`)
  }

  /** Pure observation. Use precisely the same plan at the point of attachment.
   * Legacy messages without recipient IDs cannot safely be matched from display names. */
  recovery(swarmId: string, bindings?: Set<string>): SwarmRecovery {
    const swarm = this.swarms.get(swarmId)
    if (!swarm) throw new Error('Unknown swarm.')
    const tasks = this.tasksOf(swarmId)
    const questions = swarm.interrupted ? this.questions(swarmId) : this.heldQuestions(swarm)
    const interrupted = !!swarm.interrupted
    const paused = !!swarm.paused || budgetShare(swarm.budget, swarmSpend(this.memberStates(), swarmId)) >= 1
    const queued = this.messagesOf(swarmId).filter(m => m.to !== 'user' && (m.pendingPaneIds?.length ||
      !m.deliveries && !m.delivered && (!m.status || m.status === 'queued')))
    const sessions = swarm.members.map(({ paneId, role, agent }): SwarmRecovery['sessions'][number] => {
      const status = this.deps.status(paneId)
      const terminal = !status ? this.exited.has(paneId) ? 'exited' : 'missing'
        : status === 'starting' || status === 'exited' ? status : 'running'
      const info = this.deps.info?.(paneId)
      const current = this.panes.get(paneId)
      const mismatch = bindings && !bindings.has(paneId) || info && (info.agent !== agent || !sameRoot(info.cwd, swarm.root)) ||
        current && current.swarmId !== swarmId || swarm.members.filter(m => m.paneId === paneId).length !== 1
      const attached = !interrupted && current?.swarmId === swarmId
      const attach = terminal === 'running' && !mismatch && !current && (interrupted || !!swarm.recovered)
      const resumed = attach || attached ? this.deps.resumed?.(paneId) : undefined
      const session = resumed === undefined ? 'unknown' : resumed ? 'resumed' : 'new'
      const leases = tasks.filter(t => interruptedPanes(t).includes(paneId))
      const hold: SwarmRecovery['sessions'][number]['hold'] = mismatch ? 'Pane identity changed'
        : !attach && !(attached && terminal === 'running') ? terminal === 'running' ? 'Detached' : terminal
        : leases.some(t => this.unresolved(t)) ? 'Reconcile original task session'
        : status === 'waiting' || screenState(agent, this.deps.screen(paneId)) === 'dialog' ? 'Waiting for input'
        : attached ? undefined : questions.length ? 'Waiting for user'
        : paused ? 'Budget paused' : undefined
      const pending = queued.filter(m => m.pendingPaneIds?.includes(paneId))
      const checkIds = [...(this.checks.get(swarmId + ':' + paneId) ?? [])].map(m => m.id)
      const uncertain = this.uncertain(swarmId, paneId, info?.startedAt)
      const ready = attach && !hold && !uncertain && pending.some(m => !m.quiet)
      const messageIds = ready ? pending.map(m => m.id) : []
      const brief = attach && !hold && !uncertain && (role === 'coordinator' || ready)
      const briefed = resumed && !swarm.unbriefed?.includes(paneId)
      return { paneId, terminal, session, startedAt: info?.startedAt, attach, attached, hold, taskIds: leases.map(t => t.id),
        ...(checkIds.length ? { checkIds } : {}), briefing: brief ? briefed ? 'notice' : 'full' : 'none', messageIds, held: pending.length - messageIds.length }
    })
    return { swarmId, sessions, paused, questions,
      unlinked: queued.filter(m => !m.pendingPaneIds?.length || m.pendingPaneIds.some(id => !sessions.some(s => s.paneId === id))).length,
      leadTasks: tasks.filter(t => ['failed', 'awaiting_lead'].includes(t.status)).map(t => t.id) }
  }

  resume(swarmId: string, expected?: SwarmRecovery, bindings?: Set<string>): Swarm {
    const swarm = this.swarms.get(swarmId)
    if (!swarm) throw new Error('Unknown swarm.')
    const first = swarm.status === 'stopped' && !!swarm.interrupted
    // Members whose terminal came up later join a running swarm through the same check.
    if (!first && !(swarm.status === 'running' && swarm.recovered)) throw new Error('Only a swarm interrupted by an app restart can be resumed.')
    const plan = this.recovery(swarmId, bindings)
    // In a running swarm the members already connected keep working, so only those about to join must be unchanged.
    const shown = (p: SwarmRecovery): string => JSON.stringify(first ? p : [p.swarmId, p.paused, p.questions, p.sessions.filter(s => !s.attached)])
    if (expected && shown(expected) !== shown(plan)) throw new Error('Sessions changed. Check again before resuming.')
    if (!plan.sessions.some(p => p.attach)) throw new Error('No matching terminals are running (panes may be missing or still starting). Check again.')
    const messages = this.messagesOf(swarmId)
    for (const session of plan.sessions) {
      if (!session.attach) continue
      const member = swarm.members.find(m => m.paneId === session.paneId)!
      const briefed = session.session === 'resumed' && !swarm.unbriefed?.includes(member.paneId)
      const text = briefed
        ? `WorkSpaceAgent restarted and your session was resumed. You are still ${member.name} (${member.role}) in this swarm; check the board ${swarm.boardSlug}; teammates may have lost in-flight messages. If this conversation does not show your swarm briefing, call list_team with includeBriefing set to true before you go on.\n` +
          'Current contract supersedes earlier workflow instructions: Lead owns direction and product quality. Workers/reviewers provide evidence and recommendations. Checks, DONE and APPROVED never imply Lead acceptance. Use inspect_task and decide_task for versioned task decisions, record_integrated for manually integrated work, update_quality for product criteria/integration assessment. Review/tool failures never authorize code repairs.\n' +
          (member.agent === 'codex' && member.role === 'coordinator' ? 'This new CLI launch configures per-tool approval for the local workspace_agent tools. Re-evaluate pending delegation with create_tasks/send_message and inspect their actual results; an approval error from the previous process does not prove this launch is still blocked. Preserve existing work and avoid duplicate assignments.\n' : '') +
          SWARM_MEMORY_HINT + '\n' +
          (member.role === 'coordinator' ? `${LEAD_WORK_STRATEGY} New tasks default to your own session. Request review for user or project requirements, or ask a specific question left open by checks.\nRestored tasks needing decisions: ${this.tasksOf(swarm.id).filter((t) => !['done', 'cancelled'].includes(t.status)).map((t) => `${t.id} ${t.status} v${t.version ?? 0}${t.note ? ` (${clip(t.note, 180)})` : ''}`).join('; ') || 'none'}. Product quality: ${swarm.quality?.status ?? 'not assessed'}. Continue independent work; results notify you without polling.` : 'Act on the request following this notice and preserve current work. If no request follows, wait for the next prompt.')
        : session.session === 'resumed' ? buildBriefing(swarm, member, true).replace('Your CLI started a fresh session after an app restart', 'The app restarted before it could give you this briefing')
        : buildBriefing(swarm, member, true).replace('Your CLI started a fresh session', session.session === 'unknown' ? 'Your CLI session state is unknown' : 'Your CLI started a fresh session')
      this.exited.delete(member.paneId)
      this.panes.set(member.paneId, {
        swarmId, member, queue: [], startedAt: session.startedAt,
        briefing: {
          text: [text, 'Keep all pending decisions on hold. Never repeat an interrupted assignment.', ...this.askedBy(swarm, member)].join('\n'),
          resumeFresh: session.session === 'new',
          // Not taken from session.hold: that names only the first obstacle, and a terminal prompt comes before these.
          held: plan.paused || plan.questions.length > 0,
          ...(briefed ? { notice: true as const } : {})
        },
        // A conversation that was given its mission has it; only the notice about the restart is new.
        ...(member.role !== 'coordinator' ? {} : { context: { tokens: session.session === 'resumed' ? swarm.leadTokens : undefined, at: swarm.leadTokensAt }, ...(briefed ? {} : { mission: newMission(this.now()) }) }),
        busyUntil: 0, since: this.now()
      })
      if (member.role === 'coordinator' && session.session !== 'resumed') {
        delete swarm.leadTokens
        this.leadForgets(swarm)
      }
    }
    swarm.status = 'running'
    delete swarm.interrupted
    swarm.recovered = true
    if (first) swarm.resumeQuestions = plan.questions
    if (plan.paused) swarm.paused = true
    for (const message of messages) {
      if (message.delivered || message.to === 'user') continue
      const joining = plan.sessions.filter(p => p.attach && message.pendingPaneIds?.includes(p.paneId))
      if (!joining.length) continue
      for (const p of joining) {
        const st = this.panes.get(p.paneId)!
        if (st.briefing?.held) (st.deferred ??= new Set()).add(message.id)
        st.queue.push(message.id)
      }
    }
    this.persist()
    this.deps.emit({ type: 'swarm', swarm })
    this.publish(swarmId)
    this.pump()
    return swarm
  }

  remove(swarmId: string): void {
    const swarm = this.swarms.get(swarmId)
    if (!swarm) return
    if (swarm.status === 'running') throw new Error('Stop the swarm before removing it.')
    // Removal can itself abandon recovery. Commit the deletion before destroying a retryable live copy.
    if (this.tasksOf(swarmId).some(t => t.status === 'merging')) throw new Error('Wait for the in-progress integration result before removing its history.')
    if (this.deps.checkpoint) {
      const snapshot = this.snapshot()
      this.checkpoint({
        swarms: snapshot.swarms.filter(s => s.id !== swarmId),
        members: snapshot.members.filter(m => m.swarmId !== swarmId),
        messages: snapshot.messages.filter(m => m.swarmId !== swarmId),
        tasks: snapshot.tasks?.filter(t => t.swarmId !== swarmId)
      })
    }
    this.tasks?.removeSwarm(swarmId)
    this.swarms.delete(swarmId)
    this.warnedLoop.delete(swarmId)
    for (const m of this.messagesOf(swarmId)) {
      this.messages.delete(m.id)
    }
    for (const m of swarm.members) {
      this.lastKeys.delete(m.paneId)
      this.checks.delete(swarmId + ':' + m.paneId)
    }
    this.persist()
    this.deps.emit({ type: 'removed', swarmId })
    this.deps.archive?.remove(swarmId)
  }

  /** The member a recipient name points at; 'coordinator' is the first coordinator. */
  private resolve(swarm: Swarm, to: string): SwarmMember | undefined {
    const key = to.trim().toLowerCase()
    if (key === 'coordinator') return swarm.members.find((m) => m.role === 'coordinator')
    return swarm.members.find((m) => m.name.toLowerCase() === key)
  }

  /**
   * Logs a message and queues it for its recipients. `from` is a member name or 'user'.
   * Throws an Error whose text is meant to be shown to the sender.
   */
  send(swarmId: string, from: string, to: string, text: string, command?: SwarmCommandInvocation, quiet = false, task?: SwarmMessage['task']): SwarmMessage {
    const item = this.prepare(swarmId, from, to, text, command, quiet, task)
    this.enqueue([item])
    if (item.duplicate && from === 'user') this.deps.notify('Already queued', 'Message #' + item.message.seq + ' is still pending.')
    return item.message
  }

  private prepare(swarmId: string, from: string, to: string, text: string, command?: SwarmCommandInvocation, quiet = false, task?: SwarmMessage['task'], staged: Prepared[] = [], named?: string, after = 0): Prepared {
    const swarm = this.swarms.get(swarmId)
    if (!swarm || swarm.status !== 'running') throw new Error('This swarm is not running.')
    let cmd: SwarmCommandInvocation | undefined
    if (command !== undefined && command !== null) {
      if (from !== 'user') throw new Error('Only the user can send skill commands.')
      cmd = validCommand(command)
    }
    const body = String(text ?? '').trim() || (cmd ? withArgs(`/${cmd.skill}`, cmd.args) : '')
    if (!body) throw new Error('Message text cannot be empty.')
    if (body.length > MAX_TEXT) throw new Error(`Message is too long (max ${MAX_TEXT} characters).`)
    const target = String(to ?? '').trim()
    if (!target) throw new Error('Recipient "to" is required.')
    const lower = target.toLowerCase()
    const names = swarm.members.map((m) => m.name).join(', ')
    // After a restart the user can answer a member whose terminal is not back yet, or whose CLI ended but can be started
    // again there: the message waits for it.
    const reachable = (m: SwarmMember): boolean => this.alive(m) ||
      (from === 'user' && !!swarm.recovered && (!this.panes.has(m.paneId) || this.deps.status(m.paneId) !== undefined))

    let recipients: SwarmMember[] = []
    let canonical = target
    if (lower === 'user') {
      canonical = 'user'
    } else if (lower === 'all') {
      canonical = 'all'
      recipients = swarm.members.filter((m) => m.name !== from && reachable(m))
      if (recipients.length === 0) throw new Error('Nobody else on the team is running.')
    } else {
      const member = this.resolve(swarm, target)
      if (!member) throw new Error(`Unknown recipient "${target}". Use a member name (${names}), "coordinator", "all" or "user".`)
      if (member.name === from) throw new Error('You cannot message yourself.')
      if (!reachable(member)) throw new Error(`${member.name} has exited; its terminal is closed.`)
      canonical = member.name
      recipients = [member]
    }

    const sender = swarm.members.find(m => m.name === from)
    const lease = sender && this.panes.get(sender.paneId)?.lease
    const current = lease && this.tasks?.get(lease.taskId)
    if (current) task = { id: current.id, version: current.version ?? 0 }
    const history = this.messagesOf(swarmId)
    const waiting = history.filter(m => m.pendingPaneIds?.length)
    // A cc by the wish of its sender asks nothing of the Lead. One that only its words turn into a cc ("OK, the parser
    // fails") still belongs to its task.
    const about = sender && !quiet && recipients.some(m => m.role === 'coordinator') ? this.concerns(swarm, body, named, current) : undefined
    if (sender && !after && acknowledges(body)) quiet = true
    const depth = sender ? (this.panes.get(sender.paneId)?.depth ?? 0) + 1 : 0
    const muted = !quiet && depth > 40 && canonical !== 'user'
    if (task && from === TASKS_SENDER) {
      const newer = history.find(m => m.from === from && m.task?.id === task.id && m.task.version > task.version)
      if (newer) return { message: newer, duplicate: true, replaces: [] }
    }
    const stale = !!task && from === TASKS_SENDER && (swarm.reported?.[task.id] ?? 0) > task.version
    const same = waiting.filter(m => m.from === from && m.to === canonical && m.text === body && m.seq! > after &&
      m.command?.skill === cmd?.skill && m.command?.args === cmd?.args && m.command?.source === cmd?.source &&
      m.task?.id === task?.id && m.task?.version === task?.version)
    // Words that still wait for a terminal are not typed there twice. The Lead has decisions waiting on them, so for the
    // Lead they are the same only while they are unsettled and about the same state of the same tasks.
    const lead = this.leadContext(swarm)?.pane
    const has = (m: SwarmMessage, pane: string): boolean => m.pendingPaneIds!.includes(pane) &&
      (pane !== lead || !about || !m.resolved && !!m.about && sameTasks(m, about))
    const covering = same.filter(m => recipients.every(r => has(m, r.paneId)))
    const duplicate = covering.find(m => !m.quiet) ?? covering[0]
    if (duplicate) {
      const promote = !!duplicate.quiet && !quiet && !muted
      return { message: duplicate, duplicate: !promote, promote, depth, replaces: [] }
    }
    let partial = false
    if (same.length && !after) {
      // Sent to all: only to those who have it no longer. An answer goes to all, so that it surely reaches who asked.
      const missing = recipients.filter(r => !same.some(m => (quiet || muted || !m.quiet) && has(m, r.paneId)))
      if (!missing.length) return { message: same.at(-1)!, duplicate: true, depth, replaces: [] }
      partial = missing.length < recipients.length
      recipients = missing
    }
    const replaces = from === TASKS_SENDER && task ? waiting.filter(m => m.from === from && m.task?.id === task.id &&
      m.task.version < task.version) : []
    const pending = [...waiting.filter(m => !replaces.includes(m)), ...staged.filter(i => !i.duplicate && !i.promote).map(i => i.message)]
    if (!stale) for (const m of recipients) {
      const refusal = refuseMessage(pending.filter(item => item.pendingPaneIds?.includes(m.paneId)), from, m.name)
      if (refusal) throw new Error(refusal)
    }
    const at = this.now()
    const message: SwarmMessage = {
      id: randomUUID(),
      swarmId,
      from,
      to: canonical,
      text: body,
      at,
      ...(task ? { task } : {}),
      deliveries: Object.fromEntries(recipients.map(m => [m.paneId, { state: 'queued', at }])),
      delivered: canonical === 'user',
      pendingPaneIds: recipients.map(m => m.paneId),
      ...(partial ? { partial } : {}),
      ...about,
      status: canonical === 'user' ? 'delivered' : 'queued',
      ...(cmd ? { command: cmd } : {}),
      ...((quiet || muted) && canonical !== 'user' && from !== 'user' ? { quiet: true } : {})
    }
    return { message, replaces, muted, depth, duplicate: stale }
  }

  /** Stage changes on copies. No queue, index, event or sequence changes until the entire call is durable. */
  private commitMessages(drafts: Map<SwarmMessage, SwarmMessage>, action: string): void {
    if (!drafts.size) return
    const changed = [...drafts.values()]
    for (const m of changed) this.derive(m, false)
    try {
      if (this.deps.journal) this.deps.journal(changed)
      else if (this.deps.checkpoint) {
        const snapshot = this.snapshot()
        snapshot.messages = [...snapshot.messages.filter(m => !drafts.has(m)), ...changed].sort((a, b) => a.at - b.at || a.seq! - b.seq!)
        this.checkpoint(snapshot)
      }
    } catch (error) {
      throw new Error(action + ': could not save swarm messages. ' + (error instanceof Error ? error.message : String(error)))
    }
    for (const [m, copy] of drafts) {
      Object.assign(m, copy)
      this.messages.set(m.id, m)
    }
  }

  private enqueue(items: Prepared[], replies?: Map<SwarmMessage, SwarmMessage>, answered: SwarmMessage[] = []): void {
    const drafts = replies ?? new Map<SwarmMessage, SwarmMessage>()
    const swarm = this.swarms.get(items[0].message.swarmId)!
    let seq = swarm.lastSeq ?? 0
    const accepted = items.filter(i => !i.duplicate)
    for (const { message, replaces, promote } of accepted) {
      for (const old of replaces) {
        const copy = structuredClone(old)
        for (const id of old.pendingPaneIds ?? [])
          this.change(copy, id, 'dropped', 'Replaced by task version ' + message.task!.version + '.')
        drafts.set(old, copy)
      }
      if (promote) drafts.set(message, { ...message, quiet: false })
      else {
        message.seq = ++seq
        drafts.set(message, message)
      }
      if (!replies && (!message.quiet || promote)) this.noteReply(swarm, message.from, message.to, drafts)
    }
    // Saved together with the answer itself, or with the same words when those still wait for their terminal.
    for (const m of answered) {
      const answer = items.find(i => i.message.to === 'all' || i.message.to === m.from)!.message
      drafts.set(m, { ...(drafts.get(m) ?? m), resolved: { by: answer.from, at: this.now(), outcome: 'answered', reason: `Answered in #${answer.seq}.` } })
    }
    if (!drafts.size) return
    this.commitMessages(drafts, 'Not sent')
    swarm.lastSeq = seq
    for (const { message, replaces, promote, muted, depth } of accepted) {
      for (const old of replaces) for (const id of Object.keys(old.deliveries ?? {})) this.dequeue(old, id)
      if (!depth) {
        this.warnedLoop.delete(swarm.id)
        for (const st of this.panes.values()) if (st.swarmId === swarm.id) st.depth = 0
      }
      this.depths.set(message, depth ?? 0)
      if (muted && !this.warnedLoop.has(swarm.id)) {
        this.warnedLoop.add(swarm.id)
        this.deps.notify('Swarm conversation paused', 'A chain of 40 messages continued without user or task input. Further replies are cc until your next request or a task update.')
      }
      if (!promote) for (const id of message.pendingPaneIds ?? []) this.panes.get(id)?.queue.push(message.id)
      if (message.to === 'user') {
        const label = message.from === 'user' ? 'You' : message.from
        this.deps.notify(label + ' → you', clip(message.text, 200))
      }
    }
    this.update([...drafts.keys()])
    if (replies) return
    // The messages are saved. A failure while typing something else must not tell the sender that they were refused.
    try {
      this.pump()
    } catch (error) {
      console.error('[swarm] delivery failed', error)
    }
  }

  /**
   * One send_message call from a member: `to` (one or more names, "coordinator", "all" or "user") must act; `cc` is only
   * informed, without being woken. A message that only acknowledges goes to everyone as cc. Every recipient is checked
   * before anything is queued, so a typo sends nothing. One message per recipient, so the board keeps its threads.
   * `answers` are the numbers of the questions to the Lead that this message answers.
   */
  sendMany(swarmId: string, from: string, to: unknown, cc: unknown, text: string, task?: string, answers?: unknown): { messages: SwarmMessage[]; acknowledgement: boolean; duplicates: number[] } {
    const swarm = this.swarms.get(swarmId)
    if (!swarm || swarm.status !== 'running') throw new Error('This swarm is not running.')
    const names = swarm.members.map((m) => m.name).join(', ')
    const canonical = (target: string): string => {
      const lower = target.toLowerCase()
      if (lower === 'user' || lower === 'all') return lower
      const member = this.resolve(swarm, target)
      if (!member) throw new Error(`Unknown recipient "${target}". Use member names (${names}), "coordinator", "all" or "user".`)
      if (member.name !== from && !this.alive(member)) throw new Error(`${member.name} has exited; its terminal is closed.`)
      return member.name
    }
    const wake = [...new Set(recipientList(to).map(canonical))].filter((n) => n !== from)
    const inform = [...new Set(recipientList(cc).map(canonical))].filter((n) => n !== from && n !== 'user' && !wake.includes(n))
    if (wake.length === 0 && inform.length === 0) throw new Error('Name at least one recipient other than yourself in "to" or "cc".')
    // Every message is typed into the recipients' conversations and re-read on their later turns.
    if (String(text ?? '').trim().length > MEMBER_MESSAGE_CHARS) {
      throw new Error(`Messages between members are limited to ${MEMBER_MESSAGE_CHARS} characters (this one has ${String(text).trim().length}). ` +
        'Send the gist in the standard form (first line KIND: summary, then Files / Checks / Next) and put long specs, logs or code in a file ' +
        'or on the mission board, and give its path. For implementation work you can specify, use create_tasks.')
    }
    const lead = this.leadContext(swarm)
    const gives = lead?.name === from && answers !== undefined && !(Array.isArray(answers) && !answers.length)
    // "OK" can be all that a question needs, and the member that asked waits for it.
    const acknowledgement = !gives && acknowledges(text)
    const tasks = task === undefined ? [] : this.tasksOf(swarmId)
    const named = task === undefined ? undefined : tasks.find(t => t.id === task) ?? tasks.find(t => t.title.toLowerCase() === task.toLowerCase())
    if (task !== undefined && !named) throw new Error(`No such task: ${task}. Nothing was sent. Leave it out if the message is about no task.`)
    const out: Prepared[] = []
    // 'all' includes the other teammates, but never the user.
    const targets = wake.includes('all') ? wake.filter(n => n === 'all' || n === 'user') : wake
    if (gives && Array.isArray(answers)) this.recall(swarm, f => answers.includes(f.seq))
    const answered = gives ? planAnswers(answers, this.messagesOf(swarmId), this.tasksOf(swarmId), lead) : []
    // What was said before the question is no answer to it, also when the words are the same.
    const after = gives ? Math.max(1, ...answered.map(m => m.seq!)) : 0
    for (const n of targets) out.push(this.prepare(swarmId, from, n, text, undefined, false, undefined, out, named?.id, after))
    if (!wake.includes('all')) {
      const others = inform.includes('all') ? swarm.members.map((m) => m.name).filter((n) => n !== from && !wake.includes(n) && this.alive(this.resolve(swarm, n)!)) : inform
      for (const n of others) out.push(this.prepare(swarmId, from, n, text, undefined, true, undefined, out, undefined, after))
    }
    // "all" leaves out who has exited, and the loop guard turns an answer into a cc that waits for some other message.
    const wakes = (name: string): boolean => {
      const pane = swarm.members.find(m => m.name === name)?.paneId
      return !!pane && out.some(i => i.message.pendingPaneIds?.includes(pane) && (!i.message.quiet || i.promote))
    }
    const missed = answered.find(m => !wakes(m.from))
    if (missed) throw new Error(`#${missed.seq} was asked by ${missed.from}, who is not a recipient that this message wakes. Address it to ${missed.from}, or settle the question with resolve_messages. Nothing was sent.`)
    this.enqueue(out, undefined, answered)
    return { messages: out.map(i => i.message), acknowledgement, duplicates: out.filter(i => i.duplicate).map(i => i.message.seq!) }
  }

  /** Which tasks a member's message to the Lead is about: what it says, the text itself, and the task the sender works on. */
  private concerns(swarm: Swarm, text: string, named: string | undefined, current: SwarmTask | undefined): Pick<SwarmMessage, 'about' | 'aboutVersions'> | undefined {
    const tasks = this.tasksOf(swarm.id)
    const about = [...new Set([...(named ? [named] : []), ...(current ? [current.id] : []), ...namedTasks(text, tasks)])]
    if (!about.length) return askKind(text) ? { about } : undefined
    return { about, aboutVersions: this.versions(about, tasks) }
  }

  private versions(ids: string[], tasks: SwarmTask[]): NonNullable<SwarmMessage['aboutVersions']> {
    return Object.fromEntries(ids.map(id => {
      const t = tasks.find(x => x.id === id)!
      const revision = t.evidence?.revision ?? t.review?.revision
      return [id, { version: t.version ?? 0, ...(revision ? { revision } : {}) }]
    }))
  }

  private leadContext(swarm: Swarm): (LeadContext & { name: string }) | undefined {
    const lead = swarm.members.find(m => m.role === 'coordinator')
    if (!lead) return undefined
    // Checks and a merge take their time, and the app may not have looked since. Until it has taken note of another CLI or
    // a compaction, the Lead counts as knowing nothing.
    const st = this.panes.get(lead.paneId)
    const lost = st?.swarmId === swarm.id && (this.replaced(lead.paneId, st) && !this.deps.resumed?.(lead.paneId) || this.shrunk(lead.paneId, st))
    return { pane: lead.paneId, name: lead.name, since: lost ? Infinity : swarm.leadSince ?? 0 }
  }

  /** The messages that a decision of the Lead has to wait for. */
  private openFor(swarm: Swarm, scope: GateScope, began?: DecisionStart): ReturnType<typeof openMessages> {
    const lead = this.leadContext(swarm)
    this.recall(swarm, f => !f.report || 'task' in scope && f.report.tasks.includes(scope.task) && f.report.read < lead!.since)
    return lead ? openMessages(this.messagesOf(swarm.id), this.tasksOf(swarm.id), lead, scope, began) : []
  }

  /**
   * Why a decision has to wait, if it has to. With `room`, in characters, the answer carries the full texts that the Lead
   * lacks, which count as read once that is saved. Without it, in the middle of an integration, it only names them.
   * `began` is what the decision rests on. Its answer never reaches a CLI that took over since, and it is not carried out for
   * a conversation that is gone, even when there was nothing to read.
   */
  private waits(swarm: Swarm, scope: GateScope, what: string, room?: number, began?: DecisionStart): string | undefined {
    const open = this.openFor(swarm, scope, began)
    if (!open.length) return !began || this.leadContext(swarm)?.since === began.since ? undefined
      : `Not decided. Your conversation was compacted or your CLI was replaced before ${what}. Look at the work again, then decide again.`
    if (room === undefined) {
      const list = open.slice(0, 20).map(o => `#${o.message.seq} from ${o.message.from}${o.kind ? ` (${o.kind})` : ''}`).join(', ')
      return `Not decided. Arrived before ${what}: ${list}${open.length > 20 ? ` and ${open.length - 20} more` : ''}. Read ${open.length > 1 ? 'them' : 'it'} with read_messages (ids), settle what is asked with resolve_messages, then decide again.`
    }
    const { text, shown } = gateReport(open, what, swarm, this.tasksOf(swarm.id), room)
    if (began && this.goesOn(swarm, began)) this.markRead(swarm.id, this.leadContext(swarm)!.pane, shown, 'Not decided. The open messages could not be marked as read')
    return text
  }

  /** The Lead records how questions, blockers and reviews ended, or which task they belong to. Saved before it counts. */
  resolveMessages(swarmId: string, from: string, input: Omit<ResolveInput, 'tasks'> & { task?: string }): { recorded: number[]; done: number[]; open: number[] } {
    const swarm = this.lead(swarmId, from)
    this.recall(swarm, f => Array.isArray(input.ids) && input.ids.includes(f.seq))
    const lead = this.leadContext(swarm)!
    const tasks = this.tasksOf(swarmId)
    const task = input.task === undefined ? undefined : tasks.find(t => t.id === input.task) ?? tasks.find(t => t.title.toLowerCase() === input.task!.toLowerCase())
    if (input.task !== undefined && !task) throw new Error(`No such task: ${input.task}.`)
    const { messages, done } = planResolve({ ...input, ...(task ? { tasks: [task.id] } : {}) }, this.messagesOf(swarmId), tasks, lead)
    const drafts = new Map(messages.map(m => [m, { ...m,
      ...(task ? { about: [task.id], aboutVersions: this.versions([task.id], tasks) } : {}),
      ...(input.outcome ? { resolved: { by: from, at: this.now(), outcome: input.outcome, reason: input.reason.trim() } } : {}) }]))
    this.commitMessages(drafts, 'Nothing was recorded')
    this.update(messages)
    const open = [...(swarm.filed ?? []).filter(f => !f.report).map(f => f.seq), ...this.messagesOf(swarmId).filter(m => m.about && !m.resolved && m.deliveries?.[lead.pane] && askKind(m.text)).map(m => m.seq!)]
    return { recorded: messages.map(m => m.seq!), done, open }
  }

  /** A tool call is never an Enter receipt. A transcript, when present, must identify this turn. */
  private noteReply(swarm: Swarm, fromMember: string, to: string, drafts: Map<SwarmMessage, SwarmMessage>): void {
    const member = swarm.members.find(m => m.name === fromMember)
    const st = member && this.panes.get(member.paneId)
    if (!st || st.swarmId !== swarm.id || !this.sameProcess(st) || st.lease) return
    const id = st.member.paneId
    const a = st.attempt
    const record = this.deps.turnRecord?.(id)
    if (record?.aborted || a?.cancelled || a && a.kind !== 'chat') return
    // The record can arrive between the last pump and this tool call. Leave missing
    // texts for the pump to reconcile after the reply has been durably accepted.
    const original = a && record && this.originalPrompt(id, a, record)
    const messages = record
      ? (a ? original && this.matchMessages(original, id, a.mark, a.started, a.messages) : this.matchedChecks(st, record))?.present
      : a?.entered !== undefined && !a.limited && this.deps.prompts?.(id) === a.prompts ? a.messages : undefined
    if (!messages) return
    for (const m of messages) {
      const d = m.deliveries?.[id]
      // "all" is every teammate that is running, never the user: it answers nobody it does not reach.
      const asker = swarm.members.find(x => x.name === m.from)
      const reached = m.from === to || (to === 'all' && m.from !== 'user' && (!asker || this.alive(asker)))
      if (!d || isSettled(d) || d.state === 'queued' || m.quiet || !reached) continue
      const copy = structuredClone(m)
      this.change(copy, id, 'answered')
      drafts.set(m, copy)
    }
  }

  /** Whether a member's pane can still receive anything. */
  private alive(member: SwarmMember): boolean {
    const st = this.panes.get(member.paneId)
    return !!st && st.member === member && !this.exited.has(member.paneId) && this.deps.status(member.paneId) !== 'exited'
  }

  /**
   * Recent messages to or from a member. Ones still waiting to be typed into its terminal count as
   * delivered once read here, so they are not repeated.
   */
  read(swarmId: string, name: string, options: number | { ids?: number[]; from?: string; limit?: number } = 20): SwarmMessage[] {
    return this.readPage(swarmId, name, options).messages
  }

  /**
   * The same, as much as fits into one tool answer: the first of the numbers asked for, else the latest. `left` are the
   * others. `long` alone does not fit: the caller hands it out in parts and calls received() after the last one.
   */
  readPage(swarmId: string, name: string, options: number | { ids?: number[]; from?: string; limit?: number } = 20): { messages: SwarmMessage[]; left: number[]; long?: SwarmMessage } {
    const member = this.swarms.get(swarmId)?.members.find(m => m.name === name)
    if (!member) return { messages: [], left: [] }
    const { ids, from, limit } = typeof options === 'number' ? { limit: options } : options
    const pane = member.paneId
    // Reading one of these again counts for the next decision, so it has to be in the live history.
    if (ids && member.role === 'coordinator') this.recall(this.swarms.get(swarmId)!, f => ids.includes(f.seq))
    const live = this.messagesOf(swarmId)
    const missing = ids?.filter(n => !live.some(m => m.seq === n))
    const archived = missing?.length ? this.deps.archive?.find(swarmId, missing) ?? [] : []
    const mine = [...live, ...archived]
      .filter(m => m.swarmId === swarmId && (m.from === name || m.to === name || m.to === 'all' && !(m.partial && !m.deliveries?.[pane])) &&
        (!ids || ids.includes(m.seq!)) && (!from || from.toLowerCase() === m.from.toLowerCase()))
      .sort((a, b) => a.seq! - b.seq!)
      .slice(-(limit ?? (ids ? ids.length : 20)))
    // With number, time, names and task in front.
    const size = (m: SwarmMessage): number => Buffer.byteLength(m.from + m.to + m.text) + 60
    let room = ANSWER_BYTES - FRAME_BYTES
    if (ids && mine.length && size(mine[0]) > room) return { messages: [], left: mine.slice(1).map(m => m.seq!), long: mine[0] }
    const fits = new Set<SwarmMessage>()
    for (const m of ids ? mine : mine.slice().reverse()) {
      if (size(m) > ANSWER_BYTES - FRAME_BYTES) continue
      room -= size(m)
      if (room < 0) break
      fits.add(m)
    }
    const messages = mine.filter(m => fits.has(m))
    this.markRead(swarmId, pane, messages, 'Cannot read')
    return { messages, left: mine.filter(m => !fits.has(m)).map(m => m.seq!) }
  }

  /** The last part of a long message was handed to this member. */
  received(swarmId: string, name: string, m: SwarmMessage): void {
    const member = this.swarms.get(swarmId)?.members.find(x => x.name === name)
    // Between the parts it can have left the live history and come back.
    const live = this.messages.get(m.id)
    if (member && live) this.markRead(swarmId, member.paneId, [live], 'Cannot read')
  }

  /** Which conversation this member is in: another one after a new start of its CLI, and for the Lead after a known loss. */
  conversation(swarmId: string, name: string): string {
    const swarm = this.swarms.get(swarmId), lead = swarm && this.leadContext(swarm)
    const member = swarm?.members.find(m => m.name === name)
    return [swarmId, name, member && this.deps.info?.(member.paneId)?.startedAt, lead?.name === name && lead.since].join(' ')
  }

  /** The decisions under way, with the swarm of each. trim() leaves alone what they were made without. */
  private deciding = new Map<DecisionStart, string>()

  /** Notes what the Lead knows now and carries out the decision it made on that. */
  private async decision<T>(swarm: Swarm, run: (began: DecisionStart) => Promise<T>): Promise<T> {
    const lead = this.leadContext(swarm)!
    const began: DecisionStart = {
      conversation: this.conversation(swarm.id, lead.name), since: lead.since, seq: swarm.lastSeq ?? 0,
      owed: new Set([...this.messagesOf(swarm.id).filter(m => owes(m, lead)).map(m => m.seq!),
        ...(swarm.filed ?? []).filter(f => !f.report || f.report.read < lead.since).map(f => f.seq)])
    }
    this.deciding.set(began, swarm.id)
    try {
      return await run(began)
    } finally {
      this.deciding.delete(began)
    }
  }

  private goesOn(swarm: Swarm, began: DecisionStart): boolean {
    return this.conversation(swarm.id, this.leadContext(swarm)?.name ?? '') === began.conversation
  }

  /** Records that a tool result carries the full text of these messages. Throws when that cannot be saved. */
  private markRead(swarmId: string, pane: string, list: SwarmMessage[], action: string): void {
    const swarm = this.swarms.get(swarmId)
    const lead = swarm && this.leadContext(swarm)
    const drafts = new Map<SwarmMessage, SwarmMessage>()
    for (const m of list) {
      const d = m.deliveries?.[pane]
      if (!d || !this.messages.has(m.id)) continue
      const consumed = d.state === 'queued' || d.state === 'sending' || !!d.gist
      // Whether the terminal took an uncertain message stays open for the user. The Lead has its text from here.
      const lacking = lead?.pane === pane && seenBy(m, lead) !== 'full'
      if (!consumed && !lacking) continue
      const copy = structuredClone(m)
      if (consumed) this.change(copy, pane, 'read')
      if (lead?.pane === pane) copy.deliveries![pane].read = this.leadNow()
      drafts.set(m, copy)
    }
    if (!drafts.size) return
    this.commitMessages(drafts, action)
    for (const m of drafts.keys()) if (m.deliveries![pane].state === 'read') this.dequeue(m, pane)
    this.update([...drafts.keys()])
    this.publish(swarmId)
  }

  private dequeue(m: SwarmMessage, pane: string): void {
    const st = this.panes.get(pane)
    if (st?.swarmId !== m.swarmId) return
    st.deferred?.delete(m.id)
    st.queue = st.queue.filter(id => id !== m.id)
  }

  private checked(swarmId: string, id: string, pane: string): SwarmMessage {
    const m = this.messages.get(id)
    if (!m || m.swarmId !== swarmId || !needsCheck(m.deliveries?.[pane])) throw new Error('This recipient no longer needs a check. Refresh the swarm.')
    return m
  }

  resend(swarmId: string, id: string, pane: string): void {
    const m = this.checked(swarmId, id, pane)
    const st = this.panes.get(pane)
    if (!st || st.swarmId !== swarmId || !this.alive(st.member)) throw new Error('Resume the original member terminal before resending.')
    if (st.attempt?.messages.includes(m)) this.detach(st, m)
    this.limitHeld(st)
    if (st.limit) st.limit.released = true
    this.change(m, pane, 'queued')
    st.queue.unshift(id)
    this.update([m])
    this.pump(pane)
  }

  settle(swarmId: string, id: string, pane: string, arrived: boolean): void {
    const m = this.checked(swarmId, id, pane)
    const st = this.panes.get(pane)
    if (st?.attempt?.messages.includes(m)) this.detach(st, m)
    this.change(m, pane, arrived ? 'ended' : 'dropped', arrived ? 'Receipt confirmed by the user.' : 'Dismissed by the user.')
    this.update([m])
    this.publish(swarmId)
  }

  private detach(st: PaneState, m: SwarmMessage): void {
    const a = st.attempt!
    a.messages = a.messages.filter(old => old !== m)
    if (!a.messages.length) this.complete(st)
  }

  /** A pane changed status: try to deliver, and stop the swarm when every member pane has exited. */
  onStatus(paneId: string, status: AgentStatus): void {
    const st = this.panes.get(paneId)
    if (status === 'exited') this.closeUse(paneId)
    if (!st) {
      if (status === 'exited') this.exited.add(paneId)
      else this.exited.delete(paneId)
      return
    }
    if (status !== 'exited') this.adoptProcess(paneId, st)
    if (status === 'exited') {
      // Its messages stay queued: a CLI started again in this pane is still that member.
      this.exited.add(paneId)
      this.loseProcess(st)
      const swarm = this.swarms.get(st.swarmId)
      if (swarm?.members.every((m) => this.exited.has(m.paneId))) this.stop(swarm.id)
      else if (swarm) this.publish(swarm.id)
      return
    }
    if (status === 'working') this.markWorking(st)
    if (status === 'idle') this.pump(paneId)
    else this.publish(st.swarmId)
  }

  private markWorking(st: PaneState): void {
    const a = st.attempt
    if (!a || a.entered === undefined || a.worked || this.composer(st).kind === 'draft') return
    a.worked = true
    const pane = st.member.paneId
    const changed = a.messages.filter(m => m.deliveries![pane].state === 'sent')
    for (const m of changed) this.change(m, pane, 'working')
    this.update(changed)
  }

  private complete(st: PaneState): void {
    st.attempt = undefined
    st.hold = undefined
    st.briefingFailedAt = undefined
  }

  private hold(st: PaneState, kind: NonNullable<SwarmMemberState['hold']>['kind'], text: string): void {
    if (st.hold?.text !== text) st.hold = { kind, text, at: this.now() }
  }

  private composer(st: PaneState): ComposerState {
    const pane = st.member.paneId
    const live = this.deps.composer?.(pane)
    if (live) return live
    return composerState(st.member.agent, this.deps.screen(pane))
  }

  /** An already leased task may be waiting to paste its first prompt when the limit arrives. */
  private limitLease(st: PaneState, held: boolean): void {
    const turn = st.lease?.turn
    if (!turn || turn.ended || !!turn.limited === held) return
    turn.limited = held
    if (held) this.signal(turn, 'limit')
    else turn.resumeTimeout?.()
  }

  private limitHeld(st: PaneState, record = this.deps.turnRecord?.(st.member.paneId)): boolean {
    if (record?.limit) {
      const endedAt = record.endedAt ?? record.startedAt
      if (st.limit?.endedAt !== endedAt) st.limit = { endedAt }
      // An account switch forgets the numbers of the old account. What they said about this refusal still holds.
      const quota = this.deps.usage?.(st.member.paneId)?.quota
      if (quota) st.limit.reset = limitReset(quota, endedAt)
    } else if (record) st.limit = undefined

    const limit = st.limit
    if (limit && !limit.released) {
      const now = this.now()
      const a = st.attempt
      const grace = a?.kind === 'task' && (a.limited || this.cutTask(a, record)) ? LIMIT_TASK_GRACE_MS : LIMIT_GRACE_MS
      const fresh = st.startedAt !== undefined && st.startedAt > limit.endedAt && now >= st.startedAt + grace
      if (!fresh && (limit.reset === undefined || now < limit.reset + grace)) {
        const time = limit.reset ? new Date(limit.reset).toTimeString().slice(0, 5) : undefined
        const dialog = this.composer(st).kind === 'dialog' ? ' Close the dialog in the terminal to continue.' : ''
        this.hold(st, 'limit', 'Usage limit reached.' + (time ? ' Resets at ' + time + '.' : '') + dialog)
        return true
      }
      // Not remembered: a newer reading can move the reset time of the same refusal.
    }
    if (st.hold?.kind === 'limit') st.hold = undefined
    return false
  }

  private blocked(st: PaneState): boolean {
    if (this.limitHeld(st) || this.deps.turnRefreshing?.(st.member.paneId)) return true
    const { kind, busy } = this.composer(st)
    if (busy) {
      // Its own status line says so, whatever the quiet output suggests. A paste now would join or break off that turn.
      if (this.deps.status(st.member.paneId) === 'idle') this.hold(st, 'busy', 'The CLI still shows a running turn. If nothing moves in its terminal, press Esc there.')
      return true
    }
    if (st.hold?.kind === 'busy') st.hold = undefined
    if (kind === 'draft' || kind === 'dialog') {
      this.hold(st, kind, kind === 'draft' ? 'Input contains a draft. Send or clear it first.' : 'Waiting for input in the terminal.')
      return true
    }
    if (st.hold?.kind === 'draft' || st.hold?.kind === 'dialog') st.hold = undefined
    if (kind === 'unknown' && (!st.briefing || this.deps.composer)) {
      this.hold(st, 'unconfirmed', 'Cannot read the input box. Open the terminal, close any menu and leave its input empty.')
      return true
    }
    if (st.hold?.text.startsWith('Cannot read the input box')) st.hold = undefined
    const pane = st.member.paneId
    // A short idle gap in a Lead briefing, manual turn or a turn that already
    // used send_message is still part of the open CLI turn.
    const turn = this.deps.turnRecord?.(pane)
    if (turn?.open && (turn.startedAt >= (st.startedAt ?? 0) || this.deps.resumed?.(pane))) return true
    return this.uncertain(st.swarmId, pane, st.startedAt)
  }

  /** A prompt that may still be running in this session keeps the next one out. The recovery plan promises the same. */
  private uncertain(swarmId: string, pane: string, process?: number): boolean {
    for (const m of this.checks.get(swarmId + ':' + pane) ?? []) {
      const d = m.deliveries![pane]
      if (d.state === 'unknown' && (d.process === process || this.deps.resumed?.(pane))) return true
    }
    return false
  }

  /** A message as the envelope shows it. */
  private inboxItem(swarmId: string, message: SwarmMessage): InboxItem {
    return {
      message,
      role: this.swarms.get(swarmId)?.members.find(m => m.name === message.from)?.role,
      text: message.command ? fallbackText(message.command) : message.from === TASKS_SENDER && message.task
        ? '[' + message.task.id + ' v' + message.task.version + '] ' + message.text : message.text
    }
  }

  /** A quoted envelope belongs to another turn. An edited batch can still contain some of its messages. */
  private matchMessages(record: TurnRecord, pane: string, mark: string | undefined, since: number,
    messages: SwarmMessage[]): MatchedMessages | undefined {
    if (!mark || record.startedAt < since) return undefined
    const found = typedItems(record.prompt, mark, messages.map(m => ({ ...this.inboxItem(m.swarmId, m), gist: m.deliveries![pane].gist })))
    if (!found) return undefined
    const result: MatchedMessages = { present: [], missing: [] }
    messages.forEach((m, i) => (found[i] ? result.present : result.missing).push(m))
    return result
  }

  /** Recovery requires a unique envelope in the same process or its resumed session. */
  private matchedChecks(st: PaneState, record: TurnRecord): MatchedMessages | undefined {
    const pane = st.member.paneId
    const checks = this.checks.get(st.swarmId + ':' + pane)
    if (!checks?.size) return
    const batches = new Map<string, SwarmMessage[]>()
    for (const m of checks) {
      const d = m.deliveries![pane] as Receipt
      if (!d.mark || record.startedAt < (d.since ?? d.at) || (record.aborted && d.state === 'interrupted')) continue
      if ((d.process === undefined || d.process !== st.startedAt) && !this.deps.resumed?.(pane)) continue
      if (!batches.has(d.mark)) batches.set(d.mark, [])
      batches.get(d.mark)!.push(m)
    }
    let match: MatchedMessages | undefined
    for (const [mark, batch] of batches) {
      const d = batch[0].deliveries![pane] as Receipt
      const result = this.matchMessages(record, pane, mark, d.since ?? d.at, batch)
      if (!result) continue
      if (match) return // ambiguous evidence
      match = result
    }
    return match
  }

  private markMissing(pane: string, missing: SwarmMessage[]): void {
    const changed = missing.filter(m => {
      const d = m.deliveries![pane]
      return !isSettled(d) && (d.state !== 'unknown' || d.reason !== EDITED_TEXT)
    })
    for (const m of changed) this.change(m, pane, 'unknown', EDITED_TEXT)
    this.update(changed)
  }

  private restoreTurn(st: PaneState, record?: TurnRecord): void {
    if (!record || st.attempt || st.lease) return
    const match = this.matchedChecks(st, record)
    if (!match) return
    const pane = st.member.paneId
    this.markMissing(pane, match.missing)
    const messages = match.present
    const d = messages[0]?.deliveries?.[pane] as Receipt | undefined
    if (!d?.mark) return
    const a: Attempt = { kind: 'chat', messages, mark: d.mark, text: d.mark, started: d.since ?? d.at, before: '', process: st.startedAt }
    st.attempt = a
    this.enter(st, a, record)
  }

  /** A transcript can contain both the error and its continuation between two polls. */
  private originalPrompt(pane: string, a: Attempt, record: TurnRecord): TurnRecord | undefined {
    if (record.prompt !== 'continue') {
      if (!a.limited || (record.limit && record.startedAt === a.limited.startedAt)) return record
      return
    }
    const root = record.continuationOf
    if (root === null) return
    if (root) {
      if (a.limited && (root.startedAt !== a.limited.startedAt || root.prompt !== a.limited.prompt)) return
      return { ...root, open: false, aborted: true, limit: true }
    }
    if (a.continuingAt !== undefined && record.startedAt !== a.continuingAt) return
    // Older readers expose only the latest turn. Require the immediately following prompt.
    if (!a.limited || record.startedAt < (a.limited.endedAt ?? a.limited.startedAt)) return
    const count = this.deps.prompts?.(pane)
    if (count !== undefined && a.prompts !== undefined && count > a.prompts + 1) return
    return a.limited
  }

  private limitWorking(st: PaneState, a: Attempt, reason?: string): void {
    const pane = st.member.paneId
    a.worked = true
    a.candidate = undefined
    a.strayAt = undefined
    const changed = a.messages.filter(m => !isSettled(m.deliveries![pane]))
    for (const m of changed) this.change(m, pane, 'working', reason)
    this.update(changed)
    this.limitHeld(st)
  }

  private interruptTurn(st: PaneState, a: Attempt): void {
    if (a.kind === 'task') return this.finishLentTurn(st, '')
    this.check(st, a, 'interrupted', 'The CLI interrupted this turn. Inspect the terminal.')
    this.complete(st)
  }

  private ownsRecord(st: PaneState, a: Attempt, record: TurnRecord): boolean {
    if (!a.mark || record.startedAt < a.started) return false
    if (a.kind === 'task') {
      const typed = afterMark(record.prompt, a.mark)
      if (typed === undefined) return false
      // Added instructions count as much as changed ones: the report may be about something else.
      a.editedTask = typed !== squash(a.text.slice(a.mark.length))
      if (a.editedTask) this.check(st, a, 'unknown', 'Task text was edited before Enter. Check the terminal before retrying.')
      return !a.editedTask
    }
    const pane = st.member.paneId
    const match = this.matchMessages(record, pane, a.mark, a.started, a.messages)
    if (!match) return false
    this.markMissing(pane, match.missing)
    a.messages = match.present
    if (a.messages.length) return true
    this.complete(st)
    return false
  }

  private check(st: PaneState, a: Attempt, state: 'unknown' | 'silent' | 'unsent' | 'interrupted', reason: string): void {
    const pane = st.member.paneId
    const changed = a.messages.filter(m => {
      const d = m.deliveries![pane]
      return !isSettled(d) && (d.state !== state || d.reason !== reason)
    })
    for (const m of changed) this.change(m, pane, state, reason)
    this.update(changed)
    this.hold(st, 'unconfirmed', reason)
    if (a.kind === 'briefing') st.briefingFailedAt ??= this.now()
    if (a.kind === 'task' && !a.checked && st.lease?.turn) {
      a.checked = true
      this.signal(st.lease.turn, 'check')
    }
  }

  /** One observer for all prompts. Receipt, process, lease and async read belong to this exact attempt. */
  private finishTurn(pane: string, st: PaneState): void {
    if (!this.sameProcess(st)) return
    if (st.hold?.kind === 'draft' || st.hold?.kind === 'dialog' || st.hold?.kind === 'busy') this.blocked(st)
    if (st.hold?.kind === 'save' && this.now() >= st.busyUntil && !st.queue.length && !st.briefing && st.attempt?.outcome !== 'not_pasted') st.hold = undefined
    const record = this.deps.turnRecord?.(pane)
    const held = this.limitHeld(st, record)
    this.limitLease(st, held)
    this.restoreTurn(st, record)
    this.watchMission(st, record)
    const a = st.attempt
    if (!a || (a.reading && !record)) return
    if (a.kind === 'chat' && a.messages.every(m => isSettled(m.deliveries![pane])) && a.entered !== undefined) {
      st.turnsSinceCompact = (st.turnsSinceCompact ?? 0) + 1
      return this.complete(st)
    }
    const now = this.now()
    if (a.cancelled) {
      if (this.awaitingReceipt(a)) this.hold(st, 'unconfirmed', 'Cancelled. Waiting for the paste to finish in the terminal.')
      return
    }
    if (a.outcome === 'not_pasted') {
      if (now < st.busyUntil || this.deps.status(pane) !== 'idle' || this.blocked(st)) return
      try {
        this.submit(st, 'task', a.text, [], undefined, (a.retries ?? 0) + 1)
      } catch (error) {
        // The disk refused. This attempt stays as it was, on hold, and is typed once the state can be saved.
        if (!(error instanceof TaskStop)) throw error
      }
      return
    }
    const turn = st.lease?.turn
    const status = this.deps.status(pane)
    if (a.limited && (!record || (record.open && !record.prompt))) {
      // A resumed CLI may not have found the transcript or recorded its user message yet.
      if (held || record) return
      if (a.continuingAt === undefined) return this.interruptTurn(st, a)
      // The continued turn was on record before. A transcript that stays away has to be reported like any other silence.
      a.strayAt = status === 'idle' ? a.strayAt ?? now : undefined
      if (a.strayAt !== undefined && now - a.strayAt >= this.timing.noWorkGiveUpMs) {
        this.check(st, a, 'silent', 'The transcript of this turn is gone. Check the terminal.')
      }
      return
    }
    if (turn && !held && status === 'waiting' && !turn.reportedWaiting) {
      turn.reportedWaiting = true
      this.signal(turn, 'waiting')
    } else if (turn && status !== 'waiting') turn.reportedWaiting = false
    const original = record && this.originalPrompt(pane, a, record)
    if (record && original && this.ownsRecord(st, a, original)) {
      this.deps.confirmPrompt?.(pane, a.mark!)
      if (st.attempt !== a) return
      if (a.entered === undefined) this.enter(st, a, record)
      if (st.attempt !== a) return
      if (record.limit && held) {
        if (!a.limited || a.continuingAt !== undefined) {
          if (a.continuingAt !== undefined || original !== record) a.prompts = this.deps.prompts?.(pane)
          a.limited = original
          a.continuingAt = undefined
          this.limitWorking(st, a, LIMIT_REASON)
        }
        return
      }
      if (record.aborted || record.limit) return this.interruptTurn(st, a)
      if (original !== record && a.continuingAt === undefined) {
        a.limited = original
        a.continuingAt = record.startedAt
        a.prompts = this.deps.prompts?.(pane)
        this.limitWorking(st, a)
      }
      if (record.open) {
        this.markWorking(st)
        a.candidate = undefined
        return
      }
      const answer = record.answer?.trim() ?? ''
      return this.finishAnswer(st, a, answer, answer ? undefined : 'The turn closed without a reply.')
    }
    if (st.attempt !== a || a.editedTask) return
    if (a.limited) return this.interruptTurn(st, a)
    if (held) return
    if (a.entered === undefined) {
      if (!a.outcome && now - a.started >= RECEIPT_TIMEOUT) this.check(st, a, 'unknown', 'No Enter receipt for 3 minutes. Open the terminal and see whether the CLI took it.')
      return
    }
    if (status !== 'idle' || this.composer(st).kind !== 'empty') {
      if (status === 'idle' && st.queue.length) this.blocked(st)
      a.candidate = undefined
      a.strayAt = undefined
      return
    }
    if (now < st.busyUntil) return
    if ((a.kind === 'compact' && a.worked) || (a.kind === 'chat' && a.messages.every(m => m.quiet || m.command?.source === 'builtin'))) {
      this.finishAnswer(st, a, '')
      return
    }
    // Another prompt owns the newest turn on record, so its answer is not this one's. Silence still has to be reported.
    if (record) {
      a.strayAt ??= now
      if (now - a.strayAt >= this.timing.noWorkGiveUpMs) {
        this.check(st, a, 'silent', 'The transcript has no turn for this prompt. Check the terminal.')
      }
      return
    }
    if (this.overtaken(st, a)) return
    if (!this.deps.answer) return this.screenEvidence(st, a)
    a.reading = true
    void this.deps.answer(pane, a.entered).catch(() => undefined).then(answer => {
      a.reading = false
      if (st.attempt !== a || a.cancelled || !this.sameProcess(st)) return
      const latest = this.deps.turnRecord?.(pane)
      if (latest) return this.finishTurn(pane, st)
      if (this.deps.status(pane) !== 'idle' || this.composer(st).kind !== 'empty' || this.overtaken(st, a)) return
      if (answer?.trim()) this.fallbackAnswer(st, a, answer.trim())
      else this.screenEvidence(st, a)
      if (!st.attempt) this.pump(pane)
    })
  }

  /** Without a transcript nothing tells which of two prompts an answer belongs to. */
  private overtaken(st: PaneState, a: Attempt): boolean {
    if (this.deps.prompts?.(st.member.paneId) === a.prompts) return false
    this.check(st, a, 'unknown', 'Another prompt was sent in this terminal before the answer. Check which one was answered.')
    return true
  }

  /** Only a matching transcript can tie a repeated report to a new task or review. */
  private fallbackAnswer(st: PaneState, a: Attempt, answer: string): void {
    if (a.kind === 'task' && st.reports?.has(answer)) {
      this.check(st, a, 'unknown', 'This report matches an earlier task or review. Check the terminal for a new result.')
      return
    }
    this.finishAnswer(st, a, answer)
  }

  private screenEvidence(st: PaneState, a: Attempt): void {
    const pane = st.member.paneId
    const screen = this.deps.screen(pane)
    const answer = lastAnswer(screen)
    const squash = (s: string): string => s.replace(/\s+/g, '')
    const fresh = /^[●•]\s/m.test(screen) && answer && answer !== lastAnswer(a.before) && !squash(a.before).includes(squash(answer)) &&
      !squash(a.text).includes(squash(answer)) && !/^(?:welcome\b|hi[!. ]*$|thinking\b|working\b|loading\b)/i.test(answer)
    if (fresh) {
      if (a.candidate?.answer !== answer) a.candidate = { answer, at: this.now() }
      if (this.now() - a.candidate.at >= this.timing.settleMs) this.fallbackAnswer(st, a, answer)
      return
    }
    a.candidate = undefined
    if (!a.worked && this.now() - a.entered! >= this.timing.noWorkGiveUpMs) {
      this.check(st, a, 'silent', 'Enter was sent but there is no activity or answer. Check the terminal.')
    }
  }

  private finishAnswer(st: PaneState, a: Attempt, answer: string, reason?: string): void {
    if (a.kind === 'task') return this.finishLentTurn(st, answer)
    if (a.kind === 'compact') {
      st.compacting = undefined
      this.compacted(st)
      st.turnsSinceCompact = 0
      return this.complete(st)
    }
    const pane = st.member.paneId
    const swarm = this.swarms.get(st.swarmId)!
    const msgs = a.messages.filter(m => !isSettled(m.deliveries![pane]))
    const toUser = (m: SwarmMessage): boolean => m.from === 'user' && m.command?.source !== 'builtin'
    const posted = answer && msgs.some(toUser) ? this.prepare(swarm.id, st.member.name, 'user',
      answer.slice(0, MAX_TEXT - 200) + '\n\n(Posted from the terminal: ' + st.member.name + ' did not call send_message.)') : undefined
    if (posted) {
      // The terminal excerpt and the original receipts must survive the same crash.
      const replies = new Map<SwarmMessage, SwarmMessage>()
      for (const m of msgs) {
        const copy = structuredClone(m)
        this.change(copy, pane, toUser(m) ? 'answered' : 'ended')
        replies.set(m, copy)
      }
      try {
        this.enqueue([posted], replies)
      } catch {
        this.hold(st, 'save', 'Cannot save the terminal reply. Check disk space.')
        return
      }
    } else {
      for (const m of msgs) this.change(m, pane, 'ended', reason)
      this.update(msgs)
    }
    this.complete(st)
    st.turnsSinceCompact = (st.turnsSinceCompact ?? 0) + 1
    if (answer && msgs.length) {
      try {
        this.deps.memorize?.({ swarm, member: st.member, request: msgs.map(m => m.from + ': ' + clip(m.text, 400)).join('\n'), result: answer })
      } catch {
        // memory is best effort
      }
    }
  }

  /** Delivers what can be delivered now; also run on a timer, since a briefing waits for the screen and a settle. */
  pump(paneId?: string): void {
    // Before anything is typed: the turn that just ended may have reached the budget.
    this.checkLimits()
    const ids = paneId ? [paneId] : [...this.panes.keys()]
    for (const id of ids) {
      const st = this.panes.get(id)
      if (!st) continue
      this.adoptProcess(id, st)
      if (this.panes.get(id) !== st || this.deps.turnRefreshing?.(id)) continue
      this.finishRestart(id, st)
      if (this.deps.status(id) === 'working') this.markWorking(st)
      this.finishTurn(id, st)
      if (st.deferred && !this.onHold(st)) st.deferred = undefined
      this.watchContext(id, st)
      this.compactIfLarge(id, st)
      this.deliver(id, st)
    }
    this.tasks?.refreshUsage()
    this.tasks?.pump()
    for (const swarm of this.swarms.values()) if (swarm.status === 'running' && this.now() - (this.qualityCheckedAt.get(swarm.id) ?? 0) > 10_000) {
      this.qualityCheckedAt.set(swarm.id, this.now())
      void this.refreshQuality(swarm)
    }
    // A CLI that was replaced or refused its briefing changes what the disk has to know, also when nothing else happens.
    if ([...this.swarms.values()].some(s => s.status === 'running' && this.unbriefed(s.id).join() !== (this.savedUnbriefed.get(s.id) ?? ''))) this.persist()
    this.publish()
  }

  /** Sets or clears the spending limit. A budget above what was spent lifts the pause. */
  setBudget(swarmId: string, budget: unknown): Swarm {
    const swarm = this.swarms.get(swarmId)
    if (!swarm) throw new Error('No such swarm.')
    const clean = cleanBudget(budget)
    if (budget !== null && budget !== undefined && !clean) throw new Error('A budget needs a positive amount of dollars or tokens.')
    if (clean) swarm.budget = clean
    else delete swarm.budget
    const share = budgetShare(swarm.budget, swarmSpend(this.memberStates(), swarm.id))
    if (share < 1) delete swarm.paused
    if (share < BUDGET_WARN_SHARE) this.warnedBudget.delete(swarm.id)
    this.persist()
    this.deps.emit({ type: 'swarm', swarm })
    this.pump()
    return swarm
  }

  /**
   * Budgets and plan quotas, checked on every pump: warn once at 80% of the budget, pause teammate messages at 100%,
   * and warn once per window when a Codex member's plan passes QUOTA_WARN_PERCENT.
   */
  private checkLimits(): void {
    const states = this.memberStates()
    for (const swarm of this.swarms.values()) {
      if (swarm.status !== 'running') continue
      if (swarm.budget) {
        const spend = swarmSpend(states, swarm.id)
        const share = budgetShare(swarm.budget, spend)
        const used = `${spend.usd.toFixed(2)} USD, ${(spend.tokens / 1e6).toFixed(1)}M tokens`
        if (share >= 1 && !swarm.paused) {
          swarm.paused = true
          this.persist()
          this.deps.emit({ type: 'swarm', swarm })
          this.deps.notify('Swarm paused: budget reached', `${used} used. Teammate messages are held until you raise the budget; terminals keep running.`)
        } else if (share >= BUDGET_WARN_SHARE && !this.warnedBudget.has(swarm.id)) {
          this.warnedBudget.add(swarm.id)
          this.deps.notify(`Swarm at ${Math.floor(share * 100)}% of its budget`, `${used} used. It pauses at 100%.`)
        }
      }
      for (const s of states) {
        const u = s.usage
        if (s.swarmId !== swarm.id || u?.quota5h === undefined) continue
        const worst = Math.max(u.quota5h, u.quotaWeek ?? 0)
        const key = `${s.paneId}:${u.quotaResetsAt ?? ''}`
        if (worst < QUOTA_WARN_PERCENT || this.warnedQuota.has(key)) continue
        this.warnedQuota.add(key)
        const window = u.quota5h >= (u.quotaWeek ?? 0) ? '5-hour' : 'weekly'
        const reset = u.quotaResetsAt ? ` The 5-hour window resets at ${new Date(u.quotaResetsAt).toLocaleTimeString()}.` : ''
        this.deps.notify(`${s.name}: Codex plan ${Math.round(worst)}% used`, `Its ${window} quota is almost gone; it stops answering when it runs out.${reset}`)
      }
    }
  }

  /** Live member panes of running swarms, for whoever keeps their usage fresh. */
  livePanes(): string[] {
    return [...this.panes.entries()]
      .filter(([id, st]) => !this.exited.has(id) && this.swarms.get(st.swarmId)?.status === 'running')
      .map(([id]) => id)
  }

  /**
   * Between turns, a member whose conversation outgrew `compactAtTokens` is sent /compact before anything else is
   * typed. The reading must be newer than the last compaction and a message turn must have run since, so the
   * size of the compaction itself never triggers another one.
   */
  private compacted(st: PaneState): void {
    st.compactedAt = this.now()
    this.newConversation(st)
  }

  /** The size of the last conversation says nothing about this one, also not when it is reported once more. */
  private newConversation(st: PaneState): void {
    if (st.context) st.context = { at: st.context.at }
    const swarm = this.swarms.get(st.swarmId)
    if (swarm && st.member.role === 'coordinator') delete swarm.leadTokens
    this.forgot(st)
  }

  /**
   * The time for what the Lead reads and forgets. Which came first decides, so it never goes back, not even when the clock
   * of the computer does.
   */
  private leadNow(): number {
    return this.lastLeadNow = Math.max(this.lastLeadNow, this.now())
  }

  private leadForgets(swarm: Swarm): void {
    swarm.leadSince = this.lastLeadNow = this.leadNow() + 1
  }

  /** What the Lead read before this is no longer in its conversation, so no decision may rest on it. */
  private forgot(st: PaneState): void {
    const swarm = this.swarms.get(st.swarmId)
    if (!swarm || st.member.role !== 'coordinator') return
    this.leadForgets(swarm)
    this.deps.emit({ type: 'swarm', swarm })
    // A crash before the delayed save must not bring back what the Lead has forgotten as read.
    try {
      this.checkpoint()
    } catch {
      this.persist()
    }
    if (!this.deps.checkpoint) this.persist()
  }

  /** The CLI also compacts by itself, or on the user's /compact and /clear. Its next turn is then a fraction of the last. */
  private watchContext(paneId: string, st: PaneState): void {
    if (st.member.role !== 'coordinator') return
    const reading = this.deps.context?.(paneId)
    if (!reading || st.context && st.context.tokens === undefined && st.context.at === reading.at) return
    const swarm = this.swarms.get(st.swarmId)
    const shrunk = this.shrunk(paneId, st)
    st.context = { tokens: reading.tokens, at: reading.at }
    const changed = !!swarm && swarm.leadTokens !== reading.tokens
    if (changed) swarm.leadTokens = reading.tokens
    if (swarm) swarm.leadTokensAt = reading.at
    if (shrunk) this.forgot(st)
    else if (changed) this.persist()
  }

  private shrunk(paneId: string, st: PaneState): boolean {
    const was = st.context?.tokens, tokens = this.deps.context?.(paneId)?.tokens
    return was !== undefined && tokens !== undefined && was >= CONTEXT_WATCHED && tokens < was * 0.6
  }

  private compactIfLarge(paneId: string, st: PaneState): void {
    // A scout starts over (findings are in memory) instead of carrying a compacted conversation along.
    const scout = st.member.role === 'scout'
    const limit = scout ? Math.min(SCOUT_CLEAR_TOKENS, this.timing.compactAtTokens || SCOUT_CLEAR_TOKENS) : this.timing.compactAtTokens
    if (!limit || st.deferred?.size || st.lease || st.attempt || st.compacting || st.restarting || st.briefing) return
    // Only when another turn is coming: compacting a member that has finished would just cost one more call.
    if (!st.queue.some((id) => {
      const message = this.messages.get(id)
      return message && !message.quiet
    })) return
    const now = this.now()
    if (now < st.busyUntil || this.exited.has(paneId) || this.deps.status(paneId) !== 'idle') return
    const swarm = this.swarms.get(st.swarmId)
    if (swarm?.status !== 'running' || swarm.paused || this.blocked(st)) return
    const reading = this.deps.context?.(paneId)
    if (!reading || reading.tokens < limit) return
    if (st.compactedAt !== undefined && ((st.turnsSinceCompact ?? 0) < 1 || reading.at <= st.compactedAt)) return
    const command = compactCommand(st.member.agent)
    if (!scout && !command) return
    st.clearing = scout
    st.compacting = { since: now, tokens: reading.tokens }
    if (scout) {
      st.briefing = { text: buildBriefing(swarm, st.member), rebind: true }
      void this.restartMember(paneId, st).then(() => {
        st.compacting = undefined
        st.clearing = false
        st.compactedAt = this.now()
        st.turnsSinceCompact = 0
        this.pump(paneId)
      }, (error: Error) => {
        st.compacting = undefined
        st.clearing = false
        st.compactedAt = this.now()
        st.turnsSinceCompact = 0
        this.deps.notify(`${st.member.name}: restart failed`, error.message)
      })
    } else this.submit(st, 'compact', command!)
    this.publish(st.swarmId)
  }

  /** After a restart nothing continues by itself while the budget is spent or an earlier question is open. */
  private onHold(st: PaneState): boolean {
    const swarm = this.swarms.get(st.swarmId)
    return !!swarm && (!!swarm.paused || this.heldQuestions(swarm).length > 0)
  }

  private deliver(paneId: string, st: PaneState): void {
    const now = this.now()
    // A member lent to a task gets its chat messages when it is given back.
    if (st.briefing && this.onHold(st)) st.briefing.held = true
    const waitingUser = st.queue.some(id => !st.deferred?.has(id) && this.messages.get(id)?.from === 'user')
    const fresh = st.briefing?.resumeFresh && st.member.agent === 'codex' && this.deps.startFreshLead
    const joined = st.briefing?.held && (this.onHold(st) || st.queue.some(id => !this.messages.get(id)?.quiet)) ||
      st.briefing?.withNext || (waitingUser && !fresh)
    const leadBriefing = st.member.role === 'coordinator' && !joined ? st.briefing : undefined
    if ((!leadBriefing && !st.queue.length) || now < st.busyUntil || st.compacting || st.restarting || st.lease) return
    if (st.attempt) {
      const a = st.attempt
      // With only a screen available, subsequent queued work may run after a
      // working/idle cycle. Preserve the earlier delivery without claiming a reply.
      if (a.kind !== 'chat' || !a.worked || a.reading || a.candidate || this.deps.turnRecord || this.deps.answer ||
          this.deps.status(paneId) !== 'idle' || this.composer(st).kind !== 'empty') return
    }
    if (this.blocked(st)) return
    if (this.exited.has(paneId) || this.deps.status(paneId) !== 'idle') return
    if (st.briefing || this.swarms.get(st.swarmId)?.recovered) {
      const state = screenState(st.member.agent, this.deps.screen(paneId))
      const requiresComposer = leadBriefing && st.member.agent === 'codex'
      if (state === 'dialog' || (state === 'loading' && (requiresComposer || now - st.since < this.timing.blindBriefingMs))) return
    }
    if (leadBriefing) {
      const { startFreshLead } = this.deps
      if (leadBriefing.resumeFresh && st.member.agent === 'codex' && startFreshLead && this.launchBriefed(st, prompt => startFreshLead(paneId, prompt))) {
        st.startedAt = this.deps.info?.(paneId)?.startedAt
        return
      }
      if (!waitingUser) {
        this.submit(st, 'briefing', leadBriefing.text, [], leadBriefing)
        return
      }
    }
    st.queue = st.queue.filter(id => this.messages.get(id)?.deliveries?.[paneId]?.state === 'queued')
    const queued = st.queue.filter(id => !st.deferred?.has(id)).map((id) => this.messages.get(id)!)
    // cc never wakes a member: it rides along with the next message that needs it.
    // Over budget, only the user's own messages still go through.
    const paused = this.swarms.get(st.swarmId)?.paused === true
    const real = queued.filter((message) => !message.quiet && (!paused || message.from === 'user'))
    if (real.length === 0) return
    // A burst of teammate messages lands in one turn; the user is never kept waiting.
    if (!real.some((message) => message.from === 'user')) {
      const newest = Math.max(...real.map((message) => message.at))
      const oldest = Math.min(...real.map((message) => message.at))
      if (now - newest < this.timing.coalesceMs && now - oldest < this.timing.maxHoldMs) return
    }
    const swarm = this.swarms.get(st.swarmId)!
    const items = [...real, ...queued.filter(m => m.quiet)].map(message => this.inboxItem(swarm.id, message))
    const native = items.findIndex(i => i.message.command && rawCommand(st.member.agent, i.message.command) !== null)
    const raw = native === 0 ? rawCommand(st.member.agent, items[0].message.command!) : null
    const eligible = native < 0 ? items : items.slice(0, native || 1)
    const envelope = planEnvelope(eligible, st.member.role === 'coordinator' ? leadSituation(this.tasksOf(swarm.id)) : undefined)
    const selected = new Set([...envelope.full, ...envelope.gist])
    const batch = eligible.filter(i => selected.has(i.message.id)).map(i => i.message)
    if (!batch.some(m => !m.quiet)) return
    const briefing = st.briefing
    const marker = briefing?.rebind ? `[swarm briefing ${st.member.name} · ${now}]` : undefined
    const intro = marker && briefing ? `${marker}\nThis is your swarm briefing after a fresh session. Previous findings are in project memory.\n\n${briefing.text}` : briefing?.text
    // Native commands must start the input, so send their briefing first and leave the command queued.
    if (intro && raw !== null) {
      this.submit(st, 'briefing', intro, [], briefing)
    } else {
      // Keep the unique mark within even a short transcript excerpt, ahead of any long briefing.
      const prompt = raw ?? (intro ? withBriefing(envelope, intro) : envelope.text)
      this.submit(st, 'chat', prompt, batch, briefing, 0, envelope.gist, raw === null ? envelope.mark : undefined)
    }
    if (marker && !st.briefing) this.deps.rebind?.(paneId, marker)
  }

  private awaitingReceipt(a: Attempt): boolean {
    return a.entered === undefined && (!a.outcome || a.outcome === 'in_input')
  }

  private submit(st: PaneState, kind: Attempt['kind'], text: string, messages: SwarmMessage[] = [],
    briefing?: PaneState['briefing'], retries = 0, gist: string[] = [], mark?: string): void {
    const pane = st.member.paneId
    const now = this.now()
    const prior = st.attempt
    const process = this.deps.info?.(pane)?.startedAt
    const a: Attempt = { kind, started: now, process, text, messages, retries,
      before: this.deps.screen(pane), mark: kind === 'task' ? text.split('\n', 1)[0] : mark, ...(briefing ? { briefing } : {}) }
    const previous = messages.map(m => m.deliveries![pane])
    const told = st.hold?.kind === 'save'
    st.attempt = a
    st.hold = undefined
    for (const [i, m] of messages.entries()) {
      const receipt: Receipt = {
        state: 'sending', at: now, process, since: now, mark,
        attempts: (previous[i].attempts ?? 0) + 1, ...(gist.includes(m.id) ? { gist: true } : {}),
        ...(st.member.role === 'coordinator' ? { typed: this.leadNow() } : {})
      }
      m.deliveries![pane] = receipt
      this.derive(m)
    }
    try {
      this.checkpoint()
    } catch {
      messages.forEach((m, i) => { m.deliveries![pane] = previous[i]; this.derive(m) })
      st.attempt = prior
      if (kind === 'compact') st.compacting = undefined
      st.busyUntil = now + 5000
      const reason = 'Cannot save delivery state. Check disk space before retrying.'
      this.hold(st, 'save', reason)
      if (!told) this.deps.notify('Swarm message on hold', reason)
      if (kind === 'task') throw new TaskStop(reason)
      return
    }
    if (briefing) {
      st.briefing = undefined
      this.setMission(st, 'pasted', { from: now, mark: mark ?? text.split('\n', 1)[0], messageIds: messages.map(m => m.id) })
    }
    st.queue = st.queue.filter(id => !messages.some(m => id === m.id))
    for (const message of messages) this.deps.emit({ type: 'message', message })
    const callback: OnSubmit = (ok, outcome = ok ? 'entered' : 'in_input') => {
      if (st.attempt !== a || this.panes.get(pane) !== st || !this.awaitingReceipt(a)) return
      if (!this.sameProcess(st) || a.process !== this.deps.info?.(pane)?.startedAt) {
        this.loseProcess(st)
        return
      }
      if (a.outcome === 'in_input' && !['entered', 'manual', 'edited', 'cleared', 'process_gone'].includes(outcome)) return
      a.outcome = outcome
      st.refused = outcome === 'not_pasted' ? (st.refused ?? 0) + 1 : 0
      if (a.cancelled) {
        if (outcome === 'in_input') return
        this.complete(st)
        st.busyUntil = this.now() + this.timing.settleMs
        if (st.releasing) this.giveBack(this.swarms.get(st.swarmId)!, st.member.name)
      } else if (outcome === 'entered' || outcome === 'manual') this.enter(st, a)
      else if (outcome === 'not_pasted') {
        if (kind === 'task') {
          if (retries >= 2) {
            this.complete(st)
            this.signal(st.lease!.turn!, 'unsent')
          }
        } else {
          this.complete(st)
          st.briefing = briefing
          if (briefing) this.setMission(st, 'not_pasted')
          st.compacting = undefined
          const retry = messages.filter(m => !isSettled(m.deliveries![pane]))
          for (const m of retry) {
            this.change(m, pane, 'queued')
            m.deliveries![pane].attempts = Math.max(0, (m.deliveries![pane].attempts ?? 1) - 1)
          }
          st.queue.unshift(...retry.map(m => m.id))
          this.update(retry)
          // The first one can be a key pressed at the wrong moment.
          if (st.refused > 1) st.busyUntil = this.now() + Math.min(8000, 250 * 2 ** st.refused)
          // The disk took the briefing for given before the first byte.
          if (briefing) this.persist()
        }
      } else {
        const reason = {
          in_input: 'Enter was not confirmed. Check the terminal input before sending.',
          edited: 'The input changed around Enter. Check what was sent in the terminal.',
          cleared: 'The prompt was cleared from the input without sending.',
          process_gone: 'The CLI ended before Enter was confirmed. Open the terminal and see whether it took the message.'
        }[outcome]
        if (kind === 'task' && (outcome === 'cleared' || outcome === 'process_gone')) {
          this.complete(st)
          this.signal(st.lease!.turn!, 'unsent')
        } else {
          this.check(st, a, outcome === 'process_gone' ? 'unknown' : 'unsent', reason)
          if (outcome !== 'in_input' && kind !== 'task') {
            this.complete(st)
            if (kind === 'compact') {
              st.compacting = undefined
              this.compacted(st)
            }
            if (outcome === 'cleared') this.keepMission(st, a, 'not_pasted', 'The mission was cleared from the input before it was sent.')
            else if (outcome === 'process_gone') this.keepMission(st, a, 'pasted', 'The CLI ended before Enter was confirmed. Open the terminal and see whether the mission is there.')
            else this.keepMission(st, a, 'pasted', 'The input changed around Enter. Open the terminal and see what was sent.')
          }
        }
      }
      this.publish(st.swarmId)
    }
    if (!this.sameProcess(st)) return this.loseProcess(st)
    if (kind === 'task' && this.blocked(st)) {
      if (this.limitHeld(st)) this.limitLease(st, true)
      return callback(false, 'not_pasted')
    }
    try {
      const options = {
        requireEmptyInput: true,
        isCurrent: () => this.panes.get(pane) === st && st.attempt === a && !a.cancelled
      }
      this.deps.sendPrompt(pane, text, callback, options)
    } catch {
      if (st.attempt === a && this.awaitingReceipt(a)) this.check(st, a, 'unknown', 'Writing to the terminal failed. Open it and see whether the text is there.')
    }
  }

  /** The Enter was seen to go out just now, or the transcript shows a turn that began with the prompt. */
  private enter(st: PaneState, a: Attempt, record?: TurnRecord): void {
    const at = record?.startedAt ?? this.now()
    a.entered = at
    a.prompts = this.deps.prompts?.(st.member.paneId)
    st.busyUntil = at + this.timing.settleMs
    st.hold = undefined
    st.briefingFailedAt = undefined
    const pane = st.member.paneId
    const changed = a.messages.filter(m => !isSettled(m.deliveries![pane]))
    for (const m of changed) {
      const d = m.deliveries![pane] as Receipt
      // It goes to the conversation of this moment, also when that one began after the text was typed.
      if (!record && d.typed !== undefined) d.typed = this.leadNow()
      this.change(m, pane, m.quiet ? 'ended' : 'sent')
    }
    this.update(changed)
    st.submittedAt = at
    // A cc never caused this turn. A user request or task update starts a new chain
    // even if earlier questions are delivered alongside it.
    const active = a.messages.filter(m => !m.quiet).map(m => this.depths.get(m) ?? 0)
    st.depth = active.includes(0) ? 0 : Math.max(0, ...active)
    if (a.briefing) this.setMission(st, 'sent')
    if (a.kind === 'briefing') this.complete(st)
  }
}

const newMission = (at: number): NonNullable<PaneState['mission']> => ({ stage: 'not_pasted', at, from: at, mark: '' })

let hub: SwarmHub | null = null
let flushSnapshot: (() => void) | undefined

/** Save the last Lead/task decision before PTYs and the window are disposed. */
export function flush(): void { flushSnapshot?.() }

/** For the MCP tools: the running swarm and member of a grid pane. */
export function findMemberByPane(paneId: string): { swarm: Swarm; member: SwarmMember } | undefined {
  return hub?.findMember(paneId)
}

/** For the MCP tools: queue one send_message call from a member (throws an Error to show the sender). */
export function enqueueMessages(swarmId: string, from: string, to: unknown, cc: unknown, text: string, task?: string): ReturnType<SwarmHub['sendMany']> {
  if (!hub) throw new Error('Swarm is not available.')
  return hub.sendMany(swarmId, from, to, cc, text, task)
}

export function getSwarmHub(): SwarmHub | null {
  return hub
}

/** Lines of a pane's screen (viewport plus history) the hub looks at. */
const SCREEN_LINES = 60
const PUMP_MS = 500
const SAVE_DEBOUNCE_MS = 300
/** How often members' transcripts are re-read for their token usage (only what was appended is parsed). */
const USAGE_REFRESH_MS = 5_000
const SKILLS_TTL_MS = 30_000

/** Paths with uncommitted changes in a checkout (git status), e.g. a task worker that edited outside its worktree. */
async function uncommittedFiles(root: string): Promise<string[]> {
  const { stdout } = await promisify(execFile)('git', ['-c', 'core.quotepath=false', 'status', '--porcelain', '--untracked-files=all'], { cwd: root, windowsHide: true, maxBuffer: 4 * 1024 * 1024 })
  return stdout.split(/\r?\n/).filter(Boolean).map((line) => line.slice(3).replace(/^"|"$/g, ''))
}

/**
 * The app's memory folder (.wsa/) is untracked in most projects, and a task merge needs a clean workspace: list it in
 * the repository's local exclude file (.git/info/exclude, never committed) so its notes do not block merges.
 */
export async function excludeAppFolder(root: string): Promise<void> {
  const { stdout } = await promisify(execFile)('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: root, windowsHide: true })
  const file = join(stdout.trim(), 'info', 'exclude')
  const text = await fs.readFile(file, 'utf8').catch(() => '')
  if (text.split(/\r?\n/).some((line) => ['.wsa', '.wsa/', '/.wsa', '/.wsa/'].includes(line.trim()))) return
  await fs.mkdir(dirname(file), { recursive: true })
  await fs.appendFile(file, `${text && !text.endsWith('\n') ? '\n' : ''}# WorkSpaceAgent memory notes, kept out of task merges\n/.wsa/\n`)
}

export function register(ctx: MainContext): void {
  // Loaded lazily so the hub above stays importable without Electron (tests).
  const { Notification } = require('electron') as typeof import('electron')
  const file = ctx.dataFile('swarms.json')
  const store = swarmStore(file)
  const initial = store.load()

  const lastOutput = new Map<string, number>()

  // Each member's token usage, read from its CLI transcript.
  const usage = new UsageTracker(locatePaneTranscript)
  const reads = new TurnReads(id => usage.refresh(id, true), id => hub?.pump(id))

  // Task mode: worktrees, checks and merges from the kanban's TaskRunner; the workers are the team's own members.
  const runner = (): NonNullable<ReturnType<typeof sharedTaskRunner>> => {
    const r = sharedTaskRunner()
    if (!r) throw new Error('Task worktrees are not ready yet.')
    return r
  }
  const taskDeps: TaskEngineDeps = {
    now: () => Date.now(),
    remember: (swarm, task) => saveTaskMemory(swarm, task),
    prepare: async (root, taskId, existing) => {
      const r = runner()
      if (!(await r.worktreeSupport(root)).usable) return undefined
      await excludeAppFolder(root)
      return r.prepare(root, taskId, existing)
    },
    verify: (cwd, checks, scope, id) => runner().verify(cwd, checks, undefined, id, scope),
    cancelVerification: (cwd, id) => runner().cancelVerification(cwd, id),
    snapshot: (cwd) => runner().snapshot(cwd),
    inspect: (root, worktree) => runner().review(root, worktree),
    rootDiff: (root, files) => runner().rootDiff(root, files),
    merge: (...args) => runner().merge(...args),
    rootChanges: (root) => uncommittedFiles(root),
    sleep: (ms) => new Promise((done) => setTimeout(done, ms))
  }

  let saveTimer: NodeJS.Timeout | null = null
  let latest: SwarmSnapshot | null = null
  const flush = (): void => {
    if (saveTimer) clearTimeout(saveTimer)
    saveTimer = null
    if (!latest) return
    try {
      const saved = latest
      store.save(saved)
      latest = null
      h.didSave(saved)
    } catch (error) { console.error('Failed to persist swarm decisions', error) }
  }
  flushSnapshot = flush

  const h = new SwarmHub(
    {
      status: (id) => ctx.ptys.status(id),
      sendPrompt: (id, text, onSubmit, options) => ctx.ptys.sendPrompt(id, text, onSubmit, options),
      composer: (id) => ctx.ptys.composer(id),
      turnRecord: (id) => usage.turn(id),
      turnRefreshing: id => reads.pending(id, ctx.ptys.info(id)?.startedAt),
      prompts: (id) => ctx.ptys.prompts(id),
      confirmPrompt: (id, mark) => ctx.ptys.confirmPrompt(id, mark),
      write: (id, data) => ctx.ptys.write(id, data),
      startFreshLead: (id, prompt) => ctx.ptys.startFreshLead(id, prompt),
      restart: (id, agent) => ctx.ptys.respawn(id, agent === 'claude' ? ['--session-id', randomUUID()] : []),
      screen: (id) => (ctx.ptys.screenLines(id, true) ?? []).slice(-SCREEN_LINES).join('\n'),
      lastOutputAt: (id) => lastOutput.get(id) ?? 0,
      resumed: id => {
        const info = ctx.ptys.info(id)
        if (!info || info.resumed) return info?.resumed
        const args = ctx.ptys.launchInfo(id)?.extraArgs
        return args && (args.includes('resume') || args.includes('--resume'))
      },
      info: (id) => ctx.ptys.info(id),
      archive: fileArchive(ctx.dataFile('swarm-archive')),
      journal: store.journal,
      checkpoint: data => {
        store.save(data)
        latest = null
      },
      context: (id) => {
        const u = usage.get(id)
        return u && u.contextAt ? { tokens: u.context, at: u.contextAt } : undefined
      },
      usage: (id) => usage.get(id),
      toolApprovalIssue: (id) => usage.lastToolApprovalIssue(id),
      answer: async (id, since) => {
        // Startup can cache a transcript miss before a fast task creates its first answer.
        await usage.refresh(id, true)
        return usage.lastAnswer(id, since)?.text
      },
      emit: joinUpdates((event) => ctx.send('swarm:event', event)),
      save: (data) => {
        latest = data
        if (!saveTimer) saveTimer = setTimeout(flush, SAVE_DEBOUNCE_MS)
      },
      memorize: ({ swarm, member, request, result }) => {
        const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ')
        const text = `**${member.name} (${member.role}) ${stamp} UTC** — auto-saved when the turn finished\n\nRequest:\n${request}\n\nResult:\n${result.slice(0, 1500)}`
        void memoryStore.append(swarm.root, `${swarm.boardSlug}-results`, text).catch(() => undefined)
      },
      notify: (title, body) => {
        try {
          // The window can already be destroyed while the app shuts down; calling into it then throws.
          const win = ctx.getWindow()
          if (!win || win.isDestroyed() || win.isFocused()) return
          if (Notification.isSupported()) new Notification({ title, body }).show()
        } catch {
          // notifications are best effort
        }
      },
      tasks: taskDeps,
      rebind: (paneId, marker) => rebindPaneSession(paneId, marker)
    },
    initial
  )
  hub = h
  setSwarmMemoryResolver((paneId) => h.memoryScope(paneId))

  ctx.ptys.addOutputListener((id, data) => {
    lastOutput.set(id, Date.now())
  })
  /** PTYs are killed when the window closes: those exits are the app shutting down, not members leaving. */
  const shuttingDown = (): boolean => {
    const win = ctx.getWindow()
    return !win || win.isDestroyed()
  }
  ctx.ptys.addStatusListener((id, status) => {
    if (status === 'exited') lastOutput.delete(id)
    // Left running on purpose: the next launch loads it as interrupted, so the user can resume it.
    if (status === 'exited' && shuttingDown()) return
    // onStatus('idle') pumps synchronously. Block that pump and timer deliveries
    // until we have read the end of this turn, including turns started by hand.
    const process = ctx.ptys.info(id)?.startedAt
    if (status === 'idle' && process !== undefined && h.livePanes().includes(id)) reads.start(id, process)
    else reads.drop(id)
    // The hub takes the last reading of a CLI that ended, so it is dropped only afterwards.
    h.onStatus(id, status)
    if (status === 'exited') usage.forget(id)
  })
  const usageTimer = setInterval(() => {
    for (const id of h.livePanes()) void usage.refresh(id).catch(() => undefined)
  }, USAGE_REFRESH_MS)
  usageTimer.unref?.()
  const timer = setInterval(() => {
    h.pump()
  }, PUMP_MS)
  timer.unref?.()

  const reconciled = h.reconcileMerges()
  const bindings = async (id: string): Promise<Set<string>> => {
    await reconciled
    const swarm = h.getSwarm(id)
    const { loadState } = await import('../persistence')
    const workspace = (await loadState()).workspaces?.find(w => w.id === swarm?.workspaceId && sameRoot(w.path, swarm.root))
    return new Set(workspace?.panes.filter(p => p.swarmId === id && !p.taskId).map(p => p.id))
  }
  ctx.ipc.handle('swarm:list', async () => { await reconciled; return h.snapshot() })
  ctx.ipc.handle('swarm:inspectTask', (_e, swarmId: string, id?: string, integrated?: boolean) => h.inspectTask(String(swarmId), id, integrated))
  ctx.ipc.handle('swarm:start', (_e, input: SwarmStartInput) => h.start(input))
  ctx.ipc.handle('swarm:stop', (_e, swarmId: string) => h.stop(String(swarmId)))
  ctx.ipc.handle('swarm:recovery', async (_e, id: string) => {
    const panes = await bindings(id)
    // Git may have been unreachable when the app started.
    await h.reconcileMerges()
    return h.recovery(id, panes)
  })
  ctx.ipc.handle('swarm:resume', async (_e, id: string, plan: SwarmRecovery) => {
    if (!plan || plan.swarmId !== id) throw new Error('Check sessions before resuming.')
    return h.resume(id, plan, await bindings(id))
  })
  ctx.ipc.handle('swarm:setBudget', (_e, swarmId: string, budget: unknown) => h.setBudget(String(swarmId), budget))
  ctx.ipc.handle('swarm:cancelTask', (_e, swarmId: string, taskId: string) => h.cancelTask(String(swarmId), String(taskId)))
  ctx.ipc.handle('swarm:retryTask', (_e, swarmId: string, taskId: string) => h.retryTask(String(swarmId), String(taskId)))
  ctx.ipc.handle('swarm:remove', (_e, swarmId: string) => h.remove(String(swarmId)))
  ctx.ipc.handle('swarm:resend', (_e, swarmId: string, id: string, pane: string) => h.resend(String(swarmId), String(id), String(pane)))
  ctx.ipc.handle('swarm:settle', (_e, swarmId: string, id: string, pane: string, arrived: boolean) => {
    if (typeof arrived !== 'boolean') throw new Error('Confirm whether this message arrived.')
    h.settle(String(swarmId), String(id), String(pane), arrived)
  })
  ctx.ipc.handle('swarm:send', (_e, swarmId: string, to: string, text: string, command?: SwarmCommandInvocation) => {
    return h.send(String(swarmId), 'user', String(to), String(text), command ?? undefined).id
  })
  const skillCache = new Map<string, { at: number; skills: Promise<SwarmSkill[]> }>()
  ctx.ipc.handle('swarm:skills', (_e, swarmId: string) => {
    const swarm = h.getSwarm(String(swarmId))
    if (!swarm) return []
    const hit = skillCache.get(swarm.root)
    if (hit && Date.now() - hit.at < SKILLS_TTL_MS) return hit.skills
    const skills = listSkills(swarm.root)
    skillCache.set(swarm.root, { at: Date.now(), skills })
    return skills
  })
}

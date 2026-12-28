/**
 * window.api.swarm — a team of agents working one mission together, implemented in src/preload/features/swarm.ts.
 *
 * The user gives a mission and picks a team. Each member is an ordinary pane in the Code grid (so the user watches
 * every terminal), tagged with the swarm id, a name and a role. The Lead receives the mission when ready and
 * chooses whether to work directly or delegate. Other members receive prompts when they have a task or an
 * actionable message. Messages are queued while the recipient works. Everyone shares a mission board in Memory.
 */

import type { AgentModelCatalog, AgentModelOption, ModelPreferences } from '../types'
import type { SwarmDelivery } from './swarm-delivery'

/** The coding-agent CLIs; each gets the workspace_agent MCP tools, so they can message each other. */
export type SwarmAgent = 'claude' | 'codex' | 'antigravity'

export type SwarmRole = 'coordinator' | 'builder' | 'frontend' | 'scout' | 'reviewer'

/** One member of the team being set up on the launch form, saved as the user edits it. Empty model = agent default. */
export interface SwarmDraftMember extends ModelPreferences {
  name: string
  role: SwarmRole
  agent: SwarmAgent
  model: string
  /** Explicit terminal account. When omitted, the agent's normal assignment policy applies. */
  accountId?: string
}

export function selectedSwarmModel(model: string, catalog?: AgentModelCatalog): AgentModelOption | undefined {
  return catalog?.models.find((option) => model ? option.id === model : option.isDefault)
}

/** Keep compatible preferences on model changes and migrate saved Antigravity variant IDs. */
export function reconcileSwarmModel<T extends SwarmDraftMember>(member: T, catalog?: AgentModelCatalog): T {
  if (!catalog || catalog.error) return member
  let { model, reasoningEffort, speed } = member
  let option = selectedSwarmModel(model, catalog)
  if (model && !option) {
    const family = member.agent === 'antigravity'
      ? catalog.models.find((m) => m.reasoningEfforts?.some((level) => model === `${m.id}-${level}`)) : undefined
    reasoningEffort = family ? family.reasoningEfforts?.find((level) => model === `${family.id}-${level}`) : undefined
    model = family ? family.id : ''
    if (!family) speed = undefined
    option = family ?? selectedSwarmModel('', catalog)
  }
  if (reasoningEffort && !option?.reasoningEfforts?.includes(reasoningEffort)) reasoningEffort = undefined
  if (member.agent === 'antigravity' || (speed === 'fast' && !option?.supportsFastMode)) speed = undefined
  return model === member.model && reasoningEffort === member.reasoningEffort && speed === member.speed
    ? member : { ...member, model, reasoningEffort, speed }
}

export const SWARM_ROLES: Array<{ role: SwarmRole; label: string; description: string }> = [
  {
    role: 'coordinator',
    label: 'Coordinator',
    description: 'Owns direction, acceptance criteria, implementation strategy and product quality.'
  },
  { role: 'builder', label: 'Builder', description: 'Implements the work it is assigned and reports back when done.' },
  { role: 'frontend', label: 'Frontend', description: 'Builds the user interface: screens, components, styles and interaction, and checks how it looks.' },
  { role: 'scout', label: 'Scout', description: 'Explores an existing codebase and the problem, answers questions, and records findings for the team. Not needed for a project started from scratch.' },
  { role: 'reviewer', label: 'Reviewer', description: 'Gives the Lead findings, evidence, impact and recommendations.' }
]

export interface SwarmMember extends ModelPreferences {
  paneId: string
  /** Unique within the swarm, e.g. "Atlas"; how agents address each other. */
  name: string
  role: SwarmRole
  agent: SwarmAgent
  /** Model chosen at launch; absent on older saved swarms. Empty means CLI default. */
  model?: string
  /** Human-readable name returned by the CLI at launch. */
  modelLabel?: string
}

export type SwarmStatus = 'running' | 'stopped'

export interface Swarm {
  id: string
  workspaceId: string
  /** Workspace folder (Workspace.path); the panes run here and the board note lives here. */
  root: string
  mission: string
  members: SwarmMember[]
  status: SwarmStatus
  /** Memory note every member reads and updates: `swarm-<first 8 chars of id>`. */
  boardSlug: string
  createdAt: number
  /** Stopped only because the app closed while it was running; `resume` can bring it back. */
  interrupted?: boolean
  /** Stopped in this session, but the disk refused it: a crash now would load the swarm as interrupted. Never saved. */
  unsaved?: { at: number; text: string }
  /** Spending limit; none means unlimited. */
  budget?: SwarmBudget
  /** A previous interruption can still be inspected after reconnecting. */
  recovered?: boolean
  /** Questions to the user that were open at the last resume: nothing continues by itself until they are answered. */
  resumeQuestions?: string[]
  /** The budget was reached: teammate messages are held (the user's still go through) until the budget is raised. */
  paused?: boolean
  /** Lead-owned requirements and product assessment, independent of task/check/review completion. */
  quality?: SwarmQuality
  /** The Lead's conversation was last cut here: compacted, cleared or begun anew. What it read before is gone from it. */
  leadSince?: number
  /** How large the Lead's conversation was when it was last measured. Much less after a restart means that it goes on from a summary. */
  leadTokens?: number
  /** When its CLI wrote that size. The same reading once more, after the conversation began anew, says nothing about the new one. */
  leadTokensAt?: number
  /** Messages in the archive that a decision can still need. It brings them back. */
  filed?: SwarmFiled[]
  /** The highest message number given out. The message that had it can have left the history. */
  lastSeq?: number
  /** Panes whose conversation has certainly not been given its briefing yet. Off the list before the first byte is typed. */
  unbriefed?: string[]
  /** Highest version of each task in the reports that moved to the archive. An older report arriving late is stale. */
  reported?: Record<string, number>
}

export interface SwarmFiled {
  /** Number of the message. */
  seq: number
  /** Set on a report: the tasks it is about, and when the Lead got its full text. It is needed again once the Lead has
   * forgotten it. Without this it is a question, blocker or review that the Lead has not settled. */
  report?: { tasks: string[]; read: number }
}

export interface SwarmCriterion {
  id: string
  requirement: string
  status: 'unverified' | 'verified' | 'failing' | 'deferred'
  evidence?: string
  reason?: string
  /** Code snapshot on which this evidence was assessed. */
  revision?: string
}

export interface SwarmQuality {
  version: number
  criteria: SwarmCriterion[]
  reason: string
  by: string
  at: number
  status: 'in_progress' | 'complete' | 'stale'
  /** Lead-selected concurrency; absent uses available members, zero holds queued work. */
  maxParallel?: number
  assessment?: { revision: string; integration: string[]; remaining: string[]; report: string }
  history?: Array<Omit<SwarmQuality, 'history'>>
}

export interface SwarmQualityInput {
  expected_version: number
  reason: string
  criteria: SwarmCriterion[]
  revision?: string
  integration?: string[]
  remaining?: string[]
  report?: string
  complete?: boolean
  max_parallel?: number | null
}

export interface SwarmTaskDecision {
  id: string
  expected_version: number
  action: 'accept' | 'record_integrated' | 'revise' | 'review' | 'verify' | 'cancel'
  reason: string
  /** Required for acceptance; obtained with inspect_task, never guessed. */
  revision?: string
  /** Evidence for each acceptance criterion; paths, commands/results and observed behaviour. */
  evidence?: Array<{ criterion: string; evidence: string }>
  limitations?: string[]
  /** Optional new criteria/assignee when requesting a revision; reason records impact. */
  acceptance?: string[]
  assignee?: string
}

/** Either limit, or both: estimated USD at API prices, and tokens read plus written. */
export interface SwarmBudget {
  usd?: number
  tokens?: number
}

/** A member's token use, from its CLI transcript; cost is estimated at API list prices. */
export interface SwarmMemberUsage {
  model?: string
  /** Tokens its model read on its latest call: the conversation size now. */
  context: number
  contextWindow?: number
  requests: number
  input: number
  output: number
  /** Undefined when the model has no known price. */
  usd?: number
  /** Codex plans: % used of the 5-hour and weekly windows, and when the 5-hour one resets (ms). */
  quota5h?: number
  quotaWeek?: number
  quotaResetsAt?: number
}

/**
 * Task mode: Lead authorizes execution in fresh worker context, checks and optional advisory review.
 * Results await Lead's versioned acceptance before integration/dependencies. Lead may instead implement directly
 * and record the integrated result, without clearing its own context or rerunning a worker.
 */
export type SwarmTaskStatus = 'queued' | 'running' | 'checking' | 'reviewing' | 'awaiting_lead' | 'merging' | 'done' | 'failed' | 'cancelled'

export interface SwarmTaskReview {
  status: 'valid' | 'invalid' | 'unavailable'
  approved: boolean
  notes: string
  revision?: string
  /** The reviewer did answer (its words are in `notes`), but they cannot count as a verdict on `revision`. */
  answered?: true
}

export interface SwarmTask {
  id: string
  swarmId: string
  title: string
  /** What to do, as the coordinator wrote it. */
  spec: string
  acceptance: string[]
  /** Files or folders the worker may change. */
  files: string[]
  /** Commands the app runs in the task's checkout after the worker finishes; all must exit 0. */
  checks: string[]
  /** Ids of tasks that must be integrated and accepted by Lead first. */
  dependsOn: string[]
  /** The member doing it (asked for, or the one the app picked when it started), and its CLI and model. */
  assignee?: string
  /** Persisted binding for dispatch, independent of the display name. */
  assigneeId?: string
  agent: SwarmAgent
  model?: string
  /** The member reviewing it (the team's reviewer), once the review started. */
  reviewer?: string
  status: SwarmTaskStatus
  /** Who asked for it (a member name). */
  createdBy: string
  createdAt: number
  updatedAt: number
  /** Worker rounds of this run: initial execution plus explicitly authorized check repairs. */
  attempts: number
  /** Optimistic concurrency token. Usage updates do not change it. */
  version?: number
  /** Mechanical check repairs explicitly delegated by Lead; review never triggers a repair. */
  checkRetries?: number
  execution?: 'delegated' | 'lead'
  requestReview?: boolean
  /** Closed leases, never treated as current workers or targets for Ctrl+C. */
  interruption?: {
    phase: SwarmTaskStatus
    workerId?: string
    reviewerId?: string
    /** Sessions that had the task before a reassignment whose prompt was never typed. */
    earlier?: string[]
    merge?: 'integrated' | 'absent' | 'unknown'
  }
  /** Pane ids of the members working on it and reviewing it right now. */
  workerId?: string
  reviewerId?: string
  /** Where it runs; absent when the workspace cannot use worktrees (then it runs in the workspace itself). */
  worktree?: import('./tasks').TaskWorktree
  /** A follow-up execution of already integrated work starts from current root on a fresh branch. */
  checkoutId?: string
  integrated?: { revision: string; method: 'runner' | 'lead' }
  /** Last check run: pass/fail and the tail of the failing output. */
  checkResult?: { passed: boolean; output: string; revision?: string }
  review?: SwarmTaskReview
  /** What a later review said that could not be tied to a revision. It stands beside `review`, the last confirmed one. */
  unconfirmedReview?: SwarmTaskReview
  evidence?: { revision: string; changed: string; checked: string; limitations: string; complete: boolean; report: string }
  /** Historical decisions retain the inspected code version and the reason, across retries/restarts. */
  decisions?: Array<{ action: SwarmTaskDecision['action']; by: string; at: number; reason: string; revision?: string; acceptance?: string[]; evidence?: SwarmTaskDecision['evidence']; cwd?: string;
    /** The review this decision was made on. A later run or review replaces the current one, never this record. */
    review?: SwarmTaskReview; unconfirmedReview?: SwarmTaskReview }>
  /** The highest message number at its last acceptance, kept when it is opened again. Reports up to there were read for that decision. */
  acceptedThrough?: number
  accepted?: { by: string; at: number; revision: string; integratedRevision: string; evidence: NonNullable<SwarmTaskDecision['evidence']>; limitations: string[] }
  /** The worker's final answer. */
  summary?: string
  /** Failed memory persistence is disclosed; execution evidence remains in the task record. */
  memoryError?: string
  /** Why it failed, or what it is waiting for. */
  note?: string
  mergedCommit?: string
  /** Tokens and estimated cost its worker and reviewer spent on it (already part of their member totals). */
  usage?: SwarmMemberUsage
}

/** What `stop` could promise. The swarm types nothing more in this session either way. */
export type SwarmStopResult = { saved: true } | { saved: false; reason: string }

/** One task as the coordinator gives it to create_tasks. */
export interface SwarmTaskInput {
  title: string
  spec: string
  acceptance?: string[]
  files?: string[]
  checks?: string[]
  /** Titles or ids of other tasks of the swarm, including ones in the same call. */
  depends_on?: string[]
  /** Naming a teammate delegates to that member. Without a recipient or execution mode the Lead keeps it. */
  assignee?: string
  checkRetries?: number
  /** Lead implements in its normal context, then records integrated evidence. No CLI reset/lending. */
  execution?: 'delegated' | 'lead'
  /** An explicit review request applies to the revision presented for acceptance. Defaults to false. */
  requestReview?: boolean
}

/** What a swarm has used so far, summed over its members. */
export interface SwarmSpend {
  usd: number
  tokens: number
  /** Some member's model has no known price, so `usd` is a lower bound. */
  unpriced: boolean
}

/** What the members used; task work is done by members, so it is already in their totals. */
export function swarmSpend(members: SwarmMemberState[], swarmId: string): SwarmSpend {
  const spend: SwarmSpend = { usd: 0, tokens: 0, unpriced: false }
  for (const u of members.filter((m) => m.swarmId === swarmId).map((m) => m.usage)) {
    if (!u) continue
    spend.tokens += u.input + u.output
    if (u.usd === undefined) spend.unpriced = spend.unpriced || u.requests > 0
    else spend.usd += u.usd
  }
  return spend
}

/** The largest share of the budget used, 0 without a budget. */
export function budgetShare(budget: SwarmBudget | undefined, spend: SwarmSpend): number {
  if (!budget) return 0
  return Math.max(budget.usd ? spend.usd / budget.usd : 0, budget.tokens ? spend.tokens / budget.tokens : 0)
}

/** `from` and `to` are member names, 'user' for the person, or (only for `to`) 'all'. */
export interface SwarmMessage {
  id: string
  swarmId: string
  from: string
  to: string
  text: string
  at: number
  /** Position in the swarm, counted from 1: names the message in prompts and in read_messages. Absent on old saves. */
  seq?: number
  /** Its Enter is confirmed in every recipient's terminal, or they read it with read_messages. */
  delivered: boolean
  /** The least advanced recipient, see messageStatus() in swarm-delivery.ts. Absent on old saves. */
  status?: SwarmMessageStatus
  /** What is known per recipient pane; the only record to decide on. Absent on old saves. */
  deliveries?: Record<string, SwarmDelivery>
  /** Recipients still 'queued'. Removed durably before typing, including partial broadcasts. */
  pendingPaneIds?: string[]
  /** Set on reports of the task engine: a newer version of the same task replaces one that still waits. */
  task?: { id: string; version: number; revision?: string }
  /** Sent to all once more, only to those who no longer had it: `deliveries` names them, the others have the earlier one. */
  partial?: true
  /** Tasks a member's message is about. Empty on one that asks for a decision means that the Lead has to say so first. */
  about?: string[]
  /** The version and the code each of these tasks was at when the message was sent. */
  aboutVersions?: Record<string, { version: number; revision?: string }>
  /** How the Lead settled a question, a blocker or review findings. Reading a message never sets this. */
  resolved?: SwarmResolution
  /** cc: informs without waking the recipient; typed in along with its next real message, and it does not reply. */
  quiet?: boolean
  /** A skill/command the user asked the recipient to run (`@Atlas /review ...`); `text` holds the display form. */
  command?: SwarmCommandInvocation
}

export const SWARM_OUTCOMES = ['answered', 'fixed', 'not_applicable', 'accepted_risk'] as const
export interface SwarmResolution {
  by: string
  at: number
  outcome: (typeof SWARM_OUTCOMES)[number]
  reason: string
}

export type SwarmSkillSource = 'claude-skill' | 'claude-command' | 'codex-skill' | 'codex-prompt' | 'antigravity-workflow' | 'builtin'

export interface SwarmSkill {
  /** As typed after "/", e.g. "hyperframes", "compact". */
  name: string
  /** First line / frontmatter description, max ~200 chars. */
  description?: string
  source: SwarmSkillSource
  /** CLIs that can run it natively. */
  agents: SwarmAgent[]
  scope: 'project' | 'user' | 'builtin'
}

export interface SwarmCommandInvocation {
  skill: string
  source: SwarmSkillSource
  args?: string
}

export const SWARM_SKILL_SOURCES: SwarmSkillSource[] = ['claude-skill', 'claude-command', 'codex-skill', 'codex-prompt', 'antigravity-workflow', 'builtin']

/** unconfirmed: at least one recipient's terminal has to be looked at (needsCheck in swarm-delivery.ts). dropped: never sent to anyone. */
export type SwarmMessageStatus = 'queued' | 'delivered' | 'processing' | 'answered' | 'unconfirmed' | 'dropped'

/** left = the member is out of the swarm (swarm stopped or its pane exited). */
export type SwarmMemberActivity = 'working' | 'idle' | 'approval' | 'left'

/** Live state of one member; the single source for both the swarm board and the terminal header. */
export interface SwarmMemberState {
  swarmId: string
  name: string
  paneId: string
  activity: SwarmMemberActivity
  /** The message (or work) being processed. */
  current?: { messageId?: string; from: string; text: string }
  /**
   * Lead only: where its mission is, until the first sign that it works on it. `pasted` can already have been sent, so
   * nothing may offer to send it again. `messageIds`: the messages typed in the same prompt, whose Enter is the same one.
   */
  mission?: { stage: 'not_pasted' | 'pasted' | 'sent'; text: string; at: number; messageIds?: string[] }
  /** Swarm messages still waiting to be typed into this member's terminal. */
  pending: number
  /** Why the waiting messages are not typed now, when it is more than the member being busy. */
  hold?: { kind: 'draft' | 'dialog' | 'busy' | 'unconfirmed' | 'budget' | 'question' | 'save' | 'limit'; text: string; at: number }
  /** Messages whose fate in this terminal is not known (needsCheck). */
  checks?: number
  /** Last rejected coordination request in this live CLI session; not a code/task failure. */
  warning?: { text: string; at: number }
  /** Token use so far; absent until its transcript has been read. */
  usage?: SwarmMemberUsage
}

export interface RecoverySession {
  paneId: string
  terminal: 'running' | 'starting' | 'exited' | 'missing'
  session: 'new' | 'resumed' | 'unknown'
  startedAt?: number
  taskIds: string[]
  /** This resume connects the member. */
  attach: boolean
  /** Already connected to the running swarm. */
  attached: boolean
  hold?: 'Pane identity changed' | 'Detached' | 'starting' | 'exited' | 'missing' | 'Reconcile original task session' | 'Waiting for input' | 'Waiting for user' | 'Budget paused'
  briefing: 'notice' | 'full' | 'none'
  messageIds: string[]
  held: number
  /** Messages typed into this terminal before the restart whose fate has to be looked at. Never typed again by a resume. */
  checkIds?: string[]
}

export interface SwarmRecovery {
  swarmId: string
  sessions: RecoverySession[]
  leadTasks: string[]
  paused: boolean
  questions: string[]
  unlinked: number
}

export interface SwarmSnapshot {
  swarms: Swarm[]
  members: SwarmMemberState[]
  /** Most recent last: every open message and the last 500 settled ones per swarm. Older ones are in the archive read_messages opens. */
  messages: SwarmMessage[]
  /** Task mode; absent in saves from before it. */
  tasks?: SwarmTask[]
  /** Number of this save; the journal of messages accepted after it names it. */
  generation?: number
}

export interface SwarmInspection {
  quality?: SwarmQuality
  evidence: {
    root?: string
    task?: SwarmTask
    version?: number
    cwd?: string
    revision: string
    diff?: string
    evidenceCurrent?: boolean
    checksCurrent?: boolean
    reviewCurrent?: boolean
    integrated?: boolean
  }
  /** One line for each message that an acceptance of this task has to wait for. */
  messages_to_settle?: string[]
}

export interface SwarmStartInput {
  workspaceId: string
  root: string
  mission: string
  /** Panes the renderer has already launched in the Code grid, one per member. */
  members: SwarmMember[]
  budget?: SwarmBudget
}

export type SwarmEvent =
  | { type: 'swarm'; swarm: Swarm }
  | { type: 'message'; message: SwarmMessage }
  | { type: 'member'; state: SwarmMemberState }
  /** Many of the two above at once, each message and member in its newest state only. */
  | { type: 'updates'; messages: SwarmMessage[]; members: SwarmMemberState[] }
  | { type: 'task'; task: SwarmTask }
  | { type: 'removed'; swarmId: string }

export interface SwarmApi {
  list: () => Promise<SwarmSnapshot>
  /** Read evidence and freshness. Acceptance and direction stay with the Lead's MCP tools. */
  inspectTask: (swarmId: string, id?: string, integrated?: boolean) => Promise<SwarmInspection>
  /** Registers the swarm and briefs the Lead as soon as its CLI is ready. */
  start: (input: SwarmStartInput) => Promise<Swarm>
  /**
   * Stops relaying and marks members as left; the panes keep running (typeable) until the user closes them.
   * `saved` only when the disk has it. Called again on a swarm with `unsaved`, it tries to save once more.
   */
  stop: (swarmId: string) => Promise<SwarmStopResult>
  /** Re-attaches the members of a swarm interrupted by an app restart to their restored panes. Throws while panes are still starting. */
  recovery: (swarmId: string) => Promise<SwarmRecovery>
  resume: (swarmId: string, plan: SwarmRecovery) => Promise<Swarm>
  /** Sets or clears (null) the spending limit; a budget above what was spent lifts the pause. */
  setBudget: (swarmId: string, budget: SwarmBudget | null) => Promise<Swarm>
  /** Task mode: interrupt delegated work and return the member to chat, or retry preserved work. */
  cancelTask: (swarmId: string, taskId: string) => Promise<void>
  retryTask: (swarmId: string, taskId: string) => Promise<void>
  /** Clears a stopped swarm and its messages. */
  remove: (swarmId: string) => Promise<void>
  /** A message from the user to one member (by name) or 'all'. */
  send: (swarmId: string, to: string, text: string, command?: SwarmCommandInvocation) => Promise<string>
  /** The user looked at the terminal: type this message once more, for this recipient only. */
  resend: (swarmId: string, messageId: string, paneId: string) => Promise<void>
  /** The user looked at the terminal: nothing more to do for this recipient ('ended' when it arrived, else 'dropped'). */
  settle: (swarmId: string, messageId: string, paneId: string, arrived: boolean) => Promise<void>
  /** Skills and commands available in the swarm's workspace and the user's CLI config (cached ~30 s). */
  skills: (swarmId: string) => Promise<SwarmSkill[]>
  onEvent: (cb: (event: SwarmEvent) => void) => () => void
}

export const swarmBoardSlug = (swarmId: string): string => `swarm-${swarmId.slice(0, 8).toLowerCase()}`

/** Team presets offered in the launch dialog. */
export const SWARM_PRESETS: Array<{ id: string; label: string; members: Array<Pick<SwarmMember, 'name' | 'role' | 'agent'>> }> = [
  {
    id: 'trio',
    label: 'Lead + builder + reviewer',
    members: [
      { name: 'Lead', role: 'coordinator', agent: 'claude' },
      { name: 'Atlas', role: 'builder', agent: 'codex' },
      { name: 'Nova', role: 'reviewer', agent: 'claude' }
    ]
  },
  {
    id: 'squad',
    label: 'Full squad',
    members: [
      { name: 'Lead', role: 'coordinator', agent: 'claude' },
      { name: 'Scout', role: 'scout', agent: 'claude' },
      { name: 'Atlas', role: 'builder', agent: 'codex' },
      { name: 'Forge', role: 'builder', agent: 'claude' },
      { name: 'Pixel', role: 'frontend', agent: 'claude' },
      { name: 'Nova', role: 'reviewer', agent: 'codex' }
    ]
  }
]

/** Every pane whose session may still be doing something with an interrupted task. */
export function interruptedPanes({ interruption: i }: Pick<SwarmTask, 'interruption'>): string[] {
  return [...new Set([i?.workerId, i?.reviewerId, ...(i?.earlier ?? [])])].filter((id) => id !== undefined)
}

const NOT_YOURS = /\bno (?:user )?action (?:is )?(?:needed|required)\b/i
const ASKS = /^\s*(QUESTION|BLOCKED)\b|[?？]["')*_\s]*$|^please (confirm|choose|approve|decide)\b/im

/**
 * Questions to the user that are still open: until the user writes back to the sender or the sender reports DONE.
 * Progress messages in between do not answer them, and asking the same again is the same question.
 * Read from the saved messages, so it holds after a restart and whether or not the chat was ever opened.
 */
export function openQuestions(messages: SwarmMessage[], swarmId: string): SwarmMessage[] {
  const open = new Map<string, Map<string, SwarmMessage>>()
  for (const m of messages) {
    if (m.swarmId !== swarmId) continue
    if (m.from === 'user') {
      if (m.to === 'all') open.clear()
      else for (const name of m.to.split(',')) open.delete(name.trim())
    } else if (m.to === 'user' && !m.quiet) {
      if (/^\s*DONE\b/i.test(m.text)) open.delete(m.from)
      else if (ASKS.test(m.text) && !NOT_YOURS.test(m.text)) open.set(m.from, new Map(open.get(m.from)).set(m.text.trim(), m))
    }
  }
  return [...open.values()].flatMap((asked) => [...asked.values()])
}

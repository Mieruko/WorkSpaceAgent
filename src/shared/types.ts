import type { FallbackPlan } from './features/accounts'
import type { SwarmDraftMember } from './features/swarm'

/** Only these CLIs have model, account, readiness and Swarm adapters. */
export type ModelAgent = 'claude' | 'codex' | 'antigravity'
export type AgentKind = ModelAgent | 'cursor' | 'gemini-cli' | 'copilot' | 'aider' | 'shell'

export function isModelAgent(kind: AgentKind): kind is ModelAgent {
  return kind === 'claude' || kind === 'codex' || kind === 'antigravity'
}

export interface AgentPreset {
  kind: AgentKind
  label: string
  /** CLI executable launched inside the pane's shell; empty for a plain shell. */
  command: string
  alternateCommand?: string
  color: string
}

export const AGENT_PRESETS: Record<AgentKind, AgentPreset> = {
  claude: { kind: 'claude', label: 'Claude Code', command: 'claude', color: '#d97757' },
  codex: { kind: 'codex', label: 'Codex', command: 'codex', color: '#10a37f' },
  antigravity: { kind: 'antigravity', label: 'Antigravity', command: 'agy', color: '#4f8ef7' },
  cursor: { kind: 'cursor', label: 'Cursor Agent', command: 'cursor-agent', alternateCommand: 'agent', color: '#a89afa' },
  // The historical "gemini" id belongs to Antigravity in persisted data.
  'gemini-cli': { kind: 'gemini-cli', label: 'Gemini CLI', command: 'gemini', color: '#66aaff' },
  copilot: { kind: 'copilot', label: 'GitHub Copilot', command: 'copilot', color: '#b98afc' },
  aider: { kind: 'aider', label: 'Aider', command: 'aider', color: '#57c6ad' },
  shell: { kind: 'shell', label: 'Shell', command: '', color: '#8b949e' }
}

/** Migrate legacy IDs without rewriting a user's prompt, project name or task titled "gemini". */
export function reviveLegacyAgent(key: string, value: unknown): unknown {
  if (key === 'agent' && value === 'gemini') return 'antigravity'
  if (key === 'agents' && Array.isArray(value)) return value.map((id) => id === 'gemini' ? 'antigravity' : id)
  if (key === 'overrides' && value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([task, id]) => [task, id === 'gemini' ? 'antigravity' : id]))
  }
  if (value && typeof value === 'object' && !Array.isArray(value) && 'gemini' in value) {
    const { gemini, ...rest } = value as Record<string, unknown>
    return { antigravity: gemini, ...rest }
  }
  return value
}

/** working: producing output; idle: quiet, ready for the next prompt; waiting: asking the user something. */
export type AgentStatus = 'starting' | 'working' | 'idle' | 'waiting' | 'exited'

export const REASONING_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const
export type ReasoningEffort = typeof REASONING_EFFORTS[number]
export type ModelSpeed = 'normal' | 'fast'

export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return REASONING_EFFORTS.some((effort) => effort === value)
}

/** Missing preferences inherit the CLI's settings, including for previously saved teams and panes. */
export interface ModelPreferences {
  reasoningEffort?: ReasoningEffort
  speed?: ModelSpeed
}

export interface PaneConfig extends ModelPreferences {
  id: string
  agent: AgentKind
  /** Account selected when this pane last started, or requested for sign-in. */
  accountId?: string
  fallback?: FallbackPlan
  /** Explicit CLI model for this pane; empty or absent uses the CLI default. */
  model?: string
  /** Task panes start in their isolated checkout and keep it across restarts. */
  cwd?: string
  taskId?: string
  /** Swarm members: the swarm they belong to, and the name and role shown on their pane. */
  swarmId?: string
  label?: string
  role?: string
}

export type TaskStatus = 'todo' | 'in_progress' | 'review' | 'done'

export const TASK_COLUMNS: { status: TaskStatus; label: string }[] = [
  { status: 'todo', label: 'To do' },
  { status: 'in_progress', label: 'In progress' },
  { status: 'review', label: 'Review' },
  { status: 'done', label: 'Done' }
]

export interface Task {
  id: string
  title: string
  description: string
  status: TaskStatus
  /** Pane the task was last sent to. */
  paneId?: string
  /** Durable receipt for one attempt. An interrupted send requires reconciliation. */
  delivery?: {
    attemptId: string
    paneId: string
    accountId?: string
    state: 'sending' | 'submitted' | 'running' | 'unknown' | 'failed'
  }
  /** What created this task. A routine run owns at most one task, matched by run id and never by title. */
  source?: { kind: 'routine'; routineId: string; runId: string }
  createdAt: number
  updatedAt: number
  /** Board tasks opt into isolation when the workspace supports worktrees. */
  isolated?: boolean
  dependsOn?: string[]
  checkCommands?: string[]
  checklist?: { id: string; text: string; done: boolean }[]
  worktree?: import('./features/tasks').TaskWorktree
  verification?: import('./features/tasks').TaskVerification
  runError?: string
}

export const MAX_PANES = 16

/** `row` lays children out left to right, `column` top to bottom. */
export type SplitDir = 'row' | 'column'

export type LayoutNode =
  | { type: 'pane'; paneId: string }
  | { type: 'split'; dir: SplitDir; children: LayoutNode[]; sizes: number[] }

/** Where a dragged pane lands relative to the pane it is dropped on; `center` swaps them. */
export type DockZone = 'left' | 'right' | 'top' | 'bottom' | 'center'

export interface Workspace {
  id: string
  name: string
  /** Project folder every pane starts in. */
  path: string
  panes: PaneConfig[]
  /** Split tree over `panes`; null when no agent is running. */
  layout: LayoutNode | null
  /**
   * True until the user docks or resizes by hand. While true, launching or closing an agent
   * re-tiles everything into a balanced grid; afterwards new agents split the largest pane.
   */
  autoArrange: boolean
  tasks: Task[]
}

/** A saved set of agents launched together, e.g. "3× Claude + Codex". */
export interface LaunchPreset {
  id: string
  name: string
  agents: AgentKind[]
}

/** A picker entry reported by an installed CLI, with its wire id kept out of the UI. */
export interface AgentModelOption {
  id: string
  label: string
  description?: string
  isDefault?: boolean
  reasoningEfforts?: ReasoningEffort[]
  supportsFastMode?: boolean
}

export interface AgentModelCatalog {
  models: AgentModelOption[]
  error?: string
}

/** Initial model choices for new Swarm members; saved teams keep their own choices. */
export const DEFAULT_AGENT_MODELS: Record<ModelAgent, string> = {
  claude: 'claude-sonnet-5-5',
  codex: 'gpt-6.1-sol',
  // Argon is the intended model but is not in `agy models` yet.
  antigravity: ''
}

export interface PersistedState {
  /** Routine runs whose card was created here but not yet acknowledged in routines.json. */
  filedRuns?: string[]
  workspaces: Workspace[]
  activeWorkspaceId: string | null
  launchPresets: LaunchPreset[]
  /** The Swarm launch form's teams as last edited, per preset id, and the preset that was picked. */
  swarmTeams?: Record<string, SwarmDraftMember[]>
  swarmPreset?: string
  /** Reusable tasks saved from the swarm chat; run from the composer's "/" menu. */
  swarmCommands?: SwarmSavedCommand[]
}

/** A message the user saved to run again: `/name` in the swarm composer. */
export interface SwarmSavedCommand {
  id: string
  name: string
  text: string
  /** Recipient it was sent to ('all' or a member name). */
  to?: string
  command?: import('./features/swarm').SwarmCommandInvocation
}

export interface PtyCreateOptions extends ModelPreferences {
  id: string
  cwd: string
  agent: AgentKind
  accountId?: string
  model?: string
  cols: number
  rows: number
  /** Task prompts wait for a recognized CLI input screen, including after folder-trust dialogs. */
  waitForReady?: boolean
  /** Swarm members: capped tool output and earlier compaction, to keep long-lived conversations small (main/lean.ts). */
  lean?: boolean
}

export type AgentAvailability = Record<AgentKind, boolean>

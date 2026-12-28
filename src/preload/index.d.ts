import type { AgentAvailability, AgentModelCatalog, AgentStatus, ModelAgent, PersistedState, PtyCreateOptions } from '@shared/types'
import type { AccountsApi } from '@shared/features/accounts'
import type { BrowserApi } from '@shared/features/browser'
import type { QuotaApi } from '@shared/features/quota'
import type { RoutinesApi } from '@shared/features/routines'
import type { TasksApi } from '@shared/features/tasks'
import type { MemoryApi } from '@shared/features/memory'
import type { SwarmApi } from '@shared/features/swarm'
import type { AttachmentsApi } from '@shared/features/attachments'

export interface Api {
  pty: {
    create: (opts: PtyCreateOptions) => Promise<string | undefined>
    write: (id: string, data: string) => void
    /** Sends a prompt to an agent pane as a bracketed paste followed by Enter. */
    sendPrompt: (id: string, text: string) => void
    /** True confirms the Enter write only. A rejected invocation has an unknown outcome. */
    submitTask: (id: string, text: string, attemptId: string, accountId?: string) => Promise<{ attemptId: string; submitted: boolean }>
    resize: (id: string, cols: number, rows: number) => void
    kill: (id: string) => void
    onData: (cb: (id: string, data: string) => void) => () => void
    onExit: (cb: (id: string, code: number) => void) => () => void
    /** `attemptId` names the submitted task attempt this activity belongs to, when that is certain. */
    onStatus: (cb: (id: string, status: AgentStatus, attemptId?: string) => void) => () => void
  }
  store: {
    /** Missing fields fall back to defaults (and older saves are migrated) in the store. */
    load: () => Promise<Partial<PersistedState>>
    save: (state: PersistedState) => void
    checkpoint: () => Promise<void>
  }
  pickFolder: () => Promise<string | null>
  detectAgents: () => Promise<AgentAvailability>
  agentModels: (agent: ModelAgent, cwd: string) => Promise<AgentModelCatalog>
  openPath: (path: string) => void
  focusWindow: () => void
  browser: BrowserApi
  routines: RoutinesApi
  accounts: AccountsApi
  quota: QuotaApi
  tasks: TasksApi
  memory: MemoryApi
  swarm: SwarmApi
  attachments: AttachmentsApi
}

declare global {
  interface Window {
    api: Api
  }
}

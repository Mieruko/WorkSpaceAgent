import type { AgentKind } from '@shared/types'

/**
 * Markers an agent sets for its own child processes. If WorkSpaceAgent was started from inside
 * such a session (e.g. `npm run dev` in a Claude Code terminal), panes must not inherit them or
 * the agents think they are nested sub-sessions. User configuration variables are kept.
 */
const SESSION_ENV = [
  'CLAUDECODE',
  'CLAUDE_PID',
  'CLAUDE_EFFORT',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_SSE_PORT',
  'CODEX_SANDBOX',
  'CODEX_SANDBOX_NETWORK_DISABLED',
  'CODEX_THREAD_ID',
  'CLAUDE_JOB_DIR',
  // Set by `electron-vite dev` for this app; another Electron app run from a pane would load our renderer.
  'ELECTRON_RENDERER_URL'
]

type EnvProvider = (agent: AgentKind) => Record<string, string>

let provider: EnvProvider = () => ({})

/** Lets the accounts feature point an agent at the selected account (e.g. CLAUDE_CONFIG_DIR). */
export function setAgentEnvProvider(next: EnvProvider): void {
  provider = next
}

/** Environment for any agent process we start: panes and routines alike. */
export function agentEnv(agent: AgentKind, accountEnv = provider(agent)): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v
  for (const k of SESSION_ENV) delete env[k]
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    const agyBin = `${process.env.LOCALAPPDATA}\\agy\\bin`
    const p = env.PATH || env.Path || ''
    if (!p.toLowerCase().includes(agyBin.toLowerCase())) {
      env.PATH = `${agyBin};${p}`
    }
  }
  if (process.platform === 'win32') {
    for (const key of Object.keys(env)) {
      if (key in accountEnv || !(key.toUpperCase() in accountEnv)) continue
      delete env[key]
    }
  }
  return { ...env, ...accountEnv }
}

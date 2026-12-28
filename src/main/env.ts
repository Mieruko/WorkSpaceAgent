import type { AgentKind } from '@shared/types'

/**
 * Markers an agent sets for its own child processes. If WorkSpaceAgent was started from inside
 * such a session (e.g. `npm run dev` in a Claude Code terminal), panes must not inherit them or
 * the agents think they are nested sub-sessions. Credentials are filtered separately below.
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

const sensitive = /(?:^|_)(?:TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|API_?KEY|PRIVATE_KEY|ACCESS_KEY(?:_ID)?|CLIENT_SECRET|AUTH(?:ORIZATION)?|CREDENTIALS?|COOKIE|SESSION_KEY|CONNECTION_STRING|DATABASE_URL)(?:_|$)/i
const internal = new Set([...SESSION_ENV, 'WSA_PANE_ID', 'WSA_BRIDGE_INFO', 'CSC_LINK', 'WIN_CSC_LINK', 'CSC_KEY_PASSWORD', 'WIN_CSC_KEY_PASSWORD', 'ELECTRON_RUN_AS_NODE'])

/** Deliberate per-agent or per-account opt-ins only, never an implicit transfer of another CLI's credentials. */
export function inheritedEnv(agent: AgentKind, source: NodeJS.ProcessEnv, accountId?: string | null): Record<string, string> {
  const prefix = 'WSA_ENV_ALLOW_' + agent.toUpperCase().replaceAll('-', '_')
  const suffix = accountId && accountId !== 'default' ? '_' + accountId.toUpperCase() : ''
  const allowed = new Set((accountId === null ? '' : source[prefix + suffix] ?? '').split(',').map(key => key.trim().toUpperCase()).filter(Boolean))
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(source)) {
    const name = key.toUpperCase()
    if (value === undefined || internal.has(name) || name.startsWith('WSA_ENV_ALLOW_')) continue
    if (agent !== 'shell' && (sensitive.test(name) || /^(?:NODE_OPTIONS|NODE_PATH|NPM_CONFIG_USERCONFIG|GIT_ASKPASS|SSH_ASKPASS|SSH_AUTH_SOCK|GIT_SSH_COMMAND)$/.test(name)) && !allowed.has(name)) continue
    env[key] = value
  }
  return env
}

type EnvProvider = (agent: AgentKind) => Record<string, string>

let provider: EnvProvider = () => ({})

/** Lets the accounts feature point an agent at the selected account (e.g. CLAUDE_CONFIG_DIR). */
export function setAgentEnvProvider(next: EnvProvider): void {
  provider = next
}

/** Environment for any agent process we start: panes and routines alike. */
export function agentEnv(agent: AgentKind, accountEnv = provider(agent), accountId?: string): Record<string, string> {
  // Background lookups can supply a profile directory without its ID. No default credential opt-in applies there.
  const env = inheritedEnv(agent, process.env, accountId ?? (Object.keys(accountEnv).length ? null : undefined))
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

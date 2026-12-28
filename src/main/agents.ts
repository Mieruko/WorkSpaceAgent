import { constants, existsSync, lstatSync, promises as fs } from 'fs'
import { homedir } from 'os'
import { delimiter, isAbsolute, join, posix } from 'path'
import { AGENT_PRESETS, isModelAgent, isReasoningEffort, type AgentAvailability, type AgentKind, type ModelPreferences } from '@shared/types'

const isWindows = process.platform === 'win32'

/** Absolute path of each detected agent CLI; filled by detectAgents(). */
const resolved = new Map<AgentKind, string>()

function defaultAgentPath(agent: AgentKind): string | null {
  if (!isWindows || agent !== 'antigravity' || !process.env.LOCALAPPDATA) return null
  const path = `${process.env.LOCALAPPDATA}\\agy\\bin\\agy.exe`
  return existsSync(path) ? path : null
}

/** GUI sessions can start without the user's shell PATH. Preserve explicit PATH precedence. */
export function desktopPath(path: string, home = homedir(), platform = process.platform): string {
  if (platform === 'win32') return path
  return [...new Set([...path.split(':'), posix.join(home, '.local/bin'), posix.join(home, '.npm-global/bin'),
    ...(platform === 'darwin' ? ['/opt/homebrew/bin'] : []), '/usr/local/bin', '/usr/bin', '/bin'].filter(Boolean))].join(':')
}

/** Ignore relative PATH entries (including the working directory) and non-runnable npm shims. */
export async function findExecutable(command: string, allowScripts = true): Promise<string | null> {
  for (const entry of (process.env.PATH ?? '').split(delimiter)) {
    const dir = isWindows ? entry.replace(/^"|"$/g, '') : entry
    if (!isAbsolute(dir)) continue
    for (const ext of isWindows ? (allowScripts ? ['.exe', '.cmd', '.bat'] : ['.exe']) : ['']) {
      const file = join(dir, command + ext)
      try {
        if (!(await fs.stat(file)).isFile()) continue
        if (!isWindows) await fs.access(file, constants.X_OK)
        return file
      } catch { /* Missing or not executable. */ }
    }
  }
  return null
}

let scanning: Promise<AgentAvailability> | undefined
export function detectAgents(): Promise<AgentAvailability> {
  return scanning ??= scanAgents().finally(() => { scanning = undefined })
}

async function scanAgents(): Promise<AgentAvailability> {
  const entries = await Promise.all(
    (Object.keys(AGENT_PRESETS) as AgentKind[]).map(async (kind) => {
      const { command, alternateCommand } = AGENT_PRESETS[kind]
      if (!command) return [kind, true] as const
      const path = (await findExecutable(command)) ?? (alternateCommand && await findExecutable(alternateCommand)) ?? defaultAgentPath(kind)
      if (path) resolved.set(kind, path)
      else resolved.delete(kind)
      return [kind, path !== null] as const
    })
  )
  return Object.fromEntries(entries) as AgentAvailability
}

/** Absolute path of an agent CLI as found by the last detectAgents(); undefined if missing or not yet detected. */
export function resolvedAgentPath(agent: AgentKind): string | undefined {
  return resolved.get(agent)
}

let windowsShell: string | null = null

/** A Microsoft Store install of pwsh is an app execution alias: existsSync cannot stat it, lstat can. */
function present(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

function getWindowsShell(): string {
  if (windowsShell) return windowsShell
  const pwsh = [
    process.env.ProgramFiles && `${process.env.ProgramFiles}\\PowerShell\\7\\pwsh.exe`,
    process.env.LOCALAPPDATA && `${process.env.LOCALAPPDATA}\\Microsoft\\WindowsApps\\pwsh.exe`
  ].find((p): p is string => !!p && present(p))
  const systemPowerShell = process.env.SystemRoot && `${process.env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`
  windowsShell = pwsh ?? (systemPowerShell && present(systemPowerShell) ? systemPowerShell : 'powershell.exe')
  return windowsShell
}

/**
 * Integrated agents return to a shell after exit. Terminal-only CLIs exit with their pane
 * so a late broadcast cannot be interpreted as a shell command.
 */
export function shellCommandFor(agent: AgentKind, extraArgs: string[] = []): { file: string; args: string[] } {
  const { command } = AGENT_PRESETS[agent]
  const target = resolved.get(agent) ?? defaultAgentPath(agent) ?? command
  const terminalOnly = !!command && !isModelAgent(agent)
  if (terminalOnly && !resolved.has(agent)) throw new Error(`${AGENT_PRESETS[agent].label} not found. Check PATH, refresh CLIs and restart the pane.`)
  if (terminalOnly && (!isWindows || /\.exe$/i.test(target))) return { file: target, args: extraArgs }
  if (isWindows) {
    const file = getWindowsShell()
    if (!command) return { file, args: ['-NoLogo'] }
    const quoted = [target, ...extraArgs].map((a) => `'${a.replace(/'/g, "''")}'`).join(' ')
    return { file, args: ['-NoLogo', terminalOnly ? '-NoProfile' : '-NoExit', '-Command', `& ${quoted}`] }
  }
  const file = process.env.SHELL || (existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh')
  if (!command) return { file, args: ['-l', '-i'] }
  const quote = (a: string): string => `'${a.replace(/'/g, `'\\''`)}'`
  const invocation = [target, ...extraArgs].map(quote).join(' ')
  return { file, args: ['-l', '-i', '-c', `${invocation}; exec ${quote(file)} -l -i`] }
}

/** CLI arguments that reopen a saved session of an agent, e.g. after switching accounts. */
export function resumeArgsFor(agent: AgentKind, sessionId: string): string[] {
  // Verified against `claude --help` (2.1.x) and `codex resume --help` (0.162).
  if (agent === 'claude') return ['--resume', sessionId]
  if (agent === 'codex') return ['resume', sessionId]
  return []
}

/** Per-process overrides. Claude's speed is combined with its other --settings in leanArgs. */
export function modelArgsFor(agent: AgentKind, model: string | undefined, { reasoningEffort, speed }: ModelPreferences = {}): string[] {
  if (!isModelAgent(agent)) return []
  const id = model?.trim()
  const args = id ? [agent === 'codex' ? '-m' : '--model', id] : []
  if (isReasoningEffort(reasoningEffort)) {
    if (agent === 'codex') args.push('-c', `model_reasoning_effort=${reasoningEffort}`)
    else args.push('--effort', reasoningEffort)
  }
  if (agent === 'codex' && (speed === 'normal' || speed === 'fast')) {
    args.push('-c', `service_tier=${speed === 'fast' ? 'fast' : 'default'}`)
  }
  return args
}

type LaunchArgsProvider = (agent: AgentKind, paneId: string) => string[]

let launchArgsProvider: LaunchArgsProvider = () => []

/** Lets a feature put CLI flags in front of every pane's agent command (e.g. an MCP server config). */
export function setLaunchArgsProvider(next: LaunchArgsProvider): void {
  launchArgsProvider = next
}

type LaunchEnvProvider = (agent: AgentKind, paneId: string) => Record<string, string>

let launchEnvProvider: LaunchEnvProvider = () => ({})

/** Lets a feature add environment variables to a pane's agent process (e.g. which pane an MCP server serves). */
export function setLaunchEnvProvider(next: LaunchEnvProvider): void {
  launchEnvProvider = next
}

/** Variables from the launch-env provider for a pane. */
export function launchEnvFor(agent: AgentKind, paneId: string): Record<string, string> {
  if (!isModelAgent(agent)) return {}
  try {
    return launchEnvProvider(agent, paneId)
  } catch (err) {
    console.error('Launch env provider failed', err)
    return {}
  }
}

/** Flags from the launch-args provider for a pane; they come before any resume arguments. */
export function launchArgsFor(agent: AgentKind, paneId: string): string[] {
  if (!isModelAgent(agent)) return []
  try {
    return launchArgsProvider(agent, paneId)
  } catch (err) {
    console.error('Launch args provider failed', err)
    return []
  }
}

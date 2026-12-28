import { spawn, execFile, type ChildProcessWithoutNullStreams } from 'child_process'
import { promisify } from 'util'
import type { ModelInfo } from '@anthropic-ai/claude-agent-sdk'
import { AGENT_PRESETS, REASONING_EFFORTS, isReasoningEffort, type AgentModelCatalog, type AgentModelOption, type ModelAgent } from '@shared/types'
import { detectAgents, resolvedAgentPath, shellCommandFor } from './agents'
import { agentEnv } from './env'

const TIMEOUT_MS = 15_000
const MAX_OUTPUT = 1024 * 1024

/** Native binaries run directly; npm .cmd shims need a shell that exits with the command. */
function commandFor(agent: ModelAgent, args: string[]): { file: string; args: string[] } {
  const file = resolvedAgentPath(agent) ?? AGENT_PRESETS[agent].command
  if (process.platform !== 'win32' || !/\.(cmd|bat)$/i.test(file)) return { file, args }
  const command = shellCommandFor(agent, args)
  return { file: command.file, args: ['-NoProfile', '-NonInteractive', ...command.args.filter((arg) => arg !== '-NoExit')] }
}

function unique(models: AgentModelOption[]): AgentModelOption[] {
  return models.filter((m, i) => m.id && m.label && models.findIndex((other) => other.id === m.id) === i)
}

export function claudeModelOptions(models: ModelInfo[]): AgentModelOption[] {
  // The separate "default" alias resolves to a row already in the list (e.g. Opus).
  const defaultId = models.find((m) => m.value === 'default')?.resolvedModel
  return unique(models.filter((m) => m.value !== 'default').map((m) => ({
    id: m.resolvedModel || m.value,
    label: m.displayName,
    description: m.description,
    reasoningEfforts: m.supportsEffort === false ? [] : m.supportedEffortLevels?.filter(isReasoningEffort),
    supportsFastMode: m.supportsFastMode === true,
    isDefault: (m.resolvedModel || m.value) === defaultId
  })))
}

export function antigravityModelOptions(output: string): AgentModelOption[] {
  const models = new Map<string, AgentModelOption>()
  const seen = new Set<string>()
  for (const line of output.replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/)) {
    const match = line.match(/^([^\s]+)\t+(.+?)\s*$/)
    if (!match) continue
    const [, id, label] = match
    if (seen.has(id)) continue
    seen.add(id)
    const suffix = / \((\w+)\)$/.exec(label)
    const effort = suffix?.[1].toLowerCase()
    if (suffix && isReasoningEffort(effort) && id.endsWith(`-${effort}`)) {
      const family = id.slice(0, -effort.length - 1)
      const option = models.get(family) ?? { id: family, label: label.slice(0, suffix.index) }
      option.reasoningEfforts = REASONING_EFFORTS.filter((level) => level === effort || option.reasoningEfforts?.includes(level))
      models.set(family, option)
    } else if (!models.has(id)) models.set(id, { id, label })
  }
  return [...models.values()]
}

/** Only read-only methods. No thread or model turn is started. */
function codexRequest(child: ChildProcessWithoutNullStreams, timeoutMs: number,
  method: 'model/list' | 'account/rateLimits/read', onPage: (result: any) => string | void): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false
    let buffer = ''
    let requestId = 1
    let stopTimer: NodeJS.Timeout | undefined
    const stop = (): void => {
      child.stdin.end()
      stopTimer = setTimeout(() => {
        if (child.exitCode !== null || child.signalCode !== null) return
        if (process.platform === 'win32' && child.pid) {
          execFile('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true }, () => undefined)
        } else child.kill()
      }, 1000)
      stopTimer.unref()
    }
    const finish = (error?: Error): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      stop()
      if (error) reject(error)
      else resolve()
    }
    const timer = setTimeout(() => finish(new Error('Codex request timed out.')), timeoutMs)
    const send = (message: object): void => { child.stdin.write(`${JSON.stringify(message)}\n`) }
    const list = (cursor?: string): void => {
      send({ id: ++requestId, method, params: method === 'model/list' ? { limit: 100, includeHidden: false, ...(cursor ? { cursor } : {}) } : null })
    }
    child.on('error', () => finish(new Error('Could not start Codex.')))
    child.stdin.on('error', () => finish(new Error('Codex closed the connection.')))
    child.once('exit', () => {
      if (stopTimer) clearTimeout(stopTimer)
      if (!settled) finish(new Error('Codex exited before replying.'))
    })
    child.stderr.resume()
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (data: string) => {
      if (settled) return
      buffer += data
      if (buffer.length > MAX_OUTPUT) return finish(new Error('Codex response is too large.'))
      let newline: number
      while (!settled && (newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        let message: any
        try { message = JSON.parse(line) } catch { continue }
        if (!message || typeof message !== 'object' || message.id !== requestId) continue
        if (message.error) return finish(new Error(method === 'model/list' ? 'Codex could not list models.' : 'Codex could not read usage. Check the account sign-in.'))
        if (requestId === 1) {
          send({ method: 'initialized' })
          list()
          continue
        }
        try {
          const cursor = onPage(message.result)
          if (cursor) list(cursor)
          else finish()
        } catch (error) { finish(error as Error) }
      }
    })
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'workspace_agent', title: 'WorkSpaceAgent', version: '0.1.0' } } })
  })
}

export async function readCodexModels(child: ChildProcessWithoutNullStreams, timeoutMs = TIMEOUT_MS): Promise<AgentModelOption[]> {
  const models: AgentModelOption[] = []
  const cursors = new Set<string>()
  await codexRequest(child, timeoutMs, 'model/list', (result) => {
    if (!Array.isArray(result?.data)) throw new Error('Invalid Codex model response.')
    for (const m of result.data) {
      if (!m || m.hidden || typeof m.model !== 'string' || typeof m.displayName !== 'string') continue
      models.push({ id: m.model, label: m.displayName, description: typeof m.description === 'string' ? m.description : undefined,
        isDefault: m.isDefault === true,
        reasoningEfforts: Array.isArray(m.supportedReasoningEfforts)
          ? REASONING_EFFORTS.filter((level) => m.supportedReasoningEfforts.some((e: { reasoningEffort?: string } | null) => e?.reasoningEffort === level)) : undefined,
        supportsFastMode: (Array.isArray(m.additionalSpeedTiers) && m.additionalSpeedTiers.includes('fast'))
          || (Array.isArray(m.serviceTiers) && m.serviceTiers.some((t: { id?: string } | null) => t?.id === 'priority' || t?.id === 'fast')) })
    }
    const cursor = result.nextCursor
    if (typeof cursor === 'string' && cursor) {
      if (cursors.has(cursor)) throw new Error('Codex repeated a model page.')
      cursors.add(cursor)
      return cursor
    }
  })
  return unique(models)
}

export async function readCodexLimits(child: ChildProcessWithoutNullStreams, timeoutMs = TIMEOUT_MS): Promise<unknown> {
  let limits: unknown
  await codexRequest(child, timeoutMs, 'account/rateLimits/read', (result) => { limits = result })
  return limits
}

export function startCodexServer(cwd: string, env: NodeJS.ProcessEnv): ChildProcessWithoutNullStreams {
  const command = commandFor('codex', ['app-server', '--listen', 'stdio://'])
  return spawn(command.file, command.args, { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
}

async function claudeModels(cwd: string): Promise<AgentModelOption[]> {
  const { query } = await import('@anthropic-ai/claude-agent-sdk')
  const abortController = new AbortController()
  // Keep stdin open without submitting a prompt. Initialization alone exposes the model catalog.
  async function* input(): AsyncGenerator<never> {
    await new Promise<void>((resolve) => {
      if (abortController.signal.aborted) resolve()
      else abortController.signal.addEventListener('abort', () => resolve(), { once: true })
    })
  }
  const session = query({
    prompt: input(),
    options: {
      pathToClaudeCodeExecutable: resolvedAgentPath('claude'),
      cwd,
      env: agentEnv('claude'),
      persistSession: false,
      settingSources: ['user', 'project', 'local'],
      settings: { disableAllHooks: true },
      strictMcpConfig: true,
      mcpServers: {},
      tools: [],
      abortController
    }
  })
  let timer: NodeJS.Timeout | undefined
  try {
    return claudeModelOptions(await Promise.race([
      session.supportedModels(),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Model discovery timed out.')), TIMEOUT_MS) })
    ]))
  } finally {
    clearTimeout(timer)
    abortController.abort()
    session.close()
  }
}

export async function discoverAgentModels(agent: ModelAgent, cwd: string): Promise<AgentModelCatalog> {
  if (!['claude', 'codex', 'antigravity'].includes(agent)) throw new Error('Unknown agent.')
  try {
    if (!resolvedAgentPath(agent)) await detectAgents()
    let models: AgentModelOption[]
    if (agent === 'claude') models = await claudeModels(cwd)
    else if (agent === 'codex') {
      models = await readCodexModels(startCodexServer(cwd, agentEnv(agent)))
    } else {
      const command = commandFor(agent, ['models'])
      const { stdout } = await promisify(execFile)(command.file, command.args, { cwd, env: agentEnv(agent), windowsHide: true, timeout: TIMEOUT_MS, maxBuffer: MAX_OUTPUT })
      models = antigravityModelOptions(stdout)
    }
    return models.length ? { models } : { models: [], error: 'The CLI returned no models. Check its sign-in and refresh.' }
  } catch {
    return { models: [], error: 'Could not read models from the CLI. Check its sign-in and refresh.' }
  }
}

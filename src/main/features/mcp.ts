import { execFile } from 'child_process'
import { app } from 'electron'
import { randomUUID } from 'node:crypto'
import { PaneBridge } from './pane-bridge'
import { existsSync, promises as fs, writeFileSync } from 'fs'
import { createServer } from 'http'
import type { AddressInfo } from 'net'
import { homedir } from 'os'
import { join } from 'path'
import { promisify } from 'util'
import type { AgentKind } from '@shared/types'
import { findExecutable, resolvedAgentPath, setLaunchArgsProvider, setLaunchEnvProvider } from '../agents'
import type { MainContext } from '../context'
import {
  BRIDGE_ENV,
  bridgeSource,
  codexBridgeArgs,
  refreshGeneratedBridge,
  MCP_SERVER_NAME
} from './delegate-bridge'
import { handleExtraTool } from './mcp-tools'

const run = promisify(execFile)
const isWindows = process.platform === 'win32'
let bridgeScriptPath = ''

/**
 * Antigravity has no per-session MCP flag, only the global config that `agy mcp add` edits. One entry there
 * starts the bridge with no arguments, and each Antigravity pane tells it which pane it serves through
 * BRIDGE_ENV. Run outside WorkSpaceAgent, the bridge finds no pane and offers no tools.
 */
async function registerAntigravityMcp(node: string): Promise<void> {
  const agy =
    resolvedAgentPath('antigravity') ??
    (isWindows && process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe') : 'agy')
  if (agy !== 'agy' && !existsSync(agy)) return
  try {
    const config = JSON.parse(await fs.readFile(join(homedir(), '.gemini', 'config', 'mcp_config.json'), 'utf8'))
    const entry = config?.mcpServers?.[MCP_SERVER_NAME]
    // Do not repoint the global config from a preview. Its shared generated bridge still needs
    // the current protocol; it routes to each app through that pane's WSA_BRIDGE_INFO environment.
    if (entry && process.env.WSA_USER_DATA) {
      if (!entry.disabled && typeof entry.args?.[0] === 'string') await refreshGeneratedBridge(entry.args[0])
      return
    }
    if (entry && entry.command === node && entry.args?.[0] === bridgeScriptPath) return
  } catch {
    // No config yet
  }
  // Electron stands in for Node when node is not on PATH; it then has to be told to act as Node.
  const env = node === process.execPath ? ['--env', 'ELECTRON_RUN_AS_NODE=1'] : []
  await run(agy, ['mcp', 'add', ...env, MCP_SERVER_NAME, node, bridgeScriptPath], { windowsHide: true, timeout: 30_000 })
}

async function initialize(ctx: MainContext): Promise<void> {
  const node = await findExecutable('node', false) ?? process.execPath
  const useElectron = node === process.execPath

  // 1. Write the bridge script to user data
  bridgeScriptPath = ctx.dataFile('wsa-bridge.cjs')
  const temp = bridgeScriptPath + '.' + randomUUID() + '.tmp'
  await fs.writeFile(temp, bridgeSource(), { mode: 0o600, flag: 'wx' })
  await fs.rename(temp, bridgeScriptPath)
  await fs.unlink(ctx.dataFile('wsa-bridge-info.json')).catch(() => {})

  const bridge = new PaneBridge(ctx.dataFile('wsa-connections'))
  const server = createServer({ requestTimeout: 30_000, headersTimeout: 10_000 }, bridge.listener(
    (pane, name, args) => handleExtraTool(ctx, pane, name, args)
  ))
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const port = (server.address() as AddressInfo).port
  ctx.ptys.setSessionCleanup((id) => bridge.revoke(id))
  app.once('will-quit', () => {
    bridge.close()
    server.close()
  })

  // Attach project memory and team tools to each coding-agent pane.
  setLaunchArgsProvider((agent: AgentKind, paneId: string): string[] => {
    if (agent !== 'claude' && agent !== 'codex') return []
    const connection = bridge.issue(paneId, port)
    const bridgeArgs = [bridgeScriptPath, paneId, connection.info]

    if (agent === 'claude') {
      const configPath = connection.config
      const env = useElectron ? { ELECTRON_RUN_AS_NODE: '1' } : undefined
      const config = { mcpServers: { [MCP_SERVER_NAME]: { command: node, args: bridgeArgs, env } } }
      try {
        writeFileSync(configPath, JSON.stringify(config, null, 2), { flag: 'wx', mode: 0o600 })
      } catch {
        bridge.revoke(paneId)
        return []
      }
      return ['--mcp-config', configPath]
    }

    return codexBridgeArgs(node, bridgeArgs, useElectron)
  })

  setLaunchEnvProvider((agent: AgentKind, paneId: string): Record<string, string> =>
    agent === 'antigravity'
      ? {
          [BRIDGE_ENV.pane]: paneId,
          [BRIDGE_ENV.info]: bridge.issue(paneId, port).info
        }
      : {}
  )

  void registerAntigravityMcp(node).catch((err) => console.warn('Could not add the workspace_agent MCP server to Antigravity', err))
}

export function register(ctx: MainContext): Promise<void> {
  return initialize(ctx).catch((error) => console.error('Could not start the workspace_agent MCP server', error))
}

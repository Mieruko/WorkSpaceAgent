import { execFile } from 'child_process'
import { randomBytes } from 'crypto'
import { existsSync, promises as fs } from 'fs'
import { createServer, type Server } from 'http'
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
let server: Server | null = null
let serverPort = 0
let serverToken = ''
let bridgeScriptPath = ''
let bridgeInfoPath = ''

function claudeConfigPath(ctx: MainContext, paneId: string): string {
  return ctx.dataFile(`wsa-mcp-claude-${paneId}.json`)
}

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
  await fs.writeFile(bridgeScriptPath, bridgeSource(), 'utf8')

  // 2. Start loopback HTTP server
  serverToken = randomBytes(16).toString('hex')
  server = createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/call') {
      res.writeHead(404).end()
      return
    }
    if (req.headers['x-wsa-token'] !== serverToken) {
      res.writeHead(403).end()
      return
    }
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', async () => {
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        const paneId = String(body.paneId || '')
        const toolName = String(body.name || '')
        const args = (body.arguments as Record<string, unknown>) || {}
        const result = await handleExtraTool(ctx, paneId, toolName, args)
        const resBody = Buffer.from(JSON.stringify(result), 'utf8')
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': resBody.length })
        res.end(resBody)
      } catch (err) {
        const errBody = Buffer.from(JSON.stringify({ text: `Internal error: ${err}`, isError: true }), 'utf8')
        res.writeHead(500, { 'content-type': 'application/json', 'content-length': errBody.length })
        res.end(errBody)
      }
    })
  })

  await new Promise<void>((resolve, reject) => {
    server?.listen(0, '127.0.0.1', () => {
      const addr = server?.address() as AddressInfo
      serverPort = addr.port
      resolve()
    })
    server?.on('error', reject)
  })

  // 3. Write bridge info
  bridgeInfoPath = ctx.dataFile('wsa-bridge-info.json')
  await fs.writeFile(bridgeInfoPath, JSON.stringify({ port: serverPort, token: serverToken }), 'utf8')

  // Attach project memory and team tools to each coding-agent pane.
  setLaunchArgsProvider((agent: AgentKind, paneId: string): string[] => {
    const bridgeArgs = [bridgeScriptPath, paneId, bridgeInfoPath]

    if (agent === 'claude') {
      const configPath = claudeConfigPath(ctx, paneId)
      const env = useElectron ? { ELECTRON_RUN_AS_NODE: '1' } : undefined
      const config = { mcpServers: { [MCP_SERVER_NAME]: { command: node, args: bridgeArgs, env } } }
      try {
        require('fs').writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8')
      } catch {
        return []
      }
      return ['--mcp-config', configPath]
    }

    if (agent === 'codex') {
      return codexBridgeArgs(node, bridgeArgs, useElectron)
    }

    // Antigravity reads its MCP servers from one global config (see registerAntigravityMcp); the pane names
    // itself to the bridge through the environment below.
    return []
  })

  setLaunchEnvProvider((agent: AgentKind, paneId: string): Record<string, string> =>
    agent === 'antigravity'
      ? {
          [BRIDGE_ENV.pane]: paneId,
          [BRIDGE_ENV.info]: bridgeInfoPath
        }
      : {}
  )

  void registerAntigravityMcp(node).catch((err) => console.warn('Could not add the workspace_agent MCP server to Antigravity', err))
}

export function register(ctx: MainContext): Promise<void> {
  return initialize(ctx).catch((error) => console.error('Could not start the workspace_agent MCP server', error))
}

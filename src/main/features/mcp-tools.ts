/**
 * MCP tools that the workspace_agent server offers coding-agent panes.
 * Each feature exports its tool definitions and a handler; mcp.ts routes calls here.
 */
import type { MainContext } from '../context'
import { MEMORY_TOOLS, handleMemoryTool } from './memory-tools'
import { SWARM_TOOLS, handleSwarmTool } from './swarm-tools'

export interface McpToolDef {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  annotations?: Record<string, boolean>
}

export interface McpToolResult {
  text: string
  isError?: boolean
}

/** Returns null when the tool belongs to none of these features. */
export type McpToolHandler = (
  ctx: MainContext,
  paneId: string,
  name: string,
  args: Record<string, unknown>
) => Promise<McpToolResult | null>

export const EXTRA_TOOLS: McpToolDef[] = [...MEMORY_TOOLS, ...SWARM_TOOLS]

const HANDLERS: McpToolHandler[] = [handleMemoryTool, handleSwarmTool]

export async function handleExtraTool(
  ctx: MainContext,
  paneId: string,
  name: string,
  args: Record<string, unknown>
): Promise<McpToolResult> {
  for (const handle of HANDLERS) {
    const result = await handle(ctx, paneId, name, args)
    if (result) return result
  }
  return { text: `Unknown tool "${name}".`, isError: true }
}

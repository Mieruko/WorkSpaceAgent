import { writeFileSync } from 'fs'
import { join, parse } from 'path'
import type { AgentKind, ModelSpeed } from '@shared/types'

/**
 * Lean panes: swarm members and swarm task workers. Every model call re-reads the whole conversation, and in a
 * swarm most of it is tool output (file reads, test runs, board reads) that stays in context. Measured on a
 * 6-member run: Codex members wrote 500-720k tokens of tool output into their conversations, single outputs up
 * to ~100k. Lean panes cap what one tool result can put into the conversation and compact mid-turn before the
 * context gets large (the swarm hub's own /compact only runs between turns).
 *
 * Verified against the installed CLIs: Codex 0.162 accepts the -c keys below; Claude Code reads
 * `bashOutputMaxChars` (4k-128k chars; the rest is saved to a file and Claude gets a preview plus its path)
 * and `autoCompactWindow` (100k-1M) from a --settings file.
 */

/** Tokens a single Codex tool result may add to the conversation. */
export const CODEX_TOOL_OUTPUT_TOKENS = 6_000
/** Codex compacts its conversation by itself, mid-turn, past this many tokens. */
export const CODEX_AUTO_COMPACT_TOKENS = 160_000
/** Characters of a Claude Bash result kept inline; longer output goes to a file Claude can open. */
export const CLAUDE_BASH_OUTPUT_CHARS = 12_000
/** Claude Code's auto-compact window: it compacts mid-turn as the conversation nears it. */
export const CLAUDE_AUTO_COMPACT_WINDOW = '200k'

const lean = new Set<string>()
let claudeSettingsFile = ''
const leanSettings = { bashOutputMaxChars: CLAUDE_BASH_OUTPUT_CHARS, autoCompactWindow: CLAUDE_AUTO_COMPACT_WINDOW }
const writtenOverrides = new Set<string>()

/** A pane about to start (or restart) runs lean; called before its process is created. */
export function markLean(paneId: string, on = true): void {
  if (on) lean.add(paneId)
  else lean.delete(paneId)
}

export function isLean(paneId: string): boolean {
  return lean.has(paneId)
}

/** Writes the Claude settings file lean panes load with --settings; once at startup. */
export function prepareLeanSettings(file: string): void {
  writeFileSync(file, JSON.stringify(leanSettings, null, 2), 'utf8')
  claudeSettingsFile = file
  writtenOverrides.clear()
}

/** Compose lean limits and explicit Claude speed into a single settings argument. */
export function leanArgs(agent: AgentKind, paneId: string, speed?: ModelSpeed): string[] {
  const capped = lean.has(paneId)
  if (agent === 'codex' && capped) {
    return ['-c', `tool_output_token_limit=${CODEX_TOOL_OUTPUT_TOKENS}`, '-c', `model_auto_compact_token_limit=${CODEX_AUTO_COMPACT_TOKENS}`]
  }
  if (agent !== 'claude') return []
  if (speed !== 'fast' && speed !== 'normal') return capped && claudeSettingsFile ? ['--settings', claudeSettingsFile] : []
  if (!claudeSettingsFile) throw new Error('Claude launch settings are unavailable.')
  // One immutable file per combination. Concurrent panes can use different speeds without replacing each other's settings.
  const { dir, name } = parse(claudeSettingsFile)
  const file = join(dir, `${name}-${capped ? '' : 'uncapped-'}${speed}.json`)
  if (!writtenOverrides.has(file)) {
    writeFileSync(file, JSON.stringify({ ...(capped ? leanSettings : {}), fastMode: speed === 'fast' }), 'utf8')
    writtenOverrides.add(file)
  }
  return ['--settings', file]
}

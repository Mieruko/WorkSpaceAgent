import { createContext, useContext, useId } from 'react'
import { Asterisk, Bot, CodeXml, MousePointer2, Sparkle, Sparkles, SquareTerminal, type LucideIcon, type LucideProps } from 'lucide-react'
import { AGENT_PRESETS, type AgentKind } from '@shared/types'

/** Swarm draws agents in its own colours: Claude orange, Codex ocean blue, Antigravity a rainbow (pink where one colour must do). */
export const SWARM_AGENT_COLORS: Record<AgentKind, string> = {
  claude: '#f5873f',
  codex: '#1e96f0',
  antigravity: '#ec5fa3',
  cursor: AGENT_PRESETS.cursor.color,
  'gemini-cli': AGENT_PRESETS['gemini-cli'].color,
  copilot: AGENT_PRESETS.copilot.color,
  aider: AGENT_PRESETS.aider.color,
  shell: AGENT_PRESETS.shell.color
}

/** Which colours agent squares use below this provider; only the Swarm view switches it. */
export const AgentPalette = createContext<'default' | 'swarm'>('default')

/** Lucide's sparkle, stroked with a rainbow, for Antigravity in the swarm palette. */
function RainbowSparkle({ size = 24, strokeWidth = 2 }: LucideProps): JSX.Element {
  const id = `agy-rainbow-${useId().replace(/:/g, '')}`
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={`url(#${id})`} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <defs>
        <linearGradient id={id} x1="2" y1="2" x2="22" y2="22" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#ff5f6d" />
          <stop offset="0.25" stopColor="#ffb547" />
          <stop offset="0.45" stopColor="#ffe156" />
          <stop offset="0.62" stopColor="#4ade80" />
          <stop offset="0.8" stopColor="#38bdf8" />
          <stop offset="1" stopColor="#a78bfa" />
        </linearGradient>
      </defs>
      <path d="M11.017 2.814a1 1 0 0 1 1.966 0l1.051 5.558a2 2 0 0 0 1.594 1.594l5.558 1.051a1 1 0 0 1 0 1.966l-5.558 1.051a2 2 0 0 0-1.594 1.594l-1.051 5.558a1 1 0 0 1-1.966 0l-1.051-5.558a2 2 0 0 0-1.594-1.594l-5.558-1.051a1 1 0 0 1 0-1.966l5.558-1.051a2 2 0 0 0 1.594-1.594z" />
    </svg>
  )
}

/** Codex's own mark (a ring around a ">_" prompt), from OpenAI's Codex extension, drawn in the agent colour. */
function CodexGlyph({ size = 24 }: LucideProps): JSX.Element {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M20 12C20 7.58172 16.4183 4 12 4C7.58172 4 4 7.58172 4 12C4 16.4183 7.58172 20 12 20C16.4183 20 20 16.4183 20 12ZM16 13.5C16.5523 13.5 17 13.9477 17 14.5C17 15.0523 16.5523 15.5 16 15.5H13C12.4477 15.5 12 15.0523 12 14.5C12 13.9477 12.4477 13.5 13 13.5H16ZM7.98535 8.64258C8.42937 8.37617 8.99745 8.49427 9.30078 8.90039L9.35742 8.98535L10.8574 11.4854L10.9199 11.6074C11.0269 11.858 11.0269 12.142 10.9199 12.3926L10.8574 12.5146L9.35742 15.0146C9.07324 15.4881 8.45888 15.6415 7.98535 15.3574C7.51188 15.0732 7.35846 14.4589 7.64258 13.9854L8.83301 12L7.64258 10.0146L7.59473 9.92383C7.37931 9.46516 7.54152 8.90898 7.98535 8.64258ZM22 12C22 17.5228 17.5228 22 12 22C6.47715 22 2 17.5228 2 12C2 6.47715 6.47715 2 12 2C17.5228 2 22 6.47715 22 12Z" />
    </svg>
  )
}

// Evocative glyphs except Codex, which uses its own mark; the agent's colour carries the identity.
const GLYPHS: Record<AgentKind, LucideIcon | ((props: LucideProps) => JSX.Element)> = {
  claude: Asterisk,
  codex: CodexGlyph,
  antigravity: Sparkle,
  cursor: MousePointer2,
  'gemini-cli': Sparkles,
  copilot: Bot,
  aider: CodeXml,
  shell: SquareTerminal
}

/** Filled marks read heavier than stroked ones, so they get a pixel more to match. */
const GLYPH_SIZE = { sm: 11, md: 13, lg: 18 } as const
const FILLED_SIZE = { sm: 12, md: 14, lg: 20 } as const

/**
 * Agent identity is always a rounded square in the agent's colour ("squares are who"),
 * so it never reads as a status, which is always a circle.
 */
export function AgentIcon({ kind, size = 'md' }: { kind: AgentKind; size?: 'dot' | 'sm' | 'md' | 'lg' }): JSX.Element {
  const swarm = useContext(AgentPalette) === 'swarm'
  const style = { '--agent-color': swarm ? SWARM_AGENT_COLORS[kind] : AGENT_PRESETS[kind].color } as React.CSSProperties
  const tone = swarm ? ` agent-icon--${kind}` : ''
  if (size === 'dot') return <span className={`agent-icon agent-icon--dot${tone}`} style={style} aria-hidden="true" />
  const Glyph = swarm && kind === 'antigravity' ? RainbowSparkle : GLYPHS[kind]
  return (
    <span className={`agent-icon agent-icon--${size}${tone}`} style={style} aria-hidden="true">
      <Glyph size={(kind === 'codex' ? FILLED_SIZE : GLYPH_SIZE)[size]} strokeWidth={2.4} />
    </span>
  )
}

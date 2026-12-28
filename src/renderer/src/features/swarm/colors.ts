import type { Swarm, SwarmRole } from '@shared/features/swarm'

/**
 * Each role has its own hue, so a colour says what someone does: coordinator yellow, builder green, frontend pink,
 * scout orange, reviewer violet, all in soft tones. A second member of a role takes the role's next colour, then a
 * spare one, so no two members of a swarm share a colour. The user is a soft cyan, which none of these use.
 */
const ROLE_COLORS: Record<SwarmRole, string[]> = {
  coordinator: ['#e2b864', '#d9c08f'],
  builder: ['#7cc49b', '#7ea6dc', '#b3c27a', '#9a9de0'],
  frontend: ['#e39bb7', '#d4a5c9'],
  scout: ['#e4a07c', '#dcb894'],
  reviewer: ['#ab9ce2', '#c4aedd']
}
// Muted mid-tones: readable on the near-black chat without glowing like neon.
const SPARE_COLORS = ['#dc8a8a', '#9fb1c4', '#c99fd8', '#a5c98f', '#d6c27c', '#8fbcd6']

export const USER_COLOR = '#7ccbd9'

/** Member name → colour, assigned in roster order so a member keeps its colour for the whole swarm. */
export function memberColors(swarm: Pick<Swarm, 'members'>): Map<string, string> {
  const taken = new Set<string>()
  const colors = new Map<string, string>()
  for (const m of swarm.members) {
    const color = [...(ROLE_COLORS[m.role] ?? []), ...SPARE_COLORS].find((c) => !taken.has(c)) ?? SPARE_COLORS[colors.size % SPARE_COLORS.length]
    taken.add(color)
    colors.set(m.name, color)
  }
  return colors
}

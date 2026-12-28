import { Compass, Crown, Hammer, Palette, ShieldCheck, type LucideIcon } from 'lucide-react'
import { SWARM_ROLES, type SwarmRole } from '@shared/features/swarm'

/** Roles are told apart by shape, not colour: colour already means agent (squares) and status (circles). */
export const ROLE_ICON: Record<SwarmRole, LucideIcon> = {
  coordinator: Crown,
  builder: Hammer,
  frontend: Palette,
  scout: Compass,
  reviewer: ShieldCheck
}

export const roleLabel = (role: string): string => SWARM_ROLES.find((r) => r.role === role)?.label ?? role

export const roleIcon = (role: string): LucideIcon => ROLE_ICON[role as SwarmRole] ?? Hammer

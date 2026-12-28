import type { Workspace } from '@shared/types'
import type { Swarm, SwarmMemberState, SwarmMessage } from '@shared/features/swarm'
import { isSettled, messageSettled } from '@shared/features/swarm-delivery'

/** Only these messages share the mission's Enter. Older hubs omit the list. */
export function missionMessages(mission?: NonNullable<SwarmMemberState['mission']> & { messageIds?: string[] }): readonly string[] {
  return mission?.stage === 'pasted' || mission?.stage === 'sent' ? mission.messageIds ?? [] : []
}

/** Older delivery reasons can recommend another send. While Enter is uncertain,
 * replace those instructions for this recipient, even in a previous receipt. */
export function deliveryGuidance(members: SwarmMemberState[], swarmId: string, paneId: string, reason?: string, messageId?: string): {
  canResend: boolean; reason?: string; withMission: boolean
} {
  const member = members.find(m => m.swarmId === swarmId && m.paneId === paneId)
  const withMission = messageId !== undefined && missionMessages(member?.mission).includes(messageId)
  const canResend = member?.mission?.stage !== 'pasted' && !withMission
  return { canResend, reason: canResend ? reason : undefined, withMission }
}

export type RepeatGuard = (request: Pick<SwarmMessage, 'to' | 'text'>) => boolean

/** Index once per chat update. An older row, a saved command and the recent menu
 * can all repeat the same pending prompt, including just one leg of a broadcast. */
export function repeatGuard(swarm: Swarm, { messages, members }: {
  messages: SwarmMessage[]; members: SwarmMemberState[]
}): RepeatGuard {
  const pending = new Map<string, Set<string>>()
  for (const m of messages) {
    if (m.swarmId !== swarm.id || m.from !== 'user') continue
    for (const { paneId, name } of swarm.members) {
      const delivery = m.deliveries?.[paneId]
      if (!delivery && m.to !== 'all' && m.to !== name) continue
      const settled = delivery ? isSettled(delivery) : messageSettled(m) && (!m.status || m.status === 'answered' || m.status === 'dropped')
      if (settled && deliveryGuidance(members, swarm.id, paneId, undefined, m.id).canResend) continue
      const text = m.text.trim()
      if (!pending.has(text)) pending.set(text, new Set())
      pending.get(text)!.add(name)
    }
  }
  return ({ to, text }) => {
    const targets = pending.get(text.trim())
    return !!targets && (to === 'all' || targets.has(to))
  }
}

/** An unreserved terminal can still be inspected after Stop or on recovery. */
export function swarmPaneIndex(workspace: Workspace | undefined, swarmId: string, paneId: string | undefined): number {
  return workspace?.panes.findIndex(p => p.id === paneId && (!p.swarmId || p.swarmId === swarmId)) ?? -1
}

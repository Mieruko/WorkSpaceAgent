import { create } from 'zustand'
import type { Swarm, SwarmMemberState, SwarmMessage, SwarmTask } from '@shared/features/swarm'
import { useStore } from '../../store'

interface SwarmState {
  swarms: Swarm[]
  messages: SwarmMessage[]
  members: SwarmMemberState[]
  /** Task mode tasks of every swarm. */
  tasks: SwarmTask[]
  ready: boolean
  /** Loads the snapshot and follows live events; returns the unsubscribe. Safe to call repeatedly. */
  connect: () => () => void
}

let subscribers = 0
let disconnect: (() => void) | undefined

/** Panes keep their identity and process; only the task-dispatch reservation is released. */
export function releaseReservations(paneIds: string[], swarms: Swarm[]): void {
  // Interrupted swarms can be resumed, so their panes keep the swarm id, name and role.
  const active = new Set(swarms.filter((s) => s.status === 'running' || s.interrupted).flatMap((s) => s.members.map((m) => m.paneId)))
  const released = new Set(paneIds.filter((id) => !active.has(id)))
  const { workspaces } = useStore.getState()
  if (!workspaces.some((w) => w.panes.some((p) => p.swarmId && released.has(p.id)))) return
  useStore.setState({ workspaces: workspaces.map((w) => ({
    ...w,
    panes: w.panes.map((p) => p.swarmId && released.has(p.id) ? { ...p, swarmId: undefined } : p)
  })) })
}

// A stopped swarm and its successor can both have a state for the same terminal.
function memberKey(member: SwarmMemberState): string {
  return JSON.stringify([member.swarmId, member.paneId])
}

/** Newest states over the old list in one pass. Untouched rows keep their identity, so only changed ones render. */
function replaced<T>(old: T[], changes: T[], key: (item: T) => string): T[] {
  const newest = new Map(changes.map((item) => [key(item), item]))
  const list = old.map((item) => {
    const next = newest.get(key(item))
    if (next) newest.delete(key(item))
    return next ?? item
  })
  return [...list, ...newest.values()]
}

export const useSwarms = create<SwarmState>((set, get) => ({
  swarms: [],
  messages: [],
  members: [],
  tasks: [],
  ready: false,
  connect: () => {
    subscribers++
    let released = false
    const release = (): void => {
      if (released) return
      released = true
      if (--subscribers === 0) { disconnect?.(); disconnect = undefined }
    }
    if (disconnect) return release
    let live = true
    const changedSwarms = new Set<string>()
    const changedMessages = new Set<string>()
    const changedMembers = new Set<string>()
    const changedTasks = new Set<string>()
    const removed = new Set<string>()
    const off = window.api.swarm.onEvent((e) => {
      const released = e.type === 'swarm' && e.swarm.status === 'stopped' && !e.swarm.interrupted
        ? e.swarm.members.map((m) => m.paneId)
        : e.type === 'removed' ? get().swarms.find((s) => s.id === e.swarmId)?.members.map((m) => m.paneId) ?? [] : []
      set((s) => {
        if (e.type === 'swarm') {
          changedSwarms.add(e.swarm.id)
          const previous = s.swarms.find((x) => x.id === e.swarm.id)
          const incoming = previous && (previous.quality?.version ?? 0) > (e.swarm.quality?.version ?? 0) ? { ...e.swarm, quality: previous.quality } : e.swarm
          return { swarms: previous ? s.swarms.map((x) => (x.id === e.swarm.id ? incoming : x)) : [...s.swarms, incoming] }
        }
        if (e.type === 'message' || e.type === 'member' || e.type === 'updates') {
          const messages = e.type === 'message' ? [e.message] : e.type === 'updates' ? e.messages : []
          const members = e.type === 'member' ? [e.state] : e.type === 'updates' ? e.members : []
          for (const m of messages) changedMessages.add(m.id)
          for (const m of members) changedMembers.add(memberKey(m))
          return {
            ...(messages.length && { messages: replaced(s.messages, messages, (m) => m.id) }),
            ...(members.length && { members: replaced(s.members, members, memberKey) })
          }
        }
        if (e.type === 'task') {
          const previous = s.tasks.find((t) => t.id === e.task.id)
          if (previous && (previous.version ?? 0) > (e.task.version ?? 0)) return s
          changedTasks.add(e.task.id)
          return { tasks: [...s.tasks.filter((t) => t.id !== e.task.id), e.task].sort((a, b) => a.createdAt - b.createdAt) }
        }
        removed.add(e.swarmId)
        return {
          swarms: s.swarms.filter((x) => x.id !== e.swarmId),
          messages: s.messages.filter((m) => m.swarmId !== e.swarmId),
          members: s.members.filter((m) => m.swarmId !== e.swarmId),
          tasks: s.tasks.filter((t) => t.swarmId !== e.swarmId)
        }
      })
      releaseReservations(released, get().swarms)
    })
    window.api.swarm.list().then(
      (snap) => {
        if (!live) return
        // Events that arrived while the snapshot was loading win over it.
        set((s) => ({
          swarms: [...snap.swarms.filter((x) => !removed.has(x.id) && !changedSwarms.has(x.id)), ...s.swarms.filter((x) => changedSwarms.has(x.id))],
          // Messages of one moment keep the order the hub gave them: a question after a request is still open.
          messages: [...snap.messages.filter((m) => !removed.has(m.swarmId) && !changedMessages.has(m.id)), ...s.messages.filter((m) => changedMessages.has(m.id))]
            .sort((a, b) => a.at - b.at || (a.seq ?? 0) - (b.seq ?? 0)),
          members: [...snap.members.filter((m) => !removed.has(m.swarmId) && !changedMembers.has(memberKey(m))), ...s.members.filter((m) => changedMembers.has(memberKey(m)))],
          tasks: [...(snap.tasks ?? []).filter((t) => !removed.has(t.swarmId) && !changedTasks.has(t.id)), ...s.tasks.filter((t) => changedTasks.has(t.id))]
            .sort((a, b) => a.createdAt - b.createdAt),
          ready: true
        }))
        // Also handles saved stopped swarms and a removal that beat the initial snapshot.
        releaseReservations([...snap.swarms, ...get().swarms]
          .filter((s) => (s.status === 'stopped' && !s.interrupted) || removed.has(s.id))
          .flatMap((s) => s.members.map((m) => m.paneId)), get().swarms)
      },
      () => live && set({ ready: true })
    )
    disconnect = () => {
      live = false
      off()
    }
    return release
  }
}))

// Stop may complete while the user changes rooms. Keep failures in the shared snapshot
// until a successful retry or a newer swarm event clears them.
const stopping = new Map<string, Promise<void>>()
export function stopSwarm(team: Swarm): Promise<void> {
  const pending = stopping.get(team.id)
  if (pending) return pending
  const previous = useSwarms.getState().swarms.find(s => s.id === team.id)
  const request = window.api.swarm.stop(team.id).then(result => {
    // Older main processes only publish an event.
    if (!result) return
    const current = useSwarms.getState().swarms.find(s => s.id === team.id)
    if (current !== previous && current?.status === 'stopped' && !current.interrupted) return
    if (previous && !current) return
    const stopped: Swarm = {
      ...(current ?? team), status: 'stopped', interrupted: false, recovered: false,
      unsaved: result.saved ? undefined : { text: result.reason, at: Date.now() }
    }
    useSwarms.setState(s => ({ swarms: current
      ? s.swarms.map(t => t.id === team.id ? stopped : t)
      : [...s.swarms, stopped] }))
    releaseReservations(team.members.map(m => m.paneId), useSwarms.getState().swarms)
  }).finally(() => stopping.delete(team.id))
  stopping.set(team.id, request)
  return request
}

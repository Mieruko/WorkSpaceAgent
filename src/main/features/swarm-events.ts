import type { SwarmEvent, SwarmMemberState, SwarmMessage } from '@shared/features/swarm'

/** Long enough to join one burst of deliveries, too short to notice in the chat. */
const JOIN_MS = 50

/**
 * A full inbox changes hundreds of messages in one go, and every event costs the window an IPC message and a render.
 * Message and member updates of a short moment therefore leave as one event with only their newest state. Every other
 * event goes out at once, after the updates that came before it, so the window never sees them in another order.
 */
export function joinUpdates(send: (event: SwarmEvent) => void, later: (fn: () => void) => void = (fn) => { setTimeout(fn, JOIN_MS) }): (event: SwarmEvent) => void {
  let messages = new Map<string, SwarmMessage>()
  let members = new Map<string, SwarmMemberState>()
  let waiting = false
  const flush = (): void => {
    if (!messages.size && !members.size) return
    const event: SwarmEvent = { type: 'updates', messages: [...messages.values()], members: [...members.values()] }
    messages = new Map()
    members = new Map()
    send(event)
  }
  return (event) => {
    // The same key keeps its place, so new messages stay in the order they were sent.
    if (event.type === 'message') messages.set(event.message.id, event.message)
    else if (event.type === 'member') members.set(`${event.state.swarmId}:${event.state.paneId}`, event.state)
    else {
      flush()
      send(event)
      return
    }
    if (waiting) return
    waiting = true
    later(() => {
      waiting = false
      flush()
    })
  }
}

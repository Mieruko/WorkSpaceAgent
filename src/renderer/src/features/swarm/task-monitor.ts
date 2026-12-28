import { messageStatus, needsCheck, type SwarmDelivery } from '@shared/features/swarm-delivery'
import type { Swarm, SwarmMember, SwarmMemberState, SwarmMessage, SwarmTask } from '@shared/features/swarm'
import { deliveryGuidance } from './presentation'

export type TaskGroup = 'lead' | 'blocked' | 'active' | 'queued' | 'failed' | 'done' | 'cancelled'
export const TASK_GROUPS: Array<{ id: TaskGroup; label: string }> = [
  { id: 'lead', label: 'Needs Lead decision' },
  { id: 'blocked', label: 'Blocked / waiting' },
  { id: 'active', label: 'In progress' },
  { id: 'queued', label: 'Queued' },
  { id: 'failed', label: 'Failed' },
  { id: 'done', label: 'Lead accepted' },
  { id: 'cancelled', label: 'Cancelled' }
]

export function taskLabel(task: Pick<SwarmTask, 'title'>, index: number): { label: string; title: string } {
  const m = /^([A-Z]{1,3}\d{1,3}[a-z]?)[\s:.-]+(.+)$/.exec(task.title)
  return m ? { label: m[1], title: m[2] } : { label: `#${index + 1}`, title: task.title }
}

export type DeliverySignal = 'check' | 'waiting' | 'draft' | 'approval' | 'limit' | 'sent'
interface Signal { signal: DeliverySignal; phase: string; reason: string }

const waitingForTurn = 'Waiting for the current turn to finish'

export function missionSignal(mission: NonNullable<SwarmMemberState['mission']>, holdKind?: string): Signal {
  const reason = mission.text
  switch (mission.stage) {
    case 'not_pasted': return { signal: 'waiting', phase: holdKind === 'busy' ? 'Mission not pasted · ' + waitingForTurn : 'Mission not pasted', reason }
    case 'pasted': return { signal: 'check', phase: 'Mission pasted · Enter unconfirmed', reason }
    case 'sent': return { signal: 'sent', phase: 'Mission sent · Waiting for a reply', reason }
  }
}

/** A member may have a draft or a dialog open while an earlier send still needs a check. */
export function memberSignals(live: SwarmMemberState | undefined, lead: boolean, current?: SwarmDelivery, specific = false): Signal[] {
  if (live?.mission) return [missionSignal(live.mission, live.hold?.kind)]
  const signals: Signal[] = []
  const hold = live?.hold
  if ((!specific && (live?.checks || hold?.kind === 'unconfirmed')) || needsCheck(current)) signals.push({
    signal: 'check', phase: live?.checks ? live.checks + (live.checks === 1 ? ' delivery to check' : ' deliveries to check') : 'Check delivery',
    reason: current?.reason ?? (hold?.kind === 'unconfirmed' ? hold.text : 'Check the terminal and resolve the delivery in Messages.')
  })
  if (hold?.kind === 'save' && !signals.length) signals.push({ signal: 'check', phase: 'Send paused · save failed', reason: hold.text })
  if (hold?.kind === 'limit') signals.push({ signal: 'limit', phase: 'Usage limit reached', reason: hold.text })
  const kind: string | undefined = hold?.kind
  if (hold && kind === 'busy') signals.push({ signal: 'waiting', phase: waitingForTurn, reason: hold.text })
  if (hold?.kind === 'draft') signals.push({ signal: 'draft', phase: 'Draft in terminal', reason: hold.text })
  if (live?.activity === 'approval' || hold?.kind === 'dialog' || hold?.kind === 'question') signals.push({
    signal: 'approval', phase: hold?.kind === 'question' ? 'Waiting for your answer' : 'Awaiting approval',
    reason: hold?.kind === 'dialog' || hold?.kind === 'question' ? hold.text : 'Open the terminal to answer the approval or startup question.'
  })
  if (signals.length) return signals
  if (current?.state === 'sent' || current?.state === 'sending') return [{
    signal: 'sent', phase: current.state === 'sent' ? 'Sent' : 'Sending',
    reason: 'Waiting for activity from the terminal.'
  }]
  if (lead && ((!specific && live?.pending) || current?.state === 'queued')) signals.push({
    signal: 'waiting', phase: 'Waiting for Lead to be ready', reason: hold?.text ?? 'Queued until the Lead terminal is ready.'
  })
  return signals
}

export interface TaskView {
  group: TaskGroup
  phase: string
  reason: string
  owner: string
  /** Retain the actor for deduplication even when their terminal cannot be opened. */
  actorId?: string
  paneId?: string
  signal?: DeliverySignal
  tone?: 'warn' | 'bad'
}

interface MonitorContext {
  swarm: Swarm
  tasks: SwarmTask[]
  members: SwarmMemberState[]
  messages?: SwarmMessage[]
  /** The room already displays one mission notice above all tasks. */
  missionInHeader?: boolean
}

/** The hub's task state drives completion. An idle terminal alone never means a task finished. */
export function taskView(task: SwarmTask, { swarm, tasks, members, messages, missionInHeader }: MonitorContext): TaskView {
  const lead = swarm.members.find((m) => m.role === 'coordinator')
  const workerId = task.workerId ?? task.assigneeId
  const worker = swarm.members.find((m) => workerId ? m.paneId === workerId : m.name === task.assignee)
  const reviewer = swarm.members.find((m) => task.reviewerId ? m.paneId === task.reviewerId : m.name === task.reviewer)
  const actor = task.status === 'reviewing' ? reviewer
    : task.status === 'awaiting_lead' || task.execution === 'lead' ? lead : worker
  const live = members.find((m) => m.swarmId === swarm.id && m.paneId === actor?.paneId)
  const base = {
    owner: actor?.name ?? task.assignee ?? 'Unassigned',
    actorId: actor?.paneId,
    paneId: live?.activity === 'left' ? undefined : actor?.paneId
  }
  if (task.status === 'done' && task.accepted) return {
    ...base, owner: task.accepted.by, paneId: lead?.name === task.accepted.by ? lead.paneId : undefined,
    group: 'done', phase: 'Lead accepted', reason: 'Lead accepted and integrated the recorded revision.'
  }
  if (task.status === 'done') return { ...base, owner: lead?.name ?? 'Lead', paneId: lead?.paneId, group: 'lead', phase: 'Acceptance missing', reason: 'This saved completion has no Lead acceptance. Ask Lead to inspect and record a decision.', tone: 'warn' }
  if (task.status === 'cancelled') return { ...base, group: 'cancelled', phase: 'Cancelled', reason: task.note || 'Task cancelled.' }
  if (task.status === 'failed') return { ...base, group: 'failed', phase: 'Failed', reason: task.note || 'Open the task to inspect the failure before retrying.', tone: 'bad' }
  if (swarm.unsaved) return { ...base, group: 'blocked', phase: 'Stop not saved', reason: swarm.unsaved.text, tone: 'warn' }
  const inHeader = missionInHeader && live?.mission
  if (!inHeader && task.status === 'awaiting_lead' && lead && swarm.status === 'running' && !task.interruption) {
    const report = messages?.find(m => m.swarmId === swarm.id && m.task?.id === task.id && m.task.version === task.version)
    const delivery = report?.deliveries?.[lead.paneId]
    const [signal] = memberSignals(live, true, delivery, !!delivery)
    if (signal) return { ...base, group: 'lead', ...signal, tone: signal.signal === 'check' ? 'bad' : 'warn' }
  }
  if (task.status === 'awaiting_lead') return {
    ...base, group: 'lead', phase: task.interruption?.merge === 'integrated' ? 'Integrated, not recorded' : task.execution === 'lead' ? 'Lead-owned work' : 'Awaiting Lead', tone: 'warn',
    reason: task.note || (task.execution === 'lead' ? 'Lead owns implementation and verification in its own context. Acceptance has not been recorded.' : 'Execution finished. Lead must inspect the evidence and decide whether to accept or request more work.')
  }
  // Already-running terminals continue past a budget pause. Only new dispatch is held.
  if (swarm.status !== 'running') return { ...base, group: 'blocked', phase: swarm.interrupted ? 'Interrupted' : 'Swarm stopped', reason: swarm.interrupted ? 'Resume the swarm before continuing task dispatch.' : 'Task dispatch has stopped.', tone: 'warn' }
  if (task.status === 'queued') {
    const pending = task.dependsOn.filter((id) => { const t = tasks.find((t) => t.id === id); return t?.status !== 'done' || !t.accepted })
    if (pending.length) {
      const names = pending.map((id) => tasks.find((t) => t.id === id)?.title ?? `Missing prerequisite (${id})`)
      return { ...base, group: 'blocked', phase: 'Waiting on tasks', reason: `Waiting for Lead acceptance: ${names.join('; ')}.`, tone: 'warn' }
    }
    if (swarm.paused) return { ...base, group: 'blocked', phase: 'Budget paused', reason: 'Raise the swarm budget to resume new task dispatch.', tone: 'warn' }
    if (task.assigneeId && !worker) return { ...base, owner: 'Unknown', group: 'blocked', phase: 'Member unavailable', reason: 'The assigned terminal is missing. Ask Lead to reassign this task.', tone: 'warn' }
    if (live?.activity === 'left') return { ...base, group: 'blocked', phase: 'Member unavailable', reason: `${actor!.name} has left the swarm. Ask Lead to reassign this task.`, tone: 'warn' }
    return { ...base, group: 'queued', phase: 'Queued', reason: task.note || (task.assignee ? `Waiting for ${task.assignee} and dispatch capacity.` : 'Waiting for an available worker and dispatch capacity.') }
  }
  if (task.status === 'merging') return { owner: 'App', group: task.note?.startsWith('Waiting to merge') ? 'blocked' : 'active', phase: 'Integrating', reason: task.note || 'Lead authorized integration. Wait for its result before changing this task.' }
  if (task.status === 'checking') return { owner: 'App', group: 'active', phase: 'Running checks', reason: 'Automatic checks are running. Passing checks still requires Lead acceptance.' }
  const current = live?.current?.messageId
  const delivery = current && actor ? messages?.find(m => m.swarmId === swarm.id && m.id === current)?.deliveries?.[actor.paneId] : undefined
  const [signal] = inHeader ? [] : memberSignals(live, false, delivery)
  if (signal) return {
    ...base, ...signal, group: signal.signal === 'sent' ? 'active' : 'blocked', tone: signal.signal === 'check' ? 'bad' : 'warn',
    phase: live?.activity === 'approval' && signal.signal === 'approval' ? 'Needs input' : signal.phase
  }
  const approvalNote = task.note?.startsWith('Waiting for approval')
  if (!live && approvalNote) return { ...base, group: 'blocked', signal: 'approval', phase: 'Needs input', reason: `Open ${base.owner}'s terminal to answer its approval or startup question.`, tone: 'warn' }
  if (live?.activity === 'left') return { ...base, group: 'blocked', phase: 'Member unavailable', reason: `${base.owner} has left the swarm. Ask Lead to choose the next step.`, tone: 'warn' }
  if (!inHeader && live?.warning) return { ...base, group: 'blocked', phase: 'Coordination blocked', reason: live.warning.text, tone: 'warn' }
  const reason = task.status === 'reviewing' ? 'The reviewer provides findings; Lead decides acceptance.' : 'The assigned member is executing this task.'
  return { ...base, group: 'active', phase: task.status === 'reviewing' ? 'Advisory review' : 'Working', reason: approvalNote ? reason : task.note || reason }
}

/** Show task ownership on the member cards without confusing old worker IDs with current assignments. */
export function memberAssignment(member: SwarmMember, context: MonitorContext): string | undefined {
  const tasks = context.tasks.filter((t) => t.swarmId === context.swarm.id)
  if (member.role === 'coordinator') {
    const waiting = tasks.filter((t) => t.status === 'awaiting_lead' || (t.status === 'done' && !t.accepted)).length
    if (waiting) return `${waiting} task${waiting === 1 ? '' : 's'} awaiting Lead`
  }
  const active = tasks.find((t) => ['running', 'reviewing'].includes(t.status) && taskView(t, context).paneId === member.paneId)
  if (active) return `${taskView(active, context).phase} · ${active.title}`
  const queued = tasks.filter((t) => t.status === 'queued' && t.assignee === member.name).length
  return queued ? `${queued} task${queued === 1 ? '' : 's'} queued` : undefined
}

export function taskControls(task: SwarmTask, swarm: Swarm): { cancel: boolean; retry: boolean; direct: boolean } {
  return {
    cancel: ['queued', 'running', 'checking', 'reviewing', 'awaiting_lead', 'failed'].includes(task.status),
    retry: swarm.status === 'running' && task.execution !== 'lead' && ['failed', 'cancelled'].includes(task.status),
    direct: swarm.status === 'running' && task.status !== 'merging'
  }
}

export type Direction = 'context' | 'reassign' | 'changes' | 'assess'
export const DIRECTIONS: Array<{ id: Direction; label: string }> = [
  { id: 'context', label: 'Add a requirement' },
  { id: 'reassign', label: 'Request reassignment' },
  { id: 'changes', label: 'Request more work' },
  { id: 'assess', label: 'Ask Lead to assess' }
]

/** These are user requests to Lead, never a substitute for a versioned Lead decision. */
export function directionMessage(task: SwarmTask, direction: Direction, note: string, assignee?: string): string {
  if (!note.trim()) throw new Error('Explain what you need from Lead.')
  if (direction === 'reassign' && !assignee) throw new Error('Choose a member for the reassignment request.')
  const action = DIRECTIONS.find((d) => d.id === direction)!.label
  return [
    `${action}: ${task.title}`,
    `Task ID: ${task.id}; observed state: ${task.status}; version: ${task.version ?? 0}.`,
    ...(direction === 'reassign' ? [`Requested member: ${assignee}.`] : []),
    note.trim(),
    'Please inspect the current task and evidence, then apply the appropriate decision and report what changed. This message is a request; it does not change task ownership, execution or acceptance by itself.'
  ].join('\n\n')
}

export interface DirectionReceipt { text: string; since: number; to: string; messageId?: string }
export function directionDelivery(receipt: DirectionReceipt, swarm: Swarm, messages: SwarmMessage[], members: SwarmMemberState[]): string {
  // Renderer and main process clocks can disagree. Use the hub's receipt even for identical requests.
  const message = messages.find((m) => m.swarmId === swarm.id && m.from === 'user' && m.to === receipt.to &&
    m.text === receipt.text && (receipt.messageId ? m.id === receipt.messageId : m.at >= receipt.since))
  if (!message) return 'Request saved. Waiting for a delivery update.'
  const status = messageStatus(message)
  const lead = swarm.members.find(m => m.role === 'coordinator')
  const delivery = lead && message.deliveries?.[lead.paneId]
  const guidance = lead && deliveryGuidance(members, swarm.id, lead.paneId, delivery?.reason, message.id)
  if (guidance?.withMission && status === 'unconfirmed') return 'Included with the mission.'
  const reason = guidance?.reason
  if (status === 'unconfirmed') return reason ?? 'Check the request in Messages.'
  if (delivery?.state === 'dropped') return reason ? 'Request dismissed. ' + reason : 'Request dismissed.'
  if (delivery?.state === 'sent') return 'Sent to Lead. Waiting for activity.'
  if (delivery?.state === 'sending') return 'Sending to Lead. Waiting for confirmation.'
  if (delivery?.state === 'ended') return 'Lead finished without a reply. Check the task state.'
  if (delivery?.state === 'read') return 'Read by Lead. Check the task state.'
  if (status === 'answered') return 'Lead replied. Check the task state and chat for the outcome.'
  if (status === 'processing') return 'Lead is processing your request. The task state shows any applied changes.'
  if (status === 'delivered') return 'Delivered to Lead. Waiting for a response.'
  if (swarm.unsaved) return 'Messaging stopped for this session. Stop has not been saved.'
  if (swarm.status !== 'running') return swarm.interrupted ? 'Queued request. The swarm must be resumed for delivery.' : 'Messaging stopped.'
  return 'Queued for Lead. The task has not been changed by this request.'
}

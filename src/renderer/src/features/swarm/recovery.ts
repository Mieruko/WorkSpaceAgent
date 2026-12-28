import { openQuestions, type RecoverySession, type SwarmTask, type SwarmRecovery, type SwarmSnapshot } from '@shared/features/swarm'
import { needsCheck } from '@shared/features/swarm-delivery'
import { deliveryGuidance } from './presentation'
import { taskView } from './task-monitor'

interface Row {
  id: string
  title: string
  owner: string
  reason: string
  since?: number
  actions: string[]
  taskId?: string
  paneId?: string
  messageId?: string
}

export type Inspections = Record<string, { version: number; revision: string }>
export interface RecoveryOverview { checks: Row[]; evidence: Row[]; waiting: Row[]; sessions: Row[] }

const HOLDS: Record<NonNullable<RecoverySession['hold']>, string> = {
  'Pane identity changed': 'The pane now belongs to other work, so it is skipped',
  Detached: 'Not connected to this swarm',
  starting: 'Can be connected once it is ready',
  exited: 'Can be connected once its CLI runs again',
  missing: 'Can be connected once its terminal is back',
  'Reconcile original task session': 'Still busy, or asks for input. Look at it before retrying its task',
  'Waiting for input': 'Asks something. Answer it in the terminal first',
  'Waiting for user': 'Continues when you answer the open question',
  'Budget paused': 'Continues when you raise the budget'
}
const quoted = (tasks: SwarmTask[]) => (id: string): string => {
  const title = tasks.find(t => t.id === id)?.title
  return title ? '“' + title + '”' : id
}
const count = (n: number): string => n + (n === 1 ? ' message' : ' messages')

function sessionText(p: RecoverySession | undefined, tasks: SwarmTask[]): string {
  if (!p) return 'Terminal unknown until it is checked.'
  const cli = p.session === 'unknown' ? 'CLI session unknown' : p.session + ' CLI session'
  const typed = p.messageIds.length ? count(p.messageIds.length) : ''
  const next = p.hold ? HOLDS[p.hold] : p.attached ? 'Connected'
    : p.briefing === 'none' ? 'Nothing is typed until it gets a message'
    : 'Gets ' + [p.briefing === 'full' ? 'the full briefing' : 'a restart notice', typed].filter(Boolean).join(' and ')
  return ['Terminal ' + p.terminal + (p.terminal === 'running' ? ', ' + cli : ''), next,
    p.taskIds.length ? 'Was working on ' + p.taskIds.map(quoted(tasks)).join(', ') : '', p.held ? count(p.held) + (p.held === 1 ? ' waits' : ' wait') : ''
  ].filter(Boolean).join('. ') + '.'
}

/** No wall clock, title matching, inferred interruption time, or implied verification. */
export function recoveryOverview(snapshot: SwarmSnapshot, id: string, check?: SwarmRecovery, inspected: Inspections = {}): RecoveryOverview {
  const result: RecoveryOverview = { checks: [], evidence: [], waiting: [], sessions: [] }
  const swarm = snapshot.swarms.find(s => s.id === id)
  if (!swarm) return result
  const plan = check?.swarmId === id ? check : undefined
  const tasks = snapshot.tasks?.filter(t => t.swarmId === id) ?? []
  const lead = swarm.members.find(m => m.role === 'coordinator')?.name ?? 'unknown'
  const paused = swarm.paused || plan?.paused
  if (paused) result.waiting.push({
    id: id + ':budget', title: 'Budget paused', owner: 'User', actions: ['Inspect budget'],
    reason: 'The budget limit was reached. Resume keeps the pause.'
  })
  const questions = openQuestions(snapshot.messages, id)
  // After resuming, only questions that were already open hold anything.
  const holding = questions.some(q => swarm.interrupted || swarm.resumeQuestions?.includes(q.id))
  for (const q of questions) result.waiting.push({
    id: id + ':question:' + q.id, title: q.from, messageId: q.id, owner: 'User', reason: q.text,
    since: q.at, actions: ['Read message']
  })
  for (const t of tasks) {
    const view = taskView(t, { swarm, tasks, members: snapshot.members, missionInHeader: true })
    const actorId = t.status === 'reviewing' ? t.reviewerId : t.workerId ?? t.assigneeId
    const actor = swarm.members.find(m => m.paneId === actorId)
    const owner = t.status === 'awaiting_lead' || t.status === 'failed' ? lead
      : t.accepted?.by ?? (view.owner === 'App' ? 'App' : actor?.name ?? 'unknown')
    const base = { taskId: t.id, title: t.title, owner, actions: ['Inspect task'], since: t.updatedAt }
    const key = id + ':task:' + t.id
    const versions = inspected[t.id]
    const compared = versions?.version === (t.version ?? 0)
    const parts: [name: string, revision?: string][] = []
    if (t.summary) parts.push(['report', t.evidence?.report === t.summary ? t.evidence.revision : undefined])
    if (t.evidence) parts.push(['evidence' + (t.evidence.complete ? '' : ' incomplete'), t.evidence.revision])
    if (t.review) parts.push(['review ' + t.review.status, t.review.revision])
    if (t.accepted) parts.push(['accepted by Lead', t.accepted.integratedRevision])
    if (t.checkResult) parts.push(['checks ' + (t.checkResult.passed ? 'passed' : 'failed'), t.checkResult.revision])
    // Before an inspection nothing says whether the files are still the same ones.
    const known = compared
      ? parts.map(([name, revision]) => name + ' · ' + (!revision ? 'version unknown' : revision === versions.revision ? 'current' : 'stale')).join(', ')
      : parts.map(([name]) => name).join(', ') + ' · not compared with current files'
    if (parts.length) result.evidence.push({ ...base, id: key + ':evidence', actions: ['Check evidence', 'Inspect task'], reason: view.phase + ' · ' + known })
    const deps = t.dependsOn.filter(dep => !tasks.some(p => p.id === dep && p.status === 'done' && p.accepted))
    if (t.status === 'queued' && holding) {
      result.waiting.push({ ...base, id: key, owner: 'User', since: undefined, reason: 'Starts when you answer the question from before the restart' })
    } else if (t.status === 'queued' && deps.length) {
      result.waiting.push({ ...base, id: key, reason: 'Prerequisite pending or missing · ' + deps.map(quoted(tasks)).join(', '), since: undefined })
    } else if (t.status === 'queued' && t.assigneeId && plan && !plan.sessions.some(p => p.paneId === t.assigneeId && (p.attach || p.attached))) {
      result.waiting.push({ ...base, id: key, owner: lead, reason: 'Its terminal is not available. Lead can choose another member.', since: undefined })
    } else if (t.status === 'queued' && (paused || swarm.quality?.maxParallel === 0)) {
      result.waiting.push({ ...base, id: key, owner: paused ? 'User' : lead, since: undefined,
        reason: paused ? 'Budget paused' : 'Lead paused dispatch' })
    } else if (['failed', 'lead', 'blocked', 'queued'].includes(view.group)) {
      result.waiting.push({ ...base, id: key, reason: view.reason,
        since: t.interruption || swarm.interrupted && t.status === 'queued' ? undefined : t.updatedAt })
    }
  }
  const messages = new Map(snapshot.messages.filter(m => m.swarmId === id).map(m => [m.id, m]))
  for (const member of swarm.members) {
    const p = plan?.sessions.find(s => s.paneId === member.paneId)
    for (const messageId of new Set(p?.checkIds)) {
      const message = messages.get(messageId)
      const d = message?.deliveries?.[member.paneId]
      // The plan can outlive the check if evidence arrives or the user resolves it in chat.
      if (d && !needsCheck(d)) continue
      const guidance = deliveryGuidance(snapshot.members, id, member.paneId, d?.reason, messageId)
      if (swarm.status === 'running' && guidance.withMission) continue
      result.checks.push({
        id: member.paneId + ':' + messageId, messageId, owner: member.name, paneId: member.paneId,
        title: message ? (message.from === 'user' ? 'You' : message.from) + ' → ' + member.name + ' · ' + message.text.slice(0, 120) : messageId,
        reason: guidance.reason ?? 'Check the terminal to see whether this message arrived.', since: d?.at ?? message?.at,
        actions: message ? ['Read message', ...(p?.attach || p?.attached ? ['Open terminal'] : [])] : ['Check again']
      })
    }
    result.sessions.push({ id: id + ':pane:' + member.paneId, owner: member.role, paneId: member.paneId, title: member.name,
      since: p?.terminal === 'running' && !p.hold ? p.startedAt : undefined, reason: sessionText(p, tasks),
      actions: p?.attach || p?.attached ? ['Open terminal'] : ['Check again'] })
  }
  return result
}

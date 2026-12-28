import { AGENT_PRESETS, type AgentStatus, type Task, type Workspace } from '@shared/types'
import { byAttempt, type Routine, type RoutineRun } from '@shared/features/routines'
import { openQuestions, type SwarmSnapshot } from '@shared/features/swarm'
import type { AgentQuota } from '@shared/features/quota'
import { checksOf } from '@shared/features/swarm-delivery'
import { blockedReason } from '@shared/task-policy'
import { deliveryGuidance, missionMessages, swarmPaneIndex } from '../swarm/presentation'
import { missionSignal, taskView } from '../swarm/task-monitor'
import type { Target } from '../../navigate'
import { effectiveUsed, isRejected } from '../quota/allocate'

export interface Snapshot {
  workspaces: Workspace[]
  statuses: Record<string, AgentStatus>
  swarm: SwarmSnapshot
  /** Every run of the existing routines, also filed and dismissed ones: they tell which attempt was the last. */
  results: { routine: Routine; run: RoutineRun }[]
  filedRuns?: readonly string[]
  unresolved?: { id: string; routineId: string; title: string; agent?: string; workspaceId?: string; reason: string; finishedAt?: number | null }[]
  activeWorkspaceId?: string
  quotas: (AgentQuota & { limitHitAt?: number | null; groupRejected?: boolean })[]
  now: number
}

export const kinds = {
  mission: 'Swarm mission', input: 'Input', delivery: 'Unknown delivery', review: 'Review', retry: 'Retry', check: 'Checks',
  lost: 'Lost pane', routine: 'Routine', swarm: 'Swarm task', question: 'Question',
  interrupted: 'Interrupted swarm', save: 'Save failed', budget: 'Budget', quota: 'Account limit', task: 'Task', pane: 'Terminal'
}

export { openQuestions }

export interface Entry {
  id: string
  kind: keyof typeof kinds
  workspaceId?: string
  workspaceIds?: string[]
  project: string
  title: string
  reason: string
  agent?: string
  account?: string
  since?: number
  // Absent when there is nowhere to go yet; `action` then says what is needed first.
  // All providers have a profile named "default". Keep its provider on the navigation intent.
  target?: Target & { agent?: AgentQuota['agent'] }
  action: string
  running?: boolean
}
export interface AttentionItem extends Entry {
  group: 'decide' | 'problem' | 'done'
}
export const alertCount = (items: AttentionItem[]): number => items.filter(i => i.group !== 'done').length

function cardIssue(task: Task, lost: boolean, finished?: number): Pick<AttentionItem, 'kind' | 'reason' | 'group' | 'since'> | undefined {
  if (task.status === 'done') return { group: 'done', kind: 'task', reason: 'Completed' }
  if (task.delivery?.state === 'unknown') return { group: 'decide', kind: 'delivery', reason: 'Delivery unknown · check before retrying' }
  if (task.delivery?.state === 'sending' || task.verification?.status === 'running') return
  if (task.verification?.status === 'failed') {
    return { group: 'problem', kind: 'check', reason: 'Checks failed', since: task.verification.checkedAt }
  }
  if (task.status === 'review') return { group: 'decide', kind: 'review', reason: 'Ready for review', since: finished }
  if (lost && task.status === 'in_progress') return { group: 'problem', kind: 'lost', reason: 'Terminal no longer available' }
  if (task.delivery?.state === 'failed' || (task.status === 'todo' && task.runError)) {
    return { group: 'problem', kind: 'retry', reason: task.runError || 'Send failed' }
  }
}

function checkLabel(count: number): string {
  return count === 1 ? 'Check delivery' : count + ' deliveries to check'
}

function workspaceItems(s: Snapshot, w: Workspace, items: AttentionItem[], ongoing: Entry[],
  runs: Map<string, Snapshot['results'][number]>, filed: Set<string>, meters: Set<string>): void {
  const workspaceId = w.id
  const base = { project: w.name, workspaceId }
  const teams = s.swarm.swarms.filter(t => t.workspaceId === w.id)
  for (const team of teams) {
    if (team.unsaved) items.push({ ...base, id: 'save:' + team.id, kind: 'save', group: 'problem',
      title: team.mission, reason: 'Stop not saved. ' + team.unsaved.text, since: team.unsaved.at,
      target: { kind: 'swarm', workspaceId, swarmId: team.id }, action: 'Open swarm' })
  }
  const sessions = teams.filter(t => !t.unsaved && (t.status === 'running' || t.interrupted))
  const members = s.swarm.members.filter(m => sessions.some(t => t.id === m.swarmId && t.members.some(p => p.paneId === m.paneId)))
  const account = (id?: string, agent?: string) => id ? s.quotas.find(q => q.account?.id === id && (!agent || q.agent === agent))?.account?.label ?? id : undefined
  const busy = new Set(w.tasks.filter(t => t.status === 'in_progress').map(t => t.paneId))
  for (const t of s.swarm.tasks ?? []) if (t.status === 'running' || t.status === 'reviewing') busy.add(t.status === 'reviewing' ? t.reviewerId : t.workerId)
  const waiting = new Set<string>()
  const flagged = new Set<string>()
  const included = new Map<string, Set<string>>()
  for (const member of members) {
    if (member.mission && sessions.some(t => t.id === member.swarmId && !t.interrupted)) {
      included.set(member.swarmId + ':' + member.paneId, new Set(missionMessages(member.mission)))
    }
  }
  const checks = new Map<string, { count: number; since: number; reason?: string; messageId: string }>()
  for (const message of s.swarm.messages) {
    if (!sessions.some(team => team.id === message.swarmId)) continue
    for (const paneId of checksOf(message)) {
      const d = message.deliveries![paneId]
      const key = message.swarmId + ':' + paneId
      if (included.get(key)?.has(message.id)) continue
      const previous = checks.get(key)
      checks.set(key, { count: (previous?.count ?? 0) + 1, since: Math.min(previous?.since ?? d.at, d.at), reason: d.reason ?? previous?.reason,
        messageId: previous && previous.since <= d.at ? previous.messageId : message.id })
    }
  }
  w.panes.forEach((p, index) => {
    const status = s.statuses[p.id]
    const team = sessions.find(t => !t.interrupted && t.members.some(m => m.paneId === p.id) && swarmPaneIndex(w, t.id, p.id) === index)
    const member = members.find(m => m.paneId === p.id && m.swarmId === team?.id)
    const check = team && checks.get(team.id + ':' + p.id)
    if (member?.mission) return // One mission per team, including missing or reassigned panes.
    const count = Math.max(check?.count ?? 0, member?.checks ?? 0)
    const draft = member?.hold?.kind === 'draft' ? member.hold : undefined
    if (status === 'exited' && !count) return
    const approval = status === 'waiting' || member?.activity === 'approval'
    const input = approval || !!count || !!draft
    if (team && (count || draft)) flagged.add(team.id + ':' + p.id)
    const reason = [
      count && checkLabel(count),
      team && check && deliveryGuidance(members, team.id, p.id, check.reason).reason, draft && ('Draft in terminal · ' + draft.text),
      approval && (member?.activity === 'approval' ? 'Approval requested' : 'Waiting for input')
    ].filter(Boolean).join(' · ')
    const limit = member?.hold?.kind === 'limit' ? member.hold : undefined
    if (!input && !limit && (status !== 'working' || busy.has(p.id))) return
    const entry: Entry = {
      ...base, id: `pane:${w.id}:${p.id}`, kind: count ? 'delivery' : input ? 'input' : 'pane',
      title: (member?.name ?? team?.members.find(m => m.paneId === p.id)?.name ?? p.label ?? AGENT_PRESETS[p.agent].label) + ' · Pane ' + (index + 1),
      agent: AGENT_PRESETS[p.agent].label, account: account(p.accountId, p.agent),
      reason: input ? reason : 'Working', since: check?.since ?? draft?.at,
      target: { kind: 'pane', workspaceId, paneId: p.id, ...(team && { swarmId: team.id }) }, action: 'Open pane'
    }
    if (input) {
      waiting.add(p.id)
      items.push({ ...entry, group: 'decide' })
    } else if (!limit) ongoing.push(entry)
    // The account's own item already says it, for every terminal on that account.
    else if (!meters.has(`quota:${p.agent}:${p.accountId}`)) items.push({ ...entry, kind: 'quota', group: 'problem', reason: limit.text, since: limit.at })
  })

  for (const task of w.tasks) {
    const runId = task.source?.runId
    const source = runId ? runs.get(runId) : undefined
    // One result is one item: while its card is not saved yet, that is the thing to know about it.
    const unsaved = !!runId && s.unresolved?.some(u => u.id === runId)
    if (runId && !unsaved) filed.add(runId)
    const paneId = task.delivery?.paneId ?? task.paneId
    const pane = w.panes.find(p => p.id === paneId)
    const lost = !!paneId && (!pane || s.statuses[paneId] === 'exited')
    const issue = cardIssue(task, lost, source?.run.finishedAt ?? undefined)
    const review = issue && (lost || issue.kind === 'review' || issue.kind === 'check')
    const card = {
      ...base, id: `task:${w.id}:${task.id}`, title: task.title,
      agent: pane ? AGENT_PRESETS[pane.agent].label : source?.routine.name,
      account: account(task.delivery?.accountId ?? pane?.accountId, pane?.agent),
      target: { kind: 'task' as const, workspaceId, taskId: task.id, ...(review && { review: true }) },
      action: review ? 'Open review' : 'Open card'
    }
    if (issue && unsaved && (issue.kind === 'review' || issue.group === 'done')) continue
    if (issue) items.push({ ...card, ...issue })
    else if (!paneId || !waiting.has(paneId)) {
      const reason = task.verification?.status === 'running' ? 'Checking' : task.status === 'in_progress' ? 'In progress'
        : task.delivery?.state === 'sending' ? 'Sending' : blockedReason(w, task) ? 'Waiting for dependency' : ''
      if (reason) ongoing.push({ ...card, kind: 'task', reason, running: task.status === 'in_progress' ||
        task.verification?.status === 'running' || task.delivery?.state === 'sending' })
    }
  }

  for (const team of sessions) {
    const target = { kind: 'swarm' as const, workspaceId, swarmId: team.id }
    const room = { ...base, id: 'team:' + team.id, title: team.mission, target, action: 'Open swarm' }
    const recovery = { ...room, target: { ...target, recovery: true }, action: 'Open recovery' }
    if (team.interrupted) items.push({ ...room, kind: 'interrupted', group: 'problem', reason: 'Swarm interrupted' })
    const lead = !team.interrupted && members.find(m => m.swarmId === team.id && m.mission)
    if (lead && lead.mission) {
      const index = swarmPaneIndex(w, team.id, lead.paneId)
      const pane = w.panes[index]
      const { phase, reason } = missionSignal(lead.mission, lead.hold?.kind)
      const row: Entry = {
        ...room, id: 'mission:' + team.id, kind: 'mission', since: lead.mission.at, reason: phase + '. ' + reason,
        title: lead.name + (pane ? ' · Pane ' + (index + 1) : ' · Terminal unavailable'),
        ...(pane && { agent: AGENT_PRESETS[pane.agent].label, account: account(pane.accountId, pane.agent),
          target: { kind: 'pane' as const, workspaceId, swarmId: team.id, paneId: pane.id }, action: 'Open terminal' })
      }
      const needsAttention = lead.mission.stage === 'pasted' ||
        (lead.mission.stage === 'not_pasted' && (lead.hold || lead.warning))
      if (needsAttention) items.push({ ...row, group: 'decide' })
      else ongoing.push(row)
      // A separate, previously unconfirmed chat message still deserves its own check.
      const key = team.id + ':' + lead.paneId
      if (!checks.has(key)) flagged.add(key)
    }
    const save = members.find(m => m.swarmId === team.id && !m.mission && m.hold?.kind === 'save')?.hold
    if (save) items.push({ ...room, id: 'save:' + team.id, kind: 'save', group: 'problem', reason: save.text, since: save.at })
    if (!team.interrupted && team.paused) items.push({ ...room, kind: 'budget', group: 'problem', reason: 'Budget reached · messages paused' })
    for (const m of team.interrupted ? [] : openQuestions(s.swarm.messages, team.id)) {
      items.push({ ...room, id: 'message:' + m.id, group: 'decide', kind: 'question', agent: m.from,
        reason: /^\s*BLOCKED\b/i.test(m.text) ? 'Blocked · reported to you' : 'Question for you', title: m.text, since: m.at,
        target: { ...target, messageId: m.id }, action: 'Open message' })
    }
    // Delivery checks outlive workspace panes. Claim each recipient before listing their tasks.
    for (const m of team.members) {
      const key = team.id + ':' + m.paneId
      if (flagged.has(key)) continue
      const check = checks.get(key)
      if (check) {
        flagged.add(key)
        const destination = team.interrupted || team.recovered ? recovery
          : { ...room, target: { ...target, messageId: check.messageId }, action: 'Open message' }
        const id = (team.recovered && !team.interrupted ? 'session:' : 'delivery:') + key
        items.push({ ...destination, id, kind: 'delivery', group: 'decide', title: m.name + ' · ' + team.mission,
          agent: m.name, since: check.since, reason: [checkLabel(check.count), deliveryGuidance(members, team.id, m.paneId, check.reason).reason].filter(Boolean).join(' · ') })
        continue
      }
      // After a partial resume, only a disconnected Lead or queued messages need attention.
      if (team.interrupted || !team.recovered) continue
      if (members.some(x => x.swarmId === team.id && x.paneId === m.paneId && x.activity !== 'left')) continue
      const held = s.swarm.messages.filter(x => x.swarmId === team.id && !x.quiet && (x.deliveries
        ? x.deliveries[m.paneId]?.state === 'queued'
        : !x.delivered && x.pendingPaneIds?.includes(m.paneId))).length
      if (m.role !== 'coordinator' && !held) continue
      flagged.add(key)
      items.push({ ...recovery, id: 'session:' + key, kind: 'interrupted', group: 'problem', agent: m.name, title: m.name + ' is not connected',
        reason: held ? `${held} ${held === 1 ? 'message waits' : 'messages wait'} for this terminal` : 'The Lead terminal has not been connected since the restart' })
    }
    const tasks = s.swarm.tasks?.filter(t => t.swarmId === team.id) ?? []
    for (const task of tasks) {
      const view = taskView(task, { swarm: team, tasks, members })
      if (view.group === 'cancelled') continue
      if (['running', 'reviewing', 'awaiting_lead'].includes(task.status) && view.actorId && flagged.has(team.id + ':' + view.actorId)) continue
      const row = {
        ...base, id: `swarm:${team.id}:${task.id}`, kind: 'swarm' as const, title: task.title,
        agent: view.owner === 'Unassigned' ? AGENT_PRESETS[task.agent].label : view.owner,
        target: { ...target, taskId: task.id }, action: 'Open task'
      }
      const dependencyFailed = task.status === 'queued' && task.dependsOn.some(id =>
        !tasks.some(t => t.id === id && !['failed', 'cancelled'].includes(t.status)))
      const assignmentMissing = task.status === 'queued' && task.assigneeId && (
        !team.members.some(m => m.paneId === task.assigneeId) ||
        (team.interrupted || team.recovered) && (s.statuses[task.assigneeId] === 'exited' ||
          !w.panes.some(p => p.id === task.assigneeId && p.swarmId === team.id && !p.taskId))
      )
      const actorWaiting = view.actorId && waiting.has(view.actorId)
      const needsInput = view.group === 'blocked' && ['Member unavailable', 'Coordination blocked', 'Needs input'].includes(view.phase)
        && !actorWaiting
      if (view.group === 'done') items.push({ ...row, group: 'done', reason: view.phase })
      else if (view.group === 'failed' || dependencyFailed || assignmentMissing || needsInput) {
        items.push({ ...row, group: 'problem', since: task.interruption || dependencyFailed || assignmentMissing ? undefined : task.updatedAt,
          reason: dependencyFailed ? 'Blocked by missing or failed prerequisite' : assignmentMissing ? 'Assigned terminal missing' : view.reason })
      } else if (view.group === 'lead' || !actorWaiting) {
        const reason = task.status === 'awaiting_lead' ? 'Waiting for Lead' : view.phase
        ongoing.push({ ...row, reason, running: view.group === 'active' })
      }
    }
  }
}

function limits(s: Snapshot): AttentionItem[] {
  const items = new Map<string, AttentionItem>()
  for (const q of s.quotas) {
    if (!q.account || (q.stale && q.limitHitAt == null) || q.source === 'manual') continue
    const weekly = (effectiveUsed(q.weekly, s.now) ?? 0) >= 100
    const short = (effectiveUsed(q.fiveHour, s.now) ?? 0) >= 100
    if (!weekly && !short && !isRejected(q, s.now) && !q.signedOut && !q.groupRejected && q.limitHitAt == null) continue
    const id = `quota:${q.agent}:${q.account.id}`
    const projects = s.workspaces.filter(w => w.panes.some(p => p.agent === q.agent && p.accountId === q.account!.id))
    items.set(id, {
      id, kind: 'quota', group: 'problem', workspaceId: projects.length === 1 ? projects[0].id : undefined,
      project: projects.map(w => w.name).sort().join(', ') || 'All projects', workspaceIds: projects.map(w => w.id),
      title: AGENT_PRESETS[q.agent].label, account: q.account.label, since: q.limitHitAt ?? undefined,
      reason: q.signedOut ? 'Sign-in required' : weekly ? 'Weekly limit reached' : short ? '5-hour limit reached' : 'Usage limit reached',
      target: { kind: 'account', accountId: q.account.id, agent: q.agent }, action: 'Open account'
    })
  }
  return [...items.values()]
}

export function overview(s: Snapshot): { items: AttentionItem[]; ongoing: Entry[] } {
  const items: AttentionItem[] = []
  const ongoing: Entry[] = []
  const runs = new Map(s.results.map(r => [r.run.id, r]))
  const filed = new Set<string>()
  const accounts = limits(s)
  const meters = new Set(accounts.map(i => i.id))
  for (const w of s.workspaces) workspaceItems(s, w, items, ongoing, runs, filed, meters)
  const projects = new Map(s.workspaces.map(w => [w.id, w]))
  // A failure has no "mark reviewed" action. A newer completed attempt supersedes it.
  const lastAttempt = new Map<string, RoutineRun>()
  for (const { run } of runs.values()) {
    const last = lastAttempt.get(run.routineId)
    if ((run.status === 'succeeded' || run.status === 'failed') && (!last || byAttempt(last, run) <= 0)) lastAttempt.set(run.routineId, run)
  }
  for (const { routine, run } of runs.values()) {
    const workspaceId = routine.workspaceId
    const project = projects.get(workspaceId)
    if (!project || filed.has(run.id) || s.unresolved?.some(u => u.id === run.id) || (run.reviewed && run.status !== 'failed') || run.taskAdded ||
      run.dismissed || s.filedRuns?.includes(run.id) || run.status === 'cancelled') continue
    if (run.status === 'failed' && run !== lastAttempt.get(run.routineId)) continue
    const row: Entry = {
      workspaceId, project: project.name, id: 'run:' + run.id, kind: 'routine', title: routine.title || routine.name, agent: routine.name,
      reason: run.status === 'failed' ? run.summary || 'Run failed' : run.status === 'running' ? 'Running' : 'Result needs review',
      since: run.finishedAt ?? undefined, action: 'Open run',
      target: { kind: 'routine', workspaceId, routineId: routine.id, runId: run.id }
    }
    if (run.status === 'running') ongoing.push({ ...row, running: true })
    else items.push({ ...row, group: run.status === 'failed' ? 'problem' : 'decide' })
  }
  // A3 exposes orphaned results in the global results tray of the open Routines view.
  // Never infer a replacement project by name, or create a second alert for an existing card.
  for (const result of s.unresolved ?? []) {
    if (filed.has(result.id)) continue
    const project = s.workspaces.find(w => w.id === result.workspaceId)
    const workspaceId = project?.id ?? s.activeWorkspaceId
    items.push({
      id: 'result:' + result.id, group: 'problem', kind: 'routine', workspaceId: project?.id,
      project: project?.name ?? 'Removed project', title: result.title, agent: result.agent,
      reason: result.reason === 'missing-workspace' ? 'Result kept · its project is unavailable' : 'Review card not saved yet · retrying',
      since: result.finishedAt ?? undefined,
      ...(workspaceId ? { action: 'Open result', target: { kind: 'routine' as const, workspaceId, routineId: result.routineId, runId: result.id } }
        : { action: 'Add a project first' })
    })
  }
  items.push(...accounts)
  const order = { decide: 0, problem: 1, done: 2 }
  items.sort((a, b) => order[a.group] - order[b.group])
  return { items, ongoing }
}
export const attention = (s: Snapshot): AttentionItem[] => overview(s).items
export const activity = (s: Snapshot): Entry[] => overview(s).ongoing

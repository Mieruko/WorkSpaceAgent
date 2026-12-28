/** send_message, read_messages and list_team: how swarm members talk to each other. */
import type { McpToolDef, McpToolHandler } from './mcp-tools'
import { buildBriefing, getSwarmHub, type SwarmHub } from './swarm'
import { decisionView, inspectionView } from './swarm-view'
import { SWARM_OUTCOMES, type SwarmMessage, type SwarmQualityInput, type SwarmTaskDecision } from '../../shared/features/swarm'
import { ANSWER_BYTES, numbers, partEnd, type ResolveInput } from './swarm-gate'

const MORE = { type: 'boolean', description: 'The next part of the last answer of this tool, when it said that there is more.' }

export const SWARM_TOOLS: McpToolDef[] = [
  {
    name: 'send_message',
    description:
      'Send one short message to teammates in your swarm; one call reaches every recipient. `to` is typed into their terminals once they are idle ' +
      'and wakes them to act; `cc` only informs (it arrives with their next message and they do not reply). ' +
      'Message only to assign work, ask, unblock, report a milestone or give a review result: never to acknowledge or thank, since each message costs the recipient a whole turn.',
    inputSchema: {
      type: 'object',
      properties: {
        to: { type: 'string', description: 'Who must act or answer: a member name, several names separated by commas ("Forge, Nova"), "coordinator", "all" or "user".' },
        cc: { type: 'string', description: 'Optional. Names separated by commas (or "all") who should only be informed, without being woken or replying.' },
        text: {
          type: 'string',
          description: 'At most 2000 characters, in the standard form: first line "KIND: one-line summary" with KIND one of ' +
            'ASSIGN, DONE, BLOCKED, QUESTION, REVIEW, DECISION; then only the lines that apply: "Files: …", "Checks: … → pass/fail", "Next: …". ' +
            'Long specs, logs or code go in a file or on the board; give the path.'
        },
        task: { type: 'string', description: 'Id or title of the task the message is about, for a question, blocker or review that is not about the task you work on now.' },
        answers: { type: 'array', items: { type: 'integer', minimum: 1 }, description: 'Lead only: numbers without the # sign of the questions this message answers. It settles them. Leave it out when you ask something back.' }
      },
      required: ['to', 'text'],
      additionalProperties: false
    }
  },
  {
    name: 'read_messages',
    description: 'Read recent messages to or from you, including full text for summary lines. Fetching a queued message consumes that delivery. Default: last 20. An answer holds about 15 long messages and names the ones it leaves out. A single text that is longer comes in parts.',
    inputSchema: {
      type: 'object',
      properties: {
        ids: { type: 'array', items: { type: 'integer', minimum: 1 }, description: 'Message numbers without the # sign.' },
        from: { type: 'string', description: 'Filter by sender name.' },
        limit: { type: 'integer', minimum: 1, maximum: 500 },
        more: MORE
      },
      additionalProperties: false
    }
  },
  {
    name: 'resolve_messages',
    description: 'Lead only. Record how questions, blockers and reviews to you ended. Until then they hold the acceptance of the task they are about. You must have their full text (read_messages with ids). Give task without an outcome to say which task a message belongs to; it stays open there.',
    inputSchema: {
      type: 'object',
      properties: {
        ids: { type: 'array', items: { type: 'integer', minimum: 1 }, description: 'Message numbers without the # sign that ended the same way.' },
        outcome: { type: 'string', enum: [...SWARM_OUTCOMES] },
        reason: { type: 'string', description: 'One sentence: what was done or decided, and the evidence.' },
        task: { type: 'string', description: 'Task id or title.' }
      },
      required: ['ids', 'reason'],
      additionalProperties: false
    }
  },
  {
    name: 'create_tasks',
    description:
      'Coordinator only. Track work in your own context by default. Delegate with execution=delegated or a named assignee. ' +
      'Give an independent worker a compact spec and verifiable outcome. Configured checks run before acceptance; nothing auto-merges. ' +
      'Request review for user or project requirements. Otherwise use decide_task(review) for a specific question left open by checks.',
    inputSchema: {
      type: 'object',
      properties: {
        tasks: {
          type: 'array',
          description: 'Up to 20 tasks. Only explicitly delegated tasks enter the worker queue.',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string', description: 'Short and unique within the swarm; other tasks refer to it in depends_on.' },
              spec: { type: 'string', description: 'Goal, decisions and rationale, relevant paths or diff, constraints, open questions and any required review focus. Link longer context by path.' },
              acceptance: { type: 'array', items: { type: 'string' }, description: 'What done means, one criterion each.' },
              files: { type: 'array', items: { type: 'string' }, description: 'Files or folders it may change. Without Git worktrees, tasks run in parallel only when their files do not overlap; a task without files runs alone.' },
              checks: { type: 'array', items: { type: 'string' }, description: 'Shell commands the app runs in its checkout; all must exit 0 (e.g. "npm test").' },
              depends_on: { type: 'array', items: { type: 'string' }, description: 'Titles of tasks that must be merged first.' },
              assignee: { type: 'string', description: 'Honor a named member. Only explicit delegation without a name selects a free builder/frontend.' },
              execution: { type: 'string', enum: ['delegated', 'lead'], description: 'Defaults to lead unless you name a teammate. Record direct work with record_integrated.' },
              requestReview: { type: 'boolean', description: 'Default false. Set true for an explicitly requested or project-required independent review. Lead inspects current findings before acceptance.' },
              checkRetries: { type: 'integer', minimum: 0, maximum: 2, description: 'Optional authority for mechanical check repairs. Default 0. Review findings always return to Lead.' }
            },
            required: ['title', 'spec']
          }
        }
      },
      required: ['tasks'],
      additionalProperties: false
    }
  },
  {
    name: 'inspect_task',
    description: 'Read the exact code revision, task version, worker evidence, checks, review, decisions and a diff preview. Omit id for product quality. Use integrated=true to inspect the root for record_integrated. Texts you already read are shortened and named in `shortened`.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' }, integrated: { type: 'boolean' }, full: { type: 'boolean', description: 'Return the whole record, with the full spec and every earlier decision.' }, more: MORE }, additionalProperties: false }
  },
  {
    name: 'decide_task',
    description: 'Lead only. Decide from evidence: accept and integrate, record_integrated after direct/manual integration (including failed/cancelled/running tasks), request revision, review, verify, or cancel. Acceptance requires the inspected version/revision and observed evidence for EVERY criterion. Reason records arbitration of review findings, scope and remaining risks. record_integrated supersedes in-flight work without rerunning the worker. Returned status tells whether integration/checks succeeded.',
    inputSchema: {
      type: 'object', properties: {
        id: { type: 'string' }, expected_version: { type: 'integer' },
        action: { type: 'string', enum: ['accept', 'record_integrated', 'revise', 'review', 'verify', 'cancel'] },
        reason: { type: 'string', description: 'Decision rationale. For review, the concrete question that needs independent inspection.' }, revision: { type: 'string' },
        evidence: { type: 'array', items: { type: 'object', properties: { criterion: { type: 'string' }, evidence: { type: 'string' } }, required: ['criterion', 'evidence'], additionalProperties: false } },
        limitations: { type: 'array', items: { type: 'string' } },
        acceptance: { type: 'array', items: { type: 'string' } }, assignee: { type: 'string', description: 'Named worker for a revision or independent teammate for a review.' }
      }, required: ['id', 'expected_version', 'action', 'reason'], additionalProperties: false
    }
  },
  {
    name: 'update_quality',
    description: 'Lead only. Define/maintain observable product requirements from the mission, recording why changes affect original scope. Track verified, unverified, failing, deferred separately with evidence/reason. Complete only after integrated user-flow verification, resolving task decisions and disclosing unverified/missing work. WSA validates version consistency; YOU judge sufficiency of evidence. No extra user checklist or per-task approval.',
    inputSchema: {
      type: 'object', properties: {
        expected_version: { type: 'integer' }, reason: { type: 'string' }, revision: { type: 'string' }, complete: { type: 'boolean' },
        max_parallel: { type: ['integer', 'null'], minimum: 0, description: 'Optional Lead-selected task concurrency. 0 holds queued work; null uses available capacity. Running work is kept.' },
        criteria: { type: 'array', items: { type: 'object', properties: {
          id: { type: 'string' }, requirement: { type: 'string' }, status: { type: 'string', enum: ['unverified', 'verified', 'failing', 'deferred'] },
          evidence: { type: 'string' }, reason: { type: 'string' }, revision: { type: 'string' }
        }, required: ['id', 'requirement', 'status'], additionalProperties: false } },
        integration: { type: 'array', items: { type: 'string' } }, remaining: { type: 'array', items: { type: 'string' } }, report: { type: 'string' }
      }, required: ['expected_version', 'reason', 'criteria'], additionalProperties: false
    }
  },
  {
    name: 'cancel_tasks',
    description: 'Coordinator only. Cancel queued or running tasks by id or title; running members are interrupted and return to chat. Use all_queued to cancel every queued task.',
    inputSchema: {
      type: 'object', properties: {
        ids: { type: 'array', items: { type: 'string' }, description: 'Task ids or titles.' },
        all_queued: { type: 'boolean' }
      }, additionalProperties: false
    }
  },
  {
    name: 'retry_task',
    description: 'Coordinator only. Retry a failed or cancelled task in its existing worktree. Add a note to clarify the fix; never re-create the task.',
    inputSchema: {
      type: 'object', properties: {
        id: { type: 'string', description: 'Task id or title.' },
        note: { type: 'string', description: 'Appended to the worker spec as a coordinator note for this retry.' }
      }, required: ['id'], additionalProperties: false
    }
  },
  {
    name: 'task_status',
    description: 'Show the swarm\'s tasks (task mode): status, attempts, check and review results, notes.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'list_team',
    description: 'Show the swarm mission, the team roster with live status, and the mission board note.',
    inputSchema: { type: 'object', properties: { includeBriefing: { type: 'boolean', description: 'Return your full mission and role instructions.' } }, additionalProperties: false }
  }
]

/** A text that one answer cannot hold, handed out in parts. It counts as read with the last one: `done` records that. */
interface Parts {
  hub: SwarmHub
  /** Another team, another CLI in the terminal, or a conversation that was cut in between has to begin again. */
  conversation: string
  /** What the text is, and whether a call that names something means it. */
  what: string
  means: (args: Record<string, unknown>) => boolean
  text: string
  at: number
  done: () => void
}

export const swarmToolHandler = (getHub: () => SwarmHub | null, parts = new Map<string, Parts>()): McpToolHandler => async (ctx, paneId, name, args) => {
  if (!SWARM_TOOLS.some((t) => t.name === name)) return null
  const hub = getHub()
  const found = hub?.findMember(paneId)
  if (!found || !hub) return { text: hub?.membershipError(paneId) ?? 'Swarm is still starting. Wait for the team to load and retry.', isError: true }
  const { swarm, member } = found
  hub.acted(paneId)
  const key = `${name} ${paneId}`
  const part = (): { text: string; isError?: boolean } => {
    const p = parts.get(key)
    if (!p || p.hub !== hub || p.conversation !== hub.conversation(swarm.id, member.name)) {
      parts.delete(key)
      return { text: `Nothing is left to show. Call ${name} without more.`, isError: true }
    }
    if (!p.means(args)) return { text: `The rest is of ${p.what}. Call ${name} with more: true alone to get it, or without more to begin with what you name.`, isError: true }
    const from = p.at, end = partEnd(p.text, from), last = end === p.text.length
    if (last) {
      try {
        p.done()
      } catch (error) {
        return { text: 'Read failed. ' + (error instanceof Error ? error.message : String(error)), isError: true }
      }
      parts.delete(key)
    } else p.at = end
    return { text: `[Characters ${from + 1} to ${end} of ${p.text.length} of ${p.what}. ${last ? 'This is the end.' : `It is not complete: call ${name} with more: true for the next part.`}]\n${p.text.slice(from, end)}` }
  }

  switch (name) {
    case 'inspect_task':
    case 'decide_task':
    case 'update_quality': {
      try {
        if (name === 'inspect_task') {
          if (args.more === true) return part()
          const id = typeof args.id === 'string' ? args.id : undefined
          const conversation = hub.conversation(swarm.id, member.name)
          const result = await hub.inspectTask(swarm.id, id, args.integrated === true)
          // The answer goes to the CLI that asked. Another one in its terminal has not seen it.
          if (getHub() !== hub || hub.findMember(paneId)?.member !== member || hub.conversation(swarm.id, member.name) !== conversation)
            throw new Error('Your team or your CLI changed during the inspection. Inspect again.')
          const text = JSON.stringify(inspectionView(result, args.full === true), null, 2)
          const done = (): void => hub.inspected(swarm.id, member.name, result)
          if (Buffer.byteLength(text) > ANSWER_BYTES) {
            parts.set(key, { hub, conversation, text, at: 0, done, what: id ? `task ${id}` : 'product quality',
              means: a => (a.id ?? id) === id && (a.integrated === undefined || (a.integrated === true) === (args.integrated === true)) })
            return part()
          }
          done()
          return { text }
        }
        const result = name === 'decide_task' ? decisionView(await hub.decideTask(swarm.id, member.name, args as unknown as SwarmTaskDecision))
          : (await hub.updateQuality(swarm.id, member.name, args as unknown as SwarmQualityInput)).quality
        return { text: JSON.stringify(result, null, 2) }
      } catch (error) { return { text: error instanceof Error ? error.message : String(error), isError: true } }
    }
    case 'send_message': {
      try {
        const { messages, acknowledgement, duplicates } = hub.sendMany(swarm.id, member.name, args.to, args.cc, String(args.text ?? ''), typeof args.task === 'string' && args.task.trim() ? args.task.trim() : undefined, args.answers)
        const accepted = messages.filter(m => !duplicates.includes(m.seq!))
        const woken = accepted.filter((m) => !m.quiet).map((m) => (m.to === 'all' ? 'every other member' : m.to))
        const informed = accepted.filter((m) => m.quiet).map((m) => m.to)
        const parts = [
          duplicates.length ? 'Already pending ' + duplicates.map(n => '#' + n).join(', ') + '. No duplicate queued.' : '',
          woken.length ? `Accepted for ${woken.join(', ')}${woken.some((n) => n !== 'user') ? '. Delivery waits for an available terminal' : ''}.` : '',
          informed.length ? `Queued as cc for ${informed.join(', ')} with their next message. No reply expected.` : '',
          acknowledgement && informed.length ? 'This only acknowledges, so it was sent as cc and wakes nobody. Do not send acknowledgements: log status on the board.' : ''
        ]
        return { text: parts.filter(Boolean).join(' ') }
      } catch (err) {
        return { text: 'Message refused. ' + (err instanceof Error ? err.message : String(err)), isError: true }
      }
    }

    case 'resolve_messages': {
      try {
        const { recorded, done, open } = hub.resolveMessages(swarm.id, member.name, {
          ids: args.ids as number[], outcome: args.outcome as ResolveInput['outcome'], reason: args.reason as string,
          ...(typeof args.task === 'string' && args.task.trim() ? { task: args.task.trim() } : {})
        })
        const list = (ids: number[]): string => ids.map(n => '#' + n).join(', ')
        return { text: [
          recorded.length ? `${args.outcome ? 'Settled' : 'Sorted'}: ${list(recorded)}.` : 'Nothing new to record.',
          done.length ? `Settled before: ${list(done)}.` : '',
          open.length ? `Still open: ${list(open.slice(0, 100))}${open.length > 100 ? ` and ${open.length - 100} more` : ''}.` : 'Nothing else is open.'
        ].filter(Boolean).join(' ') }
      } catch (err) {
        return { text: err instanceof Error ? err.message : String(err), isError: true }
      }
    }

    case 'create_tasks': {
      try {
        const tasks = hub.createTasks(swarm.id, member.name, args.tasks)
        const lines = tasks.map((t) => `- ${t.id} "${t.title}": ${t.execution === 'lead' ? `keep in ${member.name}'s current session; use record_integrated` : `${t.status} for ${t.assignee ?? 'first free builder/frontend'}`}${t.dependsOn.length ? ` after ${t.dependsOn.join(', ')}` : ''}`)
        return { text: lines.join('\n') }
      } catch (err) {
        return { text: err instanceof Error ? err.message : String(err), isError: true }
      }
    }

    case 'cancel_tasks':
    case 'retry_task': {
      try {
        const coordinator = swarm.members.find((m) => m.role === 'coordinator')
        if (coordinator && coordinator.name !== member.name) throw new Error(`Only the coordinator (${coordinator.name}) manages tasks; send them your proposal instead.`)
        const tasks = hub.tasksOf(swarm.id)
        const find = (id: string) => {
          const task = tasks.find((t) => t.id === id) ?? tasks.find((t) => t.title.toLowerCase() === id.toLowerCase())
          if (!task) throw new Error(`No such task: ${id}`)
          return task
        }
        if (name === 'retry_task') {
          const task = find(String(args.id ?? ''))
          hub.retryTask(swarm.id, task.id, typeof args.note === 'string' ? args.note : undefined)
          return { text: `Queued retry of ${task.id} "${task.title}" in its existing worktree${args.note ? '; coordinator note appended to its spec' : ''}.` }
        }
        if (args.ids !== undefined && !Array.isArray(args.ids)) throw new Error('ids must be a list of task ids or titles.')
        const selected = new Set((args.ids as unknown[] | undefined ?? []).map((id) => find(String(id))))
        if (args.all_queued === true) for (const t of tasks) if (t.status === 'queued') selected.add(t)
        // One that is cancelled already may not be saved yet: naming it again tries once more.
        if (args.all_queued === true) for (const t of tasks) if (hub.unsavedCancel(t.id)) selected.add(t)
        const cancelled = [...selected].filter((t) => ['queued', 'running', 'checking', 'reviewing', 'awaiting_lead', 'failed', 'cancelled'].includes(t.status))
        for (const t of cancelled) hub.cancelTask(swarm.id, t.id)
        return { text: cancelled.length ? `Cancelled:\n${cancelled.map((t) => `${t.id} "${t.title}"`).join('\n')}` : 'No queued or running tasks matched.' }
      } catch (err) {
        return { text: err instanceof Error ? err.message : String(err), isError: true }
      }
    }

    case 'task_status': {
      const tasks = hub.tasksOf(swarm.id)
      if (tasks.length === 0) return { text: 'No tasks yet. The coordinator creates them with create_tasks.' }
      return { text: tasks.map((t) => [
        `- ${t.id} "${t.title}": ${t.status} by ${t.execution === 'lead' ? t.createdBy : t.assignee ?? 'first free builder/frontend'}${t.status === 'queued' && t.dependsOn.some((id) => tasks.find((p) => p.id === id)?.status !== 'done') ? `; waiting on ${t.dependsOn.filter((id) => tasks.find((p) => p.id === id)?.status !== 'done').join(', ')}` : ''}${t.attempts ? ` (attempt ${t.attempts})` : ''}${t.mergedCommit ? ` merged ${t.mergedCommit.slice(0, 7)}` : ''}`,
        t.note ? `  note: ${t.note}` : '',
        t.memoryError ? `  memory handoff failed: ${t.memoryError}` : '',
        t.checkResult && !t.checkResult.passed ? `  checks failed: ${t.checkResult.output.split('\n').slice(-3).join(' | ')}` : '',
        `  version: ${t.version ?? 0}; worker evidence: ${t.evidence?.complete ? 'reported' : 'missing'}; checks: ${t.checkResult ? t.checkResult.passed ? 'passed' : 'failed' : 'not run'}; review: ${t.review?.status ?? 'not run'}; Lead: ${t.accepted ? `accepted snapshot ${t.accepted.revision}` : 'not accepted'}`,
        t.review ? `  review (${t.review.status}, advisory): ${t.review.notes.slice(0, 300)}` : '',
        t.unconfirmedReview ? '  a later review could not be tied to a file version: read it with inspect_task' : ''
      ].filter(Boolean).join('\n')).join('\n') }
    }

    case 'read_messages': {
      const { ids, from, limit } = args
      if (args.more === true) return part()
      if (ids !== undefined && (!Array.isArray(ids) || !ids.length || !ids.every(n => Number.isSafeInteger(n) && n > 0)))
        return { text: 'ids must be a nonempty list of positive message numbers.', isError: true }
      if (from !== undefined && (typeof from !== 'string' || !from.trim())) return { text: 'from must be a sender name.', isError: true }
      if (limit !== undefined && (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 500))
        return { text: 'limit must be an integer between 1 and 500.', isError: true }
      let page: ReturnType<typeof hub.readPage>
      try {
        page = hub.readPage(swarm.id, member.name, { ids, from: from?.trim(), limit })
      } catch (error) {
        return { text: 'Read failed. ' + (error instanceof Error ? error.message : String(error)), isError: true }
      }
      if (!page.messages.length && !page.left.length && !page.long) return { text: 'No messages yet.' }
      const line = (m: SwarmMessage): string => `#${m.seq} [${new Date(m.at).toISOString().slice(11, 19)}] ${m.from} → ${m.to}: ${m.task ? `[${m.task.id} v${m.task.version}] ` : ''}${m.text}`
      const left = page.left.length ? `Not shown for lack of room: ${numbers(page.left)}. Read them with another read_messages (ids).\n\n` : ''
      const { long } = page
      if (!long) return { text: left + page.messages.map(line).join('\n') }
      parts.set(key, { hub, conversation: hub.conversation(swarm.id, member.name), text: line(long), at: 0, what: `message #${long.seq}`,
        means: a => (a.ids === undefined || Array.isArray(a.ids) && a.ids.includes(long.seq)) && (a.from === undefined || String(a.from).trim().toLowerCase() === long.from.toLowerCase()), done: () => hub.received(swarm.id, member.name, long) })
      const first = part()
      return { ...first, text: left + first.text }
    }

    default: {
      if (args.includeBriefing === true) return { text: buildBriefing(swarm, member) }
      const states = hub.memberStates().filter(s => s.swarmId === swarm.id)
      const roster = swarm.members.map((m) => {
        const status = ctx.ptys.status(m.paneId) ?? 'exited'
        const state = states.find(s => s.paneId === m.paneId)
        return `- ${m.name} (${m.role}, ${m.agent})${m.model ? ` [model: ${m.model}]` : ''} — ${status} · ${state?.pending ?? 0} pending · ${state?.checks ?? 0} need a check${m.name === member.name ? ' ← you' : ''}`
      })
      // The full mission is in each member's briefing; repeating it here cost thousands of tokens per call.
      const mission = swarm.mission.length > 400 ? `${swarm.mission.slice(0, 399).trimEnd()}… (full text: your briefing)` : swarm.mission
      return {
        text: `Mission: ${mission}\n\nTeam:\n${roster.join('\n')}\n\nMission board note: ${swarm.boardSlug} (memory_read / memory_append)`
      }
    }
  }
}

export const handleSwarmTool: McpToolHandler = swarmToolHandler(getSwarmHub)

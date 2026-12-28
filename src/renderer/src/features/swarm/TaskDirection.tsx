import { useId, useState } from 'react'
import type { Swarm, SwarmMemberState, SwarmTask } from '@shared/features/swarm'
import { DIRECTIONS, directionMessage, taskControls, type Direction } from './task-monitor'

export function TaskDirection({ task, swarm, members, busy, onSend }: {
  task: SwarmTask
  swarm: Swarm
  members: SwarmMemberState[]
  busy: boolean
  onSend: (text: string) => Promise<boolean>
}): JSX.Element {
  const id = useId()
  const [open, setOpen] = useState(false)
  const [direction, setDirection] = useState<Direction>(task.status === 'awaiting_lead' ? 'assess' : 'context')
  const [note, setNote] = useState('')
  const [assignee, setAssignee] = useState('')
  const [error, setError] = useState('')
  const lead = swarm.members.find((m) => m.role === 'coordinator')
  const leadLeft = members.some((m) => m.swarmId === swarm.id && m.paneId === lead?.paneId && m.activity === 'left')
  const candidates = swarm.members.filter((m) => ['builder', 'frontend'].includes(m.role) && m.name !== task.assignee &&
    !members.some((s) => s.swarmId === swarm.id && s.paneId === m.paneId && s.activity === 'left'))
  const canSend = !!lead && !leadLeft && taskControls(task, swarm).direct

  const submit = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault()
    if (!canSend || busy) return
    try {
      const text = directionMessage(task, direction, note, assignee)
      setError('')
      if (await onSend(text)) { setNote(''); setOpen(false) }
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error))
    }
  }

  return <section className="sw-direction" aria-label={`Lead direction for ${task.title}`}>
    <div className="sw-direction__head">
      <strong>Lead direction</strong>
      <button type="button" className="btn" disabled={!canSend || busy} aria-expanded={open}
        onClick={() => setOpen(!open)}>Request a change</button>
    </div>
    <p className="sw-muted">{swarm.unsaved ? 'Messaging stopped for this session.'
      : swarm.status !== 'running' ? (swarm.interrupted ? 'Resume the swarm to send a request to Lead.' : 'Messaging stopped.')
      : !lead || leadLeft ? 'Lead is unavailable. Check its terminal before sending a request.'
      : task.status === 'merging' ? 'Integration is in progress. Wait for its result before changing this task.'
      : 'Requests go to Lead. The task changes only when Lead applies a decision.'}</p>
    {open && canSend && <form onSubmit={(event) => void submit(event)}>
      <fieldset disabled={busy}>
        <label htmlFor={`${id}-action`}>Request</label>
        <select id={`${id}-action`} className="sw-select" value={direction} onChange={(e) => { setDirection(e.target.value as Direction); setError('') }}>
          {DIRECTIONS.map((d) => <option key={d.id} value={d.id}>{d.label}</option>)}
        </select>
        {direction === 'reassign' && <>
          <label htmlFor={`${id}-member`}>Requested worker</label>
          <select id={`${id}-member`} className="sw-select" required value={assignee} onChange={(e) => setAssignee(e.target.value)}>
            <option value="">Choose a worker</option>
            {candidates.map((m) => <option key={m.paneId} value={m.name}>{m.name}</option>)}
          </select>
          {!candidates.length && <p className="sw-muted">No other worker is available. Ask Lead to choose another strategy instead.</p>}
        </>}
        <label htmlFor={`${id}-note`}>What should Lead change or verify?</label>
        <textarea id={`${id}-note`} className="sw-input" value={note} required maxLength={6000} rows={3}
          placeholder="Describe the requirement, reason for reassignment, or evidence that needs another look."
          onChange={(e) => setNote(e.target.value)} />
        <div className="sw-direction__actions">
          <button type="submit" className="btn btn--primary" disabled={!note.trim() || (direction === 'reassign' && !candidates.some((m) => m.name === assignee))}>
            {busy ? 'Sending…' : `Send request to ${lead?.name ?? 'Lead'}`}
          </button>
          <button type="button" className="btn" onClick={() => setOpen(false)}>Close</button>
        </div>
      </fieldset>
    </form>}
    {error && <p className="sw-error" role="alert">{error}</p>}
  </section>
}

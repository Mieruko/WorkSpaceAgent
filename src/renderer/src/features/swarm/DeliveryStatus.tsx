import { ExternalLink, TriangleAlert } from 'lucide-react'
import { useRef, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import type { Swarm, SwarmMessage } from '@shared/features/swarm'
import { messageStatus, needsCheck, type SwarmDelivery } from '@shared/features/swarm-delivery'
import { openTarget } from '../../navigate'
import { useStore } from '../../store'
import { deliveryGuidance, missionMessages, swarmPaneIndex } from './presentation'
import { useSwarms } from './store'
import { deliveryLabel, deliverySummary } from './chat-groups'

interface Props { swarm: Swarm; message: SwarmMessage }

function CheckActions({ swarm, message, paneId, name, canResend }: Props & { paneId: string; name: string; canResend: boolean }): JSX.Element {
  const [confirm, setConfirm] = useState<'resend' | 'settle'>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const resend = useRef<HTMLButtonElement>(null)
  const settle = useRef<HTMLButtonElement>(null)
  const cancel = (): void => {
    const trigger = confirm === 'resend' ? resend : settle
    setConfirm(undefined)
    setError('')
    requestAnimationFrame(() => trigger.current?.focus())
  }
  const available = useStore(s => swarmPaneIndex(s.workspaces.find(w => w.id === swarm.workspaceId), swarm.id, paneId) >= 0)
  const running = swarm.status === 'running'
  const apply = async (arrived?: boolean): Promise<void> => {
    if (arrived === undefined && !deliveryGuidance(useSwarms.getState().members, swarm.id, paneId, undefined, message.id).canResend) return
    setBusy(true)
    setError('')
    try {
      if (arrived === undefined) await window.api.swarm.resend(swarm.id, message.id, paneId)
      else await window.api.swarm.settle(swarm.id, message.id, paneId, arrived)
      setConfirm(undefined)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally { setBusy(false) }
  }
  return <div role="group" aria-label={'Check delivery to ' + name} className="sw-check"
    onKeyDown={e => { if (e.key === 'Escape' && confirm && !busy) { e.stopPropagation(); cancel() } }}>
    <button type="button" className="btn" disabled={!available} onClick={() => {
      if (!openTarget({ kind: 'pane', workspaceId: swarm.workspaceId, swarmId: swarm.id, paneId })) setError('Terminal unavailable. Check the recovery panel.')
    }}><ExternalLink size={12} aria-hidden="true" /> Open terminal</button>
    {!confirm && <>
      {canResend && <button ref={resend} type="button" className="btn" disabled={!running} onClick={() => setConfirm('resend')}>Resend</button>}
      <button ref={settle} type="button" className="btn" onClick={() => setConfirm('settle')}>Mark resolved</button>
    </>}
    {confirm === 'resend' && <>
      <span role="status">Resend only to {name}? They may receive it twice.</span>
      <button type="button" className="btn btn--primary" disabled={busy || !running} onClick={() => void apply()}>Confirm resend</button>
    </>}
    {confirm === 'settle' && <>
      <span role="status">Did it reach {name}?</span>
      <button type="button" className="btn" disabled={busy} onClick={() => void apply(true)}>Yes, received</button>
      <button type="button" className="btn" disabled={busy} onClick={() => void apply(false)}>No, dismiss</button>
    </>}
    {confirm && <button type="button" autoFocus className="btn" disabled={busy} onClick={cancel}>Cancel</button>}
    {error && <span role="alert" className="sw-error">{error}</span>}
  </div>
}

function QueueReason({ swarm, paneId, quiet }: { swarm: Swarm; paneId: string; quiet?: boolean }): JSX.Element | null {
  const member = useSwarms(s => s.members.find(m => m.swarmId === swarm.id && m.paneId === paneId))
  if (swarm.status !== 'running') return <span> · Swarm stopped</span>
  if (quiet) return <span> · Arrives with the next message</span>
  if (member?.mission) return null
  if (member?.hold) return <span> · {member.hold.text}</span>
  return swarm.members.some(m => m.paneId === paneId && m.role === 'coordinator')
    ? <span> · Waiting for Lead to be ready</span> : null
}

function Recipient({ swarm, message, paneId, delivery, showName }: Props & {
  paneId: string; delivery: SwarmDelivery; showName: boolean
}): JSX.Element {
  const name = swarm.members.find(m => m.paneId === paneId)?.name ?? paneId
  const check = needsCheck(delivery)
  const { reason, canResend, withMission } = useSwarms(useShallow(s => deliveryGuidance(s.members, swarm.id, paneId, delivery.reason, message.id)))
  return <div className="sw-recipient" data-recipient={paneId} data-state={delivery.state} data-mission-included={withMission || undefined}>
    {showName && <strong>{name} · </strong>}
    {check && !withMission && <TriangleAlert size={12} aria-hidden="true" />} {check && withMission ? 'Included with the mission' : deliveryLabel(delivery)}
    {delivery.state === 'queued' && !reason && <QueueReason swarm={swarm} paneId={paneId} quiet={message.quiet} />}
    {check ? <>
      {!withMission && <div className="sw-recipient__reason">{reason || 'Check the terminal to see whether this message arrived.'}</div>}
      {/* Remount to close an open confirmation when a paste arrives. */}
      <CheckActions key={delivery.at + ':' + canResend} canResend={canResend} swarm={swarm} message={message} paneId={paneId} name={name} />
    </> : reason && <div className="sw-recipient__reason">{reason}</div>}
  </div>
}

export function DeliveryStatus({ swarm, message: m }: Props): JSX.Element | null {
  const entries = Object.entries(m.deliveries ?? {})
  const covered = useSwarms(s => s.members.find(member => member.swarmId === swarm.id &&
    missionMessages(member.mission).includes(m.id))?.paneId)
  const stopped = swarm.status === 'stopped'
  if (!entries.length) {
    const status = messageStatus(m)
    if (m.from !== 'user') return m.delivered ? null : <span className="sw-msg__queued">
      {stopped ? 'Not delivered · swarm stopped' : m.quiet ? `cc · arrives with ${m.to}'s next message` : `waiting for ${m.to === 'all' ? 'the team' : m.to} to be idle`}
    </span>
    return <span className={'sw-msg__status sw-msg__status--' + status}>
      {status === 'answered' ? 'Answered' : status === 'processing' ? 'Processing' : status === 'delivered' || m.delivered ? 'Delivered' : stopped ? 'Not delivered · swarm stopped' : 'Queued · waiting for delivery'}
    </span>
  }
  const list = entries.map(([paneId, delivery]) => <Recipient key={paneId} swarm={swarm} message={m} paneId={paneId}
    delivery={delivery} showName={entries.length > 1 || m.to === 'all'} />)
  if (entries.length === 1 && m.to !== 'all') return <div className="sw-delivery">{list}</div>
  const separate = entries.filter(([paneId]) => paneId !== covered).map(([, delivery]) => delivery)
  return <details className="sw-delivery" onToggle={event => {
    const details = event.currentTarget
    const log = details.closest('.sw-convo')
    if (!details.open || !log) return
    const bounds = details.getBoundingClientRect()
    const viewport = log.getBoundingClientRect()
    if (bounds.bottom > viewport.bottom) log.scrollTop += Math.min(bounds.top - viewport.top, bounds.bottom - viewport.bottom + 6)
  }}>
    <summary className={separate.some(needsCheck) ? 'sw-delivery__check' : undefined}>{separate.length ? deliverySummary(separate) : 'Included with the mission'}</summary>
    {list}
  </details>
}

import type { SwarmMemberActivity, SwarmMemberState, SwarmMemberUsage } from '@shared/features/swarm'
import { useSwarms } from './store'
import { fmtTokens, fmtUsd, usageTitle, worstQuota } from './usage-format'
import { memberSignals } from './task-monitor'
import { SignalIcon } from './DeliverySignal'
import './member-status.css'

const LABELS: Record<SwarmMemberActivity, string> = {
  working: 'Working', idle: 'Idle', approval: 'Awaiting approval', left: 'Left swarm'
}

/** Conversation size and estimated cost; a Codex plan near its limit is flagged. */
function MemberUsage({ usage }: { usage: SwarmMemberUsage }): JSX.Element {
  const quota = worstQuota(usage)
  return (
    <span className="sw-member-usage" title={usageTitle(usage)}>
      <span>{fmtTokens(usage.context)} ctx</span>
      {usage.usd !== undefined && <span>{fmtUsd(usage.usd)}</span>}
      {quota && (
        <span className={quota.percent >= 80 ? 'sw-member-usage__warn' : undefined}>
          {quota.label} {Math.round(quota.percent)}%
        </span>
      )}
    </span>
  )
}

/** Both the mission cards and terminal headers render the hub's state, never PTY guesses. */
export function MemberStatus({ state, ready = false, inRoom = false }: { inRoom?: boolean; state?: SwarmMemberState; ready?: boolean }): JSX.Element {
  const swarm = useSwarms(s => state && s.swarms.find(x => x.id === state.swarmId))
  const interrupted = swarm?.interrupted
  const current = useSwarms(s => state?.current?.messageId
    ? s.messages.find(m => m.swarmId === state.swarmId && m.id === state.current?.messageId)?.deliveries?.[state.paneId]
    : undefined)
  const lead = swarm?.members.some(m => m.paneId === state?.paneId && m.role === 'coordinator')
  const mission = state?.mission
  const signals = mission && (inRoom || swarm?.status !== 'running') ? [] : memberSignals(state, !!lead, current)
  const activity = state?.activity ?? (ready ? 'left' : 'loading')
  return (
    <span className="sw-member-status" role="status">
      {signals.map(({ signal, phase, reason }) => <span key={signal} className="sw-member-signal" data-delivery-signal={signal} title={reason}>
        <SignalIcon signal={signal} /> {phase}{mission && <span className="sr-only">. {reason}</span>}
      </span>)}
      {!signals.length && <span className={`sw-member-activity sw-member-activity--${interrupted && activity === 'left' ? 'interrupted' : activity}`}>
        {activity === 'loading' ? 'Loading status…' : interrupted && activity === 'left' ? 'Interrupted' : LABELS[activity]}
      </span>}
      {!!state?.pending && <span className="sw-member-pending" title={`${state.pending} swarm messages waiting for delivery`}>{state.pending} pending</span>}
      {!mission && state?.warning && <span className="sw-member-warning" title={`${state.warning.text}\n${new Date(state.warning.at).toLocaleTimeString()}`}>{state.warning.text}</span>}
      {state?.usage && <MemberUsage usage={state.usage} />}
      {state?.current && <span className="sw-member-current" title={`${state.current.from}: ${state.current.text}`}>{state.current.text}</span>}
    </span>
  )
}

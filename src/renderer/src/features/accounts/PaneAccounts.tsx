import { AccountDialog } from './AccountDialog'
import { useState } from 'react'
import { createPortal } from 'react-dom'
import { ArrowDown, ArrowUp, ArrowRightLeft, X } from 'lucide-react'
import { fallbackPlan, nextFallback, type AgentAccounts } from '@shared/features/accounts'
import { AGENT_PRESETS, type PaneConfig } from '@shared/types'
import { useStore } from '../../store'

interface Props {
  pane: PaneConfig
  workspaceId: string
  workspaceName: string
  index: number
  entry: AgentAccounts
}

export function PaneAccounts({ entry, pane, workspaceId, workspaceName, index }: Props): JSX.Element {
  const [open, setOpen] = useState(false)
  const plan = fallbackPlan(pane.fallback, entry.accounts)
  const { order, automatic } = plan
  const current = entry.accounts.find((a) => a.id === pane.accountId)
  const next = entry.accounts.find((a) => a.id === nextFallback(plan, pane.accountId ?? ''))
  const remaining = entry.accounts.filter((a) => !order.includes(a.id))
  const save = (ids: string[], enabled = automatic): void => {
    const updated = fallbackPlan({ ...plan, order: ids, automatic: enabled }, entry.accounts)
    useStore.getState().setPaneFallback(workspaceId, pane.id, ids.length ? updated : undefined)
  }
  const move = (index: number, offset: number): void => {
    const ids = [...order]
    ids.splice(index + offset, 0, ...ids.splice(index, 1))
    save(ids)
  }

  const label = current?.label ?? 'Account'
  return (
    <>
      <span className="pane__account" title={current?.permissionWarning ?? label}>{label}{current?.permissionWarning && " ⚠"}</span>
      <button type="button" className="pane__backups" data-auto={automatic && !!next}
        aria-haspopup="dialog" aria-expanded={open}
        aria-label={`Backup accounts for pane ${index + 1}`}
        title={`${label} · ${automatic && !next ? 'No backup available' : automatic ? 'Auto-switch and continue' : 'Backup accounts'}${next ? ' → ' + next.label : ''}`}
        onDoubleClick={(e) => e.stopPropagation()} onClick={() => setOpen(true)}>
        <ArrowRightLeft size={13} aria-hidden="true" />
        <span>{automatic ? next ? 'Auto-switch' : 'No backup' : 'Backups'}</span>
      </button>
      {open && createPortal(
        <AccountDialog label="Terminal backup accounts" onClose={() => setOpen(false)}>
          <div className="ac-modal">
            <header className="ac-modal__head">
              <div>
                <h2 className="ac-modal__title">{AGENT_PRESETS[entry.agent].label} · Pane {index + 1} ({workspaceName})</h2>
                <p className="ac-modal__sub">Current account: {label}{next ? ` → ${next.label}` : order.length ? ' · End of list' : ''}</p>
              </div>
              <button autoFocus className="ac-icon-btn" title="Close (Esc)" onClick={() => setOpen(false)}><X size={16} /></button>
            </header>
            <div className="ac-modal__body">
              <section className="ac-backups" aria-label="Backup accounts">
                {current?.permissionWarning && <p className="ac-error">{label} · {current.permissionWarning}</p>}
                {next?.permissionWarning && <p className="ac-error">{next.label} · {next.permissionWarning}</p>}
                <div className="ac-backups__head">
                  <strong>Backup accounts</strong>
                  <label>
                    <input type="checkbox" checked={automatic} disabled={!order.length}
                      onChange={(e) => save(order, e.target.checked)} />
                    Auto-switch and continue
                  </label>
                </div>
                <p className="ac-foot">
                  Only this terminal uses this list. At a usage limit, auto-switch copies the saved session to
                  the first available account from #1 and sends “continue” when ready. Skip the current and limited accounts.
                  Only add trusted sign-ins.
                </p>
                {order.map((id, i) => {
                  const name = entry.accounts.find((a) => a.id === id)?.label
                  return (
                    <div className="ac-backups__row" key={id}>
                      <span>{i + 1}</span>
                      <strong>{name}</strong>
                      {id === pane.accountId ? 'Current' : plan.spent?.includes(id) ? 'Limited' : id === next?.id ? 'Next' : ''}
                      <button className="ac-icon-btn" title={`Move ${name} up`} disabled={!i} onClick={() => move(i, -1)}>
                        <ArrowUp size={14} />
                      </button>
                      <button className="ac-icon-btn" title={`Move ${name} down`} disabled={i === order.length - 1} onClick={() => move(i, 1)}>
                        <ArrowDown size={14} />
                      </button>
                      <button className="ac-icon-btn" title={`Remove ${name} from backups`}
                        onClick={() => save(order.filter((other) => other !== id))}>
                        <X size={14} />
                      </button>
                    </div>
                  )
                })}
                <select className="ac-input" aria-label="Add backup account" disabled={!remaining.length} value=""
                  onChange={(e) => save([...order, e.target.value])}>
                  <option value="" disabled>{remaining.length ? 'Add backup account…' : 'All accounts listed'}</option>
                  {remaining.map((a) => <option key={a.id} value={a.id}>{a.label}{a.permissionWarning ? ' (full access)' : ''}</option>)}
                </select>
                {!!plan.spent?.length && (
                  <button className="ac-btn ac-btn--sm" onClick={() =>
                    useStore.getState().setPaneFallback(workspaceId, pane.id, { order, automatic })}>
                    Clear limited accounts
                  </button>
                )}
              </section>
              <button className="ac-btn" onClick={() => { setOpen(false); useStore.getState().setAccountsOpen(true) }}>
                Manage accounts…
              </button>
            </div>
          </div>
        </AccountDialog>, document.body
      )}
    </>
  )
}

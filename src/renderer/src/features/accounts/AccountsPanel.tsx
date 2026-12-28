import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Check, FolderOpen, LogIn, Pencil, Plus, Trash2, UserRound, X } from 'lucide-react'
import { ACCOUNT_AGENTS, type Account, type AccountAgent, type AgentAccounts } from '@shared/features/accounts'
import { AGENT_PRESETS, MAX_PANES } from '@shared/types'
import { useArrival } from '../../navigate'
import { AccountDialog, useAccountEscape } from './AccountDialog'
import { useStore } from '../../store'
import { useAccounts } from './store'
import { useRowFocus } from './useRowFocus'
import './accounts.css'

/** Manages agent sign-ins and Codex terminal assignment. */
export function AccountsPanel({ onClose }: { onClose: () => void }): JSX.Element {
  const snapshot = useAccounts((s) => s.snapshot)
  const loadError = useAccounts((s) => s.loadError)
  const [agent, setAgent] = useState<AccountAgent>('codex')

  const panel = useRef<HTMLDivElement>(null)
  // Closing gives the focus back to what opened the panel, or to the bell when that was a row of its closed list.
  const opener = useRef(document.activeElement)
  useEffect(() => () => {
    const from = opener.current
    const back = from instanceof HTMLElement && from !== document.body && from.isConnected ? from : document.querySelector<HTMLElement>('.fleet')
    back?.focus({ preventScroll: true })
  }, [])
  const [arrival, setArrival] = useState<{ id: string; provider?: AccountAgent }>()
  const missing = arrival && snapshot && (!arrival.provider || !snapshot[arrival.provider].accounts.some(a => a.id === arrival.id))
  const onRowFocus = useRowFocus('data-account', '.ac-tools button, .ac-add input')
  useArrival('account', target => {
    if (!target.accountId) return true
    if (!snapshot) return false
    const provider = ACCOUNT_AGENTS.find(a => (!('agent' in target) || target.agent === a) &&
      snapshot[a].supported && snapshot[a].accounts.some(row => row.id === target.accountId))
    setArrival({ id: target.accountId, provider })
    if (!provider) return true
    if (provider !== agent) { setAgent(provider); return false }
    const row = panel.current?.querySelector<HTMLElement>(`[data-account="${CSS.escape(target.accountId)}"]`)
    if (!row) return false
    row.scrollIntoView({ block: 'center' })
    row.focus({ preventScroll: true })
    return true
  })

  useEffect(() => { useAccounts.getState().refresh() }, [])

  const entry = snapshot?.[agent]
  return (
    <AccountDialog onClose={onClose} label="Accounts">
      <div ref={panel} className="ac-modal" onFocus={onRowFocus}>
        <header className="ac-modal__head">
          <div>
            <h2 id="ac-title" className="ac-modal__title">Accounts</h2>
            <p className="ac-modal__sub">
              Manage sign-ins for your agent terminals and choose which Codex accounts are assigned automatically.
            </p>
          </div>
          <button className="ac-icon-btn" title="Close (Esc)" onClick={onClose}>
            <X size={16} />
          </button>
        </header>
        <nav className="ac-tabs" role="tablist">
          {ACCOUNT_AGENTS.map((a) => (
            <button
              key={a}
              role="tab"
              aria-selected={a === agent}
              className={`ac-tab${a === agent ? ' ac-tab--active' : ''}`}
              onClick={() => { setArrival(undefined); setAgent(a) }}
            >
              <span className="ac-tab__dot" />
              {AGENT_PRESETS[a].label}
              {snapshot && snapshot[a].supported && <span className="ac-tab__count">{snapshot[a].accounts.length}</span>}
            </button>
          ))}
        </nav>
        <div className="ac-modal__body">
          {missing && <p className="ac-error" role="alert">This account is no longer available.</p>}
          {loadError && <p className="ac-error" role="alert">
            Could not load accounts. {loadError} <button className="ac-btn" onClick={() => void useAccounts.getState().refresh()}>Retry</button>
          </p>}
          {!entry ? !loadError && <p role="status">Loading accounts…</p> : entry.supported ? (
            <AgentSection key={agent} entry={entry} onClose={onClose} />
          ) : (
            <p className="ac-unsupported">{entry.unsupportedReason}</p>
          )}
        </div>
      </div>
    </AccountDialog>
  )
}

// Restore focus in the same commit. A delayed callback can blur a newly opened rename field.
function useReturnButton(open: boolean, cancel?: () => void) {
  const returning = useRef(false)
  useAccountEscape(open && !!cancel, () => {
    returning.current = true
    cancel?.()
  })
  const button = useRef<HTMLButtonElement>(null)
  const previous = useRef(open)
  useLayoutEffect(() => {
    if (previous.current && !open && (returning.current || document.activeElement === document.body)) button.current?.focus()
    returning.current = false
    previous.current = open
  }, [open])
  return button
}

function AgentSection({ entry, onClose }: { entry: AgentAccounts; onClose: () => void }): JSX.Element {
  const [adding, setAdding] = useState(false)
  const closeAdd = (): void => setAdding(false)
  const addButton = useReturnButton(adding, closeAdd)
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const label = AGENT_PRESETS[entry.agent].label
  const workspace = useStore((s) => s.workspaces.find((w) => w.id === s.activeWorkspaceId))
  const workspaces = useStore((s) => s.workspaces)
  const statuses = useStore((s) => s.statuses)
  const used = new Set(workspaces.flatMap((w) => w.panes)
    .filter((pane) => pane.agent === 'codex' && statuses[pane.id] !== 'exited').map((pane) => pane.accountId))
  const available = entry.accounts.filter((account) => account.inRotation && !used.has(account.id))
    .sort((a, b) => Number(b.id === entry.activeId) - Number(a.id === entry.activeId))
  const launchCount = workspace ? Math.min(MAX_PANES - workspace.panes.length, available.length) : 0

  const launch = (): void => {
    if (!workspace || launchCount < 1) return
    const accounts = available.slice(0, launchCount)
    const started = useStore.getState().launchAgents(workspace.id, accounts.map(() => 'codex'), {
      accountIds: accounts.map((account) => account.id)
    })
    if (started) onClose()
  }

  const add = async (): Promise<void> => {
    setBusy(true)
    setError('')
    try {
      await window.api.accounts.add(entry.agent, name)
      setName('')
      closeAdd()
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <ul className="ac-list">
        {entry.accounts.map((a) => (
          <AccountRow key={a.id} account={a} entry={entry} onClose={onClose} />
        ))}
      </ul>
      {adding ? (
        <form
          className="ac-add"
          onSubmit={(e) => {
            e.preventDefault()
            add()
          }}
        >
          <input
            autoFocus
            className="ac-input"
            placeholder={`Name, e.g. Work or ${label} Max`}
            value={name}
            onChange={(e) => setName(e.target.value)}
            aria-label="Account name"
          />
          <button className="ac-btn ac-btn--primary" type="submit" disabled={busy}>
            Add
          </button>
          <button className="ac-btn" type="button" onClick={closeAdd}>
            Cancel
          </button>
        </form>
      ) : (
        <div className="ac-tools">
          <button ref={addButton} className="ac-btn" onClick={() => { setName(''); setError(''); setAdding(true) }}>
            <Plus size={14} /> Add account
          </button>
          {entry.agent === 'codex' && (
            <button className="ac-btn ac-btn--primary" disabled={launchCount < 1} onClick={launch}>
              {launchCount === 1 ? 'Launch 1 account' : launchCount > 1 ? `Launch ${launchCount} accounts` : 'Launch available accounts'}
            </button>
          )}
        </div>
      )}
      {error && <p className="ac-error" role="alert">{error}</p>}
      <p className="ac-foot">
        {entry.agent === 'codex'
          ? 'New Codex panes prefer auto-assigned accounts with the fewest running panes. Routines use the preferred account.'
          : `New ${label} panes and routines start on the active account. Each added account keeps its own sign-in folder.`}
      </p>
    </>
  )
}

function AccountRow({ account, entry, onClose }: { account: Account; entry: AgentAccounts; onClose: () => void }): JSX.Element {
  const workspaceId = useStore((s) => s.activeWorkspaceId)
  const [renaming, setRenaming] = useState(false)
  const [draft, setDraft] = useState(account.label)
  const [confirming, setConfirming] = useState(false)
  const cancelRename = (): void => setRenaming(false)
  const renameButton = useReturnButton(renaming, cancelRename)
  const cancelRemove = (): void => setConfirming(false)
  const removeButton = useReturnButton(confirming, cancelRemove)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const active = entry.activeId === account.id
  const agentLabel = AGENT_PRESETS[entry.agent].label

  const run = async (action: () => Promise<void>): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError('')
    try { await action() } catch (err) { setError((err as Error).message) } finally { setBusy(false) }
  }

  const signIn = async (): Promise<void> => {
    if (!workspaceId) return
    const store = useStore.getState()
    if (!store.launchAgents(workspaceId, [entry.agent], { accountId: account.id })) throw new Error('Close a pane to make room for sign-in.')
    useAccounts.getState().notify(`Sign in to "${account.label}" in the new ${agentLabel} pane`, entry.signInHint)
    onClose()
  }
  const rename = async (): Promise<void> => {
    if (draft.trim() && draft.trim() !== account.label) await window.api.accounts.rename(account.id, draft)
    setRenaming(false)
  }

  return (
    <li tabIndex={-1} data-account={account.id} className={`ac-row${active ? ' ac-row--active' : ''}`}>
      <UserRound size={18} className="ac-row__icon" />
      <div className="ac-row__main">
        {renaming ? (
          <form
            onSubmit={(e) => {
              e.preventDefault()
              void run(rename)
            }}
          >
            <input
              autoFocus
              className="ac-input ac-input--sm"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onBlur={() => void run(rename)}
              aria-label="Rename account"
              onKeyDown={e => {
                if (e.key !== 'Escape') return
                e.preventDefault()
                e.stopPropagation()
                setRenaming(false)
              }}
            />
          </form>
        ) : (
          <div className="ac-row__label">
            {account.label}
            {account.isDefault && <span className="ac-row__tag">your normal sign-in</span>}
          </div>
        )}
        <div className="ac-row__dir" title={account.dir}>
          {account.dir}
        </div>
        {account.permissionWarning && <div className="ac-error">{account.permissionWarning}</div>}
        {entry.agent === 'codex' && (
          <label className="ac-rotation">
            <input type="checkbox" checked={account.inRotation ?? false} disabled={busy}
              aria-label={`Auto-assign ${account.label}`}
              onChange={(event) => {
                const enabled = event.currentTarget.checked
                void run(() => window.api.accounts.setInRotation(account.id, enabled))
              }} />
            Auto-assign
          </label>
        )}
        {error && <div className="ac-error" role="alert">{error}</div>}
      </div>
      {confirming ? (
        <div className="ac-row__confirm">
          <span>Remove it and its sign-in folder?</span>
          <button
            className="ac-btn ac-btn--danger"
            disabled={busy}
            onClick={() => void run(() => window.api.accounts.remove(account.id))}
          >
            Remove
          </button>
          <button autoFocus className="ac-btn" onClick={cancelRemove}>
            Cancel
          </button>
        </div>
      ) : (
        <div className="ac-row__actions">
          <button
            className="ac-icon-btn"
            title={workspaceId ? `Open a ${agentLabel} pane on this account to sign in` : 'Open a workspace first'}
            disabled={!workspaceId || busy}
            aria-label={`Sign in to ${account.label}`}
            onClick={() => void run(signIn)}
          >
            <LogIn size={14} />
          </button>
          {!account.isDefault && (
            <button ref={renameButton} className="ac-icon-btn" title="Rename" onClick={() => { setDraft(account.label); setError(''); setRenaming(true) }}>
              <Pencil size={14} />
            </button>
          )}
          <button className="ac-icon-btn" title="Open folder" onClick={() => window.api.openPath(account.dir)}>
            <FolderOpen size={14} />
          </button>
          {!account.isDefault && (
            <button ref={removeButton} className="ac-icon-btn ac-icon-btn--danger" title="Remove" onClick={() => setConfirming(true)}>
              <Trash2 size={14} />
            </button>
          )}
          {active ? (
            <span className="ac-badge">
              <Check size={12} /> {entry.agent === 'codex' ? 'Preferred' : 'Active'}
            </span>
          ) : (
            <button className="ac-btn ac-btn--sm" disabled={busy} onClick={() => void run(() => window.api.accounts.setActive(entry.agent, account.id))}>
              {entry.agent === 'codex' ? 'Prefer' : 'Use'}
            </button>
          )}
        </div>
      )}
    </li>
  )
}

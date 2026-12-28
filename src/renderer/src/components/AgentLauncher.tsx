import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import {
  AGENT_PRESETS,
  MAX_PANES,
  type AgentAvailability,
  type AgentKind,
  type Workspace
} from '@shared/types'
import { Bookmark, ChevronDown, LayoutGrid, Minus, Plus, X } from 'lucide-react'
import { useStore } from '../store'
import { AgentIcon } from './AgentIcon'
import './launcher.css'

type LauncherProps = { workspace: Workspace; availability: AgentAvailability | null }
const AGENT_KINDS = Object.keys(AGENT_PRESETS) as AgentKind[]

function summarize(agents: AgentKind[]): string {
  return AGENT_KINDS.flatMap((kind) => {
    const count = agents.filter((agent) => agent === kind).length
    return count ? [`${count > 1 ? `${count}× ` : ''}${AGENT_PRESETS[kind].label}`] : []
  }).join(', ')
}

function unavailable(agents: AgentKind[], availability: AgentAvailability | null): string | undefined {
  const missing = AGENT_KINDS.filter((kind) => agents.includes(kind) && availability?.[kind] === false)
  return missing.length ? `${missing.map((kind) => AGENT_PRESETS[kind].label).join(', ')} (not installed)` : undefined
}

// Shared so a notice survives LaunchPad unmounting when its first agents start.
let launchNotice: { workspaceId: string; text: string } | null = null
let noticeTimer: ReturnType<typeof setTimeout> | undefined
const noticeListeners = new Set<() => void>()
const subscribeNotice = (listener: () => void): (() => void) => {
  noticeListeners.add(listener)
  return () => { noticeListeners.delete(listener) }
}
const readNotice = (): typeof launchNotice => launchNotice

function useLauncher(workspace: Workspace, availability: AgentAvailability | null) {
  const launchAgents = useStore((state) => state.launchAgents)
  const notice = useSyncExternalStore(subscribeNotice, readNotice, readNotice)
  const full = workspace.panes.length >= MAX_PANES

  function launch(agents: AgentKind[]): void {
    if (full || !agents.length || unavailable(agents, availability)) return
    const started = launchAgents(workspace.id, agents)
    clearTimeout(noticeTimer)
    launchNotice = started < agents.length
      ? { workspaceId: workspace.id, text: `Only ${started} started (${MAX_PANES} max)` }
      : null
    noticeListeners.forEach((listener) => listener())
    if (launchNotice) {
      noticeTimer = setTimeout(() => {
        launchNotice = null
        noticeListeners.forEach((listener) => listener())
      }, 3000)
    }
  }

  return { full, launch, note: notice?.workspaceId === workspace.id ? notice.text : '' }
}

function AgentDot({ kind }: { kind: AgentKind }) {
  return <AgentIcon kind={kind} size="dot" />
}

export function AgentToolbar({ workspace, availability }: LauncherProps) {
  const lastAgent = useStore((state) => state.lastAgent)
  const launchPresets = useStore((state) => state.launchPresets)
  const saveLaunchPreset = useStore((state) => state.saveLaunchPreset)
  const deleteLaunchPreset = useStore((state) => state.deleteLaunchPreset)
  const tidy = useStore((state) => state.tidy)
  const { full, launch, note } = useLauncher(workspace, availability)
  const [menu, setMenu] = useState<'agents' | 'presets' | null>(null)
  const [saving, setSaving] = useState(false)
  const [name, setName] = useState('')
  const agentsRef = useRef<HTMLDivElement>(null)
  const presetsRef = useRef<HTMLDivElement>(null)
  const agentTriggerRef = useRef<HTMLButtonElement>(null)
  const presetTriggerRef = useRef<HTMLButtonElement>(null)
  const saveTrigger = useRef<HTMLButtonElement>(null)
  const menuId = useId()

  useEffect(() => {
    setMenu(null)
    setSaving(false)
    setName('')
  }, [workspace.id])

  useEffect(() => {
    if (!menu) return
    const container = menu === 'agents' ? agentsRef.current : presetsRef.current
    container?.querySelector<HTMLElement>('[role="dialog"] button:not(:disabled)')?.focus()
    const closeOnOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !container?.contains(event.target)) setMenu(null)
    }
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229) return
      event.preventDefault()
      event.stopPropagation()
      if (container?.querySelector('.la-save-form')) {
        setSaving(false)
        requestAnimationFrame(() => saveTrigger.current?.focus())
        return
      }
      setMenu(null)
      ;(menu === 'agents' ? agentTriggerRef : presetTriggerRef).current?.focus()
    }
    document.addEventListener('pointerdown', closeOnOutside)
    document.addEventListener('keydown', closeOnEscape, true)
    return () => {
      document.removeEventListener('pointerdown', closeOnOutside)
      document.removeEventListener('keydown', closeOnEscape, true)
    }
  }, [menu])

  function toggleMenu(next: 'agents' | 'presets'): void {
    setMenu(menu === next ? null : next)
    setSaving(false)
    setName('')
  }

  function launchAndClose(agents: AgentKind[]): void {
    launch(agents)
    setMenu(null)
  }

  const lastUnavailable = availability?.[lastAgent] === false
  return (
    <div className="la-toolbar" aria-label="Agent controls">
      <div className="la-menu-anchor" ref={agentsRef}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) setMenu((current) => current === 'agents' ? null : current)
        }}>
        <div className="la-split">
          <button type="button" className="la-button la-new" disabled={full || lastUnavailable}
            title={full ? `${MAX_PANES} agents maximum` : `Launch ${AGENT_PRESETS[lastAgent].label}${lastUnavailable ? ' (not installed)' : ''}`}
            onClick={() => launchAndClose([lastAgent])}><Plus size={14} />New agent</button>
          <button type="button" className="la-button la-caret" ref={agentTriggerRef}
            aria-label="Choose agent to launch" aria-haspopup="dialog" aria-expanded={menu === 'agents'}
            aria-controls={menu === 'agents' ? `${menuId}-agents` : undefined}
            disabled={full} onClick={() => toggleMenu('agents')}><ChevronDown size={14} /></button>
        </div>
        {menu === 'agents' && (
          <div className="la-menu" role="dialog" aria-label="Choose agent" id={`${menuId}-agents`}>
            {AGENT_KINDS.map((kind) => (
              <button type="button" className="la-menu-item" key={kind}
                disabled={full || availability?.[kind] === false} onClick={() => launchAndClose([kind])}>
                <AgentDot kind={kind} />
                <span>{AGENT_PRESETS[kind].label}</span>
                {availability?.[kind] === false && <span className="la-muted">(not installed)</span>}
              </button>
            ))}
          </div>
        )}
      </div>
      <div className="la-quick" aria-label="Quick launch">
        {AGENT_KINDS.filter((kind) => kind !== 'shell' && availability?.[kind] === true).map((kind) => (
          <button type="button" className="la-button la-chip" key={kind} disabled={full}
            title={`Launch ${AGENT_PRESETS[kind].label}`} onClick={() => launchAndClose([kind])}>
            <AgentIcon kind={kind} size="sm" />{AGENT_PRESETS[kind].label}
          </button>
        ))}
      </div>
      <div className="la-menu-anchor" ref={presetsRef}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) setMenu((current) => current === 'presets' ? null : current)
        }}>
        <button type="button" className="la-button" ref={presetTriggerRef}
          aria-haspopup="dialog" aria-expanded={menu === 'presets'}
          aria-controls={menu === 'presets' ? `${menuId}-presets` : undefined}
          onClick={() => toggleMenu('presets')}><Bookmark size={13} />Presets<ChevronDown size={13} /></button>
        {menu === 'presets' && (
          <div className="la-menu la-presets-menu" role="dialog" aria-label="Launch presets" id={`${menuId}-presets`}>
            <div className="la-preset-list">
              {launchPresets.length === 0 && <p className="la-menu-empty">No saved presets yet.</p>}
              {launchPresets.map((preset) => {
                const missing = unavailable(preset.agents, availability)
                return (
                  <div className="la-preset-row" key={preset.id}>
                    <button type="button" className="la-menu-item la-preset-launch"
                      disabled={full || !preset.agents.length || !!missing}
                      title={missing ?? summarize(preset.agents)}
                      onClick={() => launchAndClose(preset.agents)}>
                      <span className="la-preset-name">{preset.name}</span>
                      <span className="la-summary">{summarize(preset.agents)}</span>
                      {missing && <span className="la-summary">{missing}</span>}
                    </button>
                    <button type="button" className="la-delete" aria-label={`Delete preset ${preset.name}`}
                      title="Delete preset" onClick={() => {
                        if (window.confirm(`Delete preset “${preset.name}”?`)) deleteLaunchPreset(preset.id)
                      }}><X size={13} /></button>
                  </div>
                )
              })}
            </div>
            <div className="la-save">
              {saving ? (
                <form className="la-save-form" onSubmit={(event) => {
                  event.preventDefault()
                  if (!name.trim() || !workspace.panes.length) return
                  saveLaunchPreset(name.trim(), workspace.panes.map((pane) => pane.agent))
                  setSaving(false)
                  setName('')
                  setMenu(null)
                  presetTriggerRef.current?.focus()
                }}>
                  <label className="la-input-label" htmlFor={`${menuId}-name`}>Preset name</label>
                  <div className="la-input-row">
                    <input className="la-input" id={`${menuId}-name`} autoFocus
                      placeholder="e.g. Review team" value={name} onChange={(event) => setName(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter' && event.nativeEvent.isComposing) event.preventDefault()
                      }} />
                    <button type="submit" className="la-button" disabled={!name.trim() || !workspace.panes.length}>Save</button>
                  </div>
                </form>
              ) : (
                <button ref={saveTrigger} type="button" className="la-menu-item" disabled={!workspace.panes.length}
                  onClick={() => setSaving(true)}>Save current agents as preset…</button>
              )}
            </div>
          </div>
        )}
      </div>
      <div className="la-toolbar-right">
        <span className="la-counter" title="Running agent panes">{workspace.panes.length} / {MAX_PANES}</span>
        <button type="button" className={`la-button la-tidy${workspace.autoArrange ? '' : ' la-tidy-active'}`}
          aria-label={workspace.autoArrange ? 'Auto-arranged. Re-tile agents' : 'Tidy'} title="Re-tile all agents into a balanced grid" onClick={() => tidy(workspace.id)}>
          <LayoutGrid size={13} /><span>{workspace.autoArrange ? 'Auto-arranged' : 'Tidy'}</span>
        </button>
      </div>
      <div className="la-notice" role="status" aria-live="polite">{note}</div>
    </div>
  )
}

export function LaunchPad({ workspace, availability }: LauncherProps) {
  const launchPresets = useStore((state) => state.launchPresets)
  const { full, launch, note } = useLauncher(workspace, availability)
  const [counts, setCounts] = useState<Partial<Record<AgentKind, number>>>(() => ({
    [AGENT_KINDS.find((kind) => availability?.[kind]) ?? 'shell']: 1
  }))
  const titleId = useId()
  const agents = AGENT_KINDS.flatMap((kind) =>
    availability?.[kind] === false ? [] : Array<AgentKind>(counts[kind] ?? 0).fill(kind)
  )

  function step(kind: AgentKind, delta: number): void {
    setCounts((current) => ({ ...current, [kind]: Math.max(0, Math.min(6, (current[kind] ?? 0) + delta)) }))
  }

  return (
    <section className="la-pad" aria-labelledby={titleId}>
      <div className="la-pad-content">
        <h1 className="la-title" id={titleId}>Launch agents into {workspace.name}</h1>
        <p className="la-path" title={workspace.path}>{workspace.path}</p>
        <p className="la-lede">Choose up to {MAX_PANES} panes. Use Shell for any other CLI. Refresh CLIs below after installing a tool.</p>
        <div className="la-agent-cards">
          {AGENT_KINDS.map((kind) => {
            const missing = availability?.[kind] === false
            const count = missing ? 0 : counts[kind] ?? 0
            const { command, alternateCommand } = AGENT_PRESETS[kind]
            const executable = alternateCommand ? `${command} / ${alternateCommand}` : command
            return (
              <div className={`la-agent-card${missing ? ' la-agent-card-disabled' : ''}${count > 0 ? ' la-agent-card-on' : ''}`} key={kind}
                style={{ '--agent-color': AGENT_PRESETS[kind].color } as React.CSSProperties}>
                <div className="la-card-label"><AgentIcon kind={kind} size="lg" />{AGENT_PRESETS[kind].label}</div>
                <div className="la-card-hint">{missing ? `Missing · ${executable}` : executable || 'System default'}</div>
                <div className="la-stepper" role="group" aria-label={`${AGENT_PRESETS[kind].label} count`}>
                  <button type="button" className="la-step" aria-label={`Fewer ${AGENT_PRESETS[kind].label} agents`}
                    disabled={full || missing || count === 0} onClick={() => step(kind, -1)}><Minus size={14} /></button>
                  <output className="la-count" aria-live="polite" aria-label={`${AGENT_PRESETS[kind].label} agents`}>{count}</output>
                  <button type="button" className="la-step" aria-label={`More ${AGENT_PRESETS[kind].label} agents`}
                    disabled={full || missing || count === 6 || agents.length >= MAX_PANES} onClick={() => step(kind, 1)}><Plus size={14} /></button>
                </div>
              </div>
            )
          })}
        </div>
        <button type="button" className="la-button la-launch" disabled={full || agents.length === 0 || agents.length > MAX_PANES}
          onClick={() => launch(agents)}>Launch {agents.length} {agents.length === 1 ? 'agent' : 'agents'}</button>
        <div className="la-pad-notice" role="status" aria-live="polite">{agents.length > MAX_PANES ? `Reduce the selection to ${MAX_PANES} agents.` : note}</div>
        {launchPresets.length > 0 && (
          <div className="la-saved">
            <h2 className="la-saved-title">Or launch a preset</h2>
            <div className="la-preset-cards">
              {launchPresets.map((preset) => {
                const missing = unavailable(preset.agents, availability)
                return (
                  <button type="button" className="la-preset-card" key={preset.id}
                    disabled={full || !preset.agents.length || !!missing}
                    title={missing ?? summarize(preset.agents)} onClick={() => launch(preset.agents)}>
                    <span className="la-preset-dots" aria-hidden="true">
                      {preset.agents.map((agent, i) => <AgentIcon key={i} kind={agent} size="dot" />)}
                    </span>
                    <span className="la-preset-name">{preset.name}</span>
                    <span className="la-summary">{summarize(preset.agents)}</span>
                    {missing && <span className="la-summary">{missing}</span>}
                  </button>
                )
              })}
            </div>
          </div>
        )}
      </div>
    </section>
  )
}

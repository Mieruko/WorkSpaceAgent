import { ArrowRight, Plus, RefreshCw, Rocket, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import { AGENT_PRESETS, DEFAULT_AGENT_MODELS, MAX_PANES, isReasoningEffort, type AgentAvailability, type AgentModelCatalog, type Workspace } from '@shared/types'
import { reconcileSwarmModel, selectedSwarmModel, SWARM_PRESETS, SWARM_ROLES, type SwarmAgent, type SwarmDraftMember, type SwarmMember, type SwarmRole } from '@shared/features/swarm'
import { AgentIcon, SWARM_AGENT_COLORS } from '../../components/AgentIcon'
import { useStore } from '../../store'
import { useAccounts } from '../accounts/store'
import { roleIcon, roleLabel } from './roles'
import { stopSwarm, useSwarms } from './store'
import { useDraft } from './drafts'

interface Row extends SwarmDraftMember {
  key: string
}

let rowSeq = 0
const toRows = (members: Array<Pick<SwarmMember, 'name' | 'role' | 'agent'>>): Row[] =>
  members.map((m) => ({ ...m, model: DEFAULT_AGENT_MODELS[m.agent], key: `r${rowSeq++}` }))

/** Each preset's team as the user last left it (names, roles, agents, models), else the preset's own. */
function initialTeams(): Record<string, Row[]> {
  const saved = useStore.getState().swarmTeams ?? {}
  return Object.fromEntries(SWARM_PRESETS.map((p) => {
    const draft = saved[p.id]
    return [p.id, draft?.length ? draft.map((m) => ({ ...m, key: `r${rowSeq++}` })) : toRows(p.members)]
  }))
}

const initialPreset = (): string => {
  const saved = useStore.getState().swarmPreset
  return SWARM_PRESETS.some((p) => p.id === saved) ? saved! : SWARM_PRESETS[0].id
}

const AGENTS: Array<{ agent: SwarmAgent; label: string }> = [
  { agent: 'claude', label: 'Claude' },
  { agent: 'codex', label: 'Codex' },
  { agent: 'antigravity', label: 'Antigravity' }
]

const SPARE_NAMES = ['Forge', 'Echo', 'Orbit', 'Quill', 'Vega', 'Pike', 'Sable', 'Juno']

const EXAMPLES = ['Add dark mode to the settings page, with tests', 'Find and fix the flaky tests in CI', 'Write API docs for every public endpoint']

/** Mission and team. Launching opens one Code-grid pane per member and gives the Lead the mission. */
export function LaunchPanel({
  workspace,
  availability,
  onLaunched,
  onCancel
}: {
  workspace: Workspace
  availability: AgentAvailability | null
  onLaunched: (swarmId: string) => void
  onCancel?: () => void
}): JSX.Element {
  // The typed mission survives switching away from this form (it unmounts) and restarts.
  const [mission, setMission] = useDraft(`mission:${workspace.id}`)
  const [teams, setTeams] = useState<Record<string, Row[]>>(initialTeams)
  const [preset, setPreset] = useState(initialPreset)
  // Every edit to the teams is saved, so the form opens as it was left, after a restart too.
  useEffect(() => {
    const draft = Object.fromEntries(Object.entries(teams).map(([id, rs]) => [id, rs.map(({ key: _key, ...member }) => member)]))
    useStore.getState().setSwarmDraft(draft, preset)
  }, [teams, preset])
  const rows = teams[preset]
  const accounts = useAccounts((s) => s.snapshot)
  const setRows = (update: (current: Row[]) => Row[]): void => {
    setTeams((current) => ({ ...current, [preset]: update(current[preset]) }))
  }
  const [tried, setTried] = useState(false)
  /** Optional spending limit in USD (API prices); empty means none. */
  const [budget, setBudget] = useDraft(`budget:${workspace.id}`)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [catalogs, setCatalogs] = useState<Partial<Record<SwarmAgent, AgentModelCatalog>>>({})
  const [refresh, setRefresh] = useState(0)
  const claudeAvailable = availability?.claude
  const codexAvailable = availability?.codex
  const antigravityAvailable = availability?.antigravity

  useEffect(() => {
    let cancelled = false
    setCatalogs({})
    for (const { agent } of AGENTS) {
      if ({ claude: claudeAvailable, codex: codexAvailable, antigravity: antigravityAvailable }[agent] === false) {
        setCatalogs((current) => ({ ...current, [agent]: { models: [], error: 'Agent is not installed.' } }))
        continue
      }
      window.api.agentModels(agent, workspace.path).catch(() => ({ models: [], error: 'Could not load models. Refresh to try again.' })).then((catalog) => {
        if (cancelled) return
        setCatalogs((current) => ({ ...current, [agent]: catalog }))
        // A failed lookup says nothing about which models exist, so it must not clear a saved choice.
        if (catalog.error) return
        // A saved model may have been removed from the CLI's catalog.
        setTeams((current) => Object.fromEntries(Object.entries(current).map(([id, members]) => [
          id, members.map((r) => r.agent === agent ? reconcileSwarmModel(r, catalog) : r)
        ])))
      })
    }
    return () => { cancelled = true }
  }, [workspace.path, claudeAvailable, codexAvailable, antigravityAvailable, refresh])

  const defaultModel = (agent: SwarmAgent): string => {
    const saved = DEFAULT_AGENT_MODELS[agent]
    return !catalogs[agent] || catalogs[agent]?.models.some((m) => m.id === saved) ? saved : ''
  }

  const room = Math.max(MAX_PANES - workspace.panes.length, 0)
  const names = rows.map((r) => r.name.trim())
  const problems: string[] = []
  if (!mission.trim()) problems.push('Describe the mission.')
  const budgetUsd = budget.trim() === '' ? undefined : Number(budget)
  if (budgetUsd !== undefined && (!Number.isFinite(budgetUsd) || budgetUsd <= 0)) problems.push('The budget must be a positive number of dollars, or empty for no limit.')
  if (rows.filter((r) => r.role === 'coordinator').length !== 1) problems.push('The team needs exactly one Lead.')
  if (rows.some((r) => !catalogs[r.agent])) problems.push('Wait for the model lists to load.')
  if (names.some((n) => !n)) problems.push('Every member needs a name.')
  else if (new Set(names.map((n) => n.toLowerCase())).size !== names.length) problems.push('Member names must be unique.')
  for (const r of rows) {
    if (r.accountId && !accounts?.[r.agent].accounts.some((a) => a.id === r.accountId))
      problems.push(`Choose an available account for ${r.name.trim() || 'this member'}.`)
  }
  const missing = AGENTS.filter((a) => availability?.[a.agent] === false && rows.some((r) => r.agent === a.agent))
  for (const a of missing) problems.push(`${AGENT_PRESETS[a.agent].label} is not installed; pick another agent for ${rows.filter((r) => r.agent === a.agent).map((r) => r.name.trim() || 'that member').join(', ')}.`)
  // Agents that are not installed are left out, unless a preset already put one on the team.
  const offered = AGENTS.filter((a) => availability?.[a.agent] !== false || missing.includes(a))
  const overflow = rows.length > room
  if (overflow) problems.push(`Only ${room} free ${room === 1 ? 'pane' : 'panes'} left in this workspace. Close some panes or remove members.`)

  const counts = AGENTS.map((a) => ({ ...a, n: rows.filter((r) => r.agent === a.agent).length })).filter((a) => a.n > 0)

  const patch = (key: string, p: Partial<Row>): void => {
    setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...p } : r)))
  }

  const addMember = (): void => {
    const taken = new Set(names.map((n) => n.toLowerCase()))
    const name = SPARE_NAMES.find((n) => !taken.has(n.toLowerCase())) ?? ''
    setRows((rs) => [...rs, ...toRows([{ name, role: 'builder', agent: 'claude' }]).map((r) => ({ ...r, model: defaultModel(r.agent) }))])
  }

  const launch = async (): Promise<void> => {
    setTried(true)
    if (problems.length || busy) return
    setBusy(true)
    setError('')
    const members: SwarmMember[] = rows.map((row) => ({
      paneId: crypto.randomUUID(), name: row.name.trim(), role: row.role, agent: row.agent,
      model: row.model.trim(), modelLabel: catalogs[row.agent]?.models.find((m) => m.id === row.model)?.label,
      reasoningEffort: row.reasoningEffort, speed: row.speed
    }))
    try {
      const swarm = await window.api.swarm.start({
        workspaceId: workspace.id, root: workspace.path, mission: mission.trim(), members,
        ...(budgetUsd ? { budget: { usd: budgetUsd } } : {})
      })
      const panes = members.map((member, index) => ({
        id: member.paneId, agent: member.agent, model: member.model, accountId: rows[index].accountId,
        swarmId: swarm.id, label: member.name, role: member.role, reasoningEffort: member.reasoningEffort, speed: member.speed
      }))
      if (!useStore.getState().launchPanes(workspace.id, panes)) {
        await stopSwarm(swarm)
        if (useSwarms.getState().swarms.find(s => s.id === swarm.id)?.unsaved) {
          onLaunched(swarm.id)
          return
        }
        throw new Error('Could not open the team terminals. Check the available pane slots.')
      }
      setMission('')
      setBudget('')
      onLaunched(swarm.id)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      // launchAgents switches to the terminal grid; the swarm's own view is where its story is told.
      useStore.getState().setView('swarm')
      setBusy(false)
    }
  }

  const shown = tried ? problems : overflow ? problems.filter((p) => p.startsWith('Only')) : []

  return (
    <form
      className="sw-launch"
      onSubmit={(e) => {
        e.preventDefault()
        void launch()
      }}
    >
      <header className="sw-launch__head">
        <div>
          <h1 className="sw-title">Launch a swarm</h1>
          <p className="sw-lede">Give the goal and constraints. Lead owns the work and calls teammates for independent assignments or review.</p>
        </div>
        {onCancel && (
          <button type="button" className="icon-btn" title="Cancel" aria-label="Cancel" onClick={onCancel}>
            <X size={16} aria-hidden="true" />
          </button>
        )}
      </header>

      <ol className="sw-flow" aria-label="How a swarm works">
        <li>
            <span>1</span>Lead defines outcomes and chooses how to work
        </li>
        <li>
            <span>2</span>The team provides results, checks and review evidence
        </li>
        <li>
            <span>3</span>Lead verifies the product and reports what remains
        </li>
      </ol>

      <section className="sw-step">
        <label className="sw-step__label" htmlFor="sw-mission">
          Mission
        </label>
        <textarea id="sw-mission" className="sw-mission" value={mission} rows={3} placeholder="What should the team get done?" onChange={(e) => setMission(e.target.value)} />
        {!mission && (
          <div className="sw-examples">
            {EXAMPLES.map((ex) => (
              <button key={ex} type="button" className="sw-example" onClick={() => setMission(ex)}>
                {ex}
              </button>
            ))}
          </div>
        )}
      </section>

      <section className="sw-step">
        <span className="sw-step__label">Team</span>
        <div className="sw-presets" role="group" aria-label="Team presets">
          {SWARM_PRESETS.map((p) => (
            <button
              key={p.id}
              type="button"
              className="sw-preset"
              aria-pressed={preset === p.id}
              onClick={() => setPreset(p.id)}
            >
              <span className="sw-preset__head">
                <span className="sw-preset__label">{p.label}</span>
                <span className="sw-preset__count">{teams[p.id].length} agents</span>
              </span>
              <span className="sw-preset__team" aria-hidden="true">
                {teams[p.id].map((m) => {
                  const MateRole = roleIcon(m.role)
                  return (
                    <span key={m.key} className="sw-preset__mate" title={`${m.name || 'Unnamed'} · ${roleLabel(m.role)} · ${AGENT_PRESETS[m.agent].label}`}>
                      <span className="sw-preset__tile">
                        <AgentIcon kind={m.agent} size="lg" />
                        <span className={`sw-preset__badge${m.role === 'coordinator' ? ' sw-preset__badge--lead' : ''}`}>
                          <MateRole size={9} strokeWidth={2.6} />
                        </span>
                      </span>
                      <span className="sw-preset__name">{m.name || '—'}</span>
                    </span>
                  )
                })}
              </span>
            </button>
          ))}
        </div>

        <div className="sw-members__head">
          <span />
          <span aria-hidden="true">Name</span>
          <span aria-hidden="true">Role</span>
          <span aria-hidden="true">Agent</span>
          <span className="sw-members__model-head">
            <span aria-hidden="true">Model</span>
            <button
              type="button"
              className={`sw-refresh${AGENTS.some(({ agent }) => !catalogs[agent]) ? ' sw-refresh--loading' : ''}`}
              title="Reload model lists from the installed CLIs"
              aria-label="Refresh models"
              disabled={busy || AGENTS.some(({ agent }) => !catalogs[agent])}
              onClick={() => setRefresh((n) => n + 1)}
            >
              <RefreshCw size={11} aria-hidden="true" />
            </button>
          </span>
          <span aria-hidden="true">Account</span>
          <span />
        </div>
        <ul className="sw-members">
          {rows.map((r, i) => {
            const RoleIcon = roleIcon(r.role)
            const who = r.name || `member ${i + 1}`
            const catalog = catalogs[r.agent]
            const models = catalog?.models ?? []
            const selectedModel = selectedSwarmModel(r.model, catalog)
            const efforts = selectedModel?.reasoningEfforts ?? (r.reasoningEffort ? [r.reasoningEffort] : [])
            const fastAvailable = selectedModel?.supportsFastMode === true
            const canPickSpeed = r.agent !== 'antigravity' && (!!selectedModel || !!r.speed)
            const note = catalog?.error ?? ''
            const entry = accounts?.[r.agent]
            return (
              <li key={r.key} className="sw-member">
                <span className={`sw-member__role${r.role === 'coordinator' ? ' sw-member__role--lead' : ''}`} title={SWARM_ROLES.find((x) => x.role === r.role)?.description}>
                  <RoleIcon size={14} aria-hidden="true" />
                </span>
                <input className="sw-input sw-member__name" value={r.name} maxLength={24} placeholder="Name" aria-label={`Name of member ${i + 1}`} onChange={(e) => patch(r.key, { name: e.target.value })} />
                <select className="sw-input sw-select sw-member__rolesel" value={r.role} aria-label={`Role of ${who}`} onChange={(e) => patch(r.key, { role: e.target.value as SwarmRole })}>
                  {SWARM_ROLES.map((x) => (
                    <option key={x.role} value={x.role}>
                      {x.label}
                    </option>
                  ))}
                </select>
                <div className="sw-agent" role="radiogroup" aria-label={`Agent for ${who}`}>
                  {offered.map(({ agent, label }) => (
                    <button key={agent} type="button" role="radio" aria-checked={r.agent === agent} aria-label={label} title={label} className="sw-agent__opt" data-agent={agent} style={{ '--agent-color': SWARM_AGENT_COLORS[agent] } as React.CSSProperties} onClick={() => {
                      if (agent !== r.agent) patch(r.key, { agent, model: defaultModel(agent), accountId: undefined, reasoningEffort: undefined, speed: undefined })
                    }}>
                      <AgentIcon kind={agent} size="sm" />
                      {r.agent === agent && <span className="sw-agent__label">{label}</span>}
                    </button>
                  ))}
                </div>
                <select
                  className="sw-input sw-select sw-member__model"
                  aria-label={`Model for ${who}`}
                  aria-describedby={note ? `sw-model-note-${r.key}` : undefined}
                  title={selectedModel?.description || (catalog && !catalog.error ? `${models.length} models from ${AGENT_PRESETS[r.agent].label}` : undefined)}
                  disabled={busy || !catalog}
                  value={r.model}
                  onChange={(e) => patch(r.key, reconcileSwarmModel({ ...r, model: e.target.value }, catalog))}
                >
                  <option value="">{catalog ? 'Agent default' : 'Loading…'}</option>
                  {r.model && !models.some((m) => m.id === r.model) && <option value={r.model}>{r.model}</option>}
                  {models.map((model) => <option key={model.id} value={model.id}>{model.label}</option>)}
                </select>
                <select className="sw-input sw-select sw-member__account" aria-label={`Account for ${who}`}
                  value={r.accountId ?? ''} disabled={busy || !entry?.supported}
                  onChange={(e) => patch(r.key, { accountId: e.target.value || undefined })}>
                  <option value="">{!entry ? 'Loading…' : r.agent === 'codex' ? 'Auto-assign' : 'Active sign-in'}</option>
                  {r.accountId && !entry?.accounts.some((a) => a.id === r.accountId) && <option value={r.accountId}>Account unavailable</option>}
                  {entry?.supported && entry.accounts.map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}
                </select>
                <div className="sw-member__preferences">
                  <label>
                    <span>Reasoning effort</span>
                    <select className="sw-input sw-select" aria-label={`Reasoning effort for ${who}`}
                      value={r.reasoningEffort ?? ''} disabled={busy || !catalog || !efforts.length}
                      onChange={(e) => patch(r.key, { reasoningEffort: isReasoningEffort(e.target.value) ? e.target.value : undefined })}>
                      <option value="">{!catalog ? 'Loading…' : efforts.length ? 'CLI default' : catalog.error ? 'Unavailable' : selectedModel ? 'Fixed by model' : 'Select a model'}</option>
                      {efforts.map((effort) => <option key={effort} value={effort}>{effort === 'xhigh' ? 'Extra high' : effort[0].toUpperCase() + effort.slice(1)}</option>)}
                    </select>
                  </label>
                  <label>
                    <span>Speed</span>
                    <select className="sw-input sw-select" aria-label={`Speed for ${who}`}
                      value={r.speed ?? ''} disabled={busy || !catalog || !canPickSpeed}
                      onChange={(e) => patch(r.key, { speed: e.target.value === 'fast' || e.target.value === 'normal' ? e.target.value : undefined })}>
                      <option value="">{!catalog ? 'Loading…' : canPickSpeed ? 'CLI default' : r.agent === 'antigravity' ? 'Normal' : catalog.error ? 'Unavailable' : 'Select a model'}</option>
                      {canPickSpeed && <option value="normal">Normal</option>}
                      {(fastAvailable || r.speed === 'fast') && <option value="fast">Fast</option>}
                    </select>
                  </label>
                </div>
                <button
                  type="button"
                  className="icon-btn icon-btn--danger sw-member__remove"
                  title="Remove member"
                  aria-label={`Remove ${who}`}
                  disabled={rows.length === 1}
                  onClick={() => {
                    setRows((rs) => rs.filter((x) => x.key !== r.key))
                  }}
                >
                  <X size={14} aria-hidden="true" />
                </button>
                {note && (
                  <span id={`sw-model-note-${r.key}`} className={`sw-model-note${catalog?.error ? ' sw-model-note--error' : ''}`} role="status">
                    {note}
                  </span>
                )}
              </li>
            )
          })}
        </ul>
        <button type="button" className="sw-add" onClick={addMember} disabled={rows.length >= room}>
          <Plus size={13} aria-hidden="true" /> Add member
        </button>
      </section>

      {shown.length > 0 && (
        <ul className="sw-problems" aria-live="polite">
          {shown.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      )}
      {error && (
        <p className="sw-error" role="alert">
          {error}
        </p>
      )}

      <footer className="sw-launch__foot">
        <p className="sw-summary">
          <strong>{rows.length}</strong> {rows.length === 1 ? 'agent' : 'agents'}
          {counts.map((a) => ` · ${a.n} ${a.label}`).join('')}
          <span className="sw-summary__note">
            <ArrowRight size={12} aria-hidden="true" /> each gets a terminal in Code ({room} free)
          </span>
        </p>
        <label className="sw-budget" title="Estimated at API list prices. At 80% you are warned; at 100% teammate messages are held until you raise it. Empty means no limit.">
          Budget
          <span className="sw-budget__field">
            $<input className="sw-input" inputMode="decimal" value={budget} onChange={(e) => setBudget(e.target.value)} placeholder="no limit" aria-label="Budget in US dollars, optional" />
          </span>
        </label>
        <button type="submit" className="btn btn--primary btn--lg" disabled={busy || (tried && problems.length > 0)}>
          <Rocket size={15} aria-hidden="true" /> {busy ? 'Launching…' : 'Launch swarm'}
        </button>
      </footer>
    </form>
  )
}

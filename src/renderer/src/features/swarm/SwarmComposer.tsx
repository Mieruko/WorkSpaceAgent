import { AlertTriangle, Bookmark, Clock, Megaphone, Pencil, Send, Sparkles, Trash2 } from 'lucide-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Swarm, SwarmAgent, SwarmCommandInvocation, SwarmSkill } from '@shared/features/swarm'
import type { SwarmSavedCommand } from '@shared/types'
import { AgentIcon } from '../../components/AgentIcon'
import { useStore } from '../../store'
import { composerTargets, type ChatGroup } from './chat-groups'
import {
  ALL, activeTrigger, allMentions, commandNameError, groupSkills, parseSlash, planSend, rank, recentMessages, recipientsOf,
  replaceToken, stripLeadingMentions, supportedBy, type RecentMessage, type SkillGroup, type Trigger
} from './composer'
import { memberColors } from './colors'
import { useDraft } from './drafts'
import { repeatGuard, type RepeatGuard } from './presentation'
import { roleLabel } from './roles'
import { useSwarms } from './store'

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e))
const AGENT_NAMES: Record<SwarmAgent, string> = { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity' }
const ACTIVITY: Record<string, string> = { working: 'Working', idle: 'Idle', approval: 'Awaiting approval', left: 'Left' }
const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim()
const EMPTY_COMMANDS: SwarmSavedCommand[] = []

/** Skills per swarm, loaded once when the "/" menu first opens and kept while the app runs. */
type SkillsState = { status: 'loading' } | { status: 'error'; error: string } | { status: 'ready'; groups: SkillGroup[] }
const skillCache = new Map<string, SkillsState>()

function useSkills(swarmId: string, wanted: boolean): SkillsState | undefined {
  const [, bump] = useState(0)
  useEffect(() => {
    if (!wanted || skillCache.has(swarmId)) return
    skillCache.set(swarmId, { status: 'loading' })
    bump((n) => n + 1)
    window.api.swarm.skills(swarmId).then(
      (list: SwarmSkill[]) => skillCache.set(swarmId, { status: 'ready', groups: groupSkills(list) }),
      (e: unknown) => skillCache.set(swarmId, { status: 'error', error: errorText(e) })
    ).finally(() => bump((n) => n + 1))
  }, [swarmId, wanted])
  return skillCache.get(swarmId)
}

type Item =
  | { id: string; kind: 'mention'; name: string }
  | { id: string; kind: 'saved'; cmd: SwarmSavedCommand }
  | { id: string; kind: 'recent'; recent: RecentMessage }
  | { id: string; kind: 'skill'; group: SkillGroup }

const SECTION: Record<Item['kind'], string> = { mention: 'Members', saved: 'Saved commands', recent: 'Recent', skill: 'Skills' }

function Badges({ group }: { group: SkillGroup }): JSX.Element {
  return (
    <span className="sw-pop__badges">
      {group.agents.map((a) => (
        <span key={a} title={AGENT_NAMES[a]}><AgentIcon kind={a} size="sm" /></span>
      ))}
      {group.scopes.map((s) => <span key={s} className="sw-pop__tag">{s}</span>)}
    </span>
  )
}

export function Composer({ swarm, group, blocked }: { swarm: Swarm; group: ChatGroup; blocked: RepeatGuard }): JSX.Element {
  const { targets, initial } = composerTargets(swarm, group)
  const names = useMemo(() => swarm.members.map((m) => m.name), [swarm.members])
  const colors = useMemo(() => memberColors(swarm), [swarm])
  const saved = useStore((s) => s.swarmCommands) ?? EMPTY_COMMANDS
  const messages = useSwarms((s) => s.messages)
  const states = useSwarms((s) => s.members)
  const [to, setTo] = useState(initial)
  // Unsent text survives switching group, swarm or view (this composer unmounts) and restarts.
  const [text, setText] = useDraft(`chat:${swarm.id}:${group.key}`)
  const [caret, setCaret] = useState(text.length)
  const [error, setError] = useState('')
  const [active, setActive] = useState(0)
  const [closed, setClosed] = useState(false)
  const [managing, setManaging] = useState(false)
  const [carried, setCarried] = useState<SwarmCommandInvocation | undefined>()
  const [sending, setSending] = useState(false)
  const field = useRef<HTMLTextAreaElement>(null)
  const pop = useRef<HTMLDivElement>(null)
  const nextCaret = useRef<number | null>(null)
  const listId = `sw-pop-${swarm.id}`
  const running = swarm.status === 'running'

  const trigger: Trigger | undefined = closed || managing ? undefined : activeTrigger(text, caret, names)
  const slashOpen = trigger?.kind === 'slash'
  const skills = useSkills(swarm.id, slashOpen)

  const mentioned = useMemo(() => allMentions(text, names), [text, names])
  const effective = mentioned.length ? mentioned : [to]
  const recipients = useMemo(() => recipientsOf(effective, swarm.members), [effective, swarm.members])

  const items = useMemo<Item[]>(() => {
    if (!trigger) return []
    if (trigger.kind === 'mention') {
      const all: string[] = [ALL, ...names]
      return rank(all, trigger.query, (n) => n).map((name) => ({ id: `${listId}-m-${name}`, kind: 'mention', name }))
    }
    const q = trigger.query
    const available = saved.filter(c => !blocked({ text: c.text, to: c.to && targets.includes(c.to) ? c.to : to }))
    const out: Item[] = rank(available, q, (c) => c.name).map((cmd) => ({ id: `${listId}-s-${cmd.id}`, kind: 'saved', cmd }))
    const recents = recentMessages(messages, swarm.id)
    const lq = q.toLowerCase()
    recents
      .filter((r) => !blocked(r) && (!lq || r.text.toLowerCase().includes(lq)))
      .forEach((recent, i) => out.push({ id: `${listId}-r-${i}`, kind: 'recent', recent }))
    if (skills?.status === 'ready') {
      for (const g of rank(skills.groups, q, (s) => s.name)) out.push({ id: `${listId}-k-${g.name}`, kind: 'skill', group: g })
    }
    return out
  }, [trigger?.kind, trigger?.query, names, saved, messages, swarm.id, skills, listId, blocked, to, targets])

  // The manager stays up while its inputs hold focus, and "/" shows its loading/empty states even without rows.
  const open = managing || slashOpen || items.length > 0
  const activeIndex = Math.min(active, Math.max(0, items.length - 1))
  const activeId = open && !managing && items[activeIndex] ? items[activeIndex].id : undefined

  useLayoutEffect(() => {
    if (nextCaret.current !== null && field.current) {
      field.current.setSelectionRange(nextCaret.current, nextCaret.current)
      setCaret(nextCaret.current)
      nextCaret.current = null
    }
  })

  useEffect(() => {
    const box = pop.current
    const el = activeId ? document.getElementById(activeId) : null
    if (!box || !el) return
    if (el.offsetTop < box.scrollTop) box.scrollTop = el.offsetTop
    else if (el.offsetTop + el.offsetHeight > box.scrollTop + box.clientHeight) box.scrollTop = el.offsetTop + el.offsetHeight - box.clientHeight
  }, [activeId])

  const edit = (value: string, at: number): void => {
    setText(value)
    setCaret(at)
    setClosed(false)
    setActive(0)
  }

  const fill = (value: string, recipient?: string, command?: SwarmCommandInvocation): void => {
    setText(value)
    setClosed(false)
    setManaging(false)
    if (recipient && targets.includes(recipient)) setTo(recipient)
    setCarried(command)
    nextCaret.current = value.length
    field.current?.focus()
  }

  const pick = (item: Item): void => {
    if (!trigger) return
    if (item.kind === 'mention') {
      const next = replaceToken(text, trigger, `@${item.name} `)
      setText(next.text)
      setClosed(false)
      setActive(0)
      nextCaret.current = next.caret
    } else if (item.kind === 'skill') {
      const next = replaceToken(text, trigger, `/${item.group.name} `)
      setText(next.text)
      setClosed(false)
      setActive(0)
      nextCaret.current = next.caret
    } else if (item.kind === 'saved') fill(item.cmd.text, item.cmd.to, item.cmd.command)
    else fill(item.recent.text, item.recent.to, item.recent.command)
    field.current?.focus()
  }

  const chooseTarget = (name: string): void => {
    setTo(name)
    // Leading mentions would override the pick, so they go.
    if (mentioned.length) setText((t) => stripLeadingMentions(t, names))
  }

  const slash = parseSlash(text, names)
  const skillGroup = slash && skills?.status === 'ready' ? skills.groups.find((g) => g.name.toLowerCase() === slash.name.toLowerCase()) : undefined
  const carriedHere = !!slash && !!carried && carried.skill.toLowerCase() === slash.name.toLowerCase()
  const chipSkill = slash && (skillGroup || carriedHere) ? slash.name : undefined
  const unsupported = skillGroup ? !supportedBy(skillGroup, recipients) : false

  const body = stripLeadingMentions(text, names).trim()
  const plan = body ? planSend({
    text, fallback: to, members: swarm.members, skills: skills?.status === 'ready' ? skills.groups : [], carried
  }) : []
  const duplicate = plan.some(blocked)

  const send = async (): Promise<void> => {
    if (!body || !running || sending || duplicate || plan.some(repeatGuard(swarm, useSwarms.getState()))) return
    setSending(true)
    try {
      for (const p of plan) await window.api.swarm.send(swarm.id, p.to, p.text, p.command)
      setText('')
      setCaret(0)
      setCarried(undefined)
      setError('')
    } catch (e) {
      setError(errorText(e))
    } finally {
      setSending(false)
    }
  }

  if (swarm.unsaved) return <p className="sw-composer sw-composer--off">Messaging is off for this session. Terminals remain open in Code.</p>
  if (!running) return <p className="sw-composer sw-composer--off">Stopped. Members have left the swarm; their terminals stay open in Code for you to control directly. Work already running can continue; use Ctrl+C in a terminal to interrupt it.</p>

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>): void => {
    if (e.nativeEvent.isComposing) return
    if (open && !managing && items.length > 0) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault()
        setActive((activeIndex + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length)
        return
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        if (e.key === 'Enter' && e.shiftKey) return
        e.preventDefault()
        pick(items[activeIndex])
        return
      }
    }
    if (open && e.key === 'Escape') {
      e.preventDefault()
      setClosed(true)
      setManaging(false)
      return
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      void send()
    }
  }

  const memberOf = (name: string): Swarm['members'][number] | undefined => swarm.members.find((m) => m.name === name)
  const activityOf = (name: string): string | undefined => {
    const s = states.find((x) => x.swarmId === swarm.id && x.name === name)
    return s ? ACTIVITY[s.activity] : undefined
  }

  let section = ''
  return (
    <form
      className="sw-composer"
      onSubmit={(e) => {
        e.preventDefault()
        void send()
      }}
    >
      {open && (
        <div className="sw-pop" ref={pop} role="presentation">
          {managing ? (
            <ManageCommands saved={saved} onClose={() => {
              setManaging(false)
              setClosed(false)
              field.current?.focus()
            }} />
          ) : (
            <>
              <div id={listId} role="listbox" aria-label={trigger?.kind === 'mention' ? 'Mention a member' : 'Commands and skills'} className="sw-pop__list">
                {items.map((item, i) => {
                  const head = SECTION[item.kind] !== section ? (section = SECTION[item.kind]) : ''
                  return (
                    <div key={item.id} role="presentation">
                      {head && <div className="sw-pop__head" role="presentation">{head}</div>}
                      <div
                        id={item.id}
                        role="option"
                        aria-selected={i === activeIndex}
                        className={`sw-pop__opt${i === activeIndex ? ' sw-pop__opt--on' : ''}${item.kind === 'skill' && !supportedBy(item.group, recipients) ? ' sw-pop__opt--dim' : ''}`}
                        onMouseDown={(e) => e.preventDefault()}
                        onMouseEnter={() => setActive(i)}
                        onClick={() => pick(item)}
                      >
                        {item.kind === 'mention' && (
                          item.name === ALL ? (
                            <>
                              <Megaphone size={14} aria-hidden="true" />
                              <span className="sw-pop__name">all</span>
                              <span className="sw-pop__desc">Everyone on the team</span>
                            </>
                          ) : (
                            <>
                              {memberOf(item.name) && <AgentIcon kind={memberOf(item.name)!.agent} size="sm" />}
                              <span className="sw-pop__name" style={{ color: colors.get(item.name) }}>{item.name}</span>
                              <span className="sw-pop__desc">{roleLabel(memberOf(item.name)!.role)}{activityOf(item.name) ? ` · ${activityOf(item.name)}` : ''}</span>
                            </>
                          )
                        )}
                        {item.kind === 'saved' && (
                          <>
                            <Bookmark size={14} aria-hidden="true" />
                            <span className="sw-pop__name">/{item.cmd.name}</span>
                            <span className="sw-pop__tag">saved</span>
                            <span className="sw-pop__desc">{oneLine(item.cmd.text)}</span>
                          </>
                        )}
                        {item.kind === 'recent' && (
                          <>
                            <Clock size={14} aria-hidden="true" />
                            <span className="sw-pop__desc sw-pop__desc--text">{oneLine(item.recent.text)}</span>
                            <span className="sw-pop__tag">{item.recent.to === ALL ? 'everyone' : item.recent.to}</span>
                          </>
                        )}
                        {item.kind === 'skill' && (
                          <>
                            <Sparkles size={14} aria-hidden="true" />
                            <span className="sw-pop__name">/{item.group.name}</span>
                            <Badges group={item.group} />
                            <span className="sw-pop__desc">
                              {!supportedBy(item.group, recipients) && <span className="sw-pop__warn">will be sent as an instruction · </span>}
                              {item.group.description}
                            </span>
                          </>
                        )}
                      </div>
                    </div>
                  )
                })}
                {slashOpen && skills?.status === 'loading' && <p className="sw-pop__note">Loading skills…</p>}
                {slashOpen && skills?.status === 'error' && <p className="sw-pop__note sw-pop__note--err">Could not load skills: {skills.error}</p>}
                {slashOpen && skills?.status === 'ready' && !items.some((i) => i.kind === 'skill') && <p className="sw-pop__note">No skills match.</p>}
              </div>
              {slashOpen && (
                <div className="sw-pop__foot">
                  <span>↑↓ choose · Enter pick · Esc close</span>
                  <button type="button" className="sw-pop__link" onMouseDown={(e) => e.preventDefault()} onClick={() => setManaging(true)}>
                    Manage saved{saved.length ? ` (${saved.length})` : ''}
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      )}
      {targets.length > 1 && (
        <div className="sw-to" role="radiogroup" aria-label="Send to">
          {targets.map((name) => {
            const on = effective.includes(name) || (name === ALL && mentioned.length > 0 && names.every((n) => effective.includes(n)))
            return (
              <button key={name} type="button" role="radio" aria-checked={on} className="sw-to__opt" onClick={() => chooseTarget(name)}>
                {name === 'all' ? 'Everyone' : name}
              </button>
            )
          })}
          {group.kind === 'pair' && <span className="sw-to__hint">Only the member you pick gets it.</span>}
        </div>
      )}
      {chipSkill && (
        <div className="sw-cmd" aria-live="polite">
          <span className="sw-cmd__chip">/{chipSkill}</span>
          {skillGroup && <Badges group={skillGroup} />}
          {unsupported && (
            <span className="sw-cmd__warn">
              <AlertTriangle size={12} aria-hidden="true" /> {recipients.length === 1 ? recipients[0].name : 'These agents'} has no such skill; it will be sent as an instruction.
            </span>
          )}
        </div>
      )}
      <div className="sw-composer__row">
        <textarea
          ref={field}
          className="sw-composer__text"
          rows={2}
          value={text}
          placeholder={effective.includes(ALL) ? 'Tell the whole team something… (@ to mention, / for skills)' : `Message ${effective.join(', ')}… (@ to mention, / for skills)`}
          aria-label="Message"
          role="combobox"
          aria-expanded={open}
          aria-controls={open && !managing ? listId : undefined}
          aria-autocomplete="list"
          aria-activedescendant={activeId}
          onChange={(e) => edit(e.target.value, e.target.selectionStart)}
          onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
          onBlur={() => setClosed(true)}
          onFocus={(e) => {
            setClosed(false)
            setCaret(e.currentTarget.selectionStart)
          }}
          onKeyDown={onKeyDown}
        />
        <button type="submit" className="btn btn--primary sw-composer__send" disabled={!body || sending || duplicate} title="Send (Enter)" aria-label="Send">
          <Send size={14} aria-hidden="true" />
        </button>
      </div>
      {duplicate && <p className="sw-muted" role="status">This message is still pending for a selected recipient. Check the original message.</p>}
      {error && (
        <p className="sw-error" role="alert">
          {error}
        </p>
      )}
    </form>
  )
}

/** Rename and delete the saved commands, inside the "/" popup. */
function ManageCommands({ saved, onClose }: { saved: SwarmSavedCommand[]; onClose: () => void }): JSX.Element {
  const update = useStore((s) => s.updateSwarmCommand)
  const remove = useStore((s) => s.deleteSwarmCommand)
  const [editing, setEditing] = useState<string | null>(null)
  const [name, setName] = useState('')
  const [error, setError] = useState('')

  const commit = (cmd: SwarmSavedCommand): void => {
    const bad = commandNameError(name, saved, cmd.id)
    if (bad) return setError(bad)
    update(cmd.id, { name })
    setEditing(null)
    setError('')
  }

  return (
    <div className="sw-pop__manage" onMouseDown={(e) => { if ((e.target as HTMLElement).tagName !== 'INPUT') e.preventDefault() }}>
      <div className="sw-pop__head" role="presentation">Saved commands</div>
      {saved.length === 0 && <p className="sw-pop__note">Nothing saved yet. Use “Save as /command” on one of your messages.</p>}
      {saved.map((cmd) => (
        <div key={cmd.id} className="sw-pop__row">
          {editing === cmd.id ? (
            <input
              className="sw-pop__input"
              value={name}
              autoFocus
              aria-label="Command name"
              aria-invalid={!!error}
              onChange={(e) => { setName(e.target.value); setError('') }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') { e.preventDefault(); commit(cmd) }
                if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setEditing(null); setError('') }
              }}
            />
          ) : (
            <span className="sw-pop__name">/{cmd.name}</span>
          )}
          <span className="sw-pop__desc">{error && editing === cmd.id ? error : oneLine(cmd.text)}</span>
          <button type="button" className="sw-pop__icon" title="Rename" aria-label={`Rename ${cmd.name}`} onClick={() => { setEditing(cmd.id); setName(cmd.name); setError('') }}>
            <Pencil size={13} aria-hidden="true" />
          </button>
          <button type="button" className="sw-pop__icon" title="Delete" aria-label={`Delete ${cmd.name}`} onClick={() => remove(cmd.id)}>
            <Trash2 size={13} aria-hidden="true" />
          </button>
        </div>
      ))}
      <div className="sw-pop__foot">
        <span />
        <button type="button" className="sw-pop__link" onClick={onClose}>Back</button>
      </div>
    </div>
  )
}

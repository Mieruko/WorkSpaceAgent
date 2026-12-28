import { ArrowDown, Bookmark, Megaphone, MessagesSquare, RotateCw, User } from 'lucide-react'
import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Swarm, SwarmMember, SwarmMessage } from '@shared/features/swarm'
import { useArrival } from '../../navigate'
import { AgentIcon } from '../../components/AgentIcon'
import { clock } from '../memory/time'
import { useStore } from '../../store'
import { chatGroups, type ChatGroup } from './chat-groups'
import { commandNameError } from './composer'
import { DeliveryStatus } from './DeliveryStatus'
import { checksOf } from '@shared/features/swarm-delivery'
import { Composer } from './SwarmComposer'
import { repeatGuard, type RepeatGuard } from './presentation'
import { useSwarms } from './store'
import { roleLabel } from './roles'
import { memberColors, USER_COLOR } from './colors'

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e))
const who = (name: string): string => (name === 'user' ? 'You' : name)
const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim()
/** "Lead: Lead: done" reads badly; agents often start a message with their own name. */
const preview = (m: SwarmMessage): string => {
  const text = oneLine(m.text)
  const own = `${m.from}:`
  return `${who(m.from)}: ${text.toLowerCase().startsWith(own.toLowerCase()) ? text.slice(own.length).trim() : text}`
}

/** Per swarm, kept while the app runs: the thread last opened and how many messages of each thread were seen. */
const openThread = new Map<string, string>()
const seenCounts = new Map<string, Map<string, number>>()

function Avatar({ name, members }: { name: string; members: SwarmMember[] }): JSX.Element {
  const member = members.find((m) => m.name === name)
  if (member) return <AgentIcon kind={member.agent} size="md" />
  return (
    <span className="sw-avatar-user" aria-hidden="true">
      <User size={13} />
    </span>
  )
}

type Colors = Map<string, string>

/** A name as a pill in that member's colour, with its role, so sender and recipient read at a glance. */
function Person({ swarm, colors, name }: { swarm: Swarm; colors: Colors; name: string }): JSX.Element {
  if (name === 'all') {
    return (
      <span className="sw-person sw-person--all">
        <Megaphone size={11} aria-hidden="true" /> Everyone
      </span>
    )
  }
  const member = swarm.members.find((m) => m.name === name)
  const color = name === 'user' ? USER_COLOR : colors.get(name)
  return (
    <span className="sw-person" style={{ '--person-color': color ?? 'var(--text-dim)' } as React.CSSProperties}>
      <span className="sw-person__name">{who(name)}</span>
      {member && <span className="sw-person__role">{roleLabel(member.role)}</span>}
    </span>
  )
}

/** "Lead ↔ Atlas" with each name in its member's colour. */
function PairTitle({ group, colors }: { group: ChatGroup; colors: Colors }): JSX.Element {
  if (group.kind !== 'pair') return <>{group.title}</>
  return (
    <>
      {group.members.map((name, i) => (
        <span key={name}>
          {i > 0 && <span className="sw-pair__sep"> ↔ </span>}
          <span style={{ color: colors.get(name) }}>{name}</span>
        </span>
      ))}
    </>
  )
}

function GroupIcon({ group, swarm }: { group: ChatGroup; swarm: Swarm }): JSX.Element {
  if (group.kind === 'pair') {
    return (
      <span className="sw-past__avatars sw-group__pair" aria-hidden="true">
        {group.members.map((name) => {
          const m = swarm.members.find((x) => x.name === name)
          return m ? <AgentIcon key={name} kind={m.agent} size="sm" /> : null
        })}
      </span>
    )
  }
  const Icon = group.kind === 'user' ? User : group.kind === 'team' ? Megaphone : MessagesSquare
  return (
    <span className={`sw-group__glyph sw-group__glyph--${group.kind}`} aria-hidden="true">
      <Icon size={14} />
    </span>
  )
}

const SUBTITLES: Record<Exclude<ChatGroup['kind'], 'pair'>, string> = {
  all: 'Everything the team says, in order',
  user: 'Your messages to the team and their reports to you',
  team: 'Messages sent to everyone'
}

/** The swarm's chat as a list of threads (like a chat app) and the open thread. */
export function ChatRoom({ swarm, messages, active: visible = true }: { swarm: Swarm; messages: SwarmMessage[]; active?: boolean }): JSX.Element {
  const groups = useMemo(() => chatGroups(swarm, messages), [swarm, messages])
  const members = useSwarms(s => s.members)
  const blocked = useMemo(() => repeatGuard(swarm, { messages, members }), [swarm, messages, members])
  const colors = useMemo(() => memberColors(swarm), [swarm])
  const [active, setActive] = useState(() => openThread.get(swarm.id) ?? 'all')
  const listed = groups.filter((g) => g.kind !== 'team' || g.messages.length > 0 || g.key === active)
  const group = listed.find((g) => g.key === active) ?? listed[0]

  // What was already there when the room first opened counts as read.
  let seen = seenCounts.get(swarm.id)
  if (!seen) {
    seen = new Map(groups.map((g) => [g.key, g.messages.length]))
    seenCounts.set(swarm.id, seen)
  }
  // The open thread is read; "All activity" shows every message, so it reads them all.
  if (visible) for (const g of group.kind === 'all' ? groups : [group]) seen.set(g.key, g.messages.length)

  const open = (key: string): void => {
    openThread.set(swarm.id, key)
    setActive(key)
  }

  const room = useRef<HTMLDivElement>(null)
  useArrival('swarm', ({ swarmId, messageId }) => {
    if (swarmId !== swarm.id || !messageId || !visible) return false
    const target = messages.find(m => m.id === messageId)
    if (!target) return false
    const thread = target.from === 'user' || target.to === 'user' ? 'user' : 'all'
    if (group.kind !== thread) {
      open(thread)
      return false
    }
    const message = room.current?.querySelector<HTMLElement>(`[data-message="${CSS.escape(messageId)}"]`)
    const box = message?.parentElement
    if (message && box) {
      const details = message.querySelector('details')
      if (details && checksOf(target).length) details.open = true
      box.scrollTop += message.getBoundingClientRect().top - box.getBoundingClientRect().top - Math.max(0, box.clientHeight - message.offsetHeight) / 2
      message.focus({ preventScroll: true })
    }
    return true
  })

  const subtitle = group.kind === 'pair' ? 'Direct messages between these two members' : SUBTITLES[group.kind]

  return (
    <div className="sw-chatroom" ref={room}>
      <div className="sw-conversations">
        <header className="sw-conversations__head"><h2>Conversations</h2><span>{listed.length}</span></header>
        <nav className="sw-groups" role="tablist" aria-label="Chat threads">
          {listed.map((g) => {
            const unread = g.kind === 'all' ? 0 : Math.max(0, g.messages.length - (seen.get(g.key) ?? 0))
            return (
              <button
                key={g.key}
                type="button"
                role="tab"
                aria-selected={g.key === group.key}
                className={`sw-group${g.key === group.key ? ' sw-group--on' : ''}${unread ? ' sw-group--unread' : ''}`}
                onClick={() => open(g.key)}
              >
                <GroupIcon group={g} swarm={swarm} />
                <span className="sw-group__body">
                  <span className="sw-group__top">
                    <span className="sw-group__title"><PairTitle group={g} colors={colors} /></span>
                    {g.last && <time className="sw-group__time" dateTime={new Date(g.last.at).toISOString()}>{clock(g.last.at)}</time>}
                  </span>
                  <span className="sw-group__preview">{g.last ? preview(g.last) : 'No messages yet'}</span>
                </span>
                {unread > 0 && <span className="sw-group__badge" aria-label={`${unread} unread`}>{unread > 99 ? '99+' : unread}</span>}
              </button>
            )
          })}
        </nav>
      </div>
      <div className="sw-thread">
        <header className="sw-thread__head">
          <GroupIcon group={group} swarm={swarm} />
          <div className="sw-thread__titles">
            <h2 className="sw-thread__title">
              {group.kind === 'pair' ? (
                <>
                  <Person swarm={swarm} colors={colors} name={group.members[0]} />
                  <span className="sw-msg__arrow" aria-label="and">↔</span>
                  <Person swarm={swarm} colors={colors} name={group.members[1]} />
                </>
              ) : group.title}
            </h2>
            <p className="sw-thread__sub">{subtitle} · {group.messages.length} {group.messages.length === 1 ? 'message' : 'messages'}</p>
          </div>
        </header>
        <Conversation key={group.key} swarm={swarm} group={group} colors={colors} active={visible} blocked={blocked} />
        <Composer key={`c-${group.key}`} swarm={swarm} group={group} blocked={blocked} />
      </div>
    </div>
  )
}

/** Run a message of yours again, or keep it as a "/command". Shown on hover or focus. */
function MessageActions({ swarm, message, blocked }: { swarm: Swarm; message: SwarmMessage; blocked: boolean }): JSX.Element | null {
  const saved = useStore((s) => s.swarmCommands) ?? []
  const add = useStore((s) => s.addSwarmCommand)
  const [naming, setNaming] = useState(false)
  const [name, setName] = useState('')
  const [note, setNote] = useState('')
  const running = swarm.status === 'running'

  const again = async (): Promise<void> => {
    if (!running || blocked || repeatGuard(swarm, useSwarms.getState())(message)) return
    try {
      await window.api.swarm.send(swarm.id, message.to, message.text, message.command)
      setNote('')
    } catch (e) {
      setNote(errorText(e))
    }
  }
  const save = (): void => {
    const bad = commandNameError(name, saved)
    if (bad) return setNote(bad)
    add({ name, text: message.text, to: message.to, command: message.command })
    setNaming(false)
    setName('')
    setNote(`Saved as /${name}`)
  }

  return (
    <div className="sw-msg__actions">
      {naming ? (
        <span className="sw-msg__save">
          <span aria-hidden="true">/</span>
          <input
            className="sw-msg__name"
            value={name}
            autoFocus
            maxLength={40}
            placeholder="name"
            aria-label="Command name"
            aria-invalid={!!note && naming}
            onChange={(e) => { setName(e.target.value); setNote('') }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') { e.preventDefault(); save() }
              if (e.key === 'Escape') { e.preventDefault(); setNaming(false); setNote('') }
            }}
          />
          <button type="button" className="sw-msg__act" onClick={save}>Save</button>
          <button type="button" className="sw-msg__act" onClick={() => { setNaming(false); setNote('') }}>Cancel</button>
        </span>
      ) : (
        <>
          {running && !blocked && (
            <button type="button" className="sw-msg__act" onClick={() => void again()}>
              <RotateCw size={11} aria-hidden="true" /> Run again
            </button>
          )}
          <button type="button" className="sw-msg__act" onClick={() => { setNaming(true); setNote('') }}>
            <Bookmark size={11} aria-hidden="true" /> Save as /command
          </button>
        </>
      )}
      {note && <span className="sw-msg__note" role="status">{note}</span>}
    </div>
  )
}

/** Within this distance of the end the thread follows new messages; further up, the reader keeps their place. */
const STICK_PX = 80

/** One thread. Reports to you stand out; broadcasts carry a megaphone. */
function Conversation({ swarm, group, colors, active, blocked }: { swarm: Swarm; group: ChatGroup; colors: Colors; active: boolean; blocked: RepeatGuard }): JSX.Element {
  const { messages } = group
  const box = useRef<HTMLDivElement>(null)
  const following = useRef(true)
  const count = useRef(messages.length)
  const [fresh, setFresh] = useState(0)

  const toEnd = (): void => {
    const el = box.current
    if (el) el.scrollTop = el.scrollHeight
    following.current = true
    setFresh(0)
  }

  // Scroll only this box (scrollIntoView also moved the whole room), and only when the reader is at the end.
  // On mount nothing was added and `following` starts true, so a thread opens at its newest message.
  useLayoutEffect(() => {
    if (!active) return
    const added = messages.length - count.current
    count.current = messages.length
    const mine = added > 0 && messages[messages.length - 1]?.from === 'user'
    if (following.current || mine) toEnd()
    else if (added > 0) setFresh((n) => n + added)
  }, [messages.length, active])

  if (messages.length === 0)
    return (
      <div className="sw-convo sw-convo--empty">
        <p>
          {group.kind === 'all'
            ? 'Messages between members show up here as they work. The coordinator usually speaks first.'
            : group.kind === 'user'
              ? 'Nothing between you and the team yet. Write below to give the coordinator or anyone else an instruction.'
              : 'No messages in this thread yet.'}
        </p>
      </div>
    )

  return (
    <div className="sw-convo-wrap">
      <div
        ref={box}
        className="sw-convo"
        role="log"
        aria-label={`${group.title} messages`}
        aria-live="polite"
        onScroll={(e) => {
          const el = e.currentTarget
          following.current = el.scrollHeight - el.scrollTop - el.clientHeight < STICK_PX
          if (following.current && fresh) setFresh(0)
        }}
      >
        {messages.map((m, i) => {
          const prev = messages[i - 1]
          const grouped = prev && prev.from === m.from && prev.to === m.to && m.at - prev.at < 120_000
          return <MessageRow key={m.id} m={m} swarm={swarm} grouped={!!grouped} colors={colors} blocked={m.from === 'user' && blocked(m)} />
        })}
      </div>
      {fresh > 0 && (
        <button type="button" className="sw-fresh" onClick={toEnd}>
          <ArrowDown size={13} aria-hidden="true" /> {fresh} new {fresh === 1 ? 'message' : 'messages'}
        </button>
      )}
    </div>
  )
}

// A message event replaces only its own object in the store. Keep grouping a boolean so the next row also stays stable.
const MessageRow = memo(function MessageRow({ m, swarm, grouped, colors, blocked }: {
  m: SwarmMessage; swarm: Swarm; grouped: boolean; colors: Colors; blocked: boolean
}): JSX.Element {
  const kind = m.from === 'user' ? 'mine' : m.to === 'user' ? 'report' : m.to === 'all' ? 'all' : 'direct'
  const sender = swarm.members.find((x) => x.name === m.from)
  return (
    <article
      data-message={m.id}
      tabIndex={-1}
      className={`sw-msg sw-msg--${kind}${grouped ? ' sw-msg--grouped' : ''}`}
      data-agent={sender?.agent}
      style={sender ? ({ '--agent-color': colors.get(sender.name) } as React.CSSProperties) : undefined}
    >
      {!grouped && (
        <header className="sw-msg__head">
          <Avatar name={m.from} members={swarm.members} />
          <Person swarm={swarm} colors={colors} name={m.from} />
          <span className="sw-msg__arrow" aria-label="to">→</span>
          <Person swarm={swarm} colors={colors} name={m.to} />
          {m.quiet && <span className="sw-msg__cc" title="Informed only: arrives with their next message, no reply expected">cc</span>}
          <time className="sw-msg__time" dateTime={new Date(m.at).toISOString()}>
            {clock(m.at)}
          </time>
        </header>
      )}
      <p className="sw-msg__text">
        {m.text}
        {grouped && (
          <time className="sw-msg__stamp" dateTime={new Date(m.at).toISOString()}>
            {clock(m.at)}
          </time>
        )}
      </p>
      {m.from === 'user' && <MessageActions swarm={swarm} message={m} blocked={blocked} />}
      <DeliveryStatus swarm={swarm} message={m} />
    </article>
  )
})

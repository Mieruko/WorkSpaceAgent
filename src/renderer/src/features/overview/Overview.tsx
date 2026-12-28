import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ArrowUpRight, Bell, BellDot, CheckCircle2, CircleAlert, Clock3, MessageCircleQuestion, X } from 'lucide-react'
import { useStore, type View } from '../../store'
import { useRowFocus } from '../accounts/useRowFocus'
import { useSwarms } from '../swarm/store'
import { alertCount, kinds, type Entry, type AttentionItem } from './attention'
import { useOverview, visit } from './sources'
import './overview.css'

const session = { project: '', type: '', query: '', scroll: 0, previous: 'agents' as View }
const missing = 'This item is no longer available. The list has been updated.'
const sections = {
  decide: { title: 'Your decision', Icon: MessageCircleQuestion },
  problem: { title: 'Problems', Icon: CircleAlert },
  active: { title: 'Activity', Icon: Clock3 },
  done: { title: 'Completed', Icon: CheckCircle2 }
}

function duration(since: number, now: number): string {
  const minutes = Math.floor((now - since) / 60000)
  return minutes < 1 ? '<1m' : minutes < 60 ? minutes + 'm' : minutes < 1440 ? Math.floor(minutes / 60) + 'h' : Math.floor(minutes / 1440) + 'd'
}

function List({ items, ongoing = [], now, open }: {
  items: AttentionItem[]; ongoing?: Entry[]; now: number; open: (item: Entry) => void
}): JSX.Element {
  return <>{(Object.keys(sections) as (keyof typeof sections)[]).map(key => {
    const rows = key === 'active' ? ongoing : items.filter(i => i.group === key)
    if (!rows.length) return null
    const { title, Icon } = sections[key]
    return (
      <section key={key} className={'ov-group ov-' + key} aria-label={title}>
        <h3><Icon aria-hidden size={15} />{title} <span>{rows.length}</span></h3>
        {rows.map(row => {
          const agent = [row.agent !== row.title ? row.agent : '', row.account].filter(Boolean).join(' · ')
          const content = <>
            <span className="ov-copy">
              <span className="ov-meta"><span>{row.project}</span>{agent && <span>{agent}</span>}</span>
              <strong>{row.title}</strong>
              <span className="ov-reason">{row.reason}</span>
            </span>
            <span className="ov-go">
              {row.since != null && row.since <= now && <time title={new Date(row.since).toLocaleString()}>{duration(row.since, now)}</time>}
              <span>{row.action} {row.target && <ArrowUpRight size={13} aria-hidden />}</span>
            </span>
          </>
          if (!row.target) return <div key={row.id} className="ov-row" data-event={row.id} data-kind={row.kind}>{content}</div>
          return (
            <button key={row.id} type="button" className="ov-row" data-event={row.id} data-kind={row.kind}
              onClick={() => open(row)} title={[row.project, agent, row.title, row.reason].filter(Boolean).join('\n')}>{content}</button>
          )
        })}
      </section>
    )
  })}</>
}

export function AttentionBell({ bars, summary }: { bars: React.ReactNode; summary: string }): JSX.Element {
  useEffect(() => useSwarms.getState().connect(), [])
  const { items, ongoing, loading, now } = useOverview()
  const view = useStore(s => s.view)
  const [expanded, expand] = useState(false)
  const [error, setError] = useState('')
  const trigger = useRef<HTMLButtonElement>(null)
  const popup = useRef<HTMLDivElement>(null)
  const onRowFocus = useRowFocus('data-event', 'header button')
  const count = alertCount(items)
  const title = 'Needs you (' + count + ') · ' + summary
  useLayoutEffect(() => {
    if (!expanded) return
    const panel = popup.current!
    panel.querySelector('button')?.focus()
    const outside = (e: Event): void => {
      if (e.target instanceof Node && !panel.contains(e.target) && !trigger.current?.contains(e.target)) expand(false)
    }
    const escape = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape' || e.isComposing || e.keyCode === 229) return
      e.preventDefault()
      e.stopPropagation()
      expand(false)
      trigger.current?.focus()
    }
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('focusin', outside)
    document.addEventListener('keydown', escape, true)
    return () => {
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('focusin', outside)
      document.removeEventListener('keydown', escape, true)
    }
  }, [expanded])
  useEffect(() => { expand(false) }, [view])

  function showPage(): void {
    expand(false)
    if (view !== 'overview') session.previous = view
    useStore.getState().setView('overview')
    document.querySelector<HTMLInputElement>('.ov-filters input')?.focus({ preventScroll: true })
  }
  return (
    <>
      <button type="button" ref={trigger} title={title} aria-label={title}
        aria-expanded={expanded} aria-haspopup="dialog" aria-controls={expanded ? 'ov-pop' : undefined}
        className={'fleet' + (count ? ' fleet--alert' : '')} onClick={() => { setError(''); expand(!expanded) }}>
        {bars}
        {count ? <BellDot size={15} /> : <Bell size={15} />}
        {count > 0 && <span className="fleet__count">{count}</span>}
      </button>
      {expanded && (
        <div ref={popup} onFocus={onRowFocus} className="ov-pop" id="ov-pop" role="dialog" aria-label="Needs you">
          <header>
            <h2>Needs you · {count}</h2>
            <button type="button" className="btn btn--primary" onClick={showPage}>Open overview <ArrowUpRight size={14} /></button>
          </header>
          {error && <p role="alert">{error}</p>}
          <div className="ov-scroll">
            {(loading || !count) && <p role="status">{loading ? 'Checking activity…' : 'Nothing needs you right now.'}</p>}
            <List items={items.filter(i => i.group !== 'done')} ongoing={ongoing.filter(i => i.kind === 'mission')} now={now} open={item => {
              if (visit(item)) expand(false)
              else setError(missing)
            }} />
          </div>
        </div>
      )}
    </>
  )
}

export function Overview(): JSX.Element {
  const { items, ongoing, workspaces, statuses, now, loading } = useOverview()
  const [filters, setFilters] = useState(() => ({ project: session.project, type: session.type, query: session.query }))
  const [error, setError] = useState('')
  const list = useRef<HTMLDivElement>(null)
  const search = useRef<HTMLInputElement>(null)
  const focusedRow = useRef<HTMLElement | null>(null)
  const query = filters.query.trim().toLowerCase()
  const matches = (entry: Entry): boolean =>
    (!filters.project || entry.workspaceId === filters.project || !!entry.workspaceIds?.includes(filters.project)) &&
    (!filters.type || entry.kind === filters.type) &&
    (!query || [entry.title, entry.project, entry.reason, entry.agent, entry.account, kinds[entry.kind]].join(' ').toLowerCase().includes(query))
  const rows = items.filter(matches)
  const active = ongoing.filter(matches)
  const agents = workspaces.flatMap(w => w.panes).filter(p => statuses[p.id] === 'working').length
  const running = ongoing.filter(i => i.running).length
  const limits = items.filter(i => i.kind === 'quota' || i.kind === 'budget').length
  const decisions = items.filter(i => i.group === 'decide').length
  const projectGone = filters.project && !workspaces.some(w => w.id === filters.project)
  const filtered = !!(query || filters.project || filters.type)
  useLayoutEffect(() => {
    const container = list.current!
    container.scrollTop = session.scroll
    return () => { session.scroll = container.scrollTop }
  }, [])
  useLayoutEffect(() => {
    if (focusedRow.current && !focusedRow.current.isConnected) {
      focusedRow.current = null
      if (document.activeElement === document.body) search.current?.focus()
    }
  })
  useEffect(() => {
    const escape = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing || e.keyCode === 229) return
      if (document.querySelector('dialog[open], [role="dialog"], .ov-pop')) return
      e.preventDefault()
      close()
    }
    document.addEventListener('keydown', escape)
    return () => document.removeEventListener('keydown', escape)
  }, [])
  function change(patch: Partial<typeof filters>): void {
    Object.assign(session, patch)
    setFilters({ ...filters, ...patch })
    setError('')
    list.current!.scrollTop = 0
  }
  function close(): void {
    useStore.getState().setView(session.previous)
    document.querySelector<HTMLButtonElement>('.fleet')?.focus()
  }
  return (
    <div className="ov-page" onFocus={e => { focusedRow.current = e.target.closest('.ov-row') }}>
      <div className="ov-inner">
        <header>
          <h1>Needs you <span>{alertCount(items)}</span></h1>
          <button type="button" className="btn" onClick={close} aria-label="Close overview (Esc)"><X size={16} /></button>
        </header>
        <div className="ov-summary">
          {filtered && <span>All projects:</span>}
          <span><b>{agents}</b> working agent{agents === 1 ? '' : 's'}</span>
          <span><b>{running}</b> running job{running === 1 ? '' : 's'}</span>
          <span><b>{decisions}</b> decision{decisions === 1 ? '' : 's'}</span>
          <span><b>{limits}</b> limit{limits === 1 ? '' : 's'}</span>
        </div>
        <div className="ov-filters">
          <input ref={search} autoFocus aria-label="Search overview" placeholder="Search work, agents, accounts…" value={filters.query}
            onChange={e => change({ query: e.target.value })} />
          <select aria-label="Project" value={filters.project} onChange={e => change({ project: e.target.value })}>
            <option value="">All projects</option>
            {projectGone && <option value={filters.project}>Removed project</option>}
            {workspaces.map(w => <option key={w.id} value={w.id}>{w.name}</option>)}
          </select>
          <select aria-label="Type" value={filters.type} onChange={e => change({ type: e.target.value })}>
            <option value="">All types</option>
            {Object.entries(kinds).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
          </select>
          {filtered && <button type="button" className="btn" onClick={e => { e.currentTarget.parentElement?.querySelector('input')?.focus(); change({ project: '', type: '', query: '' }) }}>Clear</button>}
        </div>
        {error && <p role="alert">{error}</p>}
        <div className="ov-scroll" ref={list}>
          {loading && <p role="status">Checking activity…</p>}
          {!loading && !filtered && !alertCount(items) && <p role="status">Nothing needs you right now.</p>}
          {filtered && !rows.length && !active.length && <p role="status">{projectGone ? 'This project is no longer available.' : 'No matching work.'}</p>}
          <List items={rows} ongoing={active} now={now} open={item => setError(visit(item) ? '' : missing)} />
        </div>
      </div>
    </div>
  )
}
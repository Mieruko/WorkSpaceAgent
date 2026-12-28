import { AlignLeft, ArrowDownLeft, ArrowUpRight, Check, Clock, Copy, History, Network, Pencil, Trash2, User } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { MemoryNote, MemoryNoteMeta } from '@shared/features/memory'
import { AgentIcon } from '../../components/AgentIcon'
import { Markdown, type WikiLinks } from '../../components/Markdown'
import { groupInfo, groupOf } from './groups'
import { headingId, headingsOf, splitEntries, wordCount } from './noteParts'
import { ago, clock } from './time'

interface Props {
  note: MemoryNote
  title: string
  backlinks: MemoryNoteMeta[]
  /** Every note in the workspace, to show titles and kinds for outgoing links. */
  notes: MemoryNoteMeta[]
  wiki: WikiLinks
  titleOf: (meta: { slug: string; title: string }) => string
  onEdit: () => void
  onDelete: () => void
  onShowOnMap: () => void
}

/** Agents often open a note with "# Title"; the page already shows the title, so drop that first heading. */
function withoutTitleHeading(body: string, title: string): string {
  const m = /^\s*#{1,2}\s+(.+?)\s*(?:\r?\n|$)/.exec(body)
  return m && m[1].trim().toLowerCase() === title.trim().toLowerCase() ? body.slice(m[0].length) : body
}

const fullDate = (ms: number): string => new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
const groupStyle = (slug: string): React.CSSProperties => ({ '--group-color': `var(${groupInfo(groupOf(slug)).color})` }) as React.CSSProperties

/** A linked note as a row: its kind's mark, its title, and the slug when it does not exist yet. */
function LinkRow({ slug, label, missing, onOpen }: { slug: string; label: string; missing?: boolean; onOpen: () => void }): JSX.Element {
  const Icon = groupInfo(groupOf(slug)).icon
  return (
    <li>
      <button type="button" className={`mem-linkrow${missing ? ' mem-linkrow--missing' : ''}`} style={groupStyle(slug)} onClick={onOpen} title={missing ? `No note "${slug}" yet. Click to create it` : `Open ${label}`}>
        <span className="mem-linkrow__mark">
          <Icon size={12} aria-hidden="true" />
        </span>
        <span className="mem-linkrow__title">{label}</span>
        {missing && <span className="mem-linkrow__new">new</span>}
      </button>
    </li>
  )
}

/** "On this page": the note's headings, with the one in view highlighted as you scroll. */
function Contents({ headings }: { headings: Array<{ id: string; text: string; level: number }> }): JSX.Element {
  const [active, setActive] = useState(headings[0]?.id)
  useEffect(() => {
    const els = headings.map((h) => document.getElementById(h.id)).filter((e): e is HTMLElement => !!e)
    const scroller = els[0]?.closest('.mem-main')
    if (!els.length || !scroller) return
    const onScroll = (): void => {
      const top = scroller.getBoundingClientRect().top + 80
      let current = els[0].id
      for (const el of els) if (el.getBoundingClientRect().top <= top) current = el.id
      setActive(current)
    }
    onScroll()
    scroller.addEventListener('scroll', onScroll, { passive: true })
    return () => scroller.removeEventListener('scroll', onScroll)
  }, [headings])
  const minLevel = Math.min(...headings.map((h) => h.level))
  return (
    <nav className="mem-rail__card mem-toc" aria-label="On this page">
      <h2 className="mem-label">
        <AlignLeft size={13} aria-hidden="true" /> On this page
      </h2>
      <ul>
        {headings.map((h) => (
          <li key={h.id} style={{ paddingLeft: (h.level - minLevel) * 12 }}>
            <button
              type="button"
              className={`mem-toc__link${active === h.id ? ' mem-toc__link--on' : ''}`}
              onClick={() => document.getElementById(h.id)?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
            >
              {h.text}
            </button>
          </li>
        ))}
      </ul>
    </nav>
  )
}

/** One note as a readable document: who wrote what and when, its body with live [[links]], and its connections. */
export function NoteView({ note, title, backlinks, notes, wiki, titleOf, onEdit, onDelete, onShowOnMap }: Props): JSX.Element {
  const [confirming, setConfirming] = useState(false)
  const [copied, setCopied] = useState(false)
  const copyTimer = useRef<ReturnType<typeof setTimeout>>()
  useEffect(() => () => clearTimeout(copyTimer.current), [])

  const group = groupInfo(groupOf(note.slug))
  const Icon = group.icon
  const body = withoutTitleHeading(note.body, note.title)
  const { intro, entries } = useMemo(() => splitEntries(body), [body])
  const headings = useMemo(() => headingsOf(intro), [intro])
  const words = useMemo(() => wordCount(body), [body])
  const meta = useMemo(() => new Map(notes.map((n) => [n.slug, n])), [notes])
  const contributors = useMemo(() => [...new Map(entries.map((e) => [`${e.who}|${e.agent}`, e])).values()], [entries])

  const copyLink = (): void => {
    void navigator.clipboard?.writeText(`[[${note.slug}]]`).then(() => {
      setCopied(true)
      clearTimeout(copyTimer.current)
      copyTimer.current = setTimeout(() => setCopied(false), 1400)
    })
  }

  return (
    <div className="mem-page" key={note.slug} style={groupStyle(note.slug)}>
      <article className="mem-doc">
        <header className="mem-hero">
          <span className="mem-hero__tile" aria-hidden="true">
            <Icon size={22} />
          </span>
          <div className="mem-hero__main">
            <div className="mem-hero__top">
              <p className="mem-hero__crumbs">
                <span className="mem-hero__group">{group.one}</span>
                <button type="button" className="mem-slug" onClick={copyLink} title="Copy a link to paste in another note">
                  <span>[[{note.slug}]]</span>
                  {copied ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                  <span className="sr-only" aria-live="polite">
                    {copied ? 'Link copied' : ''}
                  </span>
                </button>
              </p>
              <div className="mem-doc__actions">
                {confirming ? (
                  <>
                    <span className="mem-muted">Delete this note?</span>
                    <button type="button" className="btn mem-danger" onClick={onDelete}>
                      Delete
                    </button>
                    <button type="button" className="btn" onClick={() => setConfirming(false)}>
                      Keep
                    </button>
                  </>
                ) : (
                  <>
                    <button type="button" className="btn" onClick={onEdit}>
                      <Pencil size={13} aria-hidden="true" /> Edit
                    </button>
                    <button type="button" className="icon-btn" title="Show on map" aria-label="Show on map" onClick={onShowOnMap}>
                      <Network size={14} aria-hidden="true" />
                    </button>
                    <button type="button" className="icon-btn icon-btn--danger" title="Delete note" aria-label="Delete note" onClick={() => setConfirming(true)}>
                      <Trash2 size={14} aria-hidden="true" />
                    </button>
                  </>
                )}
              </div>
            </div>
            <h1 className="mem-doc__title">{title}</h1>
            <ul className="mem-facts">
              <li title={fullDate(note.updatedAt)}>
                <Clock size={12} aria-hidden="true" /> Updated {ago(note.updatedAt)}
              </li>
              <li>
                <AlignLeft size={12} aria-hidden="true" /> {words.toLocaleString()} {words === 1 ? 'word' : 'words'} · {Math.max(1, Math.round(words / 220))} min read
              </li>
              <li title={`Links to ${note.links.length}, linked from ${backlinks.length}`}>
                <ArrowUpRight size={12} aria-hidden="true" /> {note.links.length}
                <ArrowDownLeft size={12} aria-hidden="true" /> {backlinks.length}
              </li>
              {contributors.length > 0 && (
                <li className="mem-facts__people" title={contributors.map((c) => c.who).join(', ')}>
                  <span className="mem-facts__faces" aria-hidden="true">
                    {contributors.slice(0, 4).map((c) => (c.agent ? <AgentIcon key={`${c.who}|${c.agent}`} kind={c.agent} size="sm" /> : <User key={c.who} size={12} />))}
                  </span>
                  {contributors.length} {contributors.length === 1 ? 'contributor' : 'contributors'}
                </li>
              )}
            </ul>
            {note.tags.length > 0 && (
              <ul className="mem-tags" aria-label="Tags">
                {note.tags.map((t) => (
                  <li key={t}>#{t}</li>
                ))}
              </ul>
            )}
          </div>
        </header>

        {intro.trim() ? (
          <div className="mem-doc__body">
            <Markdown text={intro} wiki={wiki} headingId={headingId} />
          </div>
        ) : (
          entries.length === 0 && <p className="mem-muted mem-doc__empty">This note is empty. Edit it, or let an agent write to it with memory_write.</p>
        )}

        {entries.length > 0 && (
          <section className="mem-log" aria-label="Entries">
            <h2 className="mem-section">
              <History size={14} aria-hidden="true" /> Log
              <span className="mem-section__count">{entries.length}</span>
            </h2>
            <ol className="mem-log__list">
              {entries.map((e, i) => (
                <li key={i} className="mem-entry" style={{ animationDelay: `${Math.min(i * 40, 320)}ms` }}>
                  <span className="mem-entry__avatar">{e.agent ? <AgentIcon kind={e.agent} size="md" /> : <User size={14} aria-hidden="true" />}</span>
                  <div className="mem-entry__card">
                    <header className="mem-entry__head">
                      <strong>{e.who}</strong>
                      <time dateTime={new Date(e.at).toISOString()} title={fullDate(e.at)}>
                        {clock(e.at)} · {ago(e.at)}
                      </time>
                    </header>
                    {e.body ? <Markdown text={e.body} wiki={wiki} /> : <p className="mem-muted">No text.</p>}
                  </div>
                </li>
              ))}
            </ol>
          </section>
        )}
      </article>

      <aside className="mem-rail" aria-label="About this note">
        {headings.length >= 2 && <Contents headings={headings} />}
        <section className="mem-rail__card">
          <h2 className="mem-label">
            <ArrowUpRight size={13} aria-hidden="true" /> Links to <span className="mem-section__count">{note.links.length}</span>
          </h2>
          {note.links.length ? (
            <ul className="mem-linklist">
              {note.links.map((slug) => {
                const m = meta.get(slug)
                return <LinkRow key={slug} slug={slug} label={m ? titleOf(m) : slug} missing={!wiki.exists(slug)} onOpen={() => wiki.open(slug)} />
              })}
            </ul>
          ) : (
            <p className="mem-muted">Write [[name]] in the note to link another one.</p>
          )}
        </section>
        <section className="mem-rail__card">
          <h2 className="mem-label">
            <ArrowDownLeft size={13} aria-hidden="true" /> Linked from <span className="mem-section__count">{backlinks.length}</span>
          </h2>
          {backlinks.length ? (
            <ul className="mem-linklist">
              {backlinks.map((b) => (
                <LinkRow key={b.slug} slug={b.slug} label={titleOf(b)} onOpen={() => wiki.open(b.slug)} />
              ))}
            </ul>
          ) : (
            <p className="mem-muted">No other note links here yet.</p>
          )}
        </section>
      </aside>
    </div>
  )
}

import { BookOpen, List, Network, Plus, Search } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Workspace } from '@shared/types'
import { isValidSlug, memoryGraph, type MemoryNote, type MemoryNoteMeta, type MemorySearchHit } from '@shared/features/memory'
import type { WikiLinks } from '../../components/Markdown'
import { displayTitle, GROUPS, groupInfo, groupOf, iconOf } from './groups'
import { MapView } from './MapView'
import { MapLayouts, type LayoutCache } from './useMapLayout'
import { NoteEditor, type NoteDraft } from './NoteEditor'
import { NoteView } from './NoteView'
import { errorText } from '../review/useChanges'
import { useMemoryUi, type UnsavedNote } from './store'
import { ago } from './time'
import './memory.css'

export { useMemoryUi } from './store'

/** What the main pane shows: the selected note, its editor, a new note, or the map of every link. */
type Mode =
  | { kind: 'read' }
  | { kind: 'edit'; note: MemoryNote; seen?: number; draft?: NoteDraft }
  | { kind: 'new'; slug: string; draft?: NoteDraft }
  | { kind: 'map' }

export function MemoryView({ workspace }: { workspace: Workspace }): JSX.Element {
  // Pending reads and editor state belong to the project that opened them.
  return <ProjectMemory key={workspace.path} workspace={workspace} />
}

function ProjectMemory({ workspace }: { workspace: Workspace }): JSX.Element {
  const root = workspace.path
  const api = window.api.memory
  const selected = useMemoryUi((s) => s.selected[root] ?? null)
  const unsaved = useMemoryUi((s) => s.unsaved[root])
  const select = useCallback((slug: string | null) => useMemoryUi.getState().select(root, slug), [root])

  const [notes, setNotes] = useState<MemoryNoteMeta[] | null>(null)
  const [listError, setListError] = useState('')
  const [readError, setReadError] = useState<{ slug: string; message: string } | null>(null)
  const [missing, setMissing] = useState<string | null>(null)
  const [note, setNote] = useState<MemoryNote | null>(null)
  const [backlinks, setBacklinks] = useState<MemoryNoteMeta[]>([])
  const layouts = useRef<LayoutCache>({})
  const latestRead = useRef(0)
  const latestList = useRef(0)
  const [query, setQuery] = useState('')
  const [searchError, setSearchError] = useState('')
  const [searchAttempt, retrySearch] = useState(0)
  const searchInput = useRef<HTMLInputElement>(null)
  const focusedHit = useRef<string | null>(null)
  const [hits, setHits] = useState<MemorySearchHit[] | null>(null)
  const [mode, setMode] = useState<Mode>({ kind: 'read' })
  const [error, setError] = useState('')
  const graph = useMemo(() => mode.kind === 'map' && notes ? memoryGraph(notes) : null, [mode.kind, notes])
  const live = useRef(selected)
  live.current = selected
  // Moves on when the user leaves what is open, so a late answer cannot replace the next view.
  const view = useRef(0)
  const viewKey = mode.kind === 'new' ? `new:${mode.slug}` : mode.kind === 'edit' ? `edit:${mode.note.slug}` : mode.kind === 'read' ? `read:${selected}` : mode.kind
  useLayoutEffect(() => () => { view.current++ }, [viewKey])
  const pendingSave = useRef<{ view: number; cancelled: boolean } | null>(null)

  const titleOf = useCallback((n: { slug: string; title: string }) => displayTitle(n, workspace.tasks), [workspace.tasks])
  // Stable, so the maps keep their layout across unrelated re-renders.
  const mapLabel = useCallback((slug: string, title: string) => titleOf({ slug, title }), [titleOf])
  const known = useMemo(() => {
    const slugs = new Set((notes ?? []).map((n) => n.slug))
    // A newly read note can precede its list update.
    if (note) slugs.add(note.slug)
    return slugs
  }, [notes, note])

  const loadNote = useCallback(
    async (slug: string | null): Promise<void> => {
      const request = ++latestRead.current
      setReadError(null)
      setMissing(null)
      if (!slug) {
        setNote(null)
        setBacklinks([])
        return
      }
      try {
        const [n, b] = await Promise.all([api.read(root, slug), api.backlinks(root, slug)])
        // A later selection wins over a slow read.
        if (live.current !== slug || latestRead.current !== request) return
        setMissing(n ? null : slug)
        setNote(n)
        setBacklinks(b)
      } catch (e) {
        if (live.current === slug && latestRead.current === request) setReadError({ slug, message: errorText(e) })
      }
    },
    [api, root]
  )

  const reload = useCallback(async (): Promise<void> => {
    const request = ++latestList.current
    try {
      const list = await api.list(root)
      if (request !== latestList.current) return
      setListError('')
      setNotes(list)
    } catch (e) {
      if (request !== latestList.current) return
      setListError(errorText(e) || 'Could not load notes.')
      retrySearch(attempt => attempt + 1)
    }
    await loadNote(live.current)
  }, [api, root, loadNote])

  // A new workspace starts clean; edits elsewhere (agents, git, an editor) refresh what is on screen.
  useEffect(() => {
    setNotes(null)
    setMode({ kind: 'read' })
    setQuery('')
    void reload()
    return api.onEvent((e) => {
      if (e.root === root) void reload()
    })
  }, [api, root, reload])

  useEffect(() => {
    void loadNote(selected)
  }, [selected, loadNote])

  // Open on something useful: the most recently touched plain note.
  useEffect(() => {
    if (!notes || mode.kind !== 'read' || selected) return
    const first = [...notes].filter((n) => groupOf(n.slug) === 'note').sort((a, b) => b.updatedAt - a.updatedAt)[0] ?? notes[0]
    if (first) select(first.slug)
  }, [notes, selected, mode.kind, select])

  // A new query invalidates the old matches. A live refresh of the same query does not.
  useEffect(() => setHits(null), [query])

  useEffect(() => {
    const q = query.trim()
    setSearchError('')
    if (!q) return
    let active = true
    const t = setTimeout(() => api.search(root, q, 30).then((results) => {
      if (!active) return
      focusedHit.current = document.querySelector<HTMLElement>('.mem-row:focus')?.dataset.slug ?? null
      setHits(results)
    }, (e) => {
      // The last results stay: only an answer can say that a note is gone.
      if (active) setSearchError(errorText(e) || 'Search failed.')
    }), 180)
    return () => { active = false; clearTimeout(t) }
  }, [api, root, query, notes, searchAttempt])

  useLayoutEffect(() => {
    const slug = focusedHit.current
    focusedHit.current = null
    if (!slug || document.activeElement !== document.body) return
    const row = document.querySelector<HTMLButtonElement>(`.mem-row[data-slug="${CSS.escape(slug)}"]`)
    ;(row ?? searchInput.current)?.focus()
  }, [hits])

  const open = useCallback(
    (slug: string): void => {
      if (!isValidSlug(slug)) return
      setError('')
      // The list can be stale or unavailable. Only a successful read can confirm absence.
      if (live.current === slug) void loadNote(slug)
      else select(slug)
      setMode({ kind: 'read' })
      requestAnimationFrame(() => {
        if (document.activeElement === document.body) document.querySelector<HTMLButtonElement>('.mem-row--on')?.focus()
      })
    },
    [loadNote, select]
  )

  // Only a list that was read can say that a linked note is missing.
  const wiki: WikiLinks = useMemo(
    () => ({ exists: (slug) => !notes || !!listError || known.has(slug), open }),
    [notes, listError, known, open]
  )

  function finishEditor(): void {
    setMode({ kind: 'read' })
    requestAnimationFrame(() => {
      const selector = mode.kind === 'edit' ? '.mem-doc__actions .btn' : '.mem-side__new'
      document.querySelector<HTMLButtonElement>(selector)?.focus()
    })
  }

  /** Cancel also ends a save of this editor that is still checking the note. */
  const cancelEditor = (): void => {
    if (pendingSave.current?.view === view.current) pendingSave.current.cancelled = true
    finishEditor()
  }

  const editing = mode.kind === 'edit' || mode.kind === 'new'
  const discardUnsaved = (item: UnsavedNote): void => useMemoryUi.getState().setUnsaved(root, (unsaved ?? []).filter((u) => u !== item))
  const continueUnsaved = (item: UnsavedNote): void => {
    discardUnsaved(item)
    setMode(item.note
      ? { kind: 'edit', note: item.note, seen: item.seen, draft: item.draft }
      : { kind: 'new', slug: item.draft.slug, draft: item.draft })
  }

  const refreshNotes = (): void => {
    setError('')
    void reload()
  }

  const showMap = (): void => {
    setMode({ kind: 'map' })
  }

  /** Someone may have written the note since it was found missing. */
  const create = async (slug: string): Promise<void> => {
    const at = view.current
    const left = (): boolean => live.current !== slug || view.current !== at
    setError('')
    try {
      const exists = await api.read(root, slug)
      if (left()) return
      if (exists) await loadNote(slug)
      else setMode({ kind: 'new', slug })
    } catch (e) {
      if (!left()) setError(errorText(e))
    }
  }

  const save = async (draft: NoteDraft): Promise<void> => {
    const at = view.current
    const job = pendingSave.current = { view: at, cancelled: false }
    let seen = mode.kind === 'edit' ? mode.seen : undefined
    // Going to another view or project after Save still saves. Its editor is gone, so the text is kept if that fails.
    const fail = (reason: string, advice = ''): void => {
      if (view.current === at) throw new Error(reason + advice)
      const { unsaved, setUnsaved } = useMemoryUi.getState()
      setUnsaved(root, [...(unsaved[root] ?? []), { draft, reason, seen, ...(mode.kind === 'edit' ? { note: mode.note } : {}) }])
    }
    try {
      const now = await api.read(root, draft.slug)
      if (job.cancelled) return
      if (mode.kind === 'new' && now) return fail('A note with this name already exists.')
      if (mode.kind === 'edit' && now?.updatedAt !== mode.seen) {
        // Said once: saving again after this is the user's decision.
        seen = now?.updatedAt
        if (view.current === at) setMode({ ...mode, seen })
        return fail(`This note was ${now ? 'changed' : 'deleted'} while you edited it.`, ' Save again to keep your text, or cancel to see the note as it is now.')
      }
      const tags = draft.tags.split(',').map((t) => t.trim()).filter(Boolean)
      await api.write(root, draft.slug, { title: draft.title.trim() || undefined, tags, body: draft.body })
    } catch (e) {
      if (job.cancelled) return
      if (view.current === at) throw e
      return fail(errorText(e))
    }
    if (view.current !== at) return
    if (live.current === draft.slug) void loadNote(draft.slug)
    else select(draft.slug)
    finishEditor()
  }

  const remove = async (): Promise<void> => {
    if (!note) return
    setError('')
    try {
      await api.remove(root, note.slug)
      if (live.current === note.slug) select(null)
    } catch (e) {
      setError(errorText(e))
    }
  }

  const seedArchitecture = async (): Promise<void> => {
    const at = view.current
    const from = live.current
    setError('')
    try {
      const exists = await api.read(root, 'architecture')
      if (!exists) await api.write(root, 'architecture', {
        title: 'Architecture',
        tags: ['overview'],
        body: `How ${workspace.name} fits together.\n\n## Modules\n\n- \n\n## Data flow\n\n- \n\n## Decisions\n\nRecord each one in [[decisions]] with the reason behind it.\n`
      })
      if (view.current !== at || live.current !== from) return
      select('architecture')
      setMode({ kind: 'read' })
    } catch (e) {
      setError(errorText(e))
    }
  }

  const grouped = useMemo(
    () =>
      GROUPS.map((g) => ({
        ...g,
        notes: (notes ?? []).filter((n) => groupOf(n.slug) === g.group).sort((a, b) => b.updatedAt - a.updatedAt)
      })).filter((g) => g.notes.length > 0),
    [notes]
  )

  const row = (n: { slug: string; title: string; updatedAt?: number; snippet?: string }): JSX.Element => {
    const Icon = iconOf(n.slug)
    const on = selected === n.slug && mode.kind !== 'new' && mode.kind !== 'map'
    return (
      <li key={n.slug}>
        <button
          type="button"
          className={`mem-row${on ? ' mem-row--on' : ''}`}
          data-slug={n.slug}
          style={{ '--group-color': `var(${groupInfo(groupOf(n.slug)).color})` } as React.CSSProperties}
          title={titleOf(n)}
          aria-current={on || undefined}
          onClick={() => open(n.slug)}
        >
          <Icon size={13} className="mem-row__icon" aria-hidden="true" />
          <span className="mem-row__title">{titleOf(n)}</span>
          {n.updatedAt !== undefined && <span className="mem-row__time">{ago(n.updatedAt)}</span>}
          {n.snippet && <span className="mem-row__snippet">{n.snippet.replace(/\*\*|`|^#+\s*/gm, '')}</span>}
        </button>
      </li>
    )
  }

  const empty = notes !== null && notes.length === 0

  const main = (): JSX.Element | null => {
    if (mode.kind === 'new') return <NoteEditor key={`new:${mode.slug}`} initialSlug={mode.slug} initialDraft={mode.draft} taken={known} onSave={save} onCancel={cancelEditor} />
    if (mode.kind === 'edit') return <NoteEditor key={`edit:${mode.note.slug}`} note={mode.note} initialDraft={mode.draft} taken={known} onSave={save} onCancel={cancelEditor} />
    if (notes === null && (!selected || mode.kind === 'map'))
      return listError ? null : <div className="mem-empty mem-empty--quiet" role="status">Loading notes…</div>
    if (mode.kind === 'map')
      return graph && graph.nodes.length ? (
        <MapLayouts.Provider value={layouts.current}>
          <MapView graph={graph} notes={notes ?? []} selected={selected} label={mapLabel} onOpen={open} />
        </MapLayouts.Provider>
      ) : (
        <div className="mem-empty mem-empty--quiet">
          <p>{notes ? 'Notes you link with [[name]] appear here as a map.' : 'Loading notes…'}</p>
        </div>
      )
    if (selected && readError?.slug === selected)
      return <div className="mem-empty mem-empty--quiet mem-error" role="alert">
        <p>Could not open “{selected}”. {readError.message}</p>
        <button type="button" className="btn" onClick={() => {
          const current = empty ? null : document.querySelector<HTMLButtonElement>('.mem-row--on')
          ;(current ?? document.querySelector<HTMLButtonElement>('.mem-side__new'))?.focus()
          void (empty ? reload() : loadNote(selected))
        }}>Retry</button>
      </div>
    if (empty && !selected)
      return (
        <div className="mem-empty">
          <span className="mem-empty__mark">
            <BookOpen size={26} aria-hidden="true" />
          </span>
          <h2>One memory for every agent</h2>
          <p>
            What one agent learns, the next one already knows. You and your agents read and write the same markdown notes, kept in{' '}
            <code>.wsa/memory</code> inside the project so they are committed with the code.
          </p>
          <ul className="mem-empty__points">
            <li>Agents search here before exploring, and record findings with memory tools.</li>
            <li>Each board task collects what was learned while working on it.</li>
            <li>A swarm keeps its mission board here.</li>
          </ul>
          <div className="mem-empty__actions">
            <button type="button" className="btn btn--primary" onClick={() => void seedArchitecture()}>
              <Plus size={14} aria-hidden="true" /> Start with an architecture note
            </button>
            <button type="button" className="btn" onClick={() => setMode({ kind: 'new', slug: '' })}>
              Blank note
            </button>
          </div>
        </div>
      )
    if (selected && missing === selected && known.has(selected))
      return <div className="mem-empty mem-empty--quiet" role="status">
        <p>The note “{selected}” is no longer available.</p>
        <button type="button" className="btn" onClick={() => void reload()}>Refresh notes</button>
      </div>
    if (selected && note?.slug !== selected && missing !== selected)
      return <div className="mem-empty mem-empty--quiet">Loading…</div>
    if (note && note.slug === selected)
      return (
        <NoteView
          key={note.slug}
          note={note}
          title={titleOf(note)}
          backlinks={backlinks}
          notes={notes ?? []}
          wiki={wiki}
          titleOf={titleOf}
          onEdit={() => setMode({ kind: 'edit', note, seen: note.updatedAt })}
          onDelete={() => void remove()}
          onShowOnMap={showMap}
        />
      )
    return (
      <div className="mem-empty mem-empty--quiet">
        <p>{selected && missing === selected ? `There is no note called "${selected}".` : 'Pick a note on the left.'}</p>
        {selected && missing === selected && isValidSlug(selected) && (
          <button type="button" className="btn" onClick={() => void create(selected)}>
            Create “{selected}”
          </button>
        )}
      </div>
    )
  }

  return (
    <div className="mem-view">
      <aside className="mem-side" aria-label="Notes">
        <div className="mem-side__head">
          <label className="mem-search">
            <Search size={13} aria-hidden="true" />
            <input ref={searchInput} type="search" placeholder="Search memory" aria-label="Search memory" value={query} onChange={(e) => setQuery(e.target.value)} />
          </label>
          <button type="button" className="icon-btn mem-side__new" title="New note" aria-label="New note" onClick={() => setMode({ kind: 'new', slug: '' })}>
            <Plus size={15} aria-hidden="true" />
          </button>
        </div>
        <div className="mem-switch" role="tablist" aria-label="Show">
          <button type="button" role="tab" aria-selected={mode.kind !== 'map'} className="mem-switch__opt" onClick={() => setMode({ kind: 'read' })}>
            <List size={13} aria-hidden="true" /> Notes
          </button>
          <button type="button" role="tab" aria-selected={mode.kind === 'map'} className="mem-switch__opt" onClick={showMap}>
            <Network size={13} aria-hidden="true" /> Map
          </button>
        </div>
        <div className="mem-side__list">
          {searchError && (
            <div className="mem-side__note mem-error" role="alert">
              <p>Could not search memory. {searchError}</p>
              <button type="button" className="btn" onClick={() => {
                searchInput.current?.focus()
                retrySearch(attempt => attempt + 1)
              }}>Retry</button>
            </div>
          )}
          {hits ? (
            hits.length ? (
              <ul className="mem-list">{hits.map((h) => row({ slug: h.slug, title: h.title, snippet: h.snippet }))}</ul>
            ) : (
              <p className="mem-muted mem-side__note">Nothing matches “{query.trim()}”.</p>
            )
          ) : query.trim() ? (
            // The full list would look like the result.
            !searchError && <p className="mem-muted mem-side__note">Searching…</p>
          ) : (
            grouped.map((g) => (
              <section key={g.group} className="mem-group">
                <h3 className="mem-label">
                  {g.label}
                  <span className="mem-group__count">{g.notes.length}</span>
                </h3>
                <ul className="mem-list">{g.notes.map(row)}</ul>
              </section>
            ))
          )}
        </div>
        <p className="mem-side__foot" title={`${root}/.wsa/memory`}>
          <code>.wsa/memory</code> · {notes?.length ?? 0} {notes?.length === 1 ? 'note' : 'notes'}
        </p>
      </aside>

      <section className="mem-main">
        {listError && (
          <p className="mem-error mem-error--banner" role="alert">
            {listError} <button type="button" className="btn" onClick={() => void reload()}>Retry</button>
          </p>
        )}
        {error && (
          <p className="mem-error mem-error--banner" role="alert">
            {error} <button type="button" className="btn" onClick={refreshNotes}>Refresh notes</button>
          </p>
        )}
        {unsaved?.map((item, i) => (
          <p key={i} className="mem-error mem-error--banner" role="alert">
            Your text for “{item.draft.slug}” was not saved. {item.reason}{' '}
            <button type="button" className="btn" disabled={editing} title={editing ? 'Close the open editor first' : undefined} onClick={() => continueUnsaved(item)}>Continue editing</button>{' '}
            <button type="button" className="btn" onClick={() => discardUnsaved(item)}>Discard</button>
          </p>
        ))}
        {main()}
      </section>
    </div>
  )
}

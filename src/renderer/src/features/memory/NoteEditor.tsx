import { useState } from 'react'
import { modifier } from '../../shortcuts'
import { isValidSlug, slugify, type MemoryNote } from '@shared/features/memory'

export interface NoteDraft {
  slug: string
  title: string
  tags: string
  body: string
}

interface Props {
  /** The note being edited; absent for a new note, whose name follows its title until edited by hand. */
  note?: MemoryNote
  initialSlug?: string
  /** Text to go on with, from an earlier save that failed. */
  initialDraft?: NoteDraft
  taken: ReadonlySet<string>
  onSave: (draft: NoteDraft) => Promise<void>
  onCancel: () => void
}

export function NoteEditor({ note, initialSlug = '', initialDraft, taken, onSave, onCancel }: Props): JSX.Element {
  const [draft, setDraft] = useState<NoteDraft>(() =>
    initialDraft ?? (note
      ? { slug: note.slug, title: note.title === note.slug ? '' : note.title, tags: note.tags.join(', '), body: note.body }
      : { slug: initialSlug, title: '', tags: '', body: '' })
  )
  const [slugTouched, setSlugTouched] = useState(!!(initialDraft?.slug || initialSlug))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  const fresh = !note
  const slugProblem = !fresh
    ? ''
    : !draft.slug
      ? 'Give the note a name.'
      : !isValidSlug(draft.slug)
        ? 'Use lowercase letters, digits and dashes.'
        : taken.has(draft.slug)
          ? 'A note with this name already exists.'
          : ''

  const save = async (): Promise<void> => {
    if (slugProblem || saving) return
    setSaving(true)
    setError('')
    try {
      await onSave(draft)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      setSaving(false)
    }
  }

  return (
    <form
      className="mem-editor"
      onSubmit={(e) => {
        e.preventDefault()
        void save()
      }}
      onKeyDown={(e) => {
        if (e.key === 's' && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) {
          e.preventDefault()
          void save()
        }
        if (e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          onCancel()
        }
      }}
    >
      <input
        className="mem-editor__title"
        autoFocus
        value={draft.title}
        placeholder="Untitled note"
        aria-label="Title"
        onChange={(e) => {
          const title = e.target.value
          setDraft((d) => ({ ...d, title, slug: fresh && !slugTouched ? slugify(title) : d.slug }))
        }}
      />
      <div className="mem-editor__meta">
        <label className="mem-editor__field">
          <span>Name</span>
          {fresh ? (
            <input
              value={draft.slug}
              aria-invalid={!!slugProblem && !!draft.slug}
              placeholder="architecture"
              onChange={(e) => {
                setSlugTouched(true)
                setDraft({ ...draft, slug: e.target.value.toLowerCase() })
              }}
            />
          ) : (
            <code className="mem-editor__slug">{draft.slug}</code>
          )}
        </label>
        <label className="mem-editor__field mem-editor__field--grow">
          <span>Tags</span>
          <input value={draft.tags} placeholder="api, decisions" onChange={(e) => setDraft({ ...draft, tags: e.target.value })} />
        </label>
      </div>
      {slugProblem && draft.slug && <p className="mem-hint">{slugProblem}</p>}
      <textarea
        className="mem-editor__body"
        value={draft.body}
        spellCheck={false}
        placeholder={'Write in markdown. Link other notes with [[name]].\n\nKeep it short: what is true, why, and where to look.'}
        aria-label="Body"
        onChange={(e) => setDraft({ ...draft, body: e.target.value })}
      />
      {error && (
        <p className="mem-error" role="alert">
          {error}
        </p>
      )}
      <div className="mem-editor__bar">
        <span className="mem-muted">{modifier}+S saves · Esc cancels</span>
        <button type="button" className="btn" onClick={onCancel}>
          Cancel
        </button>
        <button type="submit" className="btn btn--primary" disabled={!!slugProblem || saving}>
          {saving ? 'Saving…' : 'Save note'}
        </button>
      </div>
    </form>
  )
}

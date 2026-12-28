import { BookOpen } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { isValidSlug, taskNoteSlug, type MemoryNote } from '@shared/features/memory'
import { Markdown, type WikiLinks } from '../../components/Markdown'
import { useStore } from '../../store'
import { useMemoryUi } from './store'
import './memory.css'

function openInMemory(root: string, slug: string): void {
  useMemoryUi.getState().select(root, slug)
  useStore.getState().setView('memory')
}

/** What agents recorded while working on a task (its tasks/<id> memory note), live, with a jump to the Memory view. */
export function TaskKnowledge({ root, taskId }: { root: string; taskId: string }): JSX.Element | null {
  const slug = taskNoteSlug(taskId)
  const [note, setNote] = useState<MemoryNote | null>(null)

  useEffect(() => {
    let live = true
    const load = (): void => {
      window.api.memory.read(root, slug).then((n) => live && setNote(n), () => live && setNote(null))
    }
    load()
    const off = window.api.memory.onEvent((e) => {
      if (e.root === root && e.slugs.includes(slug)) load()
    })
    return () => {
      live = false
      off()
    }
  }, [root, slug])

  const wiki: WikiLinks = useMemo(() => ({ exists: isValidSlug, open: (target) => openInMemory(root, target) }), [root])

  if (!note || !note.body.trim()) return null
  return (
    <section className="mem-knowledge">
      <div className="mem-knowledge__head">
        <h3>What agents learned</h3>
        <button type="button" className="btn" onClick={() => openInMemory(root, slug)}>
          <BookOpen size={13} aria-hidden="true" /> Open in Memory
        </button>
      </div>
      <div className="mem-knowledge__body">
        <Markdown text={note.body} wiki={wiki} />
      </div>
    </section>
  )
}

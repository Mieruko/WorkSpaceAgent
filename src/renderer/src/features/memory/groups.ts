import { FileText, ListChecks, Users, type LucideIcon } from 'lucide-react'
import type { Task } from '@shared/types'

/** How the Memory view files a note: plain notes, swarm mission boards, and per-task knowledge. */
export type NoteGroup = 'note' | 'board' | 'task'

/**
 * Each group has one colour (a design token) and one shape, used the same way everywhere: the sidebar, the note
 * header, both maps and their legend. Notes are circles, boards diamonds, task knowledge squares.
 */
export const GROUPS: Array<{ group: NoteGroup; label: string; one: string; icon: LucideIcon; color: string; shape: 'circle' | 'diamond' | 'square' }> = [
  { group: 'note', label: 'Notes', one: 'Note', icon: FileText, color: '--accent', shape: 'circle' },
  { group: 'board', label: 'Swarm boards', one: 'Swarm board', icon: Users, color: '--st-waiting', shape: 'diamond' },
  { group: 'task', label: 'Task knowledge', one: 'Task knowledge', icon: ListChecks, color: '--st-working', shape: 'square' }
]

export function groupOf(slug: string): NoteGroup {
  if (slug.startsWith('tasks/')) return 'task'
  if (slug.startsWith('swarm-')) return 'board'
  return 'note'
}

export const groupInfo = (group: NoteGroup): (typeof GROUPS)[number] => GROUPS.find((g) => g.group === group)!

export const iconOf = (slug: string): LucideIcon => groupInfo(groupOf(slug)).icon

/** Task knowledge reads better under the task's own title than as "Task t1 knowledge". */
export function displayTitle(note: { slug: string; title: string }, tasks: Task[]): string {
  if (groupOf(note.slug) !== 'task') return note.title
  const task = tasks.find((t) => t.id === note.slug.slice('tasks/'.length))
  return task ? task.title : note.title
}

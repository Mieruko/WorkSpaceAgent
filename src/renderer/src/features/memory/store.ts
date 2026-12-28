import { create } from 'zustand'
import type { MemoryNote } from '@shared/features/memory'
import type { NoteDraft } from './NoteEditor'

/** Text that could not be saved after the user had already gone to another view or project. */
export interface UnsavedNote {
  draft: NoteDraft
  reason: string
  /** The edited note and its last known version; absent for a new note. */
  note?: MemoryNote
  seen?: number
}

interface MemoryUi {
  /** Slug the Memory view should show; set by "Open in Memory" links and by clicks inside the view. */
  selected: Record<string, string | null>
  select: (root: string, slug: string | null) => void
  unsaved: Record<string, UnsavedNote[]>
  setUnsaved: (root: string, notes: UnsavedNote[]) => void
}

export const useMemoryUi = create<MemoryUi>((set) => ({
  selected: {},
  select: (root, slug) => set((state) => ({ selected: { ...state.selected, [root]: slug } })),
  unsaved: {},
  setUnsaved: (root, notes) => set((state) => ({ unsaved: { ...state.unsaved, [root]: notes } }))
}))

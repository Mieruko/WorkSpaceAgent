import type { ChangeSet, ChangesMissing } from '@shared/features/tasks'

/** Whether evidence still describes the files on disk. `unknown` = the current files have not been read yet. */
export type Freshness = 'current' | 'outdated' | 'missing' | 'unknown'

export function freshness(evidenceRevision: string | undefined, currentRevision: string | undefined, hasEvidence = !!evidenceRevision): Freshness {
  if (!hasEvidence) return 'missing'
  if (!evidenceRevision || !currentRevision) return 'unknown'
  return evidenceRevision === currentRevision ? 'current' : 'outdated'
}

/** What evidence is compared with. Later work changes the project anyway, so finished tasks are not compared with it. */
export type Against = 'current' | 'accepted' | 'merged'

export function freshnessLabel(value: Freshness, against: Against = 'current'): string {
  if (value === 'missing') return 'Not recorded'
  if (value === 'current') return against === 'current' ? 'Matches current files' : `Covers the ${against} files`
  if (value === 'outdated') return against === 'current' ? 'Older files · check again' : `Covers other files than ${against}`
  return against === 'merged' ? 'Cannot be compared after the merge' : 'Not compared yet'
}

export const MISSING_TEXT: Record<ChangesMissing, string> = {
  'no-git': 'This project has no Git repository, so there is no list of changes. Open the folder to review the files.',
  'no-commit': 'This repository has no commit yet, so there is nothing to compare with. Commit once to see later changes here.',
  'no-folder': 'The project folder is missing. Restore it to see the changes.',
  'no-branch': 'The task checkout is gone, and its branch was deleted or changed, so these changes cannot be shown.'
}

/** What the reader must know about where a change list came from. */
export function sourceText(set: ChangeSet, shared: 'all' | 'files' = 'all'): string {
  if (set.source === 'branch') return 'Commits on the task branch. The checkout is merged or removed, so uncommitted edits are not included.'
  if (set.source === 'workspace') return `Uncommitted changes in the shared project folder${shared === 'files' ? ', limited to this task’s files' : ''}. Edits by you or other agents may be included.`
  return 'All changes in this task’s own checkout, committed or not.'
}

export function totals(set: ChangeSet): { added: number; removed: number; uncounted: number } {
  return set.files.reduce((sum, file) => ({
    added: sum.added + (file.added ?? 0),
    removed: sum.removed + (file.removed ?? 0),
    uncounted: sum.uncounted + (file.added === undefined ? 1 : 0)
  }), { added: 0, removed: 0, uncounted: 0 })
}

export const shortId = (id: string | undefined): string => id ? id.slice(0, 10) : 'unknown'

/** Lets only the newest request report back, so a slow answer never replaces the task opened after it. */
export function createLatest(): { run: <T>(work: Promise<T>, done: (value: T) => void, failed: (error: unknown) => void) => void; cancel: () => void } {
  let latest = 0
  return {
    run(work, done, failed) {
      const id = ++latest
      work.then((value) => { if (id === latest) done(value) }, (error) => { if (id === latest) failed(error) })
    },
    cancel() { latest++ }
  }
}

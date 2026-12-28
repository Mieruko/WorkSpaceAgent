import { useCallback, useEffect, useRef, useState } from 'react'
import type { ChangeRequest, ChangeSet } from '@shared/features/tasks'
import { createLatest } from './evidence'

export interface ChangesState {
  set?: ChangeSet
  loading: boolean
  error: string
  refresh: () => void
}

const message = (error: unknown): string => error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(error)

/**
 * The changes of one task, read again whenever `key` changes or the window regains focus. Results of an earlier
 * key are dropped at once, so evidence is never compared with another task's files.
 */
export function useChanges(root: string, request: ChangeRequest, key: string): ChangesState {
  const latest = useRef(createLatest())
  const current = useRef({ root, request })
  current.current = { root, request }
  const [state, setState] = useState<{ key: string; set?: ChangeSet; loading: boolean; error: string }>({ key, loading: true, error: '' })

  const refresh = useCallback(() => {
    const { root, request } = current.current
    setState((s) => ({ key, set: s.key === key ? s.set : undefined, loading: true, error: '' }))
    latest.current.run(window.api.tasks.changes(root, request),
      (set) => setState({ key, set, loading: false, error: '' }),
      // Old results next to an error would read as current ones.
      (error) => setState({ key, loading: false, error: message(error) }))
  }, [key])

  useEffect(() => {
    const requests = latest.current
    refresh()
    window.addEventListener('focus', refresh)
    return () => { window.removeEventListener('focus', refresh); requests.cancel() }
  }, [refresh])

  const own = state.key === key
  return { set: own ? state.set : undefined, loading: !own || state.loading, error: own ? state.error : '', refresh }
}

export { message as errorText }

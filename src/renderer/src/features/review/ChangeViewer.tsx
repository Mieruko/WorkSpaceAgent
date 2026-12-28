import { useEffect, useMemo, useRef, useState } from 'react'
import { FileMinus2, FilePen, FilePlus2, FileSymlink, RotateCcw, Search } from 'lucide-react'
import type { ChangedFile, ChangeRequest, ChangeStatus, FileDiff } from '@shared/features/tasks'
import { createLatest, MISSING_TEXT, shortId, sourceText, totals } from './evidence'
import { parsePatch } from './patch'
import { errorText, type ChangesState } from './useChanges'
import './review.css'

const ICONS: Record<ChangeStatus, typeof FilePen> = {
  added: FilePlus2, modified: FilePen, deleted: FileMinus2, renamed: FileSymlink, 'type changed': FilePen
}
const SIGNS = { add: <><span aria-hidden="true">+</span><span className="kb-sr-only">Added</span></>, del: <><span aria-hidden="true">−</span><span className="kb-sr-only">Removed</span></>, context: ' ', hunk: '', note: '' }
/** Rows drawn at once; the rest follows on request so a huge file cannot freeze the window. */
const ROWS = 1_500

function Counts({ file }: { file: ChangedFile }): JSX.Element {
  if (file.outside) return <span className="rv-counts">linked</span>
  if (file.binary) return <span className="rv-counts">binary</span>
  if (file.added === undefined) return <span className="rv-counts" title="Too large to count lines">large</span>
  return <span className="rv-counts">
    <span aria-hidden="true"><span className="rv-add">+{file.added}</span> <span className="rv-del">−{file.removed}</span></span>
    <span className="kb-sr-only">{file.added} lines added, {file.removed} removed</span>
  </span>
}

function Patch({ diff }: { diff: FileDiff }): JSX.Element {
  const rows = useMemo(() => parsePatch(diff.patch), [diff])
  const [shown, setShown] = useState(ROWS)
  if (diff.outside) return <p className="rv-empty">This file sits behind a link to a folder outside the project, so it is not shown. A task with such files cannot be merged. Remove the link or add it to .gitignore.</p>
  if (diff.binary) return <p className="rv-empty">Binary file. Open the folder to inspect it.</p>
  if (!rows.length) return <p className="rv-empty">No text changes. The file is empty, or only its name or mode changed.</p>
  return <>
    {diff.truncated && <p className="rv-warning" role="note">This file is too large to show in full. The diff below stops after {rows.length} lines. Open the folder to read the rest.</p>}
    <table className="rv-patch"><thead className="kb-sr-only"><tr><th scope="col">Old line</th><th scope="col">New line</th><th scope="col">Change</th><th scope="col">Text</th></tr></thead><tbody>
      {rows.slice(0, shown).map((row, index) => <tr key={index} className={`rv-row rv-row--${row.kind}`}>
        <td className="rv-num">{row.old}</td><td className="rv-num">{row.new}</td>
        <td className="rv-sign">{SIGNS[row.kind]}</td><td className="rv-text">{row.text || ' '}</td>
      </tr>)}
    </tbody></table>
    {rows.length > shown && <button type="button" className="kb-button rv-more" onClick={() => setShown(shown + ROWS * 2)}>
      Show more ({rows.length - shown} {diff.truncated ? 'more loaded lines, not the whole file' : 'lines left'})
    </button>}
    {diff.truncated && rows.length <= shown && <p className="rv-warning" role="note">The diff stops here. The file goes on.</p>}
  </>
}

/** Changed files on the left, one file's diff on the right. Used by the Kanban review and the Swarm task monitor. */
export function ChangeViewer({ root, request, requestKey, changes }: {
  root: string; request: ChangeRequest; requestKey: string; changes: ChangesState
}): JSX.Element {
  const { set, loading, error, refresh } = changes
  const [query, setQuery] = useState('')
  const [picked, setPicked] = useState<{ key: string; path: string }>()
  const [view, setView] = useState<{ id: string; diff?: FileDiff; error?: string }>()
  const latest = useRef(createLatest())
  const list = useRef<HTMLDivElement>(null)
  const search = query.trim().toLocaleLowerCase()
  const files = set?.files.filter((file) => !search || file.path.toLocaleLowerCase().includes(search)) ?? []
  const file = files.find((item) => picked?.key === requestKey && item.path === picked.path) ?? files[0]
  const id = file && set ? `${requestKey}\n${set.revision ?? set.head}\n${file.path}` : ''

  useEffect(() => {
    const requests = latest.current
    if (!id || !file) return
    requests.run(window.api.tasks.fileDiff(root, request, file.path),
      (diff) => setView({ id, diff }), (failure) => setView({ id, error: errorText(failure) }))
    return requests.cancel
    // Read again with every new list, even one with the same fingerprint: the open diff may be of an edit since undone.
  }, [id, set])

  const open = (index: number): void => {
    const next = files[Math.max(0, Math.min(files.length - 1, index))]
    if (!next) return
    setPicked({ key: requestKey, path: next.path })
    list.current?.querySelectorAll<HTMLButtonElement>('button')[files.indexOf(next)]?.focus()
  }
  const newer = !!file?.version && view?.id === id && !!view.diff?.version && view.diff.version !== file.version
  const sum = set && totals(set)
  const count = set ? set.files.length + set.omitted : 0

  return <div className="rv-changes" aria-busy={loading}>
    <div className="rv-summary">
      <p role="status">{error ? 'Changes could not be read.' : !set ? 'Reading changes…' : set.missing ? 'No change list' : !count ? 'No changes' : <>
        <strong>{count} file{count === 1 ? '' : 's'}</strong> · {set.omitted ? 'at least ' : ''}<span className="rv-add">+{sum!.added}</span> <span className="rv-del">−{sum!.removed}</span>
        {!!sum!.uncounted && ` · ${sum!.uncounted} without a line count`}{loading && ' · refreshing…'}</>}</p>
      <button type="button" className="kb-button" disabled={loading} onClick={refresh}><RotateCcw size={13} aria-hidden="true" />Refresh diff</button>
    </div>
    {error && <p className="rv-warning" role="alert">{error}</p>}
    {set?.missing && <p className="rv-warning">{MISSING_TEXT[set.missing]}</p>}
    {set?.source && <p className="rv-source">{sourceText(set, request.worktree || !request.files?.length ? 'all' : 'files')}{' '}
      Compared with Git commit <code>{shortId(set.base)}</code>{set.revision && <>. File snapshot <code title="A fingerprint of the files on disk. It is not a Git commit.">{shortId(set.revision)}</code>, not a commit</>}.</p>}
    {!!set?.omitted && <p className="rv-warning" role="note">Only the first {set.files.length} files are listed; {set.omitted} more changed. This is not the complete list.</p>}
    {set && set.files.length > 0 && <div className="rv-split">
      <div className="rv-files">
        {set.files.length > 8 && <label className="rv-search"><Search size={13} aria-hidden="true" />
          <input type="search" aria-label="Filter changed files" placeholder="Filter files" value={query} onChange={(event) => setQuery(event.target.value)} /></label>}
        <div className="rv-list" ref={list} role="listbox" aria-label="Changed files" onKeyDown={(event) => {
          const index = file ? files.indexOf(file) : 0
          const next = event.key === 'ArrowDown' ? index + 1 : event.key === 'ArrowUp' ? index - 1 : event.key === 'Home' ? 0 : event.key === 'End' ? files.length - 1 : undefined
          if (next === undefined) return
          event.preventDefault()
          open(next)
        }}>
          {files.map((item) => {
            const Icon = ICONS[item.status]
            const slash = item.path.lastIndexOf('/') + 1
            return <button key={item.path} type="button" role="option" className="rv-file" aria-selected={item === file} tabIndex={item === file ? 0 : -1}
              title={`${item.path} (${item.status}${item.from ? ` from ${item.from}` : ''})`} onClick={() => setPicked({ key: requestKey, path: item.path })}>
              <Icon size={14} aria-hidden="true" className={`rv-icon rv-icon--${item.status.replace(' ', '-')}`} />
              <span className="rv-path"><span className="rv-name">{item.path.slice(slash)}</span>{slash > 0 && <span className="rv-folder">{item.path.slice(0, slash - 1)}</span>}</span>
              <span className="kb-sr-only">{item.status}</span>
              <Counts file={item} />
            </button>
          })}
          {!files.length && <p className="rv-empty">No file matches “{query}”.</p>}
        </div>
      </div>
      <section className="rv-diff" aria-label={file ? `Diff of ${file.path}` : 'Diff'} tabIndex={0}>
        {file && <header className="rv-diff-head"><code>{file.from ? `${file.from} → ${file.path}` : file.path}</code><span>{file.status}</span></header>}
        {newer && <p className="rv-warning" role="status">This file changed after the list was read, so the diff below is newer than the counts and checks shown here. <button type="button" className="kb-button" disabled={loading} onClick={refresh}>Read the changes again</button></p>}
        {file && (view?.id !== id ? <p className="rv-empty">Loading diff…</p>
          : view.error ? <p className="rv-warning" role="alert">{view.error}</p>
          : view.diff && <Patch key={id} diff={view.diff} />)}
      </section>
    </div>}
  </div>
}

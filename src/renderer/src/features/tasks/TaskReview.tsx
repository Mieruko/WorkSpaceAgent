import { useEffect, useMemo, useRef, useState } from 'react'
import type { Task, Workspace } from '@shared/types'
import { openTarget } from '../../navigate'
import { useStore } from '../../store'
import { accountLabel, deliveryLabels } from '../quota/format'
import { useQuota } from '../quota/store'
import { resolveUnknownDelivery, verifyTask } from './execution'
import { TaskKnowledge } from '../memory/TaskKnowledge'
import { boardChecks, boardReport, mergeBlockers } from '../review/build'
import { ChangeViewer } from '../review/ChangeViewer'
import { FreshnessBadge, HandoffPanel } from '../review/HandoffPanel'
import { errorText, useChanges } from '../review/useChanges'

export function TaskReview({ workspace, task, onClose }: { workspace: Workspace; task: Task; onClose: () => void }): JSX.Element {
  const dialog = useRef<HTMLDialogElement>(null)
  const [error, setError] = useState('')
  const [merging, setMerging] = useState(false)
  const { worktree, verification, delivery } = task
  const readings = useQuota((s) => s.readings)
  const pane = workspace.panes.findIndex((item) => item.id === delivery?.paneId)
  const request = useMemo(() => ({ worktree }), [worktree])
  // Read the files again after each check run and merge, not only when the dialog opens.
  const key = [workspace.id, task.id, worktree?.path, worktree?.mergedCommit, verification?.checkedAt].join('|')
  const changes = useChanges(workspace.path, request, key)
  const { set, loading } = changes
  const busy = verification?.status === 'running' || task.status === 'in_progress' ||
    delivery?.state === 'sending' || delivery?.state === 'unknown'
  const merged = !!worktree?.mergedCommit
  // The saved path can be stale: only the change list knows whether the checkout still exists.
  const checkout = worktree && set?.source === 'worktree' ? worktree.path : undefined
  const configured = !!task.checkCommands?.length
  const unchecked = task.checklist?.filter((item) => !item.done).length ?? 0
  const evidence = boardChecks(task, set)
  const stale = !merged && verification?.status !== 'running' && evidence === 'outdated'
  const blockers = merged ? [] : mergeBlockers(task, set, loading)
  const canMerge = !merged && !merging && !blockers.length

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null
    dialog.current?.showModal()
    return () => previous?.focus()
  }, [])

  async function merge(): Promise<void> {
    if (!worktree || !set?.revision || !canMerge) return
    setMerging(true)
    setError('')
    try {
      const result = await window.api.tasks.merge(workspace.path, worktree, task.title, set.revision, task.checkCommands ?? [])
      useStore.getState().updateTask(workspace.id, task.id, { worktree: { ...worktree, ...result } })
    } catch (e) { setError(errorText(e)); changes.refresh() }
    finally { setMerging(false) }
  }

  return (
    <dialog ref={dialog} className="kb-review-dialog" aria-labelledby="task-review-title"
      onCancel={(e) => { e.preventDefault(); if (!merging) onClose() }}>
      <header className="kb-review-head">
        <div><h2 id="task-review-title">{task.title}</h2><p className="kb-hint">Review the changes and check results before completing this task.</p></div>
        <button className="kb-button" disabled={merging} onClick={onClose}>Close</button>
      </header>
      <div className="kb-review-body">
        {delivery?.state === 'unknown' && <section className="kb-review-delivery">
          <h3>{deliveryLabels.unknown}</h3>
          <p>{pane < 0 ? 'The pane this task was sent to is gone.' : `Sent to pane ${pane + 1}.`}
            {delivery.accountId && ` Account: ${accountLabel(readings, delivery.accountId)}.`}
            {!worktree ? ' It has no checkout of its own, so the changes below can come from other work.'
              : checkout ? ' Its checkout is still here, see the changes below.'
              : set?.source === 'branch' ? ' Its checkout is gone. The changes below are only what was committed on its branch.'
              : set?.missing ? ' Its checkout was not found, so the changes cannot show whether it was received.'
              : loading ? ' Looking for its checkout…' : ' Its checkout could not be read.'}</p>
          <p className="kb-hint">Look for this task {set?.missing ? '' : 'in the changes and '}in the session history of the CLI. If it was received, do not send it again.</p>
          <div className="kb-review-actions">
            <button className="kb-button" onClick={() => {
              resolveUnknownDelivery(workspace.id, task.id, 'review')
              // The card moves to another column, which would close this review.
              openTarget({ kind: 'task', workspaceId: workspace.id, taskId: task.id, review: true })
            }}>I found completed work · review</button>
            <button className="kb-button" onClick={() => { resolveUnknownDelivery(workspace.id, task.id); onClose() }}>I checked · task was not received</button>
          </div>
        </section>}
        <section>
          <div className="kb-review-section-head"><h3>Changes{worktree && ` · ${worktree.branch}`}</h3>
            <button className="kb-button" title={checkout ?? workspace.path} onClick={() => window.api.openPath(checkout ?? workspace.path)}>{checkout || !worktree ? 'Open folder' : 'Open project folder'}</button>
          </div>
          <ChangeViewer root={workspace.path} request={request} requestKey={key} changes={changes} />
        </section>
        <section>
          <div className="kb-review-section-head"><h3>Checks · {verification?.status ?? 'not run'}</h3>
            {verification && verification.status !== 'running' && <FreshnessBadge value={evidence} against={merged ? 'merged' : 'current'} />}
            <button className="kb-button" disabled={busy || merging || merged}
              onClick={() => void verifyTask(workspace.id, task.id)}>Run checks</button>
          </div>
          {!configured && <p className="kb-hint">No automatic checks configured. Review the changes manually.</p>}
          {stale && <p className="kb-error" role="status">{verification?.results.length ? 'Files changed after these checks ran. Run checks again.' : 'Files changed since this task was last inspected.'}</p>}
          {verification?.error && <p className="kb-error" role="alert">{verification.error}</p>}
          {verification?.results.map((result, index) => (
            <details key={index} open={result.exitCode !== 0} className="kb-check-result">
              <summary>{result.exitCode === 0 ? 'Passed' : 'Failed'}{stale && ' on older files'} · {result.command} · {(result.durationMs / 1000).toFixed(1)}s</summary>
              <pre className="kb-output">{result.output || '(No output)'}</pre>
            </details>
          ))}
        </section>
        {!!task.checklist?.length && (
          <section><h3>Acceptance checklist · {unchecked ? `${unchecked} open` : 'complete'}</h3>{task.checklist.map((item) => (
            <label key={item.id} className="kb-check-label">
              <input type="checkbox" checked={item.done} disabled={merging} onChange={(e) =>
                useStore.getState().updateTask(workspace.id, task.id, { checklist: task.checklist!.map((current) =>
                  current.id === item.id ? { ...current, done: e.target.checked } : current) })} />
              <span>{item.text}</span>
            </label>
          ))}</section>
        )}
        <TaskKnowledge root={workspace.path} taskId={task.id} />
        <HandoffPanel key={task.id} ready={!loading} report={() => boardReport(task, set, workspace.path)} />
        {error && <p className="kb-error" role="alert">{error}</p>}
      </div>
      {worktree && <footer className="kb-review-foot">
        <p id="task-merge-state" className="kb-hint">{merged ? `Merged into ${worktree.baseBranch}. You can mark this task Done.` :
          blockers.length ? <><strong>Before merging:</strong> {blockers.join(' · ')}</> :
          `Commits task changes and merges into ${worktree.baseBranch}. Your workspace must have no local changes.`}</p>
        <button className="kb-button kb-button-primary" aria-describedby="task-merge-state" disabled={!canMerge} onClick={() => void merge()}>
          {merging ? 'Merging…' : merged ? 'Merged' : 'Commit & merge'}
        </button>
      </footer>}
    </dialog>
  )
}

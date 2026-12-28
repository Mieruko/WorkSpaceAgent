import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { DragEvent, FormEvent } from 'react'
import { AGENT_PRESETS, TASK_COLUMNS, isModelAgent } from '@shared/types'
import type { AgentStatus, Task, TaskStatus, Workspace } from '@shared/types'
import { ArrowRightLeft, ChevronDown, Pencil, Plus, SendHorizontal, Trash2 } from 'lucide-react'
import { useRowFocus } from '../features/accounts/useRowFocus'
import { useArrival } from '../navigate'
import { useStore } from '@renderer/store'
import { AgentIcon } from './AgentIcon'
import { blockedReason, completionError, dependencyError } from '@shared/task-policy'
import { fieldsOf, TaskFields, taskOptions } from '../features/tasks/TaskFields'
import { TaskReview } from '../features/tasks/TaskReview'
import { sendTaskToPane, useDispatch } from '../features/quota/dispatch'
import { accountLabel, deliveryLabels } from '../features/quota/format'
import { useQuota } from '../features/quota/store'
import { completeTask, resolveUnknownDelivery, returnTaskToTodo, taskPaneBusy } from '../features/tasks/execution'
import './kanban.css'

const TASK_DRAG_TYPE = 'application/x-workspace-agent-task'

type Draft = { title: string; description: string; fields: ReturnType<typeof fieldsOf> }
const additions = new Map<string, Draft & { detailsOpen: boolean; isolationEdited: boolean }>()
const edits = new Map<string, Draft>()

function AddTaskForm({ workspace }: { workspace: Workspace }) {
  const addTask = useStore((state) => state.addTask)
  const draft = additions.get(workspace.id)
  const [title, setTitle] = useState(draft?.title ?? '')
  const [description, setDescription] = useState(draft?.description ?? '')
  const [detailsOpen, setDetailsOpen] = useState(draft?.detailsOpen ?? false)
  const [fields, setFields] = useState(draft?.fields ?? fieldsOf())
  const [support, setSupport] = useState<{ usable: boolean; reason?: string }>({ usable: false })
  const isolationEdited = useRef(draft?.isolationEdited ?? false)
  useLayoutEffect(() => {
    if (!title && !description && !detailsOpen && !isolationEdited.current && !fields.commands && !fields.checklist && !fields.dependsOn.length) {
      additions.delete(workspace.id)
    } else {
      additions.set(workspace.id, { title, description, fields, detailsOpen, isolationEdited: isolationEdited.current })
    }
  }, [workspace.id, title, description, fields, detailsOpen])
  const titleInput = useRef<HTMLInputElement>(null)

  useEffect(() => {
    let cancelled = false
    window.api.tasks.worktreeSupport(workspace.path).then((result) => {
      if (cancelled) return
      setSupport(result)
      if (!isolationEdited.current) setFields((value) => ({ ...value, isolated: result.usable }))
    }).catch(() => { if (!cancelled) setSupport({ usable: false, reason: 'Could not inspect Git. Tasks default to the workspace folder.' }) })
    return () => { cancelled = true }
  }, [workspace.path])

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!title.trim()) return
    addTask(workspace.id, title.trim(), description.trim(), taskOptions(fields))
    setTitle('')
    setDescription('')
    isolationEdited.current = false
    setFields(fieldsOf(undefined, support.usable))
    setDetailsOpen(false)
    titleInput.current?.focus()
  }

  return (
    <form className="kb-add-form" onSubmit={submit} aria-label="Add a task" onKeyDown={e => {
      if (e.key === 'Escape' && detailsOpen) {
        e.stopPropagation()
        setDetailsOpen(false)
        titleInput.current?.focus()
      }
    }}>
      <input
        ref={titleInput}
        className="kb-input"
        aria-label="New task title"
        placeholder="Add a task…"
        value={title}
        onChange={(event) => setTitle(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && event.nativeEvent.isComposing) event.preventDefault()
        }}
      />
      {detailsOpen && (
        <>
        <textarea
          className="kb-textarea"
          aria-label="New task description"
          placeholder="Description (optional)"
          rows={3}
          value={description}
          onChange={(event) => setDescription(event.target.value)}
        />
        <TaskFields workspace={workspace} value={fields} onChange={(value) => {
          if (value.isolated !== fields.isolated) isolationEdited.current = true
          setFields(value)
        }} />
        </>
      )}
      {!detailsOpen && <p className="kb-hint">{fields.isolated ? 'Separate Git worktree' : 'Workspace folder'} · add details for checks and dependencies</p>}
      {support.reason && <p className="kb-hint">{support.reason}</p>}
      <div className="kb-form-actions">
        <button
          className="kb-button kb-button-quiet"
          type="button"
          aria-expanded={detailsOpen}
          onClick={() => setDetailsOpen((open) => !open)}
        >
          {detailsOpen ? 'Hide details' : 'Add details'}
        </button>
        <button className="kb-button kb-button-primary" type="submit" disabled={!title.trim()}>
          <Plus size={13} />
          Add
        </button>
      </div>
    </form>
  )
}

function deliveryPending(task: Task): boolean {
  return !!task.delivery && task.delivery.state !== 'failed'
}

function TaskCard({
  task, workspace, statuses, dragging, onMove, onDragStart, onDragEnd
}: {
  task: Task
  workspace: Workspace
  statuses: Record<string, AgentStatus>
  dragging: boolean
  onMove: (task: Task, status: TaskStatus) => void
  onDragStart: (event: DragEvent<HTMLElement>, taskId: string) => void
  onDragEnd: () => void
}) {
  const updateTask = useStore((state) => state.updateTask)
  const deleteTask = useStore((state) => state.deleteTask)
  const setFocused = useStore((state) => state.setFocused)
  const setView = useStore((state) => state.setView)
  const key = JSON.stringify([workspace.id, task.id])
  const draft = edits.get(key)
  const [editing, setEditing] = useState(!!draft)
  const [title, setTitle] = useState(draft?.title ?? task.title)
  const [description, setDescription] = useState(draft?.description ?? task.description)
  const [menuOpen, setMenuOpen] = useState(false)
  const [fields, setFields] = useState(draft?.fields ?? fieldsOf(task))
  useLayoutEffect(() => {
    if (editing) edits.set(key, { title, description, fields })
    else edits.delete(key)
  }, [key, editing, title, description, fields])
  const [reviewOpen, setReviewOpen] = useState(false)
  const moveButton = useRef<HTMLButtonElement>(null)
  const editButton = useRef<HTMLButtonElement>(null)
  const [moving, setMoving] = useState(false)
  function finishEditing(): void {
    setEditing(false)
    setSendError('')
    requestAnimationFrame(() => editButton.current?.focus())
  }
  const card = useRef<HTMLElement>(null)
  useArrival('task', target => {
    if (target.workspaceId !== workspace.id || target.taskId !== task.id || !card.current) return false
    card.current.scrollIntoView({ block: 'center', inline: 'nearest' })
    card.current.focus({ preventScroll: true })
    if (target.review) setReviewOpen(true)
    return true
  })
  const [sendError, setSendError] = useState('')
  const preparing = useDispatch((s) => !!s.preparing[`${workspace.id}:${task.id}`])
  const starting = useDispatch((s) => Object.values(s.launching).some((l) => l.workspaceId === workspace.id && l.taskId === task.id))
  const delivery = task.delivery
  const readings = useQuota((s) => s.readings)
  const queued = useDispatch((s) => s.queue.some((q) => q.workspaceId === workspace.id && q.taskId === task.id))
  const busy = deliveryPending(task) || queued || preparing || starting || task.status === 'in_progress' || task.verification?.status === 'running'
  const blocked = blockedReason(workspace, task)
  const sendArea = useRef<HTMLDivElement>(null)
  const sendButton = useRef<HTMLButtonElement>(null)
  const paneId = delivery?.paneId ?? task.paneId
  const paneIndex = workspace.panes.findIndex((pane) => pane.id === paneId)
  const pane = workspace.panes[paneIndex]
  const paneStatus = pane ? (statuses[pane.id] ?? 'starting') : undefined

  useEffect(() => {
    if (!menuOpen) return
    function outsideClick(event: PointerEvent) {
      if (event.target instanceof Node && !sendArea.current?.contains(event.target)) {
        setMenuOpen(false)
      }
    }
    const menu = sendArea.current?.querySelector<HTMLElement>('.kb-pane-menu')
    menu?.querySelector<HTMLButtonElement>('button:enabled')?.focus()
    menu?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    document.addEventListener('pointerdown', outsideClick)
    return () => document.removeEventListener('pointerdown', outsideClick)
  }, [menuOpen])

  function startEditing() {
    if (busy || task.worktree?.mergedCommit) return
    setTitle(task.title)
    setDescription(task.description)
    setFields(fieldsOf(task))
    setSendError('')
    setMenuOpen(false)
    setEditing(true)
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!title.trim()) return
    const options = taskOptions(fields, task)
    const error = dependencyError(workspace.tasks, task.id, options.dependsOn ?? [])
    if (error) { setSendError(error); return }
    try {
      updateTask(workspace.id, task.id, { title: title.trim(), description: description.trim(), ...options })
      finishEditing()
    } catch (e) { setSendError(e instanceof Error ? e.message : String(e)) }
  }

  function sendToPane(paneId: string) {
    try {
      sendTaskToPane(workspace.id, task.id, paneId)
      setSendError('')
      setMenuOpen(false)
    } catch (e) {
      setSendError(e instanceof Error ? e.message : String(e))
    }
  }

  return (
    <article
      ref={card}
      tabIndex={-1}
      data-task={task.id}
      className={`kb-card${dragging ? ' kb-card-dragging' : ''}`}
      aria-label={task.title}
      draggable={!editing && !menuOpen && !busy}
      onDragStart={(event) => onDragStart(event, task.id)}
      onDragEnd={onDragEnd}
    >
      {editing ? (
        <form
          className="kb-edit-form"
          onSubmit={save}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
              event.preventDefault()
              event.stopPropagation()
              finishEditing()
            }
          }}
        >
          <input
            className="kb-input"
            aria-label="Task title"
            autoFocus={!draft}
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && event.nativeEvent.isComposing) event.preventDefault()
            }}
          />
          <textarea
            className="kb-textarea"
            aria-label="Task description"
            rows={4}
            value={description}
            onChange={(event) => setDescription(event.target.value)}
          />
          <TaskFields workspace={workspace} task={task} value={fields} onChange={setFields} />
          {sendError && <p className="kb-error" role="alert">{sendError}</p>}
          <div className="kb-form-actions">
            <button className="kb-button kb-button-primary" type="submit" disabled={!title.trim()}>
              Save
            </button>
            <button className="kb-button" type="button" onClick={finishEditing}>
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <>
          <h3 className="kb-card-title" onDoubleClick={startEditing} title="Double-click to edit">
            {task.title}
          </h3>
          {task.description && <p className="kb-description">{task.description}</p>}
        </>
      )}

      {paneId && (
        pane ? (
          <button
            className="kb-pane-chip"
            type="button"
            title={`Open pane ${paneIndex + 1} (${paneStatus})`}
            onClick={() => {
              setFocused(pane.id)
              setView('agents')
            }}
          >
            <AgentIcon kind={pane.agent} size="dot" />
            <span className="kb-chip-label">
              {AGENT_PRESETS[pane.agent].label}, pane {paneIndex + 1}
            </span>
            <span className={`kb-status-dot kb-status-${paneStatus}`} aria-hidden="true" />
            <span className="kb-status">{paneStatus}</span>
          </button>
        ) : (
          <span className="kb-pane-chip kb-pane-removed">Pane removed</span>
        )
      )}

      {!editing && <div className="kb-task-state" aria-live="polite">
        {queued && !delivery && <p className="kb-hint">Queued</p>}
        {delivery && (
          <p className={delivery.state === 'failed' || delivery.state === 'unknown' ? 'kb-error' : 'kb-hint'}>
            <strong>{deliveryLabels[delivery.state]}</strong>
            {delivery.accountId && <> · {accountLabel(readings, delivery.accountId)}</>}
          </p>
        )}
        {delivery?.state === 'unknown' && <>
          <p className="kb-hint">Check the original terminal and session history for this task. If it reached the CLI, do not resend it.</p>
          <button type="button" className="kb-button" onClick={() => resolveUnknownDelivery(workspace.id, task.id, 'review')}>
            I found completed work · review
          </button>
          <button type="button" className="kb-button" onClick={() => resolveUnknownDelivery(workspace.id, task.id)}>
            I checked · task was not received
          </button>
        </>}
        {blocked && <p className="kb-blocked">{blocked}</p>}
        {preparing && <p className="kb-hint">Preparing worktree…</p>}
        {starting && <p className="kb-hint">Starting agent in task checkout…</p>}
        {task.worktree && <p className="kb-hint">{task.worktree.mergedCommit ? 'Merged' : 'Isolated'} · {task.worktree.branch}</p>}
        {task.isolated && !task.worktree && <p className="kb-hint">Separate Git worktree</p>}
        {!!task.checkCommands?.length && !task.verification && <p className="kb-hint">{task.checkCommands.length} check{task.checkCommands.length === 1 ? '' : 's'} configured</p>}
        {task.verification && <p className={`kb-verification kb-verification-${task.verification.status}`}>
          {task.verification.status === 'running' ? 'Running checks…' : task.verification.status === 'passed' ? 'All checks passed' :
            task.verification.status === 'failed' ? 'Checks failed · inspect results' : 'Manual review · no checks configured'}
        </p>}
        {task.runError && <p className="kb-error" role="alert">{task.runError}</p>}
        {task.status === 'in_progress' && delivery?.state !== 'unknown' && delivery?.state !== 'sending' && <button className="kb-button" type="button" onClick={() => {
            returnTaskToTodo(workspace.id, task.id)
          }}>Return to To do</button>}
        {!!task.checklist?.length && <p className="kb-hint">Acceptance: {task.checklist.filter((item) => item.done).length}/{task.checklist.length}</p>}
        {(task.worktree || task.verification || task.status === 'review') && <button className="kb-button kb-review-open"
          type="button" onClick={() => setReviewOpen(true)}>Review changes & checks</button>}
        {task.status === 'review' && <button className="kb-button kb-button-primary" type="button"
          disabled={deliveryPending(task) || !!completionError(task)} title={completionError(task)} onClick={() => {
            void completeTask(workspace.id, task.id).then(() => setSendError('')).catch((e) => setSendError(e instanceof Error ? e.message : String(e)))
          }}>Mark Done</button>}
      </div>}
      {reviewOpen && <TaskReview workspace={workspace} task={task} onClose={() => setReviewOpen(false)} />}

      {!editing && (
        <>
          <div className="kb-card-actions">
            <div onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setMoving(false) }}
              onKeyDown={e => {
                if (!moving || e.key !== 'Escape') return
                e.stopPropagation()
                setMoving(false)
                moveButton.current?.focus()
              }}>
              <button ref={moveButton} type="button" className="kb-button kb-button-icon" aria-label="Move task" title="Move task"
                disabled={busy} aria-expanded={moving} onClick={() => setMoving(!moving)}>
                <ArrowRightLeft size={13} />
              </button>
              {moving && <div className="kb-move" role="group" aria-label="Move to">
                {TASK_COLUMNS.filter(c => c.status !== task.status && c.status !== 'in_progress').map(c =>
                  <button type="button" key={c.status} className="kb-button"
                    onClick={() => {
                      moveButton.current?.focus()
                      setMoving(false)
                      onMove(task, c.status)
                    }}>Move to {c.label}</button>)}
              </div>}
            </div>
            <button ref={editButton} className="kb-button kb-button-icon" type="button" disabled={busy || !!task.worktree?.mergedCommit} onClick={startEditing} aria-label="Edit task" title="Edit">
              <Pencil size={13} />
            </button>
            <button
              className="kb-button kb-button-icon kb-button-danger"
              aria-label="Delete task"
              title="Delete"
              type="button"
              disabled={busy}
              onClick={() => {
                if (window.confirm(`Delete task "${task.title}"?${task.worktree ? '\nThe Git branch and worktree will be kept.' : ''}`)) deleteTask(workspace.id, task.id)
              }}
            >
              <Trash2 size={13} />
            </button>
          </div>
          <div className="kb-send-area" ref={sendArea}
            onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setMenuOpen(false) }}
            onKeyDown={e => {
              if (menuOpen && e.key === 'Escape') {
                e.stopPropagation()
                setMenuOpen(false)
                sendButton.current?.focus()
              }
            }}>
            <button
              ref={sendButton}
              className="kb-button kb-send-button"
              type="button"
              disabled={busy || !!blocked || !!task.worktree?.mergedCommit}
              aria-expanded={menuOpen}
              onClick={() => {
                setSendError('')
                setMenuOpen((open) => !open)
              }}
            >
              <SendHorizontal size={13} />
              <span>Send to agent</span>
              <ChevronDown size={13} className="kb-send-caret" />
            </button>
            {menuOpen && !busy && (
              <div className="kb-pane-menu" role="group" aria-label="Choose an agent pane">
                {workspace.panes.length === 0 && <p className="kb-empty-menu">No panes available</p>}
                {workspace.panes.map((targetPane, index) => {
                  const status = statuses[targetPane.id] ?? 'starting'
                  const unavailable = targetPane.swarmId ? 'Reserved for a swarm'
                    : task.isolated && !isModelAgent(targetPane.agent) ? 'Isolated tasks require Claude Code, Codex or Antigravity'
                    : undefined
                  return (
                    <button
                      className="kb-pane-option"
                      type="button"
                      disabled={!!unavailable || status !== 'idle' || taskPaneBusy(workspace, targetPane.id)}
                      title={unavailable}
                      key={targetPane.id}
                      onClick={() => sendToPane(targetPane.id)}
                    >
                      <AgentIcon kind={targetPane.agent} size="dot" />
                      <span className="kb-option-label">
                        {AGENT_PRESETS[targetPane.agent].label}, pane {index + 1}
                        {targetPane.accountId && <> · {accountLabel(readings, targetPane.accountId)}</>}
                        {targetPane.swarmId ? ' · Swarm' : unavailable && ' · Shared tasks only'}
                      </span>
                      <span className={`kb-status-dot kb-status-${status}`} aria-hidden="true" />
                      <span className="kb-status">{status}</span>
                    </button>
                  )
                })}
              </div>
            )}
            {sendError && <p className="kb-error" role="alert">{sendError}</p>}
          </div>
        </>
      )}
    </article>
  )
}

export function KanbanBoard({ workspace }: { workspace: Workspace }) {
  const statuses = useStore((state) => state.statuses)
  const moveTask = useStore((state) => state.moveTask)
  const onRowFocus = useRowFocus('data-task', '.kb-add-form input')
  const draggedTask = useRef<{ workspaceId: string; taskId: string } | null>(null)
  const [draggingId, setDraggingId] = useState<string | null>(null)
  const [dragOver, setDragOver] = useState<TaskStatus | null>(null)
  const [boardError, setBoardError] = useState('')
  const boardAlert = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (boardError) boardAlert.current?.scrollIntoView({ block: 'nearest' })
  }, [boardError])

  useEffect(() => {
    draggedTask.current = null
    setDraggingId(null)
    setDragOver(null)
    setBoardError('')
  }, [workspace.id])

  async function move(task: Task, status: TaskStatus, focus = false): Promise<void> {
    try {
      if (deliveryPending(task) || task.status === 'in_progress' || task.verification?.status === 'running') throw new Error('Wait for the current run to finish before moving this task.')
      if (status === 'in_progress') throw new Error('Use Send to agent to start a task.')
      if (status === 'done') await completeTask(workspace.id, task.id)
      else moveTask(workspace.id, task.id, status)
      setBoardError('')
      if (focus) requestAnimationFrame(() => {
        if (document.activeElement === document.body && useStore.getState().activeWorkspaceId === workspace.id) {
          document.querySelector<HTMLElement>('[data-task="' + CSS.escape(task.id) + '"]')?.focus()
        }
      })
    } catch (e) { setBoardError(e instanceof Error ? e.message : String(e)) }
  }

  function finishDrag() {
    draggedTask.current = null
    setDraggingId(null)
    setDragOver(null)
  }

  function startDrag(event: DragEvent<HTMLElement>, taskId: string) {
    if (event.target instanceof Element && event.target.closest('button, input, textarea')) {
      event.preventDefault()
      return
    }
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData(TASK_DRAG_TYPE, taskId)
    draggedTask.current = { workspaceId: workspace.id, taskId }
    setDraggingId(taskId)
  }

  return (
    <div className="kb-board" onFocus={onRowFocus} aria-label={`${workspace.name} task board`}>
      {boardError && <div ref={boardAlert} className="kb-board-error" role="alert">{boardError}<button className="kb-button" onClick={() => setBoardError('')}>Dismiss</button></div>}
      {TASK_COLUMNS.map((column) => {
        const tasks = workspace.tasks.filter((task) => task.status === column.status)
        return (
          <section
            className={`kb-column${dragOver === column.status ? ' kb-column-drag-over' : ''}`}
            key={column.status}
            data-status={column.status}
            aria-label={`${column.label}, ${tasks.length} tasks`}
            onDragOver={(event) => {
              if (draggedTask.current?.workspaceId !== workspace.id) return
              event.preventDefault()
              event.dataTransfer.dropEffect = 'move'
              setDragOver(column.status)
            }}
            onDragLeave={(event) => {
              if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return
              setDragOver((current) => current === column.status ? null : current)
            }}
            onDrop={(event) => {
              event.preventDefault()
              const dragged = draggedTask.current
              const taskId = event.dataTransfer.getData(TASK_DRAG_TYPE)
              if (
                dragged?.workspaceId === workspace.id &&
                dragged.taskId === taskId &&
                workspace.tasks.some((task) => task.id === taskId && task.status !== column.status)
              ) {
                move(workspace.tasks.find(t => t.id === taskId)!, column.status)
              }
              finishDrag()
            }}
          >
            <header className="kb-column-header">
              <h2 className="kb-column-title">{column.label}</h2>
              <span className="kb-count">{tasks.length}</span>
            </header>
            <div className="kb-column-scroll">
              {column.status === 'todo' && <AddTaskForm key={workspace.id} workspace={workspace} />}
              {tasks.map((task) => (
                <TaskCard
                  key={`${workspace.id}:${task.id}`}
                  task={task}
                  workspace={workspace}
                  statuses={statuses}
                  dragging={draggingId === task.id}
                  onMove={(t, status) => void move(t, status, true)}
                  onDragStart={startDrag}
                  onDragEnd={finishDrag}
                />
              ))}
              {tasks.length === 0 && <p className="kb-empty-column">No tasks</p>}
            </div>
          </section>
        )
      })}
    </div>
  )
}

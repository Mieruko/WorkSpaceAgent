import type { Task, Workspace } from '@shared/types'

export interface TaskFieldsValue {
  isolated: boolean
  dependsOn: string[]
  commands: string
  checklist: string
}

export const fieldsOf = (task?: Task, worktreesUsable = false): TaskFieldsValue => ({
  isolated: task ? !!task.isolated : worktreesUsable,
  dependsOn: task?.dependsOn ?? [],
  commands: task?.checkCommands?.join('\n') ?? '',
  checklist: task?.checklist?.map((item) => item.text).join('\n') ?? ''
})

export function taskOptions(value: TaskFieldsValue, task?: Task): Pick<Task, 'isolated' | 'dependsOn' | 'checkCommands' | 'checklist'> {
  return {
    isolated: value.isolated, dependsOn: value.dependsOn,
    checkCommands: value.commands.split('\n').map((line) => line.trim()).filter(Boolean),
    checklist: value.checklist.split('\n').map((line) => line.trim()).filter(Boolean).map((text) =>
      task?.checklist?.find((item) => item.text === text) ?? { id: crypto.randomUUID(), text, done: false })
  }
}

export function TaskFields({ workspace, task, value, onChange }: {
  workspace: Workspace
  task?: Task
  value: TaskFieldsValue
  onChange: (value: TaskFieldsValue) => void
}): JSX.Element {
  const patch = (p: Partial<TaskFieldsValue>): void => onChange({ ...value, ...p })
  const candidates = workspace.tasks.filter((t) => t.id !== task?.id)
  return (
    <div className="kb-task-fields">
      <label className="kb-check-label">
        <input type="checkbox" checked={value.isolated} disabled={!!task?.worktree}
          onChange={(e) => patch({ isolated: e.target.checked })} />
        <span>Run in a separate Git worktree</span>
      </label>
      <p className="kb-hint">Starts from the committed branch. Install dependencies in the task checkout when needed.</p>
      <label className="kb-field-label">
        Check commands · one per line
        <textarea className="kb-textarea" rows={2} placeholder={'npm run typecheck\nnpm test'}
          value={value.commands} onChange={(e) => patch({ commands: e.target.value })} />
      </label>
      <p className="kb-hint">Commands run automatically when the agent pauses. No commands means manual review.</p>
      <label className="kb-field-label">
        Acceptance checklist · one item per line
        <textarea className="kb-textarea" rows={2} placeholder="Works at narrow window sizes"
          value={value.checklist} onChange={(e) => patch({ checklist: e.target.value })} />
      </label>
      {candidates.length > 0 && (
        <fieldset className="kb-dependencies">
          <legend>Wait for these tasks</legend>
          {candidates.map((candidate) => (
            <label key={candidate.id} className="kb-check-label">
              <input type="checkbox" checked={value.dependsOn.includes(candidate.id)} onChange={(e) => patch({
                dependsOn: e.target.checked ? [...value.dependsOn, candidate.id] : value.dependsOn.filter((id) => id !== candidate.id)
              })} />
              <span>{candidate.title}</span>
            </label>
          ))}
        </fieldset>
      )}
      {value.dependsOn.some((id) => !workspace.tasks.some((t) => t.id === id)) && (
        <button className="kb-button" type="button" onClick={() => patch({ dependsOn: value.dependsOn.filter((id) => workspace.tasks.some((t) => t.id === id)) })}>
          Remove deleted prerequisites
        </button>
      )}
    </div>
  )
}

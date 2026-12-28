import type { Task, Workspace } from './types'

export function taskPrompt(task: Task): string {
  const parts = [task.title, task.description.trim()]
  if (task.checklist?.length) parts.push(`Acceptance criteria:\n${task.checklist.map((item) => `- ${item.text}`).join('\n')}`)
  if (task.checkCommands?.length) parts.push(`Validation commands:\n${task.checkCommands.join('\n')}`)
  if (task.isolated) parts.push('Work in the current task checkout and keep its branch checked out. Install project dependencies here if needed. The user will review and merge the changes through Workspace Agent.')
  return parts.filter(Boolean).join('\n\n')
}

/** Missing prerequisites stay blocked rather than silently disappearing after deletion. */
export function blockedReason(workspace: Workspace, task: Task): string | undefined {
  for (const id of task.dependsOn ?? []) {
    const prerequisite = workspace.tasks.find((t) => t.id === id)
    if (!prerequisite) return 'A prerequisite task was deleted. Edit dependencies to continue.'
    if (prerequisite.status !== 'done') return `Waiting for: ${prerequisite.title}`
    if ((prerequisite.isolated || prerequisite.worktree) && !prerequisite.worktree?.mergedCommit) return `Merge first: ${prerequisite.title}`
  }
  return undefined
}

export function dependencyError(tasks: Task[], taskId: string, dependsOn: string[]): string | undefined {
  const visit = (id: string, seen: Set<string>): boolean => {
    if (id === taskId) return true
    if (seen.has(id)) return false
    seen.add(id)
    return (tasks.find((t) => t.id === id)?.dependsOn ?? []).some((next) => visit(next, seen))
  }
  if (dependsOn.some((id) => visit(id, new Set()))) return 'Dependencies cannot form a cycle.'
  if (dependsOn.some((id) => !tasks.some((t) => t.id === id))) return 'Choose existing prerequisite tasks.'
  return undefined
}

export function completionError(task: Task): string | undefined {
  if (task.verification?.status === 'running') return 'Checks are still running.'
  if (task.verification?.status === 'failed') return 'Checks failed. Inspect the results and run them again.'
  if (task.checkCommands?.length && task.verification?.status !== 'passed') return 'Run and pass all configured checks first.'
  if (task.checklist?.some((item) => !item.done)) return 'Complete the acceptance checklist first.'
  if ((task.isolated || task.worktree) && !task.worktree?.mergedCommit) return 'Review and merge the task branch first.'
  return undefined
}

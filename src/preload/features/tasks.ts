import { ipcRenderer } from 'electron'
import type { TasksApi } from '@shared/features/tasks'

export const tasksApi = (): TasksApi => ({
  worktreeSupport: (...args) => ipcRenderer.invoke('tasks:worktreeSupport', ...args),
  prepare: (...args) => ipcRenderer.invoke('tasks:prepare', ...args),
  snapshot: (...args) => ipcRenderer.invoke('tasks:snapshot', ...args),
  changes: (...args) => ipcRenderer.invoke('tasks:changes', ...args),
  fileDiff: (...args) => ipcRenderer.invoke('tasks:fileDiff', ...args),
  verify: (...args) => ipcRenderer.invoke('tasks:verify', ...args),
  cancelVerification: (...args) => ipcRenderer.invoke('tasks:cancelVerification', ...args),
  merge: (...args) => ipcRenderer.invoke('tasks:merge', ...args)
})

import { ipcRenderer } from 'electron'
import type { RoutineEvent, RoutinesApi } from '@shared/features/routines'
import { subscribe } from '../ipc'

export function routinesApi(): RoutinesApi {
  return {
    list: () => ipcRenderer.invoke('routines:list'),
    save: (draft) => ipcRenderer.invoke('routines:save', draft),
    remove: (id) => ipcRenderer.invoke('routines:remove', id),
    setEnabled: (id, enabled) => ipcRenderer.invoke('routines:setEnabled', id, enabled),
    runNow: (id) => ipcRenderer.invoke('routines:runNow', id),
    cancel: (runId) => ipcRenderer.invoke('routines:cancel', runId),
    markReviewed: (target) => ipcRenderer.invoke('routines:markReviewed', target),
    markTaskAdded: (runId) => ipcRenderer.invoke('routines:markTaskAdded', runId),
    resolveResult: (runId, workspaceId) => ipcRenderer.invoke('routines:resolveResult', runId, workspaceId),
    getRun: (runId) => ipcRenderer.invoke('routines:getRun', runId),
    onEvent: (cb) => subscribe<[RoutineEvent]>('routines:event', cb)
  }
}

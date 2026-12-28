import { ipcRenderer } from 'electron'
import type { MemoryApi, MemoryEvent } from '@shared/features/memory'
import { subscribe } from '../ipc'

export const memoryApi = (): MemoryApi => ({
  list: (...args) => ipcRenderer.invoke('memory:list', ...args),
  read: (...args) => ipcRenderer.invoke('memory:read', ...args),
  write: (...args) => ipcRenderer.invoke('memory:write', ...args),
  append: (...args) => ipcRenderer.invoke('memory:append', ...args),
  remove: (...args) => ipcRenderer.invoke('memory:remove', ...args),
  search: (...args) => ipcRenderer.invoke('memory:search', ...args),
  backlinks: (...args) => ipcRenderer.invoke('memory:backlinks', ...args),
  graph: (...args) => ipcRenderer.invoke('memory:graph', ...args),
  onEvent: (cb) => subscribe<[MemoryEvent]>('memory:event', cb)
})

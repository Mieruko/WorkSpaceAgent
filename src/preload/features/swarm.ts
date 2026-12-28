import { ipcRenderer } from 'electron'
import type { SwarmApi, SwarmEvent } from '@shared/features/swarm'
import { subscribe } from '../ipc'

export const swarmApi = (): SwarmApi => ({
  list: () => ipcRenderer.invoke('swarm:list'),
  inspectTask: (...args) => ipcRenderer.invoke('swarm:inspectTask', ...args),
  start: (...args) => ipcRenderer.invoke('swarm:start', ...args),
  stop: (...args) => ipcRenderer.invoke('swarm:stop', ...args),
  recovery: (...args) => ipcRenderer.invoke('swarm:recovery', ...args),
  resume: (...args) => ipcRenderer.invoke('swarm:resume', ...args),
  setBudget: (...args) => ipcRenderer.invoke('swarm:setBudget', ...args),
  cancelTask: (...args) => ipcRenderer.invoke('swarm:cancelTask', ...args),
  retryTask: (...args) => ipcRenderer.invoke('swarm:retryTask', ...args),
  remove: (...args) => ipcRenderer.invoke('swarm:remove', ...args),
  send: (...args) => ipcRenderer.invoke('swarm:send', ...args),
  resend: (...args) => ipcRenderer.invoke('swarm:resend', ...args),
  settle: (...args) => ipcRenderer.invoke('swarm:settle', ...args),
  skills: (...args) => ipcRenderer.invoke('swarm:skills', ...args),
  onEvent: (cb) => subscribe<[SwarmEvent]>('swarm:event', cb)
})

import { contextBridge, ipcRenderer } from 'electron'
import type { Api } from './index.d'
import { subscribe } from './ipc'
import { accountsApi } from './features/accounts'
import { browserApi } from './features/browser'
import { quotaApi } from './features/quota'
import { routinesApi } from './features/routines'
import { tasksApi } from './features/tasks'
import { memoryApi } from './features/memory'
import { swarmApi } from './features/swarm'
import { attachmentsApi } from './features/attachments'

const api: Api = {
  pty: {
    create: (opts) => ipcRenderer.invoke('pty:create', opts),
    write: (id, data) => ipcRenderer.send('pty:write', id, data),
    sendPrompt: (id, text) => ipcRenderer.send('pty:sendPrompt', id, text),
    submitTask: (id, text, attemptId, accountId) => ipcRenderer.invoke('pty:submitTask', id, text, attemptId, accountId),
    resize: (id, cols, rows) => ipcRenderer.send('pty:resize', id, cols, rows),
    kill: (id) => ipcRenderer.send('pty:kill', id),
    onData: (cb) => subscribe('pty:data', cb),
    onExit: (cb) => subscribe('pty:exit', cb),
    onStatus: (cb) => subscribe('pty:status', cb)
  },
  store: {
    load: () => ipcRenderer.invoke('store:load'),
    save: (state) => ipcRenderer.send('store:save', state),
    checkpoint: () => ipcRenderer.invoke('store:checkpoint')
  },
  pickFolder: () => ipcRenderer.invoke('dialog:pickFolder'),
  detectAgents: () => ipcRenderer.invoke('agents:detect'),
  agentModels: (agent, cwd) => ipcRenderer.invoke('agents:models', agent, cwd),
  openPath: (path) => ipcRenderer.send('shell:openPath', path),
  focusWindow: () => ipcRenderer.send('window:focus'),
  browser: browserApi(),
  routines: routinesApi(),
  accounts: accountsApi(),
  quota: quotaApi(),
  tasks: tasksApi(),
  memory: memoryApi(),
  swarm: swarmApi(),
  attachments: attachmentsApi()
}

contextBridge.exposeInMainWorld('api', api)

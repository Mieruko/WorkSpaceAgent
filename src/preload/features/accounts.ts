import { ipcRenderer } from 'electron'
import type { AccountsApi } from '@shared/features/accounts'
import { subscribe } from '../ipc'

export function accountsApi(): AccountsApi {
  return {
    list: () => ipcRenderer.invoke('accounts:list'),
    add: (agent, label) => ipcRenderer.invoke('accounts:add', agent, label),
    rename: (id, label) => ipcRenderer.invoke('accounts:rename', id, label),
    remove: (id) => ipcRenderer.invoke('accounts:remove', id),
    setActive: (agent, id) => ipcRenderer.invoke('accounts:setActive', agent, id),
    setInRotation: (id, enabled) => ipcRenderer.invoke('accounts:setInRotation', id, enabled),
    switchPane: (paneId, accountId, waitId) => ipcRenderer.invoke('accounts:switchPane', paneId, accountId, waitId),
    continuePane: (paneId, accountId, waitId, checkedEpoch) => ipcRenderer.invoke('accounts:continuePane', paneId, accountId, waitId, checkedEpoch),
    acknowledge: (paneId, waitId) => ipcRenderer.send('accounts:acknowledge', paneId, waitId),
    onChange: (cb) => subscribe('accounts:changed', cb),
    onLimit: (cb) => subscribe('accounts:limit', cb)
  }
}

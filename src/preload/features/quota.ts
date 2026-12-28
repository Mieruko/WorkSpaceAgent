import { ipcRenderer } from 'electron'
import type { QuotaAgent, QuotaApi } from '@shared/features/quota'
import { subscribe } from '../ipc'

export function quotaApi(): QuotaApi {
  return {
    read: (opts) => ipcRenderer.invoke('quota:read', opts),
    loadSettings: () => ipcRenderer.invoke('quota:settings:load'),
    saveSettings: (settings) => ipcRenderer.send('quota:settings:save', settings),
    onLimitHit: (cb) => subscribe<[QuotaAgent, string?, number?]>('quota:limit-hit', cb)
  }
}

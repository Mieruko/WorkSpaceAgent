import { ipcRenderer } from 'electron'
import type { BrowserApi } from '@shared/features/browser'
import { subscribe } from '../ipc'

export function browserApi(): BrowserApi {
  return {
    load: () => ipcRenderer.invoke('browser:load'),
    save: (state) => ipcRenderer.send('browser:save', state),
    openExternal: (url) => ipcRenderer.send('browser:openExternal', url),
    onPopup: (cb) => subscribe('browser:popup', cb)
  }
}

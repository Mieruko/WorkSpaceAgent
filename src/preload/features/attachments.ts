import { ipcRenderer, webUtils } from 'electron'
import type { AttachmentsApi } from '@shared/features/attachments'

export const attachmentsApi = (): AttachmentsApi => ({
  readClipboard: () => ipcRenderer.invoke('attachments:clipboard'),
  saveBytes: (bytes, name) => ipcRenderer.invoke('attachments:saveBytes', bytes, name),
  pathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file)
    } catch {
      return ''
    }
  }
})

import { app, type BrowserWindow } from 'electron'
import { join } from 'path'
import type { trustedIpc } from './renderer-security'
import type { PtyManager } from './pty'

/** What a feature module gets from the main process when it registers its IPC handlers. */
export interface MainContext {
  ipc: ReturnType<typeof trustedIpc>
  getWindow: () => BrowserWindow | null
  /** Sends an event to the renderer; dropped while no window is open. */
  send: (channel: string, ...args: unknown[]) => void
  ptys: PtyManager
  /** Path of a feature's own JSON file in the user data folder, e.g. dataFile('routines.json'). */
  dataFile: (name: string) => string
}

export const dataFile = (name: string): string => join(app.getPath('userData'), name)

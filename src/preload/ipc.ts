import { ipcRenderer, type IpcRendererEvent } from 'electron'

/** Subscribes to a main-process event; returns the unsubscribe function. */
export function subscribe<T extends unknown[]>(channel: string, cb: (...args: T) => void): () => void {
  const listener = (_e: IpcRendererEvent, ...args: unknown[]): void => cb(...(args as T))
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

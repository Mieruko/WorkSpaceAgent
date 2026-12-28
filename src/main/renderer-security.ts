import type { BrowserWindow, IpcMain, IpcMainEvent, IpcMainInvokeEvent } from 'electron'
import { isAbsolute } from 'node:path'
import { pathToFileURL } from 'node:url'
import { AGENT_PRESETS, type PtyCreateOptions } from '../shared/types'

export function rendererPolicy(packaged: boolean, entry: string, developmentUrl?: string) {
  const local = pathToFileURL(entry)
  const target = !packaged && developmentUrl ? new URL(developmentUrl) : local
  if (target !== local && (!['http:', 'https:'].includes(target.protocol) ||
      !['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname) || target.username || target.password)) {
    throw new Error('The development renderer must use a local HTTP server')
  }
  target.hash = ''
  const url = target.href
  return {
    url,
    accepts(value: string): boolean {
      try {
        const candidate = new URL(value)
        candidate.hash = ''
        return candidate.href === url
      } catch { return false }
    }
  }
}

export function trustedIpc(bus: Pick<IpcMain, 'handle' | 'on'>, current: () => BrowserWindow | null, accepts: (url: string) => boolean) {
  function allowed(event: IpcMainEvent | IpcMainInvokeEvent): boolean {
    const win = current()
    if (!win || win.isDestroyed() || event.sender !== win.webContents || event.sender.isDestroyed()) return false
    const frame = event.senderFrame
    return !!frame && frame === event.sender.mainFrame && accepts(frame.url)
  }

  return {
    handle(channel: string, listener: Parameters<IpcMain['handle']>[1]): void {
      bus.handle(channel, (event, ...args) => {
        if (!allowed(event)) throw new Error('Untrusted application frame')
        return listener(event, ...args)
      })
    },
    on(channel: string, listener: (event: IpcMainEvent, ...args: any[]) => void): void {
      bus.on(channel, (event, ...args) => {
        if (allowed(event)) listener(event, ...args)
      })
    }
  }
}

export function localDirectoryPath(value: unknown): value is string {
  return typeof value === 'string' && isAbsolute(value) && !/[\0\r\n]/.test(value) && !/^[\\/]{2}/.test(value)
}

export function validPane(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\0\r\n\\/]/.test(value)
}

export function validSize(cols: number, rows: number): boolean {
  return Number.isInteger(cols) && Number.isInteger(rows) && cols >= 0 && rows >= 0 && cols <= 4096 && rows <= 4096
}

export function validLaunch(opts: PtyCreateOptions): boolean {
  return !!opts && validPane(opts.id) && localDirectoryPath(opts.cwd) && typeof opts.agent === 'string' &&
    Object.hasOwn(AGENT_PRESETS, opts.agent) && validSize(opts.cols, opts.rows) &&
    (opts.accountId === undefined || validPane(opts.accountId)) &&
    (opts.model === undefined || (typeof opts.model === 'string' && opts.model.length <= 512 && !/[\0\r\n]/.test(opts.model)))
}

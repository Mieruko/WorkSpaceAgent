import { app, ipcMain, session, shell, type WebContents } from 'electron'
import { promises as fs } from 'fs'
import { BROWSER_PARTITION, type BrowserPersisted } from '@shared/features/browser'
import type { MainContext } from '../context'

/** The only pages a preview webview may show. */
function isPreviewable(url: string): boolean {
  if (url === 'about:blank') return true
  try {
    const { protocol } = new URL(url)
    return protocol === 'http:' || protocol === 'https:'
  } catch {
    return false
  }
}

const isWebUrl = (url: string): boolean => url !== 'about:blank' && isPreviewable(url)

// Everything else (camera, mic, geolocation, notifications…) is denied: previewed pages are untrusted.
const ALLOWED_PERMISSIONS = new Set(['clipboard-sanitized-write', 'fullscreen'])

/** Locks down the webContents of a preview page once it exists. */
function guardGuest(ctx: MainContext, guest: WebContents): void {
  // Popups become panel tabs instead of new BrowserWindows.
  guest.setWindowOpenHandler(({ url }) => {
    if (isWebUrl(url)) ctx.send('browser:popup', url)
    return { action: 'deny' }
  })
  const block = (e: Electron.Event, url: string): void => {
    if (!isPreviewable(url)) e.preventDefault()
  }
  guest.on('will-navigate', block)
  guest.on('will-redirect', block)
  // Navigations started through webview.loadURL() skip will-navigate, so catch them here too.
  // Deferred: stopping or reloading inside this event re-enters navigation and crashes Electron.
  guest.on('did-start-navigation', (_e, url, _inPlace, isMainFrame) => {
    if (!isMainFrame || isPreviewable(url)) return
    setImmediate(() => {
      if (!guest.isDestroyed()) guest.loadURL('about:blank').catch(() => {})
    })
  })
}

function load(file: string): Promise<BrowserPersisted> {
  return fs
    .readFile(file, 'utf8')
    .then((raw) => JSON.parse(raw) as BrowserPersisted)
    .then((s) => (s && typeof s.workspaces === 'object' ? s : { workspaces: {} }))
    .catch(() => ({ workspaces: {} }))
}

let pending: Promise<void> = Promise.resolve()

function save(file: string, state: BrowserPersisted): void {
  pending = pending
    .then(async () => {
      const tmp = `${file}.tmp`
      await fs.writeFile(tmp, JSON.stringify(state, null, 2), 'utf8')
      await fs.rename(tmp, file)
    })
    .catch((err) => console.error('Failed to save browser.json', err))
}

/** Main-process side of the browser feature (channels prefixed 'browser:'). */
export function register(ctx: MainContext): void {
  app.on('web-contents-created', (_e, contents) => {
    if (contents.getType() === 'webview') {
      guardGuest(ctx, contents)
      return
    }
    // A webview gets no preload and no Node, whatever its tag asked for.
    contents.on('will-attach-webview', (event, prefs, params) => {
      delete prefs.preload
      prefs.nodeIntegration = false
      prefs.nodeIntegrationInSubFrames = false
      prefs.contextIsolation = true
      prefs.sandbox = true
      prefs.webSecurity = true
      prefs.allowRunningInsecureContent = false
      if (!isPreviewable(params.src) || params.partition !== BROWSER_PARTITION) event.preventDefault()
    })
  })

  app.whenReady().then(() => {
    const ses = session.fromPartition(BROWSER_PARTITION)
    ses.setPermissionRequestHandler((_wc, permission, cb) => cb(ALLOWED_PERMISSIONS.has(permission)))
    ses.setPermissionCheckHandler((_wc, permission) => ALLOWED_PERMISSIONS.has(permission))
    // Local files never load in a preview, whichever way the navigation started.
    ses.protocol.handle('file', () => new Response('Blocked', { status: 403 }))
  })

  const file = (): string => ctx.dataFile('browser.json')
  ipcMain.handle('browser:load', () => load(file()))
  ipcMain.on('browser:save', (_e, state: BrowserPersisted) => save(file(), state))
  ipcMain.on('browser:openExternal', (_e, url: string) => {
    if (isWebUrl(url)) void shell.openExternal(url)
  })
}

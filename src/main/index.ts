import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron'
import { join } from 'path'
import { stat } from 'node:fs/promises'
import { localDirectoryPath, rendererPolicy, trustedIpc, validLaunch, validPane, validSize } from './renderer-security'
import { isModelAgent, type ModelAgent, type PersistedState, type PtyCreateOptions } from '@shared/types'
import { discoverAgentModels } from './agent-models'
import { desktopPath, detectAgents } from './agents'
import { dataFile, type MainContext } from './context'
import * as accounts from './features/accounts'
import * as browser from './features/browser'
import * as mcp from './features/mcp'
import * as quota from './features/quota'
import * as routines from './features/routines'
import * as tasks from './features/tasks'
import * as memory from './features/memory'
import * as swarm from './features/swarm'
import * as attachments from './features/attachments'
import * as sessions from './features/sessions'
import { flushState, loadState, saveState } from './persistence'
import { PtyManager } from './pty'
import { markLean, prepareLeanSettings } from './lean'
import { promptWithMemory } from './features/memory-context'

// Lets a dev/test run use its own profile instead of the real saved workspaces.
if (process.env.WSA_USER_DATA) app.setPath('userData', process.env.WSA_USER_DATA)

if (!app.requestSingleInstanceLock()) {
  app.quit()
  process.exit(0)
}

if (process.platform !== 'win32') process.env.PATH = desktopPath(process.env.PATH ?? '')
let win: BrowserWindow | null = null
const renderer = rendererPolicy(app.isPackaged, join(__dirname, '../renderer/index.html'), process.env.ELECTRON_RENDERER_URL)
const ipc = trustedIpc(ipcMain, () => win, renderer.accepts)

app.on('second-instance', () => {
  if (win) {
    if (win.isMinimized()) win.restore()
    win.focus()
  }
})

const send = (channel: string, ...args: unknown[]): void => {
  if (win && !win.isDestroyed() && renderer.accepts(win.webContents.getURL())) win.webContents.send(channel, ...args)
}

const ptys: PtyManager = new PtyManager({
  data: (id, data) => send('pty:data', id, data),
  exit: (id, code) => send('pty:exit', id, code),
  status: (id, status, attemptId) => send('pty:status', id, status, attemptId)
}, async (id, prompt, firstTask) =>
  isModelAgent(ptys.info(id)?.agent ?? 'shell') ? promptWithMemory(prompt, firstTask) : prompt)

const ctx: MainContext = { getWindow: () => win, ipc, send, ptys, dataFile }
browser.register(ctx)
routines.register(ctx)
const readAccounts = accounts.register(ctx)
const mcpReady = mcp.register(ctx)
quota.register(ctx, readAccounts)
for (const feature of [tasks, memory, swarm, attachments, sessions]) feature.register(ctx)

function createWindow(): void {
  win = new BrowserWindow({
    width: 1600,
    height: 1000,
    minWidth: 900,
    minHeight: 600,
    show: false,
    backgroundColor: '#17181d',
    title: 'WorkSpaceAgent',
    icon: app.isPackaged ? join(process.resourcesPath, 'icon.png') : join(__dirname, '../../build/icon.png'),
    autoHideMenuBar: true,
    // Frameless title bar: the renderer's top bar is the drag region; native buttons draw over its right end.
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#1d1e24', symbolColor: '#9b9eac', height: 40 },
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      webviewTag: true,
      nodeIntegration: false,
      webSecurity: true,
      sandbox: true,
      contextIsolation: true
    }
  })

  win.on('ready-to-show', () => win?.show())
  const window = win
  let closeReady = false
  let closing = false
  window.on('close', (event) => {
    if (closeReady) return
    event.preventDefault()
    if (closing) return
    closing = true
    // `closed` kills PTYs before window-all-closed/before-quit can discover Codex IDs.
    let timeout: NodeJS.Timeout
    void Promise.race([
      Promise.all([sessions.flush(), flushState(), swarm.flush()]),
      new Promise<void>((resolve) => { timeout = setTimeout(resolve, 2500) })
    ]).catch((error) => console.error('Failed to flush sessions before close', error)).finally(async () => {
      clearTimeout(timeout)
      try { sessions.persist() } catch (error) { console.error('Failed to save pane sessions', error) }
      swarm.flush()
      if (!window.isDestroyed()) window.hide()
      try { await ptys.drainWindowsPanes() } catch (error) { console.error('Failed to close terminals', error) }
      closeReady = true
      if (!window.isDestroyed()) window.close()
    })
  })
  win.on('closed', () => {
    // macOS keeps the application alive. Reopened panes still need the settle timer.
    ptys.closeAll()
    win = null
  })
  win.webContents.on('will-navigate', (event) => {
    if (!renderer.accepts(event.url)) event.preventDefault()
  })
  win.webContents.on('will-redirect', (event) => {
    if (event.isMainFrame && !renderer.accepts(event.url)) event.preventDefault()
  })
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) shell.openExternal(url)
    return { action: 'deny' }
  })

  void win.loadURL(renderer.url)
}

ipc.handle('pty:create', (_e, opts: PtyCreateOptions) => {
  if (!validLaunch(opts)) throw new Error('Invalid terminal launch settings')
  // Swarm members run lean: capped tool output and earlier compaction (see lean.ts).
  markLean(opts.id, opts.lean === true)
  const hub = swarm.getSwarmHub()
  if (hub && opts.agent === 'codex' && !ptys.info(opts.id)) hub.launchPane(opts.id, (prompt) => ptys.create(opts, prompt))
  else ptys.create(opts)
  return ptys.accountId(opts.id)
})
ipc.on('pty:write', (_e, id: string, data: string) => {
  if (validPane(id) && typeof data === 'string') ptys.write(id, data)
})
ipc.on('pty:sendPrompt', (_e, id: string, text: string) => {
  if (validPane(id) && typeof text === 'string') ptys.sendPrompt(id, text)
})
ipc.handle('pty:submitTask', (_e, id: string, text: string, attemptId: string, accountId?: string) => {
  if (!validPane(id) || typeof text !== 'string' || !validPane(attemptId) || (accountId !== undefined && !validPane(accountId)))
    throw new Error('Invalid terminal submission')
  return ptys.submitTask(id, text, attemptId, accountId)
})
ipc.on('pty:resize', (_e, id: string, cols: number, rows: number) => {
  if (validPane(id) && validSize(cols, rows)) ptys.resize(id, cols, rows)
})
ipc.on('pty:kill', (_e, id: string) => { if (validPane(id)) ptys.kill(id) })

ipc.handle('store:load', () => loadState())
ipc.on('store:save', (_e, state: PersistedState) => {
  sessions.prune(state)
  void saveState(state)
})

ipc.handle('store:checkpoint', async () => { await flushState(true) })

ipc.handle('agents:detect', async () => {
  const [found] = await Promise.all([detectAgents(), mcpReady])
  routines.updateAvailability(found)
  return found
})
ipc.handle('agents:models', (_e, agent: ModelAgent, cwd: string) => discoverAgentModels(agent, cwd))
ipc.handle('dialog:pickFolder', async () => {
  if (!win) return null
  const result = await dialog.showOpenDialog(win, { properties: ['openDirectory'] })
  return result.canceled ? null : result.filePaths[0]
})
ipc.on('shell:openPath', (_e, path: string) => {
  if (!localDirectoryPath(path)) return
  void stat(path).then((info) => { if (info.isDirectory()) return shell.openPath(path) }).catch(() => {})
})
ipc.on('window:focus', () => {
  if (!win) return
  if (win.isMinimized()) win.restore()
  win.focus()
})

app.whenReady().then(() => {
  app.setAppUserModelId('com.workspaceagent.app')
  try {
    prepareLeanSettings(dataFile('wsa-lean-claude.json'))
  } catch (err) {
    console.warn('Could not prepare Claude launch settings', err)
  }
  createWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('will-quit', () => ptys.dispose())
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

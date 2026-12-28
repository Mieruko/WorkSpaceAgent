import { app, ipcMain } from 'electron'
import { resolve } from 'node:path'
import type { MainContext } from '../context'
import { shellCommandFor } from '../agents'
import { TaskRunner, setSharedTaskRunner } from './task-runner'

export function register(ctx: MainContext): void {
  const runner = new TaskRunner(process.platform === 'win32' ? shellCommandFor('shell').file : undefined)
  setSharedTaskRunner(runner)
  ipcMain.handle('tasks:worktreeSupport', (_e, path: string) => runner.worktreeSupport(path))
  ipcMain.handle('tasks:prepare', (_e, ...args: Parameters<TaskRunner['prepare']>) => runner.prepare(...args))
  ipcMain.handle('tasks:snapshot', (_e, cwd: string) => runner.snapshot(cwd))
  ipcMain.handle('tasks:changes', (_e, ...args: Parameters<TaskRunner['changes']>) => runner.changes(...args))
  ipcMain.handle('tasks:fileDiff', (_e, ...args: Parameters<TaskRunner['fileDiff']>) => runner.fileDiff(...args))
  ipcMain.handle('tasks:verify', (_e, cwd: string, commands: string[], id?: string) => runner.verify(cwd, commands, undefined, id))
  ipcMain.handle('tasks:cancelVerification', (_e, cwd: string, id?: string) => runner.cancelVerification(cwd, id))
  ipcMain.handle('tasks:merge', (_e, ...args: Parameters<TaskRunner['merge']>) => {
    // A task agent must not be writing while its reviewed checkout is integrated.
    const state = ctx.ptys
    const panes = liveTaskPanes.get(pathKey(args[1].path)) ?? new Set<string>()
    if ([...panes].some((id) => ['starting', 'working', 'waiting'].includes(state.status(id) ?? ''))) {
      throw new Error('Wait for the task agent to become idle before merging.')
    }
    return runner.merge(...args)
  })
  const liveTaskPanes = new Map<string, Set<string>>()
  const panePaths = new Map<string, string>()
  const pathKey = (cwd: string): string => process.platform === 'win32' ? resolve(cwd).toLowerCase() : resolve(cwd)
  const removePane = (id: string): void => {
    const path = panePaths.get(id)
    if (path === undefined) return
    const panes = liveTaskPanes.get(path)
    panes?.delete(id)
    if (!panes?.size) liveTaskPanes.delete(path)
    panePaths.delete(id)
  }
  ctx.ptys.addStartListener((id) => {
    removePane(id)
    const info = ctx.ptys.info(id)
    if (!info) return
    const path = pathKey(info.cwd)
    const panes = liveTaskPanes.get(path) ?? new Set<string>()
    panes.add(id)
    liveTaskPanes.set(path, panes)
    panePaths.set(id, path)
  })
  ctx.ptys.addStatusListener((id, status) => { if (status === 'exited') removePane(id) })
  app.on('before-quit', () => runner.dispose())
}

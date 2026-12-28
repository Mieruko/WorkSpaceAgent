import { clipboard } from 'electron'
import { execFile } from 'child_process'
import { isAbsolute } from 'node:path'
import type { ClipboardContent } from '@shared/features/attachments'
import type { MainContext } from '../context'
import { MAX_BYTES, pasteStore } from './paste-store'

/** Every file in the clipboard's file list (Explorer copy); empty when none. Slow, so only used when a file is there. */
function fileDropList(): Promise<string[]> {
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command',
        '[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-Clipboard -Format FileDropList | ForEach-Object { $_.FullName }'],
      { timeout: 4000, windowsHide: true, encoding: 'utf8' },
      (err, stdout) => {
        if (err) return resolve([])
        resolve(stdout.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && isAbsolute(l)))
      }
    )
  })
}

async function readClipboard(store: ReturnType<typeof pasteStore>): Promise<ClipboardContent> {
  if (process.platform === 'win32' && await clipboard.has('electron application/osclipboard;format="FileNameW"').catch(() => false)) {
    const paths = await fileDropList()
    if (paths.length) return { kind: 'files', paths }
  }
  const text = await clipboard.readText().catch(() => '')
  if (text) return { kind: 'text', text }
  for (const item of await clipboard.read()) {
    for (const [mime, ext] of [['image/png', 'png'], ['image/jpeg', 'jpg']] as const) {
      if (!item.types.includes(mime)) continue
      const image = await item.getType(mime)
      if (!image.size || image.size > MAX_BYTES) continue
      const path = await store.save(new Uint8Array(await image.arrayBuffer()), 'paste.' + ext, 'paste')
      return { kind: 'image', path }
    }
  }
  return { kind: 'empty' }
}

export function register(ctx: MainContext): void {
  const store = pasteStore(ctx.dataFile('pastes'), Number(process.env.WSA_PASTE_RETENTION_HOURS))
  const clean = () => { void store.clean().catch(() => {}) }
  clean()
  setInterval(clean, 3600_000).unref()
  ctx.ipc.handle('attachments:clipboard', () => readClipboard(store))
  ctx.ipc.handle('attachments:saveBytes', async (_e, bytes: unknown, name: unknown) => {
    if (!(bytes instanceof ArrayBuffer || ArrayBuffer.isView(bytes))) return null
    const view = bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    if (!view.byteLength || view.byteLength > MAX_BYTES) return null
    return store.save(view, typeof name === 'string' ? name : '', 'drop')
  })
}

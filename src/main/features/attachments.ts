import { clipboard, ipcMain } from 'electron'
import { execFile } from 'child_process'
import { mkdir, readdir, rm, stat, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { basename, extname, isAbsolute, join } from 'path'
import type { ClipboardContent } from '../../shared/features/attachments'
import type { MainContext } from '../context'

const MAX_BYTES = 25 * 1024 * 1024
const MAX_AGE_MS = 7 * 24 * 3600 * 1000
const dir = (): string => join(tmpdir(), 'WorkSpaceAgent', 'pastes')

let counter = 0
const stamp = (): string => `${Date.now()}-${++counter}`

/** Keeps only a short alphanumeric extension; anything else becomes .bin. */
export function safeExtension(name: string): string {
  const ext = extname(basename(String(name))).slice(1).toLowerCase()
  return /^[a-z0-9]{1,8}$/.test(ext) ? `.${ext}` : '.bin'
}

async function save(bytes: Uint8Array, ext: string, prefix: string): Promise<string> {
  await mkdir(dir(), { recursive: true })
  const path = join(dir(), `${prefix}-${stamp()}${ext}`)
  await writeFile(path, bytes)
  return path
}

async function cleanOld(): Promise<void> {
  try {
    for (const name of await readdir(dir())) {
      const path = join(dir(), name)
      const info = await stat(path).catch(() => null)
      if (info && Date.now() - info.mtimeMs > MAX_AGE_MS) await rm(path, { force: true })
    }
  } catch {
    // folder does not exist yet
  }
}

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

function singleFileName(): string | null {
  if (process.platform !== 'win32') return null
  try {
    const buf = clipboard.readBuffer('FileNameW')
    if (!buf.length) return null
    const path = buf.toString('utf16le').replace(/\0+$/, '').trim()
    return path && isAbsolute(path) ? path : null
  } catch {
    return null
  }
}

export async function readClipboard(): Promise<ClipboardContent> {
  const first = singleFileName()
  if (first) {
    const all = await fileDropList()
    return { kind: 'files', paths: all.length ? all : [first] }
  }
  const text = clipboard.readText()
  if (text) return { kind: 'text', text }
  const image = clipboard.readImage()
  if (!image.isEmpty()) return { kind: 'image', path: await save(image.toPNG(), '.png', 'paste') }
  return { kind: 'empty' }
}

export function register(_ctx: MainContext): void {
  void cleanOld()
  ipcMain.handle('attachments:clipboard', () => readClipboard())
  ipcMain.handle('attachments:saveBytes', async (_e, bytes: unknown, name: unknown) => {
    if (!(bytes instanceof ArrayBuffer || ArrayBuffer.isView(bytes))) return null
    const view = bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    if (!view.byteLength || view.byteLength > MAX_BYTES) return null
    return save(view, safeExtension(typeof name === 'string' ? name : ''), 'drop')
  })
}

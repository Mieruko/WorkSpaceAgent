import { randomUUID } from 'node:crypto'
import { chmod, lstat, mkdir, readdir, unlink, writeFile } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'

export const MAX_BYTES = 25 * 1024 * 1024
const owned = /^(?:paste|drop)-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.[a-z0-9]{1,8}$/

export function safeExtension(name: string): string {
  const ext = extname(basename(name)).slice(1).toLowerCase()
  return /^[a-z0-9]{1,8}$/.test(ext) ? '.' + ext : '.bin'
}

export function pasteStore(dir: string, retentionHours = 24) {
  const age = Math.min(168, Math.max(1, Number.isFinite(retentionHours) ? retentionHours : 24)) * 3600_000
  async function prepare() {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    if (!(await lstat(dir)).isDirectory()) throw new Error('Invalid paste folder')
    if (process.platform !== 'win32') await chmod(dir, 0o700)
  }
  return {
    async save(bytes: Uint8Array, name: string, kind: 'paste' | 'drop') {
      if (!bytes.byteLength || bytes.byteLength > MAX_BYTES) throw new Error('Invalid attachment size')
      await prepare()
      const path = join(dir, kind + '-' + randomUUID() + safeExtension(name))
      await writeFile(path, bytes, { flag: 'wx', mode: 0o600 })
      return path
    },
    async clean(now = Date.now()) {
      await prepare()
      for (const name of await readdir(dir)) {
        if (!owned.test(name)) continue
        const path = join(dir, name)
        const info = await lstat(path).catch(() => undefined)
        if (info?.isFile() && now - info.mtimeMs >= age) await unlink(path).catch(() => {})
      }
    }
  }
}

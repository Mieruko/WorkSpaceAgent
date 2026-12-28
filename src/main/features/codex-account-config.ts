import { randomUUID } from 'crypto'
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { parse } from 'smol-toml'

function readConfig(file: string): string {
  try {
    return readFileSync(file, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''
    throw error
  }
}

function parseConfig(text: string) {
  try {
    return parse(text.replace(/^\uFEFF/, ''), { integersAsBigInt: 'asNeeded', unsafeKeyBehaviour: 'throw' })
  } catch {
    return undefined
  }
}

/** Seed the two YOLO defaults only when Default opted in and this profile has no permission settings. */
export function inheritCodexYolo(defaultDir: string, accountDir: string): void {
  const defaults = parseConfig(readConfig(join(defaultDir, 'config.toml')))
  if (defaults?.approval_policy !== 'never' || defaults.sandbox_mode !== 'danger-full-access' ||
      defaults.default_permissions !== undefined || defaults.profile !== undefined) return

  const file = join(accountDir, 'config.toml')
  if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) return
  const original = readConfig(file)
  const config = parseConfig(original)
  const permissionKeys = ['approval_policy', 'sandbox_mode', 'permissions', 'default_permissions', 'profile']
  if (!config || permissionKeys.some((key) => Object.hasOwn(config, key))) return

  const line = original.includes('\r\n') ? '\r\n' : '\n'
  const bom = original.startsWith('\uFEFF') ? '\uFEFF' : ''
  const rest = original.slice(bom.length)
  const prefix = ['approval_policy = "never"', 'sandbox_mode = "danger-full-access"', ''].join(line)
  const temp = `${file}.${randomUUID()}.tmp`
  try {
    writeFileSync(temp, bom + prefix + (rest ? line + rest : ''), { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    if (readConfig(file) === original) renameSync(temp, file)
  } finally {
    rmSync(temp, { force: true })
  }
}

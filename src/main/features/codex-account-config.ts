import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse } from 'smol-toml'

/** Report explicit settings only. Creating or switching profiles must never change CLI permissions. */
export function codexPermissionWarning(dir: string): string | undefined {
  const file = join(dir, 'config.toml')
  try {
    const stat = lstatSync(file, { throwIfNoEntry: false })
    if (!stat?.isFile() || stat.size > 256 * 1024) return
    const config = parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''), { integersAsBigInt: 'asNeeded', unsafeKeyBehaviour: 'throw' })
    if (config.sandbox_mode !== 'danger-full-access') return
    return config.approval_policy === 'never'
      ? 'This profile is configured for full access without approval prompts.'
      : 'This profile is configured for full access.'
  } catch {
    // A missing or malformed CLI configuration is never repaired by the desktop app.
    return
  }
}

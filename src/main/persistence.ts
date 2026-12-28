import { app } from 'electron'
import { promises as fs } from 'fs'
import { join } from 'path'
import { reviveLegacyAgent, type PersistedState } from '@shared/types'
import { StateWriter } from './state-writer'

const file = (): string => join(app.getPath('userData'), 'state.json')

const EMPTY: Partial<PersistedState> = {}

export async function loadState(): Promise<Partial<PersistedState>> {
  let raw: string
  try {
    raw = await fs.readFile(file(), 'utf8')
  } catch {
    return EMPTY
  }
  try {
    const state = { ...EMPTY, ...(JSON.parse(raw, reviveLegacyAgent) as Partial<PersistedState>) }
    return state
  } catch (err) {
    // The next save would overwrite it, so keep the unreadable file for recovery.
    const backup = `${file()}.corrupt-${Date.now()}`
    console.error(`state.json is unreadable, moved to ${backup}`, err)
    await fs.rename(file(), backup).catch(() => {})
    return EMPTY
  }
}

const writer = new StateWriter<PersistedState>(file)

/** Finish queued workspace writes before closing the window and its pane processes. */
export function flushState(strict = false): Promise<void> {
  return writer.flush(strict)
}

/** Writes are serialized and go through a temp file so a crash never leaves half a JSON file. */
export function saveState(state: PersistedState): void {
  writer.save(state)
}

import { promises as fs } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'

/** A Windows reader or virus scanner may briefly hold the old file open. Never delete it. */
export async function replaceState(tmp: string, file: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.rename(tmp, file)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (attempt >= 5 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw error
      await delay(15 * 2 ** attempt)
    }
  }
}

/** Keep the debounce in main so closing a window can flush the most recent edit. */
export class StateWriter<T extends object> {
  private timer?: NodeJS.Timeout
  private queued?: T
  private pending = Promise.resolve()
  constructor(private readonly file: () => string) {}

  save(state: T): void {
    this.queued = state
    clearTimeout(this.timer)
    this.timer = setTimeout(() => this.flush(), 300)
  }

  flush(strict = false): Promise<void> {
    clearTimeout(this.timer)
    const state = this.queued
    if (state) {
      this.queued = undefined
      // Never poison subsequent saves. A checkpoint must still see a failed
      // write even if the debounce timer already started it.
      this.pending = this.pending.catch(() => {}).then(async () => {
        const file = this.file()
        const tmp = `${file}.tmp`
        await fs.writeFile(tmp, JSON.stringify(state, null, 2), 'utf8')
        await replaceState(tmp, file)
      })
    }
    return strict ? this.pending : this.pending.catch((err) => console.error('Failed to save state', err))
  }
}

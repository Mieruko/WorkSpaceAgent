import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { dirname } from 'node:path'
import type { SwarmMessage, SwarmSnapshot } from '../../shared/features/swarm'
import { writeSwarmSnapshot } from './swarm-persistence'

/**
 * The swarms on disk. The whole state is written at most every few hundred milliseconds, but the app tells a member
 * "sent" or hands it a message's text at once. Those messages go to a small journal first, so a crash before the next
 * full save neither loses one that was accepted nor types one again that was already read.
 */
export interface SwarmStore {
  /** `replayed`: the swarms with messages from the journal, so the app ended without a last full save. */
  load(): (Partial<SwarmSnapshot> & { replayed?: string[] }) | undefined
  /** Writes everything and starts an empty journal. Throws when the state could not be written. */
  save(snapshot: SwarmSnapshot): void
  /** Stores these messages as they are now, all or none. Throws when that failed; the caller then has not accepted them. */
  journal(messages: SwarmMessage[]): void
}

export function swarmStore(file: string): SwarmStore {
  const journalFile = `${file}.journal`
  // Every full save has a number and a journal line names the save it adds to. A crash between writing the state and
  // removing the journal leaves lines of an older number, which must not undo what the state already knows.
  let generation = 0

  const read = (path: string): string | undefined => {
    try {
      return readFileSync(path, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  }

  return {
    load() {
      const text = read(file)
      const journal = read(journalFile)
      if (text === undefined && journal === undefined) return undefined
      let saved: Partial<SwarmSnapshot>
      try {
        saved = JSON.parse(text ?? '{}') as Partial<SwarmSnapshot>
      } catch (error) {
        // The next save would overwrite the only copy of the team's work.
        renameSync(file, `${file}.unreadable`)
        console.error(`The saved swarms could not be read and were kept as ${file}.unreadable`, error)
        return undefined
      }
      generation = saved.generation ?? 0
      const messages = new Map((saved.messages ?? []).map((m) => [m.id, m]))
      const replayed = new Set<string>()
      for (const line of (journal ?? '').split('\n')) {
        if (!line) continue
        try {
          const entry = JSON.parse(line) as { generation: number; messages: SwarmMessage[] }
          if (entry.generation === generation) for (const m of entry.messages) {
            messages.set(m.id, m)
            replayed.add(m.swarmId)
          }
        } catch {
          // The line a crash or a full disk cut off: nobody was told that these were accepted.
        }
      }
      return { ...saved, messages: [...messages.values()], ...(replayed.size ? { replayed: [...replayed] } : {}) }
    },
    save(snapshot) {
      writeSwarmSnapshot(file, { ...snapshot, generation: generation + 1 })
      generation++
      try {
        rmSync(journalFile, { force: true })
      } catch {
        // its lines carry the old number
      }
    },
    journal(messages) {
      if (!messages.length) return
      const lines = `\n${JSON.stringify({ generation, messages })}`
      try {
        appendFileSync(journalFile, lines, 'utf8')
      } catch (error) {
        // Every accepted message comes through here, so the folder is made only when it is missing.
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        mkdirSync(dirname(file), { recursive: true })
        appendFileSync(journalFile, lines, 'utf8')
      }
    }
  }
}

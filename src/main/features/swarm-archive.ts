import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readSync, rmSync, statSync, type BigIntStats } from 'node:fs'
import { join } from 'node:path'
import type { SwarmMessage } from '../../shared/features/swarm'

/**
 * Full text of messages that left the live history, one JSON line each. The Lead may have seen only the summary of a
 * report, so its original must stay readable however long the swarm runs, without growing the state saved on every change.
 */
export interface SwarmArchive {
  /** Throws when the messages could not be stored; the caller then keeps them. */
  append(swarmId: string, messages: SwarmMessage[]): void
  find(swarmId: string, seqs: number[]): SwarmMessage[]
  remove(swarmId: string): void
}

/** Where each message of a file is, and by what to tell that it is still that file. */
interface Index {
  file: string
  size: number
  /** How much this app added to it since. */
  added: number
  /** The time of the last change that this app made or knows of. */
  changed: bigint
  /** Its last bytes. */
  tail: Buffer
  at: Map<number, [from: number, length: number]>
}

export function fileArchive(dir: string): SwarmArchive {
  // Ids are the app's own UUIDs; anything else never names a file.
  const file = (swarmId: string): string => {
    if (!/^[\w-]{1,64}$/.test(swarmId)) throw new Error('Invalid swarm id.')
    return join(dir, `${swarmId}.jsonl`)
  }
  // The Lead reads a long backlog page by page, and every page would parse the whole file again.
  const indexes = new Map<string, Index>()

  const bytes = (fd: number, from: number, length: number): Buffer => {
    const data = Buffer.alloc(length)
    let got = 0
    for (let n; got < length && (n = readSync(fd, data, got, length - got, from + got)) > 0;) got += n
    return data.subarray(0, got)
  }
  const parse = (line: Buffer, swarmId: string): SwarmMessage | undefined => {
    try {
      const m = JSON.parse(line.toString('utf8')) as SwarmMessage
      return m.swarmId === swarmId && m.seq !== undefined ? m : undefined
    } catch {
      return undefined // the line a crash cut off
    }
  }
  /**
   * Reads what was added since the last time. The app only adds to the file, and every write begins with a new line. Any
   * other change means another file, for example a restored backup.
   */
  const index = (fd: number, swarmId: string): Index['at'] => {
    const stat = fstatSync(fd, { bigint: true })
    const size = Number(stat.size), file = `${stat.dev}:${stat.ino}`
    let known = indexes.get(swarmId)
    const same = known?.file === file && known.size + known.added === size && known.changed === stat.mtimeNs &&
      bytes(fd, known.size - known.tail.length, known.tail.length).equals(known.tail)
    if (!known || !same) indexes.set(swarmId, known = { file, size: 0, added: 0, changed: 0n, tail: Buffer.alloc(0), at: new Map() })
    known.changed = stat.mtimeNs
    known.added = 0
    if (known.size < size) {
      const data = bytes(fd, known.size, size - known.size)
      for (let from = 0; from < data.length;) {
        const newline = data.indexOf(10, from), end = newline < 0 ? data.length : newline
        const m = end > from ? parse(data.subarray(from, end), swarmId) : undefined
        if (m) known.at.set(m.seq!, [known.size + from, end - from])
        from = end + 1
      }
      known.size += data.length
      known.tail = Buffer.from(data.subarray(-100))
    }
    return known.at
  }
  return {
    append(swarmId, messages) {
      if (!messages.length) return
      mkdirSync(dir, { recursive: true })
      // A line cut off by a crash must not swallow the next one, so every write starts on a new line.
      const lines = Buffer.from(messages.map((m) => `\n${JSON.stringify(m)}`).join(''))
      const path = file(swarmId), known = indexes.get(swarmId)
      const stat = (): BigIntStats | undefined => statSync(path, { bigint: true, throwIfNoEntry: false })
      // After this write, a change by someone else before it could no longer be told from it.
      if (known && stat()?.mtimeNs !== known.changed) indexes.delete(swarmId)
      appendFileSync(path, lines)
      if (known) {
        known.added += lines.length
        known.changed = stat()!.mtimeNs
      }
    },
    find(swarmId, seqs) {
      const path = file(swarmId)
      let fd: number
      try {
        fd = openSync(path, 'r')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
        throw error
      }
      const wanted = [...new Set(seqs)].sort((a, b) => a - b)
      try {
        const read = (): Array<[number, SwarmMessage | undefined]> => {
          const at = index(fd, swarmId)
          return wanted.filter((seq) => at.has(seq)).map((seq) => [seq, parse(bytes(fd, ...at.get(seq)!), swarmId)])
        }
        let found = read()
        if (found.some(([seq, m]) => m?.seq !== seq)) {
          indexes.delete(swarmId)
          found = read()
        }
        return found.flatMap(([, m]) => m ?? [])
      } finally {
        closeSync(fd)
      }
    },
    remove(swarmId) {
      rmSync(file(swarmId), { force: true })
      indexes.delete(swarmId)
    }
  }
}

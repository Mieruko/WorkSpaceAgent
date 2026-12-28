import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import type { TaskWorktree } from '../../shared/features/tasks'
import fs, { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Swarm, SwarmSnapshot } from '../../shared/features/swarm'

/** A failed Stop warning only applies to this process. Never clear it on the live team before rename. */
export function storedSwarm(swarm: Swarm): Swarm {
  if (!swarm.unsaved) return swarm
  const { unsaved: _unsaved, ...stored } = swarm
  return stored
}

/** Small debounced atomic writes: an older asynchronous write cannot overwrite a newer Lead decision. */
export function writeSwarmSnapshot(file: string, snapshot: SwarmSnapshot): void {
  mkdirSync(dirname(file), { recursive: true })
  const swarms = snapshot.swarms.map(storedSwarm)
  writeFileSync(`${file}.tmp`, JSON.stringify({ ...snapshot, swarms }), 'utf8')
  // A Windows reader may briefly lock the destination. Retry only the atomic rename,
  // never unlink the previous snapshot. Checkpoints must finish before paste, so give
  // the lock one short grace period only if an immediate retry also fails.
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(`${file}.tmp`, file)
      return
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (attempt >= 2 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw error
      if (attempt === 1) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5)
    }
  }
}

/** A crash can occur between Git's merge and the first save containing taskCommit. */
export async function mergeState(root: string, tree: TaskWorktree): Promise<'integrated' | 'absent' | 'unknown'> {
  const git = async (...args: string[]): Promise<string> =>
    (await promisify(execFile)('git', args, { cwd: root, windowsHide: true, timeout: 5000 })).stdout.trim()
  try {
    const commit = tree.taskCommit ?? await git('rev-parse', '--verify', 'refs/heads/' + tree.branch + '^{commit}')
    if (!/^[0-9a-f]{40,64}$/.test(commit) || commit === tree.baseCommit) return 'unknown'
    const base = await git('rev-parse', '--verify', 'refs/heads/' + tree.baseBranch + '^{commit}')
    // The saved base alone, an unrelated branch or a missing object proves nothing.
    if (!/^[0-9a-f]{40,64}$/.test(tree.baseCommit)) return 'unknown'
    await git('merge-base', '--is-ancestor', tree.baseCommit, commit)
    try {
      await git('merge-base', '--is-ancestor', commit, base)
      return 'integrated'
    } catch (error) {
      return (error as { code?: number }).code === 1 ? 'absent' : 'unknown'
    }
  } catch { return 'unknown' }
}

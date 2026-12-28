/** One row of a rendered diff. `old` and `new` are line numbers in the two versions. */
export interface PatchLine {
  kind: 'add' | 'del' | 'context' | 'hunk' | 'note'
  text: string
  old?: number
  new?: number
}

const NOTE = /^(old mode|new mode|deleted file mode|new file mode|similarity index|rename from|rename to) /

/** Rows of a one-file unified diff. File headers are dropped: the file list already names the file. */
export function parsePatch(patch: string): PatchLine[] {
  const rows: PatchLine[] = []
  let oldLine = 0
  let newLine = 0
  let inHunk = false
  for (const line of patch.replace(/\r?\n$/, '').split(/\r?\n/)) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line)
    if (hunk) {
      oldLine = Number(hunk[1])
      newLine = Number(hunk[2])
      inHunk = true
      rows.push({ kind: 'hunk', text: line })
    } else if (!inHunk) {
      if (NOTE.test(line)) rows.push({ kind: 'note', text: line })
    } else if (line.startsWith('+')) rows.push({ kind: 'add', text: line.slice(1), new: newLine++ })
    else if (line.startsWith('-')) rows.push({ kind: 'del', text: line.slice(1), old: oldLine++ })
    else if (line.startsWith('\\')) rows.push({ kind: 'note', text: line.slice(2) })
    // The next file of a rename shown as delete + add starts its own headers.
    else if (line.startsWith('diff --git ')) inHunk = false
    else rows.push({ kind: 'context', text: line.slice(1), old: oldLine++, new: newLine++ })
  }
  return rows
}

import type { Terminal } from '@xterm/xterm'

const NEEDS_QUOTES = /[\s&()[\]{}^=;!'+,`~$%#@|<>*?]/

/** One path as the shell should see it: double-quoted only when it has spaces or shell-special characters. */
export function formatPath(path: string): string {
  return NEEDS_QUOTES.test(path) ? `"${path.replace(/"/g, '')}"` : path
}

/** Paths separated by single spaces. */
export function formatPaths(paths: string[]): string {
  return paths.map(formatPath).join(' ')
}

/** Drags started inside the app (pane docking, kanban cards) belong to their own handlers. */
const INTERNAL_DRAGS = ['application/x-wsa-pane', 'application/x-workspace-agent-task']

const hasType = (e: DragEvent, type: string): boolean => Array.from(e.dataTransfer?.types ?? []).includes(type)

export function isExternalDrag(e: DragEvent): boolean {
  if (INTERNAL_DRAGS.some((t) => hasType(e, t))) return false
  return hasType(e, 'Files') || hasType(e, 'text/plain') || hasType(e, 'text/uri-list')
}

const IMAGE_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/bmp': 'bmp'
}

async function pasteClipboard(term: Terminal): Promise<void> {
  const content = await window.api.attachments.readClipboard()
  if (content.kind === 'files') term.paste(`${formatPaths(content.paths)} `)
  else if (content.kind === 'text') term.paste(content.text)
  else if (content.kind === 'image') term.paste(`${formatPath(content.path)} `)
}

/** Ctrl+C copies a selection; Ctrl+V pastes files, text or an image. Returns xterm's key-handler result. */
export function handleTerminalKey(term: Terminal, e: KeyboardEvent): boolean {
  if (e.type !== 'keydown' || !(e.ctrlKey || e.metaKey)) return true
  const key = e.key.toLowerCase()
  if (key === 'c' && term.hasSelection()) {
    navigator.clipboard.writeText(term.getSelection())
    term.clearSelection()
    return false
  }
  if (key === 'v') {
    e.preventDefault()
    void pasteClipboard(term).catch(() => undefined)
    return false
  }
  return true
}

async function pasteDrop(term: Terminal, e: DragEvent): Promise<void> {
  const dt = e.dataTransfer
  if (!dt) return
  const paths: string[] = []
  for (const file of Array.from(dt.files)) {
    let path = window.api.attachments.pathForFile(file)
    if (!path) {
      const ext = IMAGE_EXT[file.type]
      const name = file.name.includes('.') || !ext ? file.name : `${file.name}.${ext}`
      path = (await window.api.attachments.saveBytes(await file.arrayBuffer(), name)) ?? ''
    }
    if (path) paths.push(path)
  }
  if (paths.length) return term.paste(`${formatPaths(paths)} `)
  const text = dt.getData('text/uri-list') || dt.getData('text/plain')
  if (text) term.paste(text.split(/\r?\n/).filter((l) => !l.startsWith('#')).join('\n').trim())
}

/** Makes `host` accept file/text drops into `term`, highlighting `highlight` meanwhile. Returns cleanup. */
export function attachDrop(term: Terminal, host: HTMLElement, highlight: HTMLElement): () => void {
  let depth = 0
  const clear = (): void => {
    depth = 0
    highlight.classList.remove('pane--drop')
  }
  const over = (e: DragEvent): void => {
    if (!isExternalDrag(e)) return
    e.preventDefault()
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
    highlight.classList.add('pane--drop')
  }
  const enter = (e: DragEvent): void => {
    if (isExternalDrag(e)) depth++
  }
  const leave = (e: DragEvent): void => {
    if (isExternalDrag(e) && --depth <= 0) clear()
  }
  const drop = (e: DragEvent): void => {
    if (!isExternalDrag(e)) return
    e.preventDefault()
    e.stopPropagation()
    clear()
    term.focus()
    void pasteDrop(term, e).catch(() => undefined)
  }
  host.addEventListener('dragover', over)
  host.addEventListener('dragenter', enter)
  host.addEventListener('dragleave', leave)
  host.addEventListener('drop', drop)
  return () => {
    host.removeEventListener('dragover', over)
    host.removeEventListener('dragenter', enter)
    host.removeEventListener('dragleave', leave)
    host.removeEventListener('drop', drop)
  }
}

/** A file dropped outside any terminal must not navigate the window to it. */
function blockWindowFileDrops(): void {
  const stop = (e: DragEvent): void => {
    if (!e.defaultPrevented && hasType(e, 'Files')) e.preventDefault()
  }
  window.addEventListener('dragover', stop)
  window.addEventListener('drop', stop)
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') blockWindowFileDrops()

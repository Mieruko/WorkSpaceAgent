/** What was on the system clipboard when the user pressed paste. */
export type ClipboardContent =
  | { kind: 'files'; paths: string[] }
  | { kind: 'text'; text: string }
  /** A bitmap (e.g. a Win+Shift+S screenshot), already saved as an image at `path`. */
  | { kind: 'image'; path: string }
  | { kind: 'empty' }

export interface AttachmentsApi {
  /** Inspects the clipboard: copied files first, then text, then an image. */
  readClipboard: () => Promise<ClipboardContent>
  /** Saves dropped bytes that have no file on disk; resolves to the saved path, or null if rejected. */
  saveBytes: (bytes: ArrayBuffer, name: string) => Promise<string | null>
  /** Absolute path of a dropped File ('' when it is not backed by a file). Synchronous: preload-only. */
  pathForFile: (file: File) => string
}

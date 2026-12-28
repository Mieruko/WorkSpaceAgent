/** What the terminal layer (pty.ts, delegate-ready.ts, usage.ts) tells the swarm hub about a prompt it typed. */

/**
 * What certainly happened to one pasted prompt in the process it was given to.
 * After `in_input` the callback can run once more on a late Enter confirmation,
 * a manual send, an edit followed by Enter, a clear, or process exit.
 */
export type PromptOutcome =
  /** The app wrote the Enter after the whole paste, in the same process, and nobody had typed. */
  | 'entered'
  /** The user pressed Enter while exactly this text was the whole input. */
  | 'manual'
  /** An edit, conflicting label or key around Enter leaves submission of the original prompt uncertain. */
  | 'edited'
  /** Nothing of it reached the terminal. Typing it later cannot repeat it. */
  | 'not_pasted'
  /** Pasted, but submission is unconfirmed. The CLI may have ignored an Enter. */
  | 'in_input'
  /** It was in the input and the input became empty without an Enter: never sent. */
  | 'cleared'
  /** Pasted, then the process ended or was replaced before submission was confirmed. */
  | 'process_gone'

/** `submitted` is true only for 'entered' and 'manual'. A caller without an outcome means 'entered' or 'in_input'. */
export type OnSubmit = (submitted: boolean, outcome?: PromptOutcome) => void

export interface PromptOptions {
  /** Paste only into an input that is empty at that moment; otherwise report 'not_pasted'. */
  requireEmptyInput?: boolean
  /** Asked before the paste and before every Enter. Once false, nothing more is typed; pasted text stays in the input. */
  isCurrent?: () => boolean
}

/** What the CLI's input box holds, whoever typed it. `unknown`: no input box was recognized on the screen. */
export interface ComposerState {
  kind: 'empty' | 'draft' | 'dialog' | 'unknown'
  /** The visible draft, or the CLI's placeholder for a long paste. */
  text?: string
  /** The CLI says right beside this input that a turn runs. */
  busy?: true
}

/** The newest turn in a pane's own CLI transcript (Codex task_started/task_complete, Claude stop_reason). */
export interface TurnRecord {
  /** When the CLI recorded the user prompt that began it. */
  startedAt: number
  /** The beginning of that prompt as the CLI saved it, at least 400 characters when it is that long. */
  prompt: string
  /** The CLI has not recorded the end of the turn: text written so far is commentary, not the answer. */
  open: boolean
  endedAt?: number
  /** The final answer; only on a finished turn. */
  answer?: string
  /** The turn ended by an interrupt or an error instead of an answer. */
  aborted?: true
  /** The CLI can resume this interrupted turn after its usage limit resets. */
  limit?: true
  /** For an exact "continue", the interrupted prompt in this transcript, or null if unrelated. */
  continuationOf?: Pick<TurnRecord, 'startedAt' | 'prompt'> | null
}

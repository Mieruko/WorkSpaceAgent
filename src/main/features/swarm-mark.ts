/**
 * Tells whether the prompt a transcript recorded is the one the app typed.
 *
 * Finding the mark somewhere in the prompt is not enough: a user who asks "what was this?" and quotes an old envelope
 * has the mark too, and the answer to that question would be filed as the answer to the old message.
 */

/** Claude Code stores pasted text between these tags. A long paste becomes several blocks, split anywhere in a message. */
const TAG = /<\/?pasted_content\b[^>]*>/g
const PASTED = /^\s*<pasted_content\b[^>]*>/

/**
 * A CLI may wrap, indent or re-space what was pasted. Every other character counts: `x >= 5` and `x <= 5` are two tasks,
 * and a message can be a single symbol.
 */
export const squash = (text: string): string => text.replace(TAG, '').normalize('NFC').replace(/\s+/g, '')

/** What follows `mark`, squashed. Undefined when `prompt` does not start with it: another prompt, perhaps one that quotes it. */
export function afterMark(prompt: string, mark: string): string | undefined {
  if (!mark) return undefined
  const body = prompt.replace(PASTED, '').trimStart()
  return body.startsWith(mark) ? squash(body.slice(mark.length)) : undefined
}

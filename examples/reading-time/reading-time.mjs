/** Estimate reading time in whole minutes at 200 words per minute. */
export function readingMinutes(text) {
  const words = text.trim().split(/\s+/u)
  return Math.ceil(words.length / 200)
}

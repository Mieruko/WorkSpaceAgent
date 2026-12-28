import assert from 'node:assert/strict'
import { test } from 'node:test'
import { planEnvelope, typedItems, withBriefing } from './swarm-inbox'

const message = (id: string, seq: number, text: string) =>
  ({ message: { id, seq, at: seq, from: 'Echo', to: 'Lead', swarmId: 's', text, delivered: false }, text })
const items = [message('a', 1, 'DONE: bộ thử đã chạy 🪐\n  - ca 1 đạt\n\tca 2 đạt'), message('b', 2, 'QUESTION: Dùng bản nào?')]
const envelope = planEnvelope(items as never)
const texts = items as never

test('an envelope is recognised as typed, inside the tags Claude Code adds, and re-spaced by the terminal', () => {
  const { text, mark } = envelope
  for (const prompt of [
    text,
    `\n<pasted_content id="8716">\n${text}\n</pasted_content id="8716">\n`,
    `<pasted_content id="1">\n${text.slice(0, -300)}\n</pasted_content id="1"><pasted_content id="2">\n${text.slice(-300)}\n</pasted_content id="2">`,
    `<pasted_content id="1">\n${text.slice(0, text.indexOf('ca 1'))}</pasted_content id="1">\n<pasted_content id="2">${text.slice(text.indexOf('ca 1'))}</pasted_content id="2">`,
    text.replaceAll('\t', '    ').replaceAll('\n', '\r\n') + '  ',
    text.normalize('NFD').replace(mark.normalize('NFD'), mark)
  ]) assert.deepEqual(typedItems(prompt, mark, texts), [true, true])
})

test('a prompt that quotes an old envelope is another prompt', () => {
  const { text, mark } = envelope
  for (const prompt of [
    `Explain this old log:\n> ${mark}`,
    `Explain this old log:\n${text}`,
    `Explain this:\n<pasted_content id="1">\n${text}\n</pasted_content id="1">`,
    `> ${text}`,
    ''
  ]) assert.equal(typedItems(prompt, mark, texts), undefined, prompt.slice(0, 40))
  assert.equal(typedItems(text, '', texts), undefined)
})

test('a message edited out before Enter is not in the turn, the others are', () => {
  const { text, mark } = envelope
  assert.deepEqual(typedItems(mark + '\nSomething else entirely', mark, texts), [false, false])
  assert.deepEqual(typedItems(text.replace('Dùng bản nào', 'Dùng cái gì'), mark, texts), [true, false])
  assert.deepEqual(typedItems(text + '\nOne more line from the user', mark, texts), [true, true])
})

test('every sign counts, each message is looked for in its own place, and a summary line is compared as a line', () => {
  const one = (text: string) => [message('a', 7, text)] as never
  for (const [typed, sent] of [['Reject x >= 5', 'Reject x <= 5'], ['✅', '❌'], ['Reject x >= 5', 'Do not Reject x >= 5'], ['Reject x >= 5', 'Reject x >= 50'],
    ['Lead', 'Another request']] as const) {
    const lone = planEnvelope(one(typed))
    for (const { text, mark } of [lone, { mark: lone.mark, text: withBriefing(lone, 'You are Lead. Reject x >= 5 ✅') }]) {
      assert.deepEqual(typedItems(text, mark, one(typed)), [true])
      assert.deepEqual(typedItems(text.replace(new RegExp(`${typed}(?=\\n\\()`), sent), mark, one(typed)), [false], `${typed} -> ${sent}`)
    }
    const batch = [message('a', 1, typed), message('b', 2, 'Second')] as never
    const { text, mark } = planEnvelope(batch)
    assert.deepEqual(typedItems(text.replace(`: ${typed}`, `: ${sent}`), mark, batch), [false, true], `${typed} -> ${sent} in a batch`)
  }
  const long = Array.from({ length: 16 }, (_, i) => message(String(i), i + 1, `Report ${i} >= 5\n${'x'.repeat(1400)}`))
  const { text, mark, gist } = planEnvelope(long as never)
  const asked = long.map(i => ({ ...i, gist: gist.includes(i.message.id) }))
  assert.ok(gist.length)
  assert.ok(typedItems(text, mark, asked as never)!.every(Boolean))
  const n = Number(gist[0])
  const edited = typedItems(text.replace(`Report ${n} >= 5`, `Report ${n} <= 5`), mark, asked as never)!
  assert.deepEqual(edited.flatMap((there, i) => there ? [] : [i]), [n])
})

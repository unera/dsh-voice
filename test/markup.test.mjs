// Splitting a model's answer into the part that is spoken and the part that is read.
//
// The format itself is parsed by `structure.mjs`; what this file pins down is the
// splitter's own contract. A spoken document gives two parts — the short text under
// the speaker sign, and everything after the second rule. Anything else is not a
// document: it is shown as written and, having nothing else to say, is spoken in
// full. The older `--- # say` / `--- # screen` markers are ordinary text now, and
// the tests that pinned them down went with them.
import assert from 'node:assert/strict'
import test from 'node:test'

import { splitReply } from '../markup.mjs'

/** An answer as the model writes it: what is said, then what is shown. */
const document = (say, screen) => ['---', `🔊${say}`, '---', screen].join('\n')

test('a reply without a document is shown and spoken in full', () => {
  const reply = splitReply('Свет включил, в коридоре горит.')
  assert.equal(reply.speak, 'Свет включил, в коридоре горит.')
  assert.equal(reply.screen, 'Свет включил, в коридоре горит.')
  assert.deepEqual(reply.parts, [{
    kind: null, role: null, first: true, text: 'Свет включил, в коридоре горит.',
  }])
})

test('a spoken document separates the speech from the text for the screen', () => {
  const reply = splitReply(document('Свет включил.', 'Лампа горела 40 минут.'))
  assert.equal(reply.speak, 'Свет включил.')
  assert.equal(reply.screen, 'Лампа горела 40 минут.')
  assert.deepEqual(reply.parts.map((part) => part.role), ['speak', 'screen'])
  assert.deepEqual(reply.parts.map((part) => part.kind), ['spoken', 'screen'])
  assert.equal(reply.parts[0].first, true, 'the spoken part is the one that opens the answer')
  assert.equal(reply.parts[1].first, false)
})

test('the speaker sign is what makes it speech, and it is not part of the words', () => {
  // No space between the sign and the answer: the sign is markup, the words start after it.
  const reply = splitReply(document('Свет включил.', 'Датчик: 21:14.'))
  assert.equal(reply.speak, 'Свет включил.')
  assert.doesNotMatch(reply.speak, /🔊/u)
})

test('two rules alone are a markdown answer, not a spoken one', () => {
  // Without the sign the answer is an ordinary reply with a horizontal rule in it, and
  // voicing it would mean reading out whatever happened to sit between two rules.
  const text = 'первый абзац\n\n---\n\nвторой абзац'
  const reply = splitReply(text)
  assert.equal(reply.speak, text)
  assert.equal(reply.screen, text)
  assert.equal(reply.parts.length, 1)
})

test('an empty spoken part breaks the document; an empty screen part does not', () => {
  // Nothing to say means nothing to speak: the answer travels as written.
  const emptySpeech = '---\n🔊\n---\nДетали.'
  const broken = splitReply(emptySpeech)
  assert.equal(broken.speak, emptySpeech.trim())
  assert.equal(broken.screen, emptySpeech.trim())

  // A short answer closes the document right after the spoken part: the device
  // speaks it and shows nothing beside it, instead of losing the voice entirely.
  const short = splitReply('---\n🔊Свет включил.\n---\n   ')
  assert.equal(short.speak, 'Свет включил.')
  assert.equal(short.screen, '')
})

test('a third rule makes the answer a broken document, not a nested one', () => {
  const text = '---\n🔊Свет включил.\n---\nДетали.\n---\nещё детали'
  const reply = splitReply(text)
  assert.equal(reply.speak, text)
  assert.equal(reply.screen, text)
})

test('a marker glued to the sentence before it is not a marker', () => {
  // This was the recovery rule of the old format: a marker the model glued to its own
  // sentence was still split out. There is nothing to recover now — the answer is text.
  const text = 'Пятьдесят семь процентов.--- # screen\n```\n/dev/sda1 40G\n```'
  const reply = splitReply(text)
  assert.equal(reply.speak, text)
  assert.equal(reply.screen, text)
})

test('the older say and screen markers are plain text now', () => {
  // The format is gone from the prompt and from the parser; a reply written in it is shown
  // and spoken as the text it is, markers included. Half-parsing it would be worse.
  const text = ['--- # say', 'Свет включил.', '--- # screen', 'Датчик сработал.'].join('\n')
  const reply = splitReply(text)
  assert.equal(reply.speak, text)
  assert.equal(reply.screen, text)
})

test('a document shown as an example inside a fence is not a document', () => {
  const text = ['```md', '---', '🔊пример', '---', 'текст', '```'].join('\n')
  const reply = splitReply(text)
  assert.equal(reply.speak, text)
  assert.equal(reply.parts.length, 1)
})

test('a reply that quotes the previous message is still split', () => {
  // The model may open by quoting what it answers; the document starts at the next rule.
  const text = ['> предыдущее сообщение', '---', '🔊Свет включил.', '---', 'Датчик сработал.'].join('\n')
  const reply = splitReply(text)
  assert.equal(reply.speak, 'Свет включил.')
  assert.equal(reply.screen, 'Датчик сработал.')
})

test('an empty answer has nothing to say and nothing to show', () => {
  assert.deepEqual(splitReply(''), { speak: '', screen: '', parts: [] })
  assert.deepEqual(splitReply('  \n\n'), { speak: '', screen: '', parts: [] })
  assert.deepEqual(splitReply(null), { speak: '', screen: '', parts: [] })
})

import assert from 'node:assert/strict'
import test from 'node:test'

import { parseMarkerOptions, readVoiceMarkup, splitReply, splitVoiceMarkers } from '../markup.mjs'

test('a message with no marker is all plain text', () => {
  const split = splitVoiceMarkers('включи свет в коридоре')
  assert.deepEqual(split.blocks, [])
  assert.equal(split.plain, 'включи свет в коридоре')
})

test('one voice block leaves the rest as plain text', () => {
  const split = splitVoiceMarkers('--- # voice\nвключи свет\n')
  assert.equal(split.blocks.length, 1)
  assert.equal(split.blocks[0].kind, 'voice')
  assert.equal(split.blocks[0].text, 'включи свет')
  assert.equal(split.plain, '')
})

test('several blocks keep their order and their bodies', () => {
  const split = splitVoiceMarkers('шум\n--- # voice\nпервое\n\n--- # screen\nвторое\n')
  assert.equal(split.plain, 'шум')
  assert.deepEqual(split.blocks.map((block) => block.kind), ['voice', 'screen'])
  assert.deepEqual(split.blocks.map((block) => block.text), ['первое', 'второе'])
})

test('the marker tail carries options, case-insensitively', () => {
  const options = parseMarkerOptions(' device=pixel SPEED=1.2 note="две трети"')
  assert.deepEqual(options, { device: 'pixel', speed: '1.2', note: 'две трети' })
})

test('a bare --- is not a marker', () => {
  const text = 'первый абзац\n\n---\n\nвторой абзац'
  const split = splitVoiceMarkers(text)
  assert.deepEqual(split.blocks, [])
  assert.equal(split.plain, text)
})

test('a table separator is not a marker either', () => {
  const text = '| a | b |\n| --- | --- |\n| 1 | 2 |'
  assert.deepEqual(splitVoiceMarkers(text).blocks, [])
})

test('markers inside a closed code fence are ignored', () => {
  const text = ['```md', '--- # say', 'не маркер', '```', '--- # say', 'это маркер'].join('\n')
  const split = splitVoiceMarkers(text)
  assert.equal(split.blocks.length, 1)
  assert.equal(split.blocks[0].text, 'это маркер')
})

test('an unfinished fence swallows the rest instead of arming the parser', () => {
  const text = ['```md', '--- # say', 'текст без закрытия'].join('\n')
  assert.deepEqual(splitVoiceMarkers(text).blocks, [])
})

test('empty blocks are dropped', () => {
  const split = splitVoiceMarkers('--- # say\n\n--- # screen\nтекст')
  assert.equal(split.blocks.length, 1)
  assert.equal(split.blocks[0].kind, 'screen')
})

test('splitReply: no marker means the whole reply is spoken and shown', () => {
  const reply = splitReply('Свет включил, в коридоре горит.')
  assert.equal(reply.speak, 'Свет включил, в коридоре горит.')
  assert.equal(reply.screen, 'Свет включил, в коридоре горит.')
})

test('splitReply: say and screen are separated', () => {
  const reply = splitReply('--- # say\nСвет включил.\n--- # screen\nЛампа горела 40 минут.')
  assert.equal(reply.speak, 'Свет включил.')
  assert.equal(reply.screen, 'Лампа горела 40 минут.')
  assert.deepEqual(reply.parts.map((part) => part.role), ['speak', 'screen'])
})

test('splitReply: voice is an alias of say, text of screen', () => {
  const reply = splitReply('--- # voice\nКоротко.\n--- # text\nПодробно.')
  assert.equal(reply.speak, 'Коротко.')
  assert.equal(reply.screen, 'Подробно.')
})

test('splitReply: an unlabeled first document is spoken and shown, later ones shown only', () => {
  const reply = splitReply('Привет.\n--- # screen\nДетали.\n--- # screen\nЕщё детали.')
  assert.equal(reply.speak, 'Привет.')
  assert.equal(reply.screen, 'Привет.\n\nДетали.\n\nЕщё детали.')
})

test('splitReply: a reply that names only its spoken part is still shown', () => {
  const reply = splitReply('--- # say\nСвет включил.')
  assert.equal(reply.speak, 'Свет включил.')
  assert.equal(reply.screen, 'Свет включил.')
})

test('readVoiceMarkup returns the user words and the marker options', () => {
  const read = readVoiceMarkup('--- # voice device=pixel speed=1.2\nвключи свет\n')
  assert.equal(read.text, 'включи свет')
  assert.deepEqual(read.voice.options, { device: 'pixel', speed: '1.2' })
})

test('readVoiceMarkup leaves a typed message alone', () => {
  const read = readVoiceMarkup('включи свет')
  assert.equal(read.voice, null)
  assert.equal(read.text, 'включи свет')
})

test('readVoiceMarkup keeps text that follows the transcript', () => {
  const read = readVoiceMarkup('--- # voice\nвключи свет\n--- # screen\nв кухне\n')
  assert.equal(read.text, 'включи свет\n\nв кухне')
})

test('a marker glued to the sentence before it still splits', () => {
  const reply = splitReply('Пятьдесят семь процентов.--- # screen\n```\n/dev/sda1 40G\n```')
  assert.equal(reply.speak, 'Пятьдесят семь процентов.')
  assert.match(reply.screen, /\/dev\/sda1/)
  assert.doesNotMatch(reply.speak, /---/)
})

test('a reply in the play-mark document is split into speech and screen', async () => {
  const { splitReply } = await import('../markup.mjs')
  const reply = ['---', '🔊Свет включил, в коридоре горит.', '---', 'Датчик сработал в 21:14.'].join('\n')
  const split = splitReply(reply)
  // The format the chats use now reaches the spoken turn too: the part under the mark is
  // what is heard, everything after the second rule is what is read.
  assert.equal(split.speak, 'Свет включил, в коридоре горит.')
  assert.equal(split.screen, 'Датчик сработал в 21:14.')
})

test('the older say and screen markers still parse', async () => {
  const { splitReply } = await import('../markup.mjs')
  const reply = ['--- # say', 'Свет включил.', '--- # screen', 'Датчик сработал.'].join('\n')
  const split = splitReply(reply)
  // A reply written before the change — or by a model that remembers the old markers — must
  // keep working: dropping the format is a prompt change, not a parser one.
  assert.equal(split.speak, 'Свет включил.')
  assert.equal(split.screen, 'Датчик сработал.')
})

test('a marker inside a quotation does not make the message a voice one', async () => {
  const { readVoiceMarkup } = await import('../markup.mjs')
  // The quoted answer explained the format, so it carries `--- # voice` on its own line.
  // A person replies by quoting it and writes plain text — that is not a spoken message.
  const quoted = ['> ## Голосовые ответы', '> ', '> --- # voice', '> включи свет', '', 'обычный текст'].join('\n')
  assert.equal(readVoiceMarkup(quoted, { anchored: true }).voice, null)
  // Plain text before the marker is enough to make the block somebody's quotation of the
  // format rather than the channel's own block: the channel never writes a prefix.
  const prefixed = ['вступление', '--- # voice', 'текст'].join('\n')
  assert.equal(readVoiceMarkup(prefixed, { anchored: true }).voice, null)
  // The channel writes its block at the very top, and that is still a voice message.
  const top = ['--- # voice device=pixel', 'включи свет'].join('\n')
  const read = readVoiceMarkup(top, { anchored: true })
  assert.deepEqual(read.voice, { options: { device: 'pixel' } })
  assert.equal(read.text, 'включи свет')
})

test('without anchoring the marker is found anywhere, as the reply splitter needs', async () => {
  const { readVoiceMarkup } = await import('../markup.mjs')
  const later = ['вступление', '--- # voice', 'текст'].join('\n')
  assert.notEqual(readVoiceMarkup(later).voice, null)
})

test('a marker after a quotation is still the channel block', async () => {
  const { readVoiceMarkup } = await import('../markup.mjs')
  // The client puts a quoted message on top, the channel writes its block after it: the quote
  // is markup, not the person's words, so the block still counts.
  const withQuote = ['> предыдущее сообщение', '> вторая строка цитаты', '', '--- # voice', 'включи свет'].join('\n')
  const read = readVoiceMarkup(withQuote, { anchored: true })
  assert.notEqual(read.voice, null, 'маркер после цитаты распознаётся')
  // The quotation stays with the text: it is part of what the person sent, not the block.
  assert.ok(read.text.includes('включи свет'))
  assert.ok(read.text.includes('предыдущее сообщение'))
})

test('the same line inside a quotation is not a marker at all', async () => {
  const { splitVoiceMarkers } = await import('../markup.mjs')
  // `> --- # voice` is quoted text: the glued-marker recovery must not pull it out of the quote.
  const quoted = ['> --- # voice', '> включи свет'].join('\n')
  assert.deepEqual(splitVoiceMarkers(quoted).blocks, [])
})

test('a marker glued to quoted text is still not a marker', async () => {
  const { readVoiceMarkup } = await import('../markup.mjs')
  // The quoted answer explained the format in a sentence, not on a line of its own.
  const quoted = ['> маркер выглядит так: --- # voice', '> включи свет'].join('\n')
  assert.equal(readVoiceMarkup(quoted, { anchored: true }).voice, null)
  // And a marker the model glued to its own sentence is still recovered.
  const reply = ['Пятьдесят семь процентов.--- # screen', 'подробности'].join('\n')
  const { splitVoiceMarkers } = await import('../markup.mjs')
  assert.deepEqual(splitVoiceMarkers(reply).blocks.map((block) => block.kind), ['screen'])
})
